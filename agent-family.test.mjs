import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import './activity-tree.js';
import {SessionTail,blankState} from './monitor-core.mjs';

test('parent timeline records delivered messages at receipt, retaining only sender and type',()=>{
 const reader=new SessionTail('',blankState('parent'));
 const record=(type,payload,ms)=>({type,payload,timestamp:new Date(1700000000000+ms).toISOString()});
 const start=turn=>record('event_msg',{type:'task_started',turn_id:turn},turn==='one'?0:20);
 const receipt=(id,type,ms)=>record('response_item',{type:'agent_message',id,author:'/root/timestamp',recipient:'/root',
  internal_chat_message_metadata_passthrough:{turn_id:'one'},content:[{text:'Message Type: '+type+'\nPayload: private-body'}]},ms);
 reader.accept(start('one'));reader.accept(receipt('m1','MESSAGE',10));reader.accept(receipt('m2','MESSAGE',10));
 reader.accept(start('two'));const final=receipt('m3','FINAL_ANSWER',21);
 reader.accept(final);reader.accept(final);
 const outgoing=receipt('m4','MESSAGE',22);outgoing.payload.recipient='/root/other';reader.accept(outgoing);
 const first=reader.turns.get('one'),rows=first.events.filter(e=>e.key.startsWith('agent-receipt:'));
 assert.deepEqual(rows.map(e=>e.label),['收到子智能体 timestamp 的消息','收到子智能体 timestamp 的消息','收到子智能体 timestamp 的最终回复']);
 assert.equal(rows[2].at,1700000000021);assert.equal(first.firstReplyAt,null);
 assert.ok(!JSON.stringify(first).includes('private-body'));
 assert.ok(!reader.state.events.some(e=>e.key.startsWith('agent-receipt:')));
 assert.equal(globalThis.CodexMonitorActivity.buildTree(first).nodes.get(rows[2].key).parent.event.groupRoot,true);
});

test('parallel roots, repeated agent names, nesting, missing parents and a later user turn',async()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-family-test-'));
 const folder=path.join(home,'sessions');fs.mkdirSync(folder);
 const ids=Array.from({length:8},(_,index)=>'11111111-1111-4111-8111-'+String(index).padStart(12,'0'));
 const [a,b,x,y,z,orphan,guardian,missing]=ids;
 const base=Date.parse('2026-12-02T10:36:06.000Z');
 const row=(type,payload,ms)=>JSON.stringify({type,payload,timestamp:new Date(base+ms).toISOString()})+'\n';
 const event=(type,turn_id,ms,extra={})=>row('event_msg',{type,turn_id,...extra},ms);
 const link=(turn,id,at)=>{
  const callId='dispatch-'+id;
  return row('response_item',{type:'function_call',name:'spawn_agent',call_id:callId},at-1)
   +event('item_completed',turn,at,{item:{type:'SubAgentActivity',kind:'started',id:callId,agent_thread_id:id}})
   +row('response_item',{type:'function_call_output',call_id:callId},at+1);
 };
 const context=(turn_id,model,effort,ms)=>row('turn_context',{turn_id,model,effort},ms);
 const meta=(id,parent,at)=>row('session_meta',{id,source:parent?{subagent:{thread_spawn:{parent_thread_id:parent,agent_path:'/root/timestamp'}}}:'cli'},at);
 const save=(id,data)=>fs.writeFileSync(path.join(folder,'rollout-test-'+id+'.jsonl'),data);
 save(a,meta(a,null,-1000)+event('task_started','a1',0)+context('a1','parent-model','high',1)+link('a1',x,303)+link('a1',y,304)+event('task_complete','a1',110000)+event('task_started','a2',120000));
 save(b,meta(b,null,-1000)+event('task_started','b1',1)+link('b1',y,303));
 save(x,meta(x,a,159)+event('task_started','x1',373)+context('x1','child-model','xhigh',375)+link('x1',z,500)+event('task_complete','x1',101805));
 save(y,meta(y,b,159)+event('task_started','y1',373));
 save(z,meta(z,x,450)+event('task_started','z1',510));
 save(orphan,meta(orphan,missing,0)+event('task_started','o1',130000));
 save(guardian,row('session_meta',{id:guardian,source:{subagent:{other:'guardian'}}},0)+event('task_started','g1',140000));
 const proc=spawn(process.execPath,['server.mjs','--port','0'],{cwd:import.meta.dirname,
  env:{...process.env,CODEX_MONITOR_HOME:home,CODEX_MONITOR_NETWORK_DISABLED:'1',CODEX_MONITOR_QUOTA_DISABLED:'1'},stdio:['ignore','pipe','pipe'],windowsHide:true});
 const exited=once(proc,'exit');
 try{
  const [chunk]=await Promise.race([once(proc.stdout,'data'),exited.then(()=>{throw Error('startup failed');})]);
  const origin=new URL(JSON.parse(chunk.toString()).url).origin;
  const get=async id=>(await fetch(origin+'/api/state?historySince=1&session='+id)).json();
  let data;for(let i=0;i<40;i++){data=await get(a);if(data.latestSessionId===a)break;await new Promise(resolve=>setTimeout(resolve,100));}
  assert.equal(data.latestSessionId,a);assert.deepEqual(data.state.children,[]);
  const first=data.turns.find(turn=>turn.turnId==='a1');
  assert.deepEqual(first.children.map(child=>child.id),[x]);
  const child=first.children[0];assert.equal(child.endedAt-child.startedAt,101432);
  assert.deepEqual(child.children.map(agent=>agent.id),[z]);
  const tree=globalThis.CodexMonitorActivity.buildTimeline([first]);
  assert.equal(tree.roots.length,1);
  const dispatch=tree.roots[0].children.find(node=>node.event.callId==='dispatch-'+x);
  assert.equal(dispatch.model,'parent-model');
  const childRow=dispatch.children.find(node=>node.event.groupRoot);
  assert.equal(childRow.event.toolLabel,'子任务 timestamp');
  assert.equal(childRow.model,'child-model');assert.equal(childRow.effort,'xhigh');
  const nested=childRow.children.find(node=>node.event.callId==='dispatch-'+z).children[0];
  assert.equal(nested.model,'');assert.equal(nested.isWorkAgent,true);
  assert.equal(tree.roots[0].children.find(node=>node.event.callId==='dispatch-'+y).children.length,0);
  assert.equal((await get(b)).state.children[0].id,y);
  assert.equal((await get(orphan)).state.id,orphan);
  assert.equal((await get(x)).state.taskTitle,'子任务 timestamp');
  assert.ok(!data.sessions.some(entry=>entry.id===guardian));
 }finally{proc.kill();await exited;fs.rmSync(home,{recursive:true,force:true});}
});
