import test from 'node:test';
import assert from 'node:assert/strict';
import {blankState,SessionTail,reduceLog} from './monitor-core.mjs';
import './activity-tree.js';
import './i18n.js';

const {buildTree,buildTimeline,visibleRows,modelLabel,modelDisplay,WindowHistory}=globalThis.CodexMonitorActivity;
const astra='gpt-6.3-astra',base=1700000000000;
function fixture(id='main'){
 const reader=new SessionTail('',blankState(id));let at=base;
 const send=(type,payload,metadata)=>reader.accept({timestamp:new Date(++at).toISOString(),type,payload,metadata});
 const event=(type,data={})=>send('event_msg',{type,...data});
 const settings=(reasoning_effort,thread_id=id)=>event('thread_settings_applied',{thread_id,thread_settings:{model:astra,reasoning_effort}});
 const start=turn_id=>event('task_started',{turn_id});
 const context=(effort,turn_id=reader.state.turnId,model=astra)=>send('turn_context',{turn_id,model,effort});
 const configure=effort=>send('response_item',{type:'configuration_update',reasoning:{effort}});
 const operation=(call_id,extra={})=>send('response_item',{type:'function_call',name:'exec_command',call_id,...extra});
 return {reader,s:reader.state,send,event,settings,start,context,configure,operation};
}
for(const [before,after] of [['high','persistent'],['max','persistent'],['persistent','high'],['persistent','max']]){
 test(before+' to '+after+' uses fresh settings and never relabels the previous turn',()=>{
  const {reader,s,start,context,configure,settings,event,operation}=fixture();
  start('one');context(before);operation('a');event('task_complete',{turn_id:'one'});
  settings(after);
  assert.equal(s.reasoningMode,before==='persistent'?'persistent':'fixed');
  start('two');
  const expected=after==='persistent'?null:after;
  assert.equal(s.reasoningMode,expected?'fixed':'persistent');
  assert.equal(s.reasoningEffort,expected);
  context(after);configure(expected||'disabled');operation('b');
  assert.equal(s.reasoningEffort,expected);
  assert.equal(s.effort,expected||'');
  assert.equal(reader.turns.get('one').reasoningEffort,before==='persistent'?null:before);
  const tree=buildTimeline(reader.getTurns(0),'desc','two');
  assert.equal(tree.roots.length,2);
  assert.equal(modelLabel(tree.roots[0]),modelLabel(s));
  assert.equal(modelLabel(s),expected?astra+' · '+expected:'GPT-6.3 Astra · Persistent（∞）');
  assert.equal(tree.roots[1].historicalTurn,true);
 });
}
test('fresh Air turn, compaction and request aliases keep the selected mode separate from effort',()=>{
 const {s,start,send,context,configure,settings}=fixture();
 start('first');
 send('world_state',{state:{persistent_mode:{instructions:'PRIVATE'},persistent_turn_budget:{deadline:'2026-12-19T06:19:12Z'}}});
 assert.equal(s.reasoningMode,'persistent');
 context('persistent');configure('disabled');context('persistent');settings('persistent');
 assert.equal(s.reasoningEffort,null);assert.equal(s.model,astra);
 assert.ok(!JSON.stringify(s).includes('PRIVATE'));
 start('ultra');context('ultra');configure('xhigh');
 assert.equal(modelLabel(s),astra+' · ultra');
});
test('missing effort stays unknown across turns, disabled is not a mode, empty world state is not activation',()=>{
 const {s,start,context,configure,send,settings,operation}=fixture();
 start('old');context('max');start('new');
 assert.equal(s.effort,'');assert.equal(s.reasoningMode,null);
 send('world_state',{full:true,state:{persistent_mode:{}}});
 send('world_state',{state:{persistent_mode:{instructions:null},persistent_turn_budget:{deadline:null}}});
 context(undefined);configure('disabled');settings('persistent','foreign');
 operation('a',{arguments:'{"reasoning_effort":"max"}'});
 assert.equal(s.reasoningMode,null);assert.equal(s.reasoningEffort,null);
 assert.equal(s.events.at(-1).reasoningEffort??null,null);
 assert.doesNotMatch(modelLabel(s),/persistent|disabled|max/i);
 start('third');context('persistent');start('fourth');context(undefined);
 assert.equal(s.reasoningMode,null);assert.equal(s.reasoningEffort,null);
});
test('late or foreign contexts cannot change the current profile and legacy nested settings still work',()=>{
 const {s,reader,send,start,context,event}=fixture();
 start('a');context('persistent');start('b');
 send('turn_context',{turn_id:'b',model:astra,collaboration_mode:{settings:{reasoning_effort:'high'}}});
 context('max','a','different-model');context('persistent','absent','wrong-model');
 event('thread_settings_applied',{thread_id:'elsewhere',thread_settings:{reasoning_effort:'persistent'}});
 assert.equal(s.model,astra);assert.equal(s.reasoningEffort,'high');
 assert.equal(reader.turns.get('a').reasoningMode,'persistent');
 start('c');send('turn_context',{model:astra,collaboration_mode:{settings:{reasoning_effort:'persistent'}}});
 assert.equal(s.reasoningMode,'persistent');
});
test('only same-step metadata can supply an effort, including duplicate notices and tool completions',()=>{
 const {s,reader,start,context,configure,operation,send,event}=fixture();
 start('p');context('persistent');configure('disabled');
 operation('one',{reasoning_effort:'high'});operation('no-proof');
 send('response_item',{type:'reasoning',id:'r',reasoning:{effort:'xhigh'}});
 event('item_completed',{item:{type:'Reasoning',id:'r'}});
 configure('max');operation('still-no-proof');
 event('item_completed',{item:{type:'CommandExecution',id:'native',reasoning_effort:'max'}});
 event('item_completed',{item:{type:'SubAgentActivity',kind:'started',id:'spawn',agent_thread_id:'worker',reasoning_effort:'medium'},turn_id:'p'});
 send('response_item',{type:'function_call_output',call_id:'one'});
 reduceLog(s,{ts:base/1000+1,feedback_log_body:'Output item item_type="reasoning" item_id="r"'});
 context('persistent');operation('last',{reasoning_effort:'disabled'});
 const tree=buildTree(s),root=tree.roots[0];
 assert.equal(visibleRows(tree,new Map([[root.event.key,false]])).length,1);
 assert.equal(modelLabel(root),'GPT-6.3 Astra · Persistent（∞）');
 for(const [key,level,label] of [['call:one','high','High'],['call:no-proof',null,'∞'],['model:r','xhigh','XHigh'],
  ['call:still-no-proof',null,'∞'],['item:native','max','Max'],['call:last',null,'∞']]){
  const node=tree.nodes.get(key);
  assert.equal(node.reasoningEffort,level,key);
  assert.equal(modelLabel(node),'GPT-6.3 Astra · '+label);
 }
 assert.equal(tree.nodes.get('call:one').event.status,'returned');
 assert.equal(tree.nodes.get('model:r').event.sources.length,3);
 assert.equal(reader.state.reasoningEffort,null);
});
test('only Persistent steps without a recorded level show the infinity hint in both languages',()=>{
 const {s,start,context,operation}=fixture();
 start('p');context('persistent');operation('unknown');operation('fixed',{reasoning_effort:'high'});
 const tree=buildTree(s),step=tree.nodes.get('call:unknown'),known=tree.nodes.get('call:fixed');
 const i18n=globalThis.CodexMonitorI18n,previous=i18n.language;
 try{
  for(const language of ['zh-CN','en']){
   i18n.setLanguage(language,false);
   const en=language==='en',unknown=astra+' · '+(en?'Unknown':'未记录');
   assert.deepEqual(modelDisplay(step,i18n.translate),{label:'GPT-6.3 Astra · ∞',title:en?
    'This step belongs to a Persistent task. The log does not specify its reasoning level.':
    '该步骤属于 Persistent 持续推理任务，日志未提供具体推理等级。'});
   for(const node of [s,tree.roots[0],known])assert.equal(modelDisplay(node,i18n.translate).title,modelLabel(node));
   assert.deepEqual(modelDisplay({model:astra,event:{},reasoningMode:null},i18n.translate),{label:unknown,title:unknown});
  }
 }finally{i18n.setLanguage(previous,false);}
 assert.equal(step.reasoningEffort,null);
});
test('old window history uses the legacy turn label only on the root, including after folding and reload',()=>{
 let saved='';const store={getItem:()=>saved,setItem:(_,value)=>{saved=value}};
 const old={id:'s',turnId:'p',model:astra,effort:'persistent',events:[{key:'start',kind:'start',at:base},{key:'e',at:base+1}]};
 new WindowHistory(store,base).remember(old);
 const turns=new WindowHistory(store).remember({id:'s',turnId:'now',startedAt:base+10,effort:'max',model:astra,events:[]});
 const tree=buildTimeline(turns,'desc','now');
 assert.equal(modelLabel(tree.roots[0]),'GPT-6.3 Astra · Persistent（∞）');
 assert.equal(modelLabel(tree.roots[0].children[0]),'GPT-6.3 Astra · ∞');
});

