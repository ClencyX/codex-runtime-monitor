import test from 'node:test';
import assert from 'node:assert/strict';
import {weeklyAccounting,weeklyEstimates} from './quota-estimate.mjs';

const step=(i,used=i,edge=i?'same':'break')=>({at:i*1000,used,edge,available:true});
const counts=(input,cached=0,output=0)=>({input,cached,output});
function turn(id,start,end,input,model='a',source='root',more={}) {
 const sample={at:end,origin:'native',counts:typeof input==='number'?counts(input):input};
 return {source,turn:id,key:source+':'+id,start,end,status:'completed',model,
  tokenHistory:input==null?undefined:new Map([[end,sample]]),tokenSample:input==null?undefined:sample,...more};
}
const row=(i,input,model,source,more)=>turn(String(i),i*1000-700,i*1000-100,input,model,source,more);
const account=(points,tasks,parents=new Map())=>weeklyAccounting(points,new Map(tasks.map(t=>[t.key,t])),parents);
const points=n=>Array.from({length:n+1},(_,i)=>step(i));

test('the calibration uses native deltas, cache and output weights, and the same model factors as shares',()=>{
 const a=turn('a',1100,2900,counts(290,200,20),'gpt-6.2-astra');
 a.tokenHistory.set(1200,{at:1200,origin:'legacy',counts:counts(90000)});
 a.tokenHistory.set(1800,{at:1800,origin:'native',counts:counts(145,100,10)});
 const b=row(3,100,'gpt-6.2-sol','other');
 const p=points(3),tasks=[a,b],{shares,calibration:{profiles}}=account(p,tasks);
 assert.deepEqual(shares,weeklyEstimates(p,tasks));
 assert.equal(shares.get(a.key).percent,1.8);
 assert.equal(shares.get(b.key).percent,0.2);
 assert.equal(profiles.get(a.model).median,400);
 assert.equal(profiles.get(a.model+'+'+b.model).median,500);
 assert.equal(profiles.has(b.model),false);
});

test('only prior steps inform a turn, excluding the first observation, simultaneous endpoints, and future outliers',()=>{
 const tasks=[99999,90,95,100,105,5000].map((v,i)=>row(i+1,v));
 const target=row(7,30),same=turn('same',6000,6300,30);
 const {profiles,byTurn}=account(points(6),[...tasks,target,same]).calibration;
 assert.deepEqual(profiles.get('a'),{models:['a'],count:5,median:100,q1:95,q3:105,mad:5,sparse:0});
 assert.equal(byTurn.has(same.key),false);
 assert.deepEqual(byTurn.get(target.key),{percent:0.3,lower:30/105,upper:30/95,samples:5,models:['a'],weak:false});
 const future=account(points(11),[...tasks,target,same,...[8,9,10,11].map(i=>row(i,10000))]).calibration;
 assert.deepEqual(future.byTurn.get(target.key),byTurn.get(target.key));
});

test('nested workers contribute once to the root, matching only the mixed profile and earliest start',()=>{
 const parents=new Map([['worker',{parent:'root',forked:true}],['nested',{parent:'worker'}]]);
 const tasks=[];
 for (let i=1;i<=7;i++) {
  const rootTurn=String(i);
  tasks.push(row(i,40),row(i,35,'b','worker',{rootTurn}),row(i,25,'b','nested',{rootTurn}));
 }
 tasks.push(row(7,999,'c','guardian',{internal:true}),
  row(7,999,'c','workerCopy',{replayed:true,tokenSample:{origin:'legacy',counts:counts(999)}}),
  row(7,null,'b','cancelled',{rootTurn:'7',status:'terminated',interrupted:true}),
  row(8,100));
 parents.set('workerCopy',{parent:'root',forked:true});
 parents.set('cancelled',{parent:'root'});
 const {profiles,byTurn}=account(points(7),tasks,parents).calibration;
 assert.deepEqual([...profiles.keys()],['a+b']);
 assert.equal(profiles.get('a+b').median,100);
 assert.deepEqual([...byTurn.keys()],['root:7']);
 assert.equal(byTurn.get('root:7').percent,1);
 assert.equal(byTurn.get('root:7').weak,true);
 tasks.find(t=>t.key==='nested:7').start=5900;
 assert.equal(account(points(7),tasks,parents).calibration.byTurn.size,0);
});

test('incomplete or invalid counters, unknown models, jumps, corrections and resets do not train a scale',()=>{
 const p=[step(0),step(1),step(2,4),step(3,2,'correction'),step(4,3),step(5,4),
  step(6,0,'renewed'),step(7,1),step(8,2),step(9,3),step(10,4),step(11,5),step(12,6)];
 const invalid=row(9,10);
 invalid.tokenHistory.set(8300,{at:8300,origin:'native',counts:counts(100)});
 const tasks=[row(1,300),row(2,400),row(4,500),row(5,100),row(7,900),row(8,40),row(8,null,'b','other'),
  invalid,row(10,90,null),row(11,200),row(12,130,'a','root',{status:'unknown'})];
 const {profiles,byTurn}=account(p,tasks).calibration;
 assert.equal(profiles.size,1);
 assert.equal(profiles.get('a').count,2);
 assert.equal(profiles.get('a').median,150);
 assert.equal(byTurn.size,0);
});

test('a reset needs fresh corroboration before reusing a consistent previous scale',()=>{
 const p=[...points(6),step(7,0,'renewed'),step(8,1),step(9,2),step(10,3)];
 const tasks=Array.from({length:11},(_,i)=>row(i+1,100));
 const {byTurn}=account(p,tasks).calibration;
 assert.equal(byTurn.has('root:10'),false);
 assert.equal(byTurn.get('root:11').percent,1);
 assert.equal(byTurn.get('root:11').weak,true);
 for (const edge of ['correction','break']) {
  const split=p.map((point,i)=>i===7?step(7,6,edge):i>7?step(i,i-1):point);
  assert.equal(account(split,tasks).calibration.byTurn.has('root:11'),false);
 }
 tasks[9]=row(10,200);
 assert.equal(account(p,tasks).calibration.byTurn.has('root:11'),false);
});

test('reject diffuse training and downgrade sparse data',()=>{
 const tasks=[100,20,40,100,140,170,100].map((v,i)=>row(i+1,v));
 assert.equal(account(points(6),tasks).calibration.byTurn.size,0);
 const sparse=points(6).map(p=>({...p,at:p.at*200}));
 const rows=tasks.map((_,i)=>row((i+1)*200,100));
 const {profiles,byTurn}=account(sparse,rows).calibration;
 assert.equal(profiles.get('a').sparse,5);
 assert.equal(byTurn.get('root:1400').weak,true);
});

test('a future rollback cannot contaminate the historical scale or valid older windows',()=>{
 const tasks=[1,2,3,4,5].map(i=>row(i,100));
 const long=turn('long',5100,8900,70,'a','other');
 long.tokenHistory.set(5900,{at:5900,origin:'native',counts:counts(100)});
 long.tokenHistory.set(7900,{at:7900,origin:'native',counts:counts(10)});
 const {profiles,byTurn}=account(points(9),[...tasks,long,row(7,30)]).calibration;
 assert.equal(byTurn.get('root:7').percent,0.3);
 assert.equal(profiles.get('a').count,6);
 assert.equal(byTurn.has(long.key),false);
});
