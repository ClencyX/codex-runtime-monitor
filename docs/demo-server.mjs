// Documentation fixture only. Never reads Codex records or contacts remote services.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {compareVersions} from '../update.mjs';
import {blankState} from '../monitor-core.mjs';
const root=path.resolve(import.meta.dirname,'..');
export async function startDemo(){
 const version=fs.readFileSync(path.join(root,'VERSION'),'utf8').trim(),latest='v'+version;
 const started=Date.now()-195000;let returned=false,returnedAt=null,checks=0,language='zh-CN',updateError=false,subagents=false;
 const words=(zh,en)=>language==='en'?en:zh;
 function snapshot(){
  const now=Date.now(),s={...blankState('demo-session'),title:words('演示：排查连接并验证修改','Demo: investigate a connection and verify changes'),model:'gpt-6.1-sol',effort:'high',turnId:'demo-turn',taskTitle:'任务：'+words('检查连接记录，修复问题并运行验证','Inspect connection records, fix the issue and run verification'),status:'running',startedAt:started,firstReplyAt:started+4000,lastActivityAt:now-2000,lastAction:words('正在运行验证','Running verification'),retries:2,failures:1,fallbacks:1,requestBytes:124000,pending:returned?[]:[{id:'verify',label:words('本地命令','Local command'),startedAt:started+160000}],plan:[{step:words('检查连接记录','Inspect connection records'),status:'completed'},{step:words('修复并验证','Apply and verify the fix'),status:'inProgress'},{step:words('整理检查结果','Summarize findings'),status:'pending'}]};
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
    taskTitle:'子任务 qa',model:'gpt-6.2-sol',effort:'xhigh',status:'completed',startedAt:childStart,endedAt:childEnd,
    events:[{key:'start',at:childStart,kind:'start',label:'任务开始'},op('inspect',words('核对记录','Check records'),20000,920)]};
   Object.assign(s,{id:'demo-parent',title:words('核对记录','Check records'),taskTitle:'任务：'+words('核对记录','Check records'),
    turnId:'parent-turn',model:'gpt-6.2-astra',status:'completed',endedAt:childEnd+4000,lastActivityAt:childEnd+4000,
    pending:[],children:[child],events:[
     {key:'start',at:started,kind:'start',label:'任务开始'},
     {...op('dispatch','spawn_agent',14000,245),spawnsAgent:true},
     {key:'message',at:childStart+42000,kind:'activity',label:'收到子智能体 qa 的消息'},
     {key:'final',at:childEnd+1000,kind:'activity',label:'收到子智能体 qa 的最终回复'}
    ]});
  }
  const window=(remaining,hours)=>({available:true,remainingPercent:remaining,updatedAt:now,resetAt:now+hours*3600000,source:'official'});
  const exampleTurns = [
   [words('检查连接并运行验证','Verify network connections'), 'running', 1, 1, 0.28, 24800, 18000, 960],
   [words('整理会话活动记录','Review session activity'), 'completed', 3, 1, 0.72, 57600, 38400, 3200],
   [words('核对额度读数','Check quota readings'), 'completed', 1, 0, 0.16, 12300, 9500, 540],
   [words('取消的检查','Cancelled check'), 'terminated', 0, 0, null, null, null, null]
  ];
  const rounds = exampleTurns.map(([title,status,five,week,share,input,cached,output], i) => ({
   id:'turn-'+i, title, status, startAt:started-i*300000, fiveHour:{percent:five}, weekly:{percent:week},
   weeklyEstimate:share===null?null:{percent:share}, tokens:input===null?null:{input,cached,output}, overlap:i<2
  }));
  return {serverNow:now,lastCheckedAt:now,pollMs:4,source:'本机会话 JSONL + 只读 SQLite',discoveryError:null,latestSessionId:s.id,internalSessionCount:3,sessions:[{id:s.id,title:s.title,mtime:now}],state:s,turns:[],
   quota:{windows:{fiveHour:window(76,2.4),weekly:window(9,59)},rounds,refreshAvailable:true},
   network:{scope:'codex-proxy',status:'ready',sampledAt:now,receivedPerSecond:28560,sentPerSecond:3210,totalReceived:6357400,totalSent:762300,processes:[{id:'4242:demo',pid:4242,running:true,status:'ready',receivedPerSecond:28560,sentPerSecond:3210,totalReceived:6357400,totalSent:762300}]}};
 }
 const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');const json=value=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
  if(u.pathname==='/demo/config'){language=u.searchParams.get('lang')==='en'?'en':'zh-CN';returned=u.searchParams.get('returned')==='1';returnedAt=returned?Date.now():null;subagents=u.searchParams.get('subagents')==='1';updateError=u.searchParams.get('updateError')==='1';return json({checks});}
  if(u.pathname==='/api/state')return json(snapshot());
  if(u.pathname==='/api/version')return json({version});
  if(u.pathname==='/api/update/check'){checks++;return json(updateError?{ok:false,error:'timeout'}:{ok:true,current:version,latest,comparison:compareVersions(latest,version),publishedAt:'2026-12-08T00:00:00Z',url:'https://github.com/ClencyX/codex-runtime-monitor/releases/latest'});}
  if(u.pathname==='/api/network-history'){
   const now=Date.now(),range=Number(u.searchParams.get('range'))||600;const points=Array.from({length:601},(_,i)=>({seq:i,at:now-600000+i*1000,receivedPerSecond:i>=310&&i<=330?null:12000+16000*Math.abs(Math.sin(i*.018))+6000*Math.abs(Math.sin(i*.13)),sentPerSecond:i>=310&&i<=330?null:1800+4000*Math.abs(Math.cos(i*.026)),partial:false}));
   return json({scope:'codex-proxy',status:'ready',epoch:'demo',reset:true,seq:600,serverNow:now,rangeSeconds:range,processId:u.searchParams.get('process')||'',points});
  }
  const name=u.pathname==='/'?'index.html':u.pathname.slice(1);
  if(!/^[\w.-]+\.(?:html|css|js)$/.test(name)){res.statusCode=404;return res.end();}
  try{res.setHeader('Content-Type',name.endsWith('.css')?'text/css':name.endsWith('.js')?'text/javascript':'text/html');res.end(fs.readFileSync(path.join(root,name)));}catch{res.statusCode=404;res.end();}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return {server,url:'http://127.0.0.1:'+server.address().port,get checks(){return checks;}};
}