function trace(turn,request,type,id,thread='main'){
 return {id:1,ts:base/1000+2,target:'codex_core::stream_events_utils',
  feedback_log_body:'turn{otel.name="session_task.turn" thread.id='+thread+' turn.id=p model='+astra+
   ' codex.turn.reasoning_effort='+turn+'}:receiving_stream:handle_responses{codex.request.reasoning_effort='+request+
   ' codex.response.receive_wait_ms=20}: Output item item_type="'+type+'" item_id="'+id+'"'};
}
test('matching stream spans restore a truncated turn but require an exact item and fixed request effort for steps',()=>{
 const {s,start,send,reader}=fixture();start('p');
 s.events=[]; // a tail with the task boundary restored but no opening context
 reduceLog(s,trace('persistent','max','reasoning','foreign','other'));
 assert.equal(s.reasoningMode,null);
 reduceLog(s,{...trace('persistent','max','reasoning','fake'),target:'unrelated'});
 assert.equal(s.reasoningMode,null);
 reduceLog(s,trace('persistent','persistent','reasoning','r'));
 assert.equal(s.reasoningMode,'persistent');assert.equal(s.reasoningEffort,null);
 reduceLog(s,trace('persistent','high','reasoning','r2'));
 send('response_item',{type:'reasoning',id:'r2'});
 send('response_item',{type:'message',id:'m',role:'assistant'});
 reduceLog(s,trace('persistent','max','message','other'));
 reduceLog(s,trace('persistent','disabled','reasoning','r3'));
 const tree=buildTimeline([s],'desc','p');
 assert.equal(modelLabel(tree.roots[0]),'GPT-6.3 Astra · Persistent（∞）');
 const find=id=>[...tree.nodes.values()].find(n=>n.event.itemId===id||n.event.modelItemId===id);
 assert.equal(find('r2').reasoningEffort,'high');assert.equal(find('r').reasoningEffort,null);
 assert.equal(find('r3').reasoningEffort,null);assert.equal(find('m').reasoningEffort,null);
 assert.equal(reader.acceptLog(trace('persistent','xhigh','message','later')),false);
 send('response_item',{type:'message',id:'later',role:'assistant'});reader.flushLogs();
 assert.equal(s.events.find(e=>e.modelItemId==='later').reasoningEffort,'xhigh');
 assert.equal(reader.pendingLogs.size,0);
});

