import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {Worker} from 'node:worker_threads';
import {captureQuota,listArchives} from './quota-archive.mjs';
import {usageProof} from './quota-actual.mjs';

const workerURL=new URL('./quota-backup-worker.mjs',import.meta.url);
const day=now=>new Date(now).toISOString().slice(0,10);
const inside=(folder,root)=>{
 const rel=path.relative(root,folder);
 return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));
};

// A client request cannot supply an arbitrary read/write path. Only the
// native picker returns a selection. Keep paths out of command strings.
export function chooseDirectory(initial){
 if(process.platform!=='win32')throw Error('picker');
 return new Promise((resolve,reject)=>{
  const command=[
   'Add-Type -AssemblyName System.Windows.Forms',
   '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
   '$d=[Windows.Forms.FolderBrowserDialog]::new()',
   '$d.Description="Codex Runtime Monitor - Quota backups"',
   'if([IO.Directory]::Exists($env:CODEX_QUOTA_FOLDER)){$d.SelectedPath=$env:CODEX_QUOTA_FOLDER}',
   'try{if($d.ShowDialog() -eq [Windows.Forms.DialogResult]::OK){[Console]::Write($d.SelectedPath)}}finally{$d.Dispose()}'
  ].join(';');
  execFile('powershell.exe',['-NoProfile','-STA','-NonInteractive','-Command',command],
   {windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_QUOTA_FOLDER:initial},timeout:300000},
   (err,out)=>err?reject(Error('picker')):resolve(out||null));
 });
}

