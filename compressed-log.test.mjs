import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {randomBytes} from 'node:crypto';
import {blankState,discoverSessions,visibleSessions,SessionTail} from './monitor-core.mjs';
import {QuotaMonitor} from './quota.mjs';
import {readCompressed} from './compressed-log.mjs';

const id='11111111-1111-4111-8111-111111111111';
const child='22222222-2222-4222-8222-222222222222';
const at=Date.now()-3600000;
const line=(type,payload,delta=0)=>JSON.stringify({timestamp:new Date(at+delta).toISOString(),type,payload})+'\n';
const log=(source=id,fields={})=>line('session_meta',{id:source,...fields})+
 line('event_msg',{type:'task_started',turn_id:'turn'},1)+
 line('turn_context',{turn_id:'turn',model:'sample-model'},2)+
 line('response_item',{type:'function_call_output',output:'例'.repeat(120000)},3)+
 line('event_msg',{type:'task_complete',turn_id:'turn'},4);

function setup(t){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-archive-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 fs.mkdirSync(path.join(home,'sessions'));
 const file=key=>path.join(home,'sessions','rollout-test-'+key+'.jsonl');
 const archive=file(id)+'.zst';
 const data=zstdCompressSync(log());
 fs.writeFileSync(archive,data);
 const monitor=new QuotaMonitor(home,{reader:{enabled:false,stop(){}}});
 t.after(()=>monitor.stop());
 return {home,file,archive,monitor,data};
}

test('compressed rollouts preserve identity, activity and quota without writing a plaintext copy',async t=>{
 const {home,file,archive,monitor,data}=setup(t);
 fs.writeFileSync(file(child)+'.zst',zstdCompressSync(log(child,{source:{subagent:{thread_spawn:{parent_thread_id:id}}}})));
 const entries=discoverSessions(home);
 assert.equal(entries.length,2);
 assert.equal(entries.find(e=>e.id===child).parentId,id);
 assert.deepEqual(visibleSessions(entries).map(e=>e.id),[id]);
 const tail=new SessionTail(archive,blankState(id));
 await tail.poll();
 assert.equal(tail.state.status,'completed');
 assert.equal(tail.state.turnId,'turn');
 const e=entries.find(e=>e.id===id);
 await monitor.read(e,true);
 await monitor.files.get(id).loading;
 assert.equal(monitor.sessionBoundary(id).offset,tail.offset);
 assert.equal(monitor.sessionStatus(id),'completed');
 assert.equal(monitor.ledger.tasks.get(id+':turn').model,'sample-model');
 assert.equal(fs.existsSync(file(id)),false);
 assert.deepEqual(fs.readFileSync(archive),data);
 fs.writeFileSync(file(id),log()+line('event_msg',{type:'task_started',turn_id:'resumed'},5));
 const fresh=discoverSessions(home).filter(e=>e.id===id);
 assert.equal(fresh.length,1);
 assert.equal(fresh[0].file,file(id));
 await monitor.read(fresh[0],true);
 assert.equal(monitor.ledger.tasks.size,2);
 assert.equal(monitor.sessionStatus(id),'running');
});

test('discovery reads a prefix of a multi-block rollout without finishing its frame',t=>{
 const {home,archive}=setup(t);
 const bytes=zstdCompressSync(log()+line('response_item',{output:randomBytes(300000).toString('base64')}));
 assert.ok(bytes.length>128*1024);
 fs.writeFileSync(archive,bytes);
 const entries=discoverSessions(home);
 assert.equal(entries.length,1);
 assert.equal(entries[0].originalId,id);
});

test('old archived reviews cannot raise a recent coverage warning, actual limits still do',async t=>{
 const {monitor}=setup(t);
 monitor.read=async()=>{};
 const recent=Array.from({length:500},(_,i)=>({id:String(i),mtime:at,isGuardianReview:true}));
 await monitor.poll([...recent.slice(0,-1),{...recent.at(-1),mtime:at-17*86400000}]);
 assert.equal(monitor.snapshot(id).limited,false);
 await monitor.poll(recent);
 assert.equal(monitor.snapshot(id).limited,true);
 const mixed=recent.map((e,i)=>({...e,isGuardianReview:false,isWorkAgent:i>249}));
 await monitor.poll(mixed);
 assert.equal(monitor.snapshot(id).limited,false);
 await monitor.poll(mixed.map(e=>({...e,isWorkAgent:true})));
 assert.equal(monitor.snapshot(id).limited,true);
});

test('truncated or trailing data cannot publish a partial archive or prove quota coverage',async t=>{
 const {archive,monitor,data}=setup(t);
 for(const bytes of [data.subarray(0,-1),Buffer.concat([data,data])]){
  fs.writeFileSync(archive,bytes);
  await assert.rejects(readCompressed(archive,()=>{}));
 }
 const tail=new SessionTail(archive,blankState(id));
 await tail.poll();
 assert.ok(tail.state.readError);
 assert.equal(tail.state.turnId,null);
 await monitor.read({id,file:archive,mtime:at},true);
 await monitor.files.get(id).loading;
 assert.equal(monitor.ledger.tasks.size,0);
 assert.equal(monitor.windowReady(id),false);
 assert.equal(monitor.sessionBoundary(id),undefined);
});