test('a Persistent parent, ordinary child and unknown child each own their profile',()=>{
 const parent=fixture(),worker=fixture('worker'),other=fixture('other');
 parent.start('p');parent.context('persistent');parent.send('response_item',{type:'function_call',name:'spawn_agent',call_id:'spawn'});
 worker.start('w');worker.context('medium','w','gpt-6.2-sol');worker.settings('medium');worker.configure('medium');worker.operation('inside');
 other.settings('persistent','main');other.start('o');other.configure('disabled');other.operation('x');
 const tree=buildTree({...parent.s,children:[worker.s,other.s].map(child=>({...child,isWorkAgent:true,spawnCallId:'spawn'}))});
 const roots=tree.nodes.get('call:spawn').children;
 assert.equal(modelLabel(tree.roots[0]),'GPT-6.3 Astra · Persistent（∞）');
 assert.equal(modelLabel(tree.nodes.get('call:spawn')),'GPT-6.3 Astra · ∞');
 const child=roots.find(n=>n.model==='gpt-6.2-sol');
 assert.equal(modelLabel(child),'gpt-6.2-sol · medium');assert.equal(modelLabel(child.children[0]),'gpt-6.2-sol · medium');
 assert.equal(modelLabel(roots.find(n=>n!==child)),'模型未知');
});