export class QuotaBackups {
 constructor(home,{picker=chooseDirectory}={}){
  this.file=path.join(home,'cache','codex-runtime-monitor','quota-backup.json');
  this.source=path.join(path.dirname(this.file),'quota-v2');
  this.defaultDir=path.join(home,'codex-runtime-monitor','quota-backups');
  this.picker=picker;
  this.settings={folder:null,auto:false,history:false};
  this.pending=new Map();this.seq=0;
  try{
   const s=JSON.parse(fs.readFileSync(this.file,'utf8'));
   if((s.folder!==null&&(typeof s.folder!=='string'||!path.isAbsolute(s.folder)))||
      typeof s.auto!=='boolean'||typeof s.history!=='boolean')throw Error();
   this.settings={folder:s.folder,auto:s.auto,history:s.history};
  }catch(e){if(e.code!=='ENOENT')this.issue='settings';}
 }
 get folder(){return this.settings.folder||this.defaultDir;}
 directory(folder=this.folder,create=false){
  if(!path.isAbsolute(folder)||inside(folder,this.source))throw Error('directory');
  if(create&&folder===this.defaultDir)fs.mkdirSync(folder,{recursive:true,mode:0o700});
  const real=fs.realpathSync(folder);
  if(!fs.statSync(real).isDirectory()||inside(real,fs.realpathSync(this.source)))throw Error('directory');
  return real;
 }
 persist(next){
  const tmp=this.file+'.'+randomUUID()+'.tmp';
  try{
   fs.mkdirSync(path.dirname(this.file),{recursive:true});
   fs.writeFileSync(tmp,JSON.stringify(next),{flag:'wx',mode:0o600});
   fs.renameSync(tmp,this.file);
  }catch{
   try{fs.unlinkSync(tmp);}catch{}
   throw Error('settings');
  }
  this.settings=next;
 }
 info(){
  const info={...this.settings,folder:this.folder,custom:!!this.settings.folder,
   busy:!!this.saving,issue:this.issue,historyState:this.state,count:0,bytes:0,last:null};
  if(!info.custom&&!fs.existsSync(this.folder))return info;
  try{
   const entries=listArchives(this.directory());
   info.count=entries.length;
   info.bytes=entries.reduce((sum,f)=>sum+f.size,0);
   const name=entries.at(-1)?.name;
   if(name)info.last=Date.parse(name.replace(/^quota-v2_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)_(\d{3})\d{3}Z\.zip$/,'$1-$2-$3T$4:$5:$6.$7Z'));
  }catch{info.issue='directory';}
  return info;
 }
 beforeCleanup(now){
  if(!this.settings.auto||this.closed||this.saving||this.day===day(now))return;
  this.day=day(now);
  this.save(this.folder,true,now).catch(()=>{});
 }
 tick(now){
  this.beforeCleanup(now);
  if(!this.settings.history||this.closed||now<(this.nextScan??0))return;
  this.nextScan=now+30000;
  try{
   const key=JSON.stringify(listArchives(this.directory()));
   if(this.indexKey!==key)this.reload();
  }catch{this.clearHistory();this.state='directory';}
 }
 async save(folder,automatic,at=Date.now()){
  if(this.saving)throw Error('busy');
  this.saving=true;
  try{
   const dir=this.directory(folder,true);
   const data=captureQuota(this.source);
   if(automatic&&!data.size){
    this.awaitingRecords=true;
    this.issue=null;
    return {unchanged:true};
   }
   if(!data.size)throw Error('empty');
   this.awaitingRecords=false;
   const result=await new Promise((resolve,reject)=>{
    const worker=new Worker(workerURL,{workerData:{save:true,data,at,dir,automatic},execArgv:[]});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',()=>reject(Error('save')));
   });
   this.issue=null;
   if(automatic&&this.settings.history&&!result.unchanged&&!this.closed)this.reload();
   return result;
  }catch(e){
   this.issue=['directory','empty','busy'].includes(e.message)?e.message:
    e.code==='ENOENT'?'directory':'save';
   throw Error(this.issue);
  }finally{this.saving=false;}
 }
 async change(action,value){
  if(action==='status')return {};
  if(this.changing||this.saving)throw Error('busy');
  this.changing=true;
  try{
   const next={...this.settings};
   if(action==='choose'||action==='save'){
    const folder=await this.picker(this.folder);
    if(!folder||this.closed)return {cancelled:true};
    next.folder=this.directory(folder);
    if(action==='save')await this.save(next.folder,false);
   }else if(action==='default'){
    next.folder=null;
   }else if((action==='auto'||action==='history')&&typeof value==='boolean'){
    next[action]=value;
   }else throw Error('invalid');
   const moved=next.folder!==this.settings.folder;
   this.persist(next);
   if(moved||action==='default')this.issue=null;
   if(action!=='auto')this.reload();
   if(next.auto&&(action==='auto'||moved||action==='default')&&action!=='save'){
    this.day=day(Date.now());
    await this.save(this.folder,true).catch(()=>{});
   }
   return {saved:action==='save'};
  }finally{this.changing=false;}
 }
 clearHistory(){
  const old=this.worker;
  this.worker=null;this.state=null;this.indexKey=null;
  for(const resolve of this.pending.values())resolve(null);
  this.pending.clear();
  old?.terminate();
 }
 reload(){
  this.clearHistory();
  if(!this.settings.history||this.closed)return;
  try{
   const dir=this.directory(this.folder,true),files=listArchives(dir);
   this.indexKey=JSON.stringify(files);
   this.nextScan=Date.now()+30000;
   if(!files.length){this.state='empty';return;}
   this.state='loading';
   const data=captureQuota(this.source,{forReplay:true});
   const worker=this.worker=new Worker(workerURL,{workerData:{dir,data},execArgv:[]});
   worker.on('message',m=>{
    if(this.worker!==worker)return;
    if(m.id)this.pending.get(m.id)?.(m.result);
    else this.state=m.loaded?(m.rejected?'partial':'ready'):'invalid';
   });
   const failed=()=>{
    if(this.worker!==worker)return;
    this.clearHistory();this.state='invalid';
   };
   worker.on('error',failed);worker.on('exit',failed);
  }catch{this.state='directory';}
 }
 appended(record,boundary){
  if(this.awaitingRecords&&this.settings.auto){
   this.awaitingRecords=false;this.day=null;
  }
  if(!this.worker)return;
  try{
   this.worker.postMessage({record,boundary});
   if(record.type==='thread-usage'&&this.state==='invalid')this.indexKey=null;
  }catch{
   // A failed optional reader must never turn a successful append into a
   // journal error or suppress ordinary settlement.
   this.clearHistory();this.state='invalid';
  }
 }
 async project(live,monitor,source,page){
  const worker=this.worker,state=this.state;
  if(!this.settings.history)return this.issue&&this.settings.auto?{...live,backupIssue:this.issue}:live;
  const fallback=reason=>({...live,archiveState:reason,backupIssue:this.settings.auto?this.issue:null});
  if(!source||!worker||!['ready','partial'].includes(state))return fallback(state);
  const ledger=monitor.ledger,actual=ledger.actual,active=actual.active.get(source);
  const id=++this.seq;
  const outcome=await new Promise(resolve=>{
   const timer=setTimeout(()=>{this.pending.delete(id);resolve(null);},2500);
   this.pending.set(id,v=>{clearTimeout(timer);this.pending.delete(id);resolve(v);});
   try{
    worker.postMessage({id,source,page,now:live.computedAt,enabled:actual.enabled,active,
     proof:usageProof(active),status:actual.status,truncatedAt:actual.truncatedAt,
     ready:monitor.windowReady(source)&&!live.journalError,complete:actual.complete.has(source),
     boundaryComplete:ledger.boundaryComplete.has(source)});
   }catch{this.pending.get(id)?.(null);}
  });
  if(this.worker!==worker||active!==actual.active.get(source))return live;
  if(!outcome)return fallback('unavailable');
  const patch=row=>{if(row)row.title=ledger.tasks.get(row.id)?.title??'';};
  outcome.rounds.forEach(patch);patch(outcome.currentRound);patch(outcome.priorRound);patch(outcome.previousRound);
  // The live balance and refresh metadata always come from the live monitor.
  return {...fallback(state),...outcome,windows:live.windows,archive:true};
 }
 close(){this.closed=true;this.clearHistory();}
}

export async function backupAction(req,origin,backups){
 if(req.headers.origin!==origin||req.headers['x-monitor-action']!=='quota-backup')return [403,{}];
 if(req.headers['content-type']?.split(';')[0]!=='application/json')return [415,{}];
 let command;
 try{
  let raw='';
  for await(const chunk of req){raw+=chunk;if(raw.length>256)return [413,{}];}
  command=JSON.parse(raw);
  if(!command||Object.keys(command).some(k=>!['action','value'].includes(k)))return [400,{}];
 }catch{return [400,{}];}
 try{
  const result=await backups.change(command.action,command.value);
  return [200,{...result,info:backups.info()}];
 }catch(e){
  const error=['picker','settings','directory','busy','empty','invalid'].includes(e.message)?e.message:'save';
  return [error==='invalid'?400:409,{error,info:backups.info()}];
 }
}
