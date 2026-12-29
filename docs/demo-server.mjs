// Documentation fixture only. Never reads Codex records or contacts remote services.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {compareVersions} from '../update.mjs';
import {blankState} from '../monitor-core.mjs';
import {rollingEdges,turnTotals} from '../quota-actual.mjs';
const root=path.resolve(import.meta.dirname,'..');
// One repeatable ten-minute trace for both languages. Rates are bytes/s.
function demoTraffic(){
 let seed=1216;
 const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32);
 const samples=Array.from({length:601},(_,seq)=>({
  seq,receivedPerSecond:random()<.12?Math.round(random()*950):0,
  sentPerSecond:random()<.08?Math.round(random()*420):0,partial:false
 }));
 // Offset (s), request peak (KiB/s), time to first byte (s), stream length (s), typical rate (KiB/s).
 const requests=[
  [-6,5,2,24,7],[26,14,6,10,16],[48,4,1,39,9],[62,20,4,6,18],
  [105,8,2,14,5],[123,31,7,46,13],[146,4,1,9,7],[177,9,4,12,6],
  [207,7,3,8,22],[225,3,1,6,4],[236,12,6,51,10],[264,5,2,8,17],
  [299,18,3,12,8],[356,6,2,22,5],[388,25,4,35,14],[406,7,3,6,9],
  [431,11,8,14,7],[455,4,2,39,13],[477,19,5,6,6],[515,8,4,13,5],
  [545,15,2,19,11],[571,6,4,26,9],[589,9,2,5,15]
 ];
 for(const [start,up,delay,length,down] of requests){
  // A short upload, followed by uneven chunks and occasional pauses.
  for(let i=0;i<=delay;i++){
   const sample=samples[start+i];
   if(sample)sample.sentPerSecond+=Math.round(1024*up*(i===0?1:random()*.75/i));
  }
  let level=down;
  for(let i=0;i<length;i++){
   const sample=samples[start+delay+i];
   if(!sample)continue;
   if(random()<.23)level=down*(.22+random()*1.55);
   const chunk=random()<.07?0:Math.round(1024*level*(.6+random()*.78));
   sample.receivedPerSecond+=chunk;
   sample.sentPerSecond+=Math.round(chunk*(.035+random()*.11));
  }
 }
 // A short sampling gap shows the chart's dashed bridge. No bytes are counted here.
 for(const s of samples.slice(278,286))s.receivedPerSecond=s.sentPerSecond=null;
 const {receivedPerSecond,sentPerSecond}=samples.at(-1);
 const totalReceived=samples.reduce((n,s)=>n+(s.receivedPerSecond??0),0);
 const totalSent=samples.reduce((n,s)=>n+(s.sentPerSecond??0),0);
 return {samples,stats:{receivedPerSecond,sentPerSecond,totalReceived,totalSent}};
}
export async function startDemo(){
 const {samples,stats}=demoTraffic();
 const version=fs.readFileSync(path.join(root,'VERSION'),'utf8').trim(),latest='v'+version;
 const epoch=Date.now(), exampleTime=new Date(2026,11,16,14,30,10).getTime();
 const clock=()=>exampleTime+(Date.now()-epoch);
 const started=clock()-195000;let returned=false,returnedAt=null,checks=0,language='zh-CN',updateError=false,subagents=false;
 // Exercise the real controls against an in-memory example. Never open a
 // directory picker or read or write the user's quota data from this server.
 const defaults={folder:'C:\\Users\\Demo\\.codex\\codex-runtime-monitor\\quota-backups',
  count:0,bytes:0,last:null,auto:false,history:false,custom:false};
 const backups={...defaults};
 const words=(zh,en)=>language==='en'?en:zh;
 function snapshot(params){
  const now=clock(),s={...blankState('demo-session'),title:words('演示：排查连接并验证修改','Demo: investigate a connection and verify changes'),model:'gpt-6.3-astra',effort:'high',turnId:'demo-turn',taskTitle:'任务：'+words('检查连接记录，修复问题并运行验证','Inspect connection records, fix the issue and run verification'),status:'running',startedAt:started,firstReplyAt:started+4000,lastActivityAt:now-2000,lastAction:words('正在运行验证','Running verification'),retries:2,failures:1,fallbacks:1,requestBytes:124000,pending:returned?[]:[{id:'verify',label:words('本地命令','Local command'),startedAt:started+160000}],plan:[{step:words('检查连接记录','Inspect connection records'),status:'completed'},{step:words('修复并验证','Apply and verify the fix'),status:'inProgress'},{step:words('整理检查结果','Summarize findings'),status:'pending'}]};
  s.reasoningMode='fixed';
  s.reasoningEffort=s.effort;
  const op=(id,label,start,duration,status='returned',parent)=>({key:'call:'+id,callId:id,parentCallId:parent,at:started+start,startedAt:started+start,endedAt:duration===null?null:started+start+duration,toolLabel:label,label,operation:true,status,durationMs:duration,kind:status==='failed'?'warning':'tool'});
  s.events=[{key:'start',at:started,kind:'start',label:'任务开始'},op('read',words('检索或读取文件','Search or read files'),6000,543),
   {key:'retry1',at:started+12000,label:'连接重试',kind:'warning',connectionType:'retry',detail:'等待 500 毫秒后重试'},
   {key:'retry2',at:started+14000,label:'连接重试',kind:'warning',connectionType:'retry',detail:'等待 1 秒后重试'},
   {key:'failure',at:started+16000,label:'日志记录请求超时',kind:'warning',connectionType:'failure',detail:'请求超时'},
   {key:'fallback',at:started+18000,label:'传输回退至 HTTP',kind:'warning',connectionType:'fallback',detail:'WebSocket → HTTPS'},
   op('edit',words('修改文件','File change'),30000,1400),op('failed',words('本地命令','Local command'),40000,3100,'failed'),
   {...op('batch',words('组合调用','Combined call'),155000,returned?returnedAt-started-155000:null,returned?'returned':'running'),codeMode:true},
   op('verify',words('本地命令','Local command'),160000,returned?returnedAt-started-160000:null,returned?'returned':'running','batch'),
   op('read2',words('检索或读取文件','Search or read files'),157000,760,'returned','batch')];
  s.lastTool={label:words('修改文件','File change'),durationMs:1400,status:'completed'};
  if(subagents){
   const childStart=started+15000,childEnd=childStart+77000;
   const child={...blankState('demo-qa'),turnId:'qa-turn',isWorkAgent:true,spawnCallId:'dispatch',
    taskTitle:'子任务 qa',model:'gpt-6.2-sol',effort:'xhigh',reasoningMode:'fixed',reasoningEffort:'xhigh',status:'completed',startedAt:childStart,endedAt:childEnd,
    events:[{key:'start',at:childStart,kind:'start',label:'任务开始'},op('inspect',words('核对记录','Check records'),20000,920)]};
   Object.assign(s,{id:'demo-parent',title:words('核对记录','Check records'),taskTitle:'任务：'+words('核对记录','Check records'),
    turnId:'parent-turn',model:'gpt-6.3-astra',status:'completed',endedAt:childEnd+4000,lastActivityAt:childEnd+4000,
    pending:[],children:[child],events:[
     {key:'start',at:started,kind:'start',label:'任务开始'},
     {...op('dispatch','spawn_agent',14000,245),spawnsAgent:true},
     {key:'message',at:childStart+42000,kind:'activity',label:'收到子智能体 qa 的消息'},
     {key:'final',at:childEnd+1000,kind:'activity',label:'收到子智能体 qa 的最终回复'}
    ]});
  }
  const window=(remaining,hours)=>({available:true,remainingPercent:remaining,updatedAt:now,resetAt:now+hours*3600000,source:'official'});
  // Both languages use the same synthetic partial batches and local clock.
  // Two settled pairs and a running turn illustrate unequal header coverage.
  const time=(h,m)=>new Date(2026,11,16,h,m).getTime();
  const asOf=time(13,0), firstAt=time(11,45), fetchedAt=time(14,30);
  const {oldEdge:fromAt,newEdge:toAt}=rollingEdges(asOf);
  const previousEnd=rollingEdges(firstAt).newEdge;
  const before=1.25, after=2.1035;
  const examples=[
   [words('验证连接修复','Verify the fix'),started,1,0.28,24800,18000,960],
   [words('分析重试记录','Review retries'),time(11,50),1,0.72,57600,38400,3200],
   [words('检查超时设置','Check timeouts'),time(11,20),0,0.16,12300,9500,540],
   [words('复现连接超时','Reproduce timeout'),time(10,15),1,0.76,83100,45400,2140],
   [words('核对网络配置','Inspect settings'),time(9,30),0,0.44,48800,30300,1220]
  ];
  const groups=new Map();
  function pair(i,direction,left,right,value) {
   const anchorId='turn-'+i;
   const estimate={percent:examples[i][3]+examples[i+1][3],known:2,incomplete:0};
   groups.set(anchorId,{anchorId,direction,count:2,fromAt:left,toAt:right,actual:value,estimate,
    lookbackMinutes:168*60+45,delayMinutes:45,firstAt,
    ...(direction==='forward'?{before,after,lastAt:asOf}:{})});
   groups.set('turn-'+(i+1),{anchorId,direction});
  }
  pair(1,'forward',previousEnd,toAt,after-before);
  pair(3,'initial',rollingEdges(firstAt).oldEdge,previousEnd,before);
  if(backups.history){
   const older=time(10,0)-12*86400000;
   examples.push(
    [words('检查连接日志','Check logs'),older+3600000,0,0.19,26300,18400,870],
    [words('复核代理设置','Review proxy'),older,1,0.48,49100,36800,1890]
   );
   pair(5,'initial',older,older+4200000,0.63);
   groups.get('turn-5').retained=true;
  }
  const rounds=examples.map(([title,startAt,week,share,input,cached,output],i)=>({
   id:'turn-'+i,title,status:i?'completed':'running',startAt,endAt:i?startAt+600000:null,
   fiveHour:{reason:'unavailable'},weekly:{percent:week},weeklyEstimate:{percent:share},
   tokens:{input,cached,output},overlap:i===1,weeklyComparison:groups.get('turn-'+i),
   weeklyActual:i?{status:'unknown',reason:'incomplete'}:{status:'pending',reason:'pending'}
  }));
  const totals=turnTotals(rounds.map(r=>({key:r.id})),new Map(rounds.map(r=>[r.id,r.weeklyEstimate])),groups);
  const sessions=[{id:s.id,title:s.title,mtime:now,status:s.status}];
  if(params.has('includeSubtasks'))sessions.push({id:'demo-qa',isWorkAgent:true,parentId:s.id,status:'completed',
    title:words('子任务 qa','Subtask qa')+' · '+s.title,mtime:now-5000});
  return {serverNow:now,lastCheckedAt:now,pollMs:4,source:'本机会话 JSONL + 只读 SQLite',discoveryError:null,
   latestSessionId:s.id,internalSessionCount:3,subtaskSessionCount:1,sessions,state:s,turns:[],
   settings:{account:true,session:true,traffic:true,locked:{}},
   quota:{windows:{fiveHour:{available:false},weekly:window(84,132)},rounds,refreshAvailable:true,archive:backups.history,
    turnTotals:totals,official:{enabled:true,status:'partial',percent:after,asOf,fetchedAt,grouped:true,
     table:{fromAt,toAt,count:4},rolling:{forward:1,reverse:0,initial:1}}},
   network:{scope:'codex-proxy',status:'ready',sampledAt:now,...stats,processes:[{id:'4242:demo',pid:4242,running:true,status:'ready',...stats}]}};
 }
 const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');const json=value=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
  if(u.pathname==='/demo/config'){language=u.searchParams.get('lang')==='en'?'en':'zh-CN';returned=u.searchParams.get('returned')==='1';returnedAt=returned?clock():null;subagents=u.searchParams.get('subagents')==='1';updateError=u.searchParams.get('updateError')==='1';return json({checks});}
  if(u.pathname==='/demo/reset-backups'){Object.assign(backups,defaults);return json({});}
  if(u.pathname==='/api/state')return json(snapshot(u.searchParams));
  if(u.pathname==='/api/quota/backup'){
   let body='';
   req.on('data',chunk=>{if(body.length<256)body+=chunk;});
   req.on('end',()=>{
    let command;
    try{command=JSON.parse(body);}catch{return json({info:backups});}
    const {action,value}=command??{};
    if(action==='save')Object.assign(backups,{folder:'D:\\Codex\\Quota backups',
     count:8,bytes:6422528,last:exampleTime,custom:true});
    if((action==='history'||action==='auto')&&typeof value==='boolean')backups[action]=value;
    json({info:backups,saved:action==='save'});
   });
   return;
  }
  if(u.pathname==='/api/version')return json({version});
  if(u.pathname==='/api/update/check'){checks++;return json(updateError?{ok:false,error:'timeout'}:{ok:true,current:version,latest,comparison:compareVersions(latest,version),publishedAt:'2026-12-08T00:00:00Z',url:'https://github.com/ClencyX/codex-runtime-monitor/releases/latest'});}
  if(u.pathname==='/api/network-history'){
   const now=clock(),range=Number(u.searchParams.get('range'))||600;
   const points=samples.map(s=>({...s,at:now-(600-s.seq)*1000}));
   return json({scope:'codex-proxy',status:'ready',epoch:'demo',reset:true,seq:600,serverNow:now,rangeSeconds:range,processId:u.searchParams.get('process')||'',points});
  }
  const name=u.pathname==='/'?'index.html':u.pathname.slice(1);
  if(!/^[\w.-]+\.(?:html|css|js)$/.test(name)){res.statusCode=404;return res.end();}
  try{res.setHeader('Content-Type',name.endsWith('.css')?'text/css':name.endsWith('.js')?'text/javascript':'text/html');res.end(fs.readFileSync(path.join(root,name)));}catch{res.statusCode=404;res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return {server,url:'http://127.0.0.1:'+server.address().port,get checks(){return checks;}};
}