test('unscoped settings expire and only a matching pre-start context can be reused',()=>{
 const {s,reader,settings,start,context,event,send,configure}=fixture();
 settings('persistent');
 reader.accept({timestamp:new Date(base+60000).toISOString(),type:'event_msg',payload:{type:'task_started',turn_id:'late'}});
 assert.equal(s.reasoningMode,null);
 event('task_complete',{turn_id:'late'});settings('persistent');send('response_item',{type:'message',role:'user'});
 start('b');assert.equal(s.reasoningMode,null);
 context('persistent','next');assert.equal(s.reasoningMode,null);start('next');
 assert.equal(s.reasoningMode,'persistent');
 start('no-selection');configure('xhigh');assert.equal(s.reasoningMode,null);
 context('high','other');start('last');assert.equal(s.reasoningMode,null);
});
test('an item accepts only its own evidence, not an enclosing mode, tool input or another turn',()=>{
 const {s,start,context,operation,send,event}=fixture();
 start('p');context('persistent');
 operation('a',{collaboration_mode:{settings:{reasoning_effort:'high'}}});
 operation('b',{internal_chat_message_metadata_passthrough:{turn_id:'old'},reasoning_effort:'high'});
 operation('c',{reasoning_effort:'PRIVATE'});
 send('response_item',{type:'reasoning',id:'d',reasoning_effort:'persistent'});
 event('item_completed',{item:{type:'Reasoning',id:'d',reasoning_effort:'medium'}});
 context('max');operation('z');
 const tree=buildTree(s);
 assert.equal(modelLabel(tree.roots[0]),'GPT-6.3 Astra · Persistent（∞）');
 assert.equal(modelLabel(tree.nodes.get('model:d')),'GPT-6.3 Astra · Medium');
 for(const id of ['a','b','c','z'])assert.equal(tree.nodes.get('call:'+id).reasoningEffort,null);
 assert.ok(!JSON.stringify(s).includes('PRIVATE'));
});
test('reloading a shorter view keeps only the effort of the same event in the same turn',()=>{
 const {s,start,context,operation}=fixture();start('p');context('persistent');operation('same',{reasoning_effort:'high'});
 let saved='';const store={getItem:()=>saved,setItem:(_,value)=>{saved=value}};
 new WindowHistory(store,base).remember(s);
 const history=new WindowHistory(store);const refreshed=structuredClone(s);
 delete refreshed.events.at(-1).reasoningEffort;
 assert.equal(history.remember(refreshed)[0].events.at(-1).reasoningEffort,'high');
 start('second');context('persistent');operation('same');
 const turns=history.remember(s);assert.equal(turns[1].events.at(-1).reasoningEffort??null,null);
 assert.equal(modelLabel(buildTree(turns[0]).nodes.get('call:same')),'GPT-6.3 Astra · High');
});
