// Private quota snapshots. Read ZIP members in memory only. No extractor,
// directory traversal, arbitrary file export or executable dependencies.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {crc32,deflateRawSync,inflateRawSync} from 'node:zlib';

const format='quota-v2-local-1', maxBytes=512*1024*1024;
export const archiveName=/^quota-v2_\d{8}T\d{6}_\d{6}Z\.zip$/;
const daily=/^\d{4}-\d\d-\d\d(?:\.bounds)?\.jsonl$/;
const extra=new Set(['enabled-at','boundaries-from','confirmed-terms.json','quiet-proofs.json','display-groups.json']);
const allowed=name=>daily.test(name)||extra.has(name);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function check(ok){if(!ok)throw Error('invalid-archive');}

export function listArchives(dir){
 return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&archiveName.test(e.name))
  .map(e=>{const s=fs.lstatSync(path.join(dir,e.name));check(s.isFile());return {name:e.name,size:s.size,mtime:s.mtimeMs};})
  .sort((a,b)=>a.name.localeCompare(b.name));
}

// Capture before the journal can compact its first day. Compression and
// verification run in a worker after these independent buffers are acquired.
export function captureQuota(dir,{forReplay=false}={}){
 const data=new Map();
 if(!fs.existsSync(dir))return data;
 let bytes=0;
 for(const name of fs.readdirSync(dir).sort()){
  if(!allowed(name))continue;
  const file=path.join(dir,name),s=fs.lstatSync(file);
  bytes+=s.size;
  check(s.isFile()&&bytes<=maxBytes);
  const raw=fs.readFileSync(file);
  check(s.size===raw.length);
  data.set(name,raw);
 }
 // The marker still identifies this installation after the last daily
 // file has expired. Keep it for reads, never create a marker-only backup.
 if(!data.has('enabled-at')||(!forReplay&&![...data.keys()].some(k=>daily.test(k))))data.clear();
 return data;
}

function summaryOf(data){
 const files={},records={},sources=new Set(),queries=new Set(),cutoffs=new Set();
 let numericUsage=0,earliestAsOf=null,latestAsOf=null;
 const types=new Set(['task','turn-native','turn-link','parent','point','turn-tokens','turn-model','thread-usage','scan']);
 for(const [name,raw] of data){
  check(allowed(name));
  files[name]={bytes:raw.length,sha256:hash(raw)};
  if(!daily.test(name)){
   if(name.endsWith('.json'))check(Array.isArray(JSON.parse(raw)));
   else check(/^\d+$/.test(raw.toString().trim()));
   continue;
  }
  for(const line of raw.toString('utf8').split('\n')){
   if(!line.trim())continue;
   const r=JSON.parse(line);
   check(types.has(r.type));
   records[r.type]=(records[r.type]??0)+1;
   if(r.type!=='thread-usage')continue;
   sources.add(r.source);queries.add(r.at);
   if(Number.isFinite(r.percent))numericUsage++;
   if(!Number.isFinite(r.asOf))continue;
   cutoffs.add(r.asOf);
   earliestAsOf=Math.min(earliestAsOf??Infinity,r.asOf);
   latestAsOf=Math.max(latestAsOf??0,r.asOf);
  }
 }
 return {files,records,numericUsage,sources:sources.size,queries:queries.size,cutoffs:cutoffs.size,earliestAsOf,latestAsOf};
}

// Classic single-disk ZIP, ASCII allowlisted names, store or raw deflate.
// This is also the layout produced by the original Python zipfile exporter.
function encode(members,date){
 const local=[],directory=[];
 let offset=0;
 for(const [key,raw] of members){
  const name=Buffer.from(key),compressed=deflateRawSync(raw);
  const h=Buffer.alloc(30),c=Buffer.alloc(46);
  h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt16LE(8,8);
  h.writeUInt16LE((date.getHours()<<11)|(date.getMinutes()<<5)|(date.getSeconds()>>1),10);
  h.writeUInt16LE(((date.getFullYear()-1980)<<9)|((date.getMonth()+1)<<5)|date.getDate(),12);
  h.writeUInt32LE(crc32(raw),14);h.writeUInt32LE(compressed.length,18);
  h.writeUInt32LE(raw.length,22);h.writeUInt16LE(name.length,26);
  c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);h.copy(c,6,4,30);c.writeUInt32LE(offset,42);
  local.push(h,name,compressed);directory.push(c,name);
  offset+=h.length+name.length+compressed.length;
 }
 const end=Buffer.alloc(22);
 end.writeUInt32LE(0x06054b50);end.writeUInt16LE(members.length,8);end.writeUInt16LE(members.length,10);
 end.writeUInt32LE(directory.reduce((n,b)=>n+b.length,0),12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...local,...directory,end]);
}

