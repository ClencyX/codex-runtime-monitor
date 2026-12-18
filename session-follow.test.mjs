import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {blankState,SessionTail,latestStartedSession,visibleSessions} from './monitor-core.mjs';
import {QuotaMonitor} from './quota.mjs';
const base=Date.now()-60000;
const record=(type,payload,ms=0)=>JSON.stringify({timestamp:new Date(base+ms).toISOString(),type,payload})+'\n';
test('latest means latest recorded task start, not file touch or background activity',()=>{
 const sessions=[{id:'prepared',mtime:9000},{id:'old',mtime:8000},{id:'new',mtime:1},{id:'guardian',mtime:9999,isGuardianReview:true}];
 const starts=new Map([['old',100],['new',200],['guardian',300]]);
 assert.equal(latestStartedSession(sessions,starts).id,'new');
 assert.equal(latestStartedSession(sessions,new Map()),null);
 starts.set('old',400);assert.equal(latestStartedSession(sessions,starts).id,'old');
 const tied=new Map([['old',500],['new',500]]);assert.equal(latestStartedSession(sessions,tied).id,latestStartedSession([...sessions].reverse(),tied).id);
});
test('latest real session remains selectable beyond fifty more recently touched chats',()=>{
 const sessions=Array.from({length:70},(_,i)=>({id:'prepared-'+i,mtime:100-i}));sessions.push({id:'running',mtime:1});
 const choices=visibleSessions(sessions,false,'running');assert.equal(choices.length,50);assert.equal(choices.at(-1).id,'running');
 sessions.push({id:'guardian',isGuardianReview:true,mtime:200});assert.ok(!visibleSessions(sessions,false,'guardian').some(s=>s.id==='guardian'));
});
test('subtask and review filters work independently and preserve log update order',()=>{
 const root={id:'parent',mtime:30},old={id:'old',mtime:10};
 const agent={id:'timestamp',mtime:20,isWorkAgent:true},review={id:'review',mtime:25,isGuardianReview:true,isWorkAgent:true};
 const sessions=[root,review,agent,old];
 const choices=(internal=false,subtasks=false)=>visibleSessions(sessions,internal,null,null,subtasks).map(s=>s.id);
 assert.deepEqual(choices(),['parent','old']);
 assert.deepEqual(choices(true),['parent','review','old']);
 assert.deepEqual(choices(false,true),['parent','timestamp','old']);
 assert.deepEqual(choices(true,true),['parent','review','timestamp','old']);
 assert.deepEqual(visibleSessions(sessions,false,'timestamp','timestamp').map(s=>s.id),choices());
 assert.equal(latestStartedSession(sessions,new Map([['parent',1],['review',2],['timestamp',3]])).id,'parent');
});
test('a selected older worker stays within the worker limit without displacing a normal chat',()=>{
 const sessions=Array.from({length:60},(_,i)=>[{id:'root'+i,mtime:100-i},{id:'child'+i,isWorkAgent:true,mtime:300-i}]).flat();
 const all=visibleSessions(sessions,false,'root58','child59',true);
 assert.equal(all.length,100);assert.equal(all.filter(e=>!e.isWorkAgent).length,50);
 assert.ok(all.some(e=>e.id==='root58'));assert.ok(all.some(e=>e.id==='child59'));
 assert.equal(visibleSessions(sessions,false,'root58','child59').length,50);
 const both=visibleSessions(sessions,false,'root49','root59');
 assert.ok(both.some(e=>e.id==='root49')&&both.some(e=>e.id==='root59'));
});
test('following reuses local starts with official quota disabled and ignores non-start events',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-session-starts-'));const file=path.join(dir,'a.jsonl'),monitor=new QuotaMonitor(dir,{reader:{enabled:false,read:async()=>{throw Error('disabled');},stop(){}}});
 try{
  fs.writeFileSync(file,record('event_msg',{type:'task_started',turn_id:'a'}));
  const entry={id:'one',file};await monitor.poll([entry]);assert.equal(monitor.sessionStarts().get('one'),base);
  fs.appendFileSync(file,record('session_meta',{source:'cli'},2000)+record('turn_context',{model:'demo'},3000)+record('event_msg',{type:'token_count'},4000));
  await monitor.poll([entry]);assert.equal(monitor.sessionStarts().get('one'),base);
  fs.appendFileSync(file,record('event_msg',{type:'task_started',turn_id:'b'},5000));await monitor.poll([entry]);assert.equal(monitor.sessionStarts().get('one'),base+5000);
 }finally{monitor.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
test('background status follows the same turn boundaries as opening a session, without account queries',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-turn-status-'));
 const monitor=new QuotaMonitor(home,{live:false,usageEnabled:false});
 t.after(()=>{monitor.stop();fs.rmSync(home,{recursive:true,force:true});});
 const entry={id:'job',file:path.join(home,'job.jsonl'),mtime:base};
 const tail=new SessionTail(entry.file,blankState(entry.id));
 let time=0;
 async function step(payload,expected,type='event_msg'){
  fs.appendFileSync(entry.file,record(type,payload,time++));
  await monitor.poll([entry]);tail.poll();
  assert.equal(monitor.sessionStatus(entry.id),expected);
  assert.equal(tail.state.status,expected);
 }
 assert.equal(monitor.sessionStatus('missing'),'unknown');
 await step({source:'cli'},'unknown','session_meta');
 await step({type:'task_started',turn_id:'one'},'running');
 await step({type:'function_call_output',call_id:'one',output:'ok'},'running','response_item');
 await step({type:'task_started',turn_id:'two'},'running');
 await step({type:'task_complete',turn_id:'one'},'running');
 await step({type:'task_completed',turn_id:'two',status:'cancelled'},'terminated');
 await step({type:'task_complete',turn_id:'two'},'terminated');
 await step({type:'task_started',turn_id:'three'},'running');
 await step({type:'turn_failed',turn_id:'three'},'terminated');
 await step({type:'task_started',turn_id:'four'},'running');
 await step({type:'task_completed',turn_id:'four'},'completed');
 await step({type:'task_started',turn_id:'four'},'completed');
 await step({type:'task_started',turn_id:'five'},'running');
 await step({type:'turn_aborted',turn_id:'five'},'terminated');
 await step({type:'task_started',turn_id:'six'},'running');
 fs.truncateSync(entry.file,0);await monitor.poll([entry]);
 assert.equal(monitor.sessionStatus(entry.id),'unknown');
 await step({type:'task_started',turn_id:'fresh'},'running');
 fs.unlinkSync(entry.file);await monitor.poll([entry]);
 assert.equal(monitor.sessionStatus(entry.id),'unknown');
});
test('a fork skips inherited tasks and a large unselected chat can recover a missing start',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-background-'));
 const monitor=new QuotaMonitor(home,{live:false,usageEnabled:false});
 t.after(()=>{monitor.stop();fs.rmSync(home,{recursive:true,force:true});});
 const file=path.join(home,'worker.jsonl'),entry={id:'worker',file,forked:true,createdAt:base,mtime:base};
 const second={id:'long',file:path.join(home,'long.jsonl'),mtime:base};
 const start=(turn_id,started_at)=>record('event_msg',{type:'task_started',turn_id,started_at});
 fs.writeFileSync(file,start('parent',base/1000-20));
 fs.writeFileSync(second.file,start('one',base/1000)+record('response_item',{type:'function_call_output',output:'x'.repeat(1100000)}));
 await monitor.poll([entry,second]);
 assert.equal(monitor.sessionStatus('worker'),'unknown');
 assert.equal(monitor.sessionStatus('long'),'running');
 fs.appendFileSync(file,start('own',base/1000));
 fs.appendFileSync(second.file,record('event_msg',{type:'task_complete',turn_id:'one'},40));
 await monitor.poll([entry,second]);
 assert.equal(monitor.sessionStatus('worker'),'running');
 assert.equal(monitor.sessionStatus('long'),'completed');
});
test('a boundary before the detail tail is restored only from a complete replay at the same offset',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-long-session-'));
 const monitor=new QuotaMonitor(home,{live:false,usageEnabled:false});
 t.after(()=>{monitor.stop();fs.rmSync(home,{recursive:true,force:true});});
 const file=path.join(home,'long.jsonl'),entry={id:'long',file,mtime:base};
 fs.writeFileSync(file,record('event_msg',{type:'task_started',turn_id:'first'}));
 const chunk=record('response_item',{type:'function_call_output',output:'y'.repeat(1024*1024)});
 for(let i=0;i<9;i++)fs.appendFileSync(file,chunk);
 await monitor.poll([entry]);
 const tail=new SessionTail(file,blankState('long')),boundary=monitor.sessionBoundary('long');
 assert.equal(monitor.sessionStatus('long'),'running');
 tail.poll({...boundary,offset:boundary.offset-1});assert.equal(tail.state.status,'unknown');
 tail.poll(boundary);assert.equal(tail.state.status,'running');
 assert.equal(tail.state.startedAt,base);assert.equal(tail.state.turnId,'first');
 await monitor.poll([entry],entry.id);assert.equal(monitor.sessionStatus('long'),'running');
 fs.appendFileSync(file,record('event_msg',{type:'turn_aborted',turn_id:'first'},1000));
 tail.poll(boundary);assert.equal(tail.state.status,'terminated');
 await monitor.poll([entry]);assert.equal(monitor.sessionStatus('long'),'terminated');
});
test('an orphaned end in an eight-MiB tail cannot end a newer verified turn',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-orphan-end-'));
 const monitor=new QuotaMonitor(home,{live:false,usageEnabled:false});
 t.after(()=>{monitor.stop();fs.rmSync(home,{recursive:true,force:true});});
 for(const type of ['task_complete','turn_aborted']){
  const file=path.join(home,type+'.jsonl'),entry={id:type,file,mtime:base};
  fs.writeFileSync(file,record('event_msg',{type:'task_started',turn_id:'a'})+
   record('event_msg',{type:'task_started',turn_id:'b'},500));
  const chunk=record('response_item',{type:'function_call_output',output:'x'.repeat(1024*1024)},600);
  for(let i=0;i<9;i++)fs.appendFileSync(file,chunk);
  fs.appendFileSync(file,record('event_msg',{type,turn_id:'a',reason:'interrupted'},1000));
  await monitor.poll([entry]);
  const tail=new SessionTail(file,blankState(type)),boundary=monitor.sessionBoundary(type);
  assert.equal(monitor.sessionStatus(type),'running');
  tail.poll({...boundary,offset:boundary.offset-1});
  assert.notEqual(tail.state.status,'running');
  tail.poll(boundary);
  assert.equal(tail.state.turnId,'b');
  assert.equal(tail.state.status,'running');assert.equal(tail.state.startedAt,base+500);
  for(const field of ['endedAt','terminationCode','terminationReason','terminationAt'])assert.equal(tail.state[field],null);
  assert.ok(!tail.state.events.some(e=>e.turnEnd));
  assert.doesNotMatch(tail.state.lastAction,/已完成|终止/);
  await monitor.poll([entry],entry.id);
  assert.equal(monitor.sessionStatus(type),'running');
  fs.appendFileSync(file,record('event_msg',{type:'task_complete',turn_id:'b'},2000));
  tail.poll(boundary);
  assert.equal(tail.state.status,'completed');assert.equal(tail.state.endedAt,base+2000);
 }
});