export function readArchive(file){
 const stat=fs.lstatSync(file);
 check(stat.isFile()&&stat.size<=maxBytes+1048576&&stat.size>=22);
 const b=fs.readFileSync(file),end=b.length-22;
 const u=i=>b.readUInt16LE(i),v=i=>b.readUInt32LE(i);
 check(v(end)===0x06054b50&&!v(end+4)&&u(end+8)===u(end+10)&&u(end+10)<=128);
 const start=v(end+16);
 check(start+v(end+12)===end);
 let pos=start,bytes=0,manifest;
 const data=new Map();
 for(let i=0;i<u(end+10);i++){
  check(pos+46<=end&&v(pos)===0x02014b50);
  const name=b.subarray(pos+46,pos+46+u(pos+28)).toString('utf8');
  const method=u(pos+10),size=v(pos+24),len=v(pos+20),local=v(pos+42);
  const key=name.slice(9);
  check(name==='manifest.json'?!manifest:name.startsWith('quota-v2/')&&allowed(key)&&!data.has(key));
  check((u(pos+8)&~0x800)===0&&(method===0||method===8)&&local+30<=start&&v(local)===0x04034b50);
  check(u(local+8)===method&&v(local+18)===len&&v(local+22)===size&&u(local+6)===u(pos+8));
  check(b.subarray(local+30,local+30+u(local+26)).toString('utf8')===name);
  const from=local+30+u(local+26)+u(local+28);
  bytes+=size;
  check(bytes<=maxBytes+1048576&&from+len<=start&&(name!=='manifest.json'||size<=1048576));
  const packed=b.subarray(from,from+len);
  const raw=method===8?inflateRawSync(packed,{maxOutputLength:Math.max(size,1)}):packed;
  check(raw.length===size&&crc32(raw)===v(pos+16)&&v(local+14)===v(pos+16));
  if(name==='manifest.json')manifest=JSON.parse(raw);
  else data.set(key,raw);
  pos+=46+u(pos+28)+u(pos+30)+u(pos+32);
 }
 check(pos===end&&manifest?.format===format&&Number.isFinite(Date.parse(manifest.capturedAt)));
 const files=manifest.summary.files;
 check(Object.keys(files).length===data.size&&data.has('enabled-at')&&[...data.keys()].some(k=>daily.test(k)));
 for(const [name,raw] of data)check(files[name]?.bytes===raw.length&&files[name].sha256===hash(raw));
 return {data,manifest};
}

export function writeArchive(dir,input,at=Date.now(),automatic=false){
 if(!input.size)throw Error('empty');
 const data=new Map([...input].map(([name,b])=>[name,Buffer.from(b)]));
 const date=new Date(at),capturedAt=date.toISOString(),summary=summaryOf(data);
 if(automatic){
  const last=listArchives(dir).at(-1);
  if(last){
   try{
    const prior=readArchive(path.join(dir,last.name)).manifest.summary.files;
    if(data.size===Object.keys(prior).length&&Object.entries(summary.files).every(([k,v])=>v.sha256===prior[k]?.sha256))
     return {unchanged:true};
   }catch{} // A damaged predecessor must not prevent a fresh backup.
  }
 }
 const stamp=capturedAt.slice(0,-1).replace(/[-:.]/g,'').replace(/(\d{3})$/,'_$1');
 const entries=[...data].map(([name,b])=>['quota-v2/'+name,b]);
 entries.push(['manifest.json',Buffer.from(JSON.stringify({format,capturedAt,summary},null,2))]);
 const tmp=path.join(dir,'.quota-'+randomUUID()+'.tmp');
 const fd=fs.openSync(tmp,'wx',0o600);
 try{
  try{fs.writeFileSync(fd,encode(entries,date));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const verified=readArchive(tmp);
  for(const [key,raw] of data)check(raw.equals(verified.data.get(key)));
  for(let seq=0;seq<1000;seq++){
   const name='quota-v2_'+stamp+String(seq).padStart(3,'0')+'Z.zip',file=path.join(dir,name);
   if(fs.existsSync(file))continue;
   fs.renameSync(tmp,file);
   return {name,at};
  }
  throw Error('busy');
 }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