test('API does not follow a prepared chat or a chat merely reopened after another task starts',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-session-follow-'));let child;
 const a='11111111-1111-1111-1111-111111111111',b='22222222-2222-2222-2222-222222222222';
 try{
  const folder=path.join(dir,'sessions');fs.mkdirSync(folder);const file=id=>path.join(folder,'rollout-demo-'+id+'.jsonl');
  fs.writeFileSync(file(a),record('event_msg',{type:'task_started',turn_id:'a'}));fs.writeFileSync(file(b),record('session_meta',{source:'cli'},1000));
  child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',path.join(import.meta.dirname,'server.mjs'),'--port','0'],{env:{...process.env,CODEX_MONITOR_HOME:dir,CODEX_MONITOR_NETWORK_DISABLED:'1'},windowsHide:true,stdio:['ignore','pipe','pipe']});
  const origin=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('startup timeout')),8000);child.stdout.on('data',chunk=>{const match=chunk.toString().match(/"url":"([^"]+)"/);if(match){clearTimeout(timer);resolve(match[1].replace(/\/$/,''));}});child.once('exit',()=>{clearTimeout(timer);reject(Error('early exit'));});});
  const get=async id=>(await fetch(origin+'/api/state'+(id?'?session='+id:''))).json();
  const wait=async expected=>{for(let i=0;i<50;i++){const value=await get();if(value.latestSessionId===expected)return value;await new Promise(resolve=>setTimeout(resolve,100));}assert.fail('latest session did not update');};
  let data=await wait(a);assert.equal(data.state.id,a);
  const status=(value,id)=>value.sessions.find(s=>s.id===id).status;
  assert.equal(status(data,a),'running');assert.equal(status(data,b),'unknown');
  data=await get(b);assert.equal(data.state.id,b);assert.equal(data.latestSessionId,a,'manual selection remains available');
  assert.equal(status(data,b),data.state.status);
  assert.equal(status(data,a),'running');
  fs.appendFileSync(file(b),record('event_msg',{type:'task_started',turn_id:'b'},10000));await wait(b);
  fs.appendFileSync(file(a),record('turn_context',{model:'demo'},20000));data=await wait(b);assert.equal(data.latestSessionId,b);
  await new Promise(resolve=>setTimeout(resolve,1100));assert.equal((await get()).latestSessionId,b);
  data=await get(b);assert.equal(status(data,b),'running');assert.equal(status(data,a),'running');
  fs.appendFileSync(file(a),record('event_msg',{type:'task_complete',turn_id:'a'},25000));
  for(let i=0;i<40&&status(data,a)==='running';i++){
   await new Promise(resolve=>setTimeout(resolve,50));data=await get(b);
  }
  assert.equal(status(data,a),'completed');assert.equal(data.state.id,b);
  assert.equal(status(data,a),(await get(a)).state.status);assert.equal(data.latestSessionId,b);
  await fetch(origin+'/api/shutdown',{method:'POST',headers:{Origin:origin,'X-Monitor-Action':'shutdown'}});await new Promise(resolve=>child.exitCode!==null?resolve():child.once('exit',resolve));
 }finally{if(child&&child.exitCode===null){child.kill();await new Promise(resolve=>child.once('exit',resolve));}fs.rmSync(dir,{recursive:true,force:true});}
});
