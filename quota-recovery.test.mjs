import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QuotaLedger,QuotaMonitor} from './quota.mjs';
import {ActualUsage,usagePoints,cacheScopes} from './quota-actual.mjs';
import {earlyWeeklyResets} from './quota-turns.mjs';

const a='11111111-1111-4111-8111-111111111111', b='22222222-2222-4222-8222-222222222222';
const c='33333333-3333-4333-8333-333333333333', other='44444444-4444-4444-8444-444444444444';
const base=Date.UTC(2026,11,15), at=s=>base+1000*s, iso=s=>new Date(at(s)).toISOString(), now=()=>at(4000);
const limits={planType:'example',primary:{windowDurationMins:10080,resetsAt:at(604800)/1000,usedPercent:5},secondary:null};
const event=(type,s,id,fields={})=>({type:'event_msg',timestamp:iso(s),payload:{type,turn_id:id,...fields}});
const tokens=(source,id,s,n,root=id)=>({type:'token_usage_record',timestamp:iso(s),payload:{
 thread_id:source,turn_id:id,root_turn_id:root,turn_token_usage:{input_tokens:n,cached_input_tokens:0,output_tokens:0}
}});
function reading(s,percent,opts={}){
 const {status='available',source=a,account='example',created=1,plan=limits,coverage=0}=opts;
 return usagePoints({data_as_of:s==null?null:iso(s),threads:[{thread_id:source,weekly_limit_percent:percent,
  data_status:status,usage_source:'included_plan'}]},[{thread_id:source,descendant_thread_ids:[],created_at:iso(created)}],
  account,plan,opts.fetchedAt??now(),()=>coverage)[0];
}
const turn=(s,e)=>({source:a,key:a+':'+s,start:at(s),end:e==null?null:at(e),status:e==null?'running':'completed'});
function usage(...points){
 const u=new ActualUsage(true);
 for(const p of points)u.update([p],now());
 return u;
}
function ledger(){
 // These second-scale fixtures isolate the underlying solver, including
 // clipped endpoints. The production delay is exercised in quota-quiet.
 const l=new QuotaLedger({since:at(0),now,actualEnabled:true,quietMs:0});
 for(const [s,value] of [[1,0],[100,1]])l.addPoint('weekly',{at:at(s),origin:'official',available:true,used:value,resetAt:at(604800)});
 return l;
}
function log(l,source,id,s,e,amount,root=id,internal=false){
 l.observe(source,event('task_started',s,id,{root_turn_id:root}),internal);
 if(amount!=null)l.observe(source,tokens(source,id,s+0.5,amount,root),internal);
 l.observe(source,event('task_complete',e,id),internal);
}
test('an interrupted turn with a zero sample keeps the known interval sum across pages',()=>{
 const l=ledger();
 log(l,a,'first',2,3,40);
 l.observe(a,event('task_started',4,'stopped'));
 l.observe(a,tokens(a,'stopped',4.5,0));
 l.observe(a,event('turn_aborted',5,'stopped',{reason:'interrupted'}));
 log(l,a,'last',6,7,60);
 l.actual.update([reading(1,0),reading(8,.1)],now());
 const snap=(offset=0,limit=10)=>l.snapshot(now(),a,{offset,limit});
 const q=snap(),g=q.rounds[0].weeklyComparison;
 assert.equal(q.rounds[1].status,'terminated');
 assert.equal(q.rounds[1].weeklyEstimate.percent,0);
 assert.equal(q.rounds[1].weeklyEstimate.stoppedZero,true);
 assert.deepEqual(g.estimate,{percent:null,pending:false,subtotal:1,known:3,incomplete:0});
 assert.equal(g.count,3);
 assert.equal(g.actual,.1);
 assert.equal(q.official.comparison,null);
 assert.equal(q.turnTotals.known,3);
 assert.equal(q.turnTotals.estimate,1);
 assert.equal(q.turnTotals.settled,3);
 assert.equal(q.turnTotals.actual,.1);
 assert.deepEqual(snap(0,1).rounds[0].weeklyComparison,g);
 assert.deepEqual(snap(2,1).roundPage.continuation,g);
 // A late nonzero sample must restore the complete comparison, including its share.
 l.observe(a,tokens(a,'stopped',4.75,100));
 const updated=snap();
 assert.equal(updated.rounds[1].weeklyEstimate.percent,.5);
 assert.equal(updated.rounds[1].weeklyEstimate.stoppedZero,undefined);
 assert.deepEqual(updated.rounds[0].weeklyComparison.estimate,{percent:1,pending:false});
 assert.deepEqual(updated.official.comparison,{count:1,estimate:1,actual:.1});
});

test('an interrupted turn contributes zero to coverage but never supplies an independent comparison',()=>{
 for(const sample of [null,0]){
  const l=ledger();
  log(l,a,'first',2,3,40);l.observe(a,event('task_started',4,'stopped'));
  if(sample!==null)l.observe(a,tokens(a,'stopped',4.5,sample));
  l.observe(a,event('turn_aborted',5,'stopped',{reason:'interrupted'}));
  log(l,a,'last',6,7,60);l.actual=usage(reading(1,0),reading(8,.1));
  const q=l.snapshot(now(),a);
  assert.equal(q.turnTotals.known,3);
  assert.equal(q.turnTotals.estimate,1);
  assert.equal(q.official.comparison,null);
  const g=q.rounds[0].weeklyComparison;
  assert.deepEqual(g.estimate,{percent:null,pending:false,subtotal:1,known:3,incomplete:0});
  assert.deepEqual(g.settledEstimate,{count:2,percent:1});
  assert.deepEqual(l.snapshot(now(),a,{offset:2,limit:1}).roundPage.continuation,g);
 }
});

test('late completion cannot undo an interruption or hide a later real token sample after replay',()=>{
 const l=ledger(), saved=[];
 l.journal={append(at,r){saved.push(r);}};
 l.observe(a,event('task_started',2,'stopped'));
 l.observe(a,event('turn_aborted',4,'stopped',{reason:'interrupted'}));
 l.observe(a,event('task_complete',6,'stopped'));
 l.observe(a,event('task_completed',7,'stopped'));
 const cold=ledger();
 for(const r of saved)cold.restore(r);
 cold.restore({type:'task',source:a,turn:'stopped',start:at(2),end:at(6),status:'completed'});
 for(const x of [l,cold]){
  const q=x.snapshot(now(),a);
  assert.equal(q.rounds[0].status,'terminated');assert.equal(q.rounds[0].endAt,at(4));
  assert.equal(q.rounds[0].weeklyEstimate?.stoppedZero,true);
  x.observe(a,tokens(a,'stopped',3,100));
  const updated=x.snapshot(now(),a).rounds[0];
  assert.equal(updated.status,'terminated');assert.equal(updated.weeklyEstimate.percent,1);
  assert.ok(!updated.weeklyEstimate.stoppedZero);
 }
});

test('failed completions have the same terminal status in the ledger as explicit failures',()=>{
 for(const fields of [{status:'failed'},{status:'cancelled'},{status:'incomplete'},{error:'runtime'}]){
  const l=ledger();
  l.observe(a,event('task_started',2,'one'));
  l.observe(a,event('task_completed',3,'one',fields));
  const q=l.snapshot(now(),a);
  assert.equal(q.rounds[0].status,'terminated');
  assert.equal(q.turnTotals.known,0);
 }
});

test('a stopped turn with no samples counts toward estimates while a later turn is still pending',()=>{
 const l=ledger();
 for(let i=0;i<5;i++)log(l,a,'done'+i,2+i*3,3+i*3,10);
 l.observe(a,event('task_started',16,'stop'));
 l.observe(a,event('turn_aborted',17,'stop',{reason:'interrupted'}));
 log(l,a,'pending',120,125,10);
 l.actual.update([reading(1,0),reading(30,.55)],now());
 const page=(offset,limit)=>l.snapshot(now(),a,{offset,limit});
 const q=page(0,7),[pending,stopped]=q.rounds;
 assert.equal(pending.weeklyEstimate.pending,true);
 assert.equal(stopped.tokens,null);
 assert.equal(stopped.weeklyEstimate.percent,0);
 assert.equal(stopped.weeklyEstimate.stoppedZero,true);
 assert.deepEqual(q.turnTotals,{count:7,known:6,incomplete:0,estimate:1,settled:6,actual:.55});
 assert.equal(q.official.table.known,6);
 assert.deepEqual(page(0,1).turnTotals,q.turnTotals);
 assert.deepEqual(page(6,1).turnTotals,q.turnTotals);
 assert.equal(l.estimates.has(a+':stop'),false);
});

test('missing evidence, counter resets and worker usage cannot produce a stopped zero',()=>{
 const l=ledger();
 l.register({id:b,parentId:a});
 const stopped=(id,s)=>{
  l.observe(a,event('task_started',s,id));
  l.observe(a,event('turn_aborted',s+2,id,{reason:'interrupted'}));
 };
 log(l,a,'completed',2,3,null);
 l.observe(a,event('task_started',4,'failed'));
 l.observe(a,event('turn_failed',5,'failed'));
 stopped('workerParent',6);
 log(l,b,'worker',6.5,7.5,10,'workerParent');
 stopped('unknown',10);
 l.saveTokens(l.tasks.get(a+':unknown'),null,'legacy',at(11));
 stopped('reset',12);
 l.observe(a,tokens(a,'reset',12.5,10));
 l.observe(a,tokens(a,'reset',13,0));
 stopped('pending',120);
 l.observe(a,tokens(a,'pending',121,50));
 const q=l.snapshot(now(),a);
 const share=id=>q.rounds.find(r=>r.turnId===id).weeklyEstimate;
 assert.ok(q.rounds.every(r=>!r.weeklyEstimate?.stoppedZero));
 assert.equal(share('completed'),null);
 assert.equal(share('failed'),null);
 assert.equal(share('unknown'),null);
 assert.equal(share('workerParent').workers,1);
 assert.equal(share('pending').pending,true);
});

test('posting checks use only settled shares across pages and never change complete comparisons',()=>{
 const l=ledger();
 log(l,a,'one',2,3,30);
 log(l,a,'two',4,5,50);
 log(l,a,'three',6,7,20);
 l.actual.update([reading(1,0),reading(8,.1)],now());
 const page=offset=>l.snapshot(now(),a,{offset,limit:1});
 assert.equal(page(0).official.comparison.estimate,1);
 const one=l.estimates.get(a+':one'),two=l.estimates.get(a+':two');
 one.partial=true;
 two.pending=true;
 const q=page(0),g=q.rounds[0].weeklyComparison;
 assert.deepEqual(g.settledEstimate,{count:1,percent:.2});
 assert.equal(g.estimate.percent,null);
 assert.equal(q.official.comparison,null);
 assert.equal(q.turnTotals.incomplete,2);
 assert.equal(q.turnTotals.estimate,1);
 assert.equal(q.turnTotals.actual,.1);
 assert.deepEqual(page(2).roundPage.continuation,g);
 one.partial=false;
 assert.deepEqual(page(2).roundPage.continuation.settledEstimate,{count:2,percent:.5});
 l.estimates.get(a+':three').pending=true;
 one.pending=true;
 assert.equal(page(0).rounds[0].weeklyComparison.settledEstimate,undefined);
});

test('fork history, including old journal copies, cannot consume or block the account step',()=>{
 const l=ledger();
 log(l,a,'old',2,3,10);log(l,a,'main',5,25,20);
 log(l,b,'old',10,10.001,null); // previously cached before parent links were known
 assert.equal(l.snapshot(now(),a).rounds[0].weeklyEstimate.partial,true);
 l.register({id:b,parentId:a,forked:true,createdAt:at(10)});
 log(l,b,'worker',11,22,30,'main');
 log(l,other,'peer',12,14,40);
 log(l,'guardian','check',13,16,900,'check',true);
 const [main,old]=l.snapshot(now(),a).rounds;
  assert.equal(l.snapshot(now(),a).turnTotals.count,2);
  assert.equal(l.snapshot(now(),a).turnTotals.estimate,0.6);
 assert.equal(main.weeklyEstimate.percent,0.5);
 assert.equal(main.weeklyEstimate.workers,1);
 assert.equal(old.weeklyEstimate.percent,0.1);
 assert.equal(l.snapshot(now(),b).rounds.length,1);
 assert.equal(l.snapshot(now(),other).rounds[0].weeklyEstimate.percent,0.4);
 assert.equal(l.snapshot(now(),'guardian').rounds.length,0);
});
test('a real worker without evidence is not discarded, nor is a worker with its own native count',()=>{
 const l=ledger();l.register({id:b,parentId:a,forked:true,createdAt:at(10)});
 log(l,a,'main',5,36,20);log(l,b,'main',12,13,20);
 assert.equal(l.snapshot(now(),b).rounds[0].tokens.input,20);
 log(l,b,'another',14,15,null,'main');
 assert.equal(l.snapshot(now(),a).rounds[0].weeklyEstimate.partial,true);
});
test('nested workers count once. A late child prevents premature attribution to a complete turn',()=>{
 const l=ledger();l.register({id:b,parentId:a});l.register({id:c,parentId:b});
 log(l,a,'main',5,15,10);log(l,b,'work',10,18,20,'main');
 log(l,c,'nested',12,35,30,'main');log(l,other,'other',10,40,40);
 const q=()=>l.snapshot(now(),a);
 l.actual.update([reading(3,2),reading(20,2.1)],now());
 assert.equal(q().rounds[0].weeklyActual.percent,null);
 assert.equal(q().official.intervals.length,1);
 l.actual.update([reading(38,2.5)],now());
 assert.ok(Math.abs(q().rounds[0].weeklyEstimate.percent-0.6)<1e-8);
 assert.equal(q().rounds[0].weeklyActual.percent,0.5);
 assert.equal(q().official.intervals.length,0);
});
test('unselected log recovers a whole missing turn beyond the tail and reuses the journal index',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'quota-history-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const file=path.join(home,'large.jsonl'),entry={file,id:a,mtime:now(),createdAt:at(1),originalId:a};
 const records=[event('task_started',2,'first'),tokens(a,'first',3,12),event('task_complete',4,'first'),
  {type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(17*1048576)}},
  event('task_started',20,'last'),tokens(a,'last',21,16),event('task_complete',22,'last')];
 fs.writeFileSync(file,records.map(r=>JSON.stringify(r)).join('\n')+'\n');
 const start=()=>new QuotaMonitor(home,{persist:true,now:()=>at(0)});
 start().stop();
 const open=()=>new QuotaMonitor(home,{persist:true,now});
 let m=open();t.after(()=>m.stop());
 await m.poll([entry],b);assert.equal(m.pendingHistory.size,1);
 await m.poll([entry],b);assert.equal(m.pendingHistory.size,0);
 assert.deepEqual(m.snapshot(a).rounds.map(r=>r.tokens.input),[16,12]);
 m.stop();m=open();await m.poll([entry],b);
 assert.equal(m.pendingHistory.size,0);
 assert.equal(m.snapshot(a).rounds.length,2);
 assert.ok(m.ledger.actual.complete.has(a));
});

test('all cutoffs inside turns: consecutive intervals never turn into a fabricated full-turn bill',()=>{
 const tasks=[turn(2,12),turn(13,22),turn(23,32),turn(33,null)];
 const u=usage(reading(5,0.5),reading(15,0.75),reading(25,1),reading(35,1.5));
 const totals=u.comparisons(tasks,new Map());
 assert.equal(totals.size,0);
 assert.deepEqual(u.summary(a,tasks,totals).intervals.map(p=>p.percent),[0.5,0.25,0.25]);
 for(const t of tasks)assert.equal(u.measure(t,tasks).percent,null);
});
test('a later clean boundary replaces all covered slices, including multiple cutoffs inside one turn',()=>{
 const tasks=[turn(2,12),turn(13,22)];
 const u=usage(reading(1,0),reading(3,0.5),reading(5,0.75),reading(20,1));
 assert.equal(u.summary(a,tasks).intervals.length,3);
 u.update([reading(23,1.25)],now());
 const totals=u.comparisons(tasks,new Map());
 assert.equal(totals.get(tasks[1].key).actual,1.25);
 assert.equal(u.summary(a,tasks,totals).intervals.length,0);
});
test('an initial clipped slice stays separate from the next completed group',()=>{
 const tasks=[turn(2,12),turn(13,22)];
 const u=usage(reading(5,0.25),reading(12,0.5),reading(16,0.75),reading(23,1.25));
 const totals=u.comparisons(tasks,new Map());
 assert.equal(totals.get(tasks[1].key).actual,0.75);
 assert.deepEqual(u.summary(a,tasks,totals).intervals.map(p=>p.percent),[0.25]);
});
// Fixture times denote the effective end. The official cutoff is later.
const delay=45*60, width=168*3600;
const partial=(s,n,opts={})=>reading(s+delay,n,{status:'partial',created:-width-100,...opts});
for(const batch of [reading,partial]){
 const kind=batch===reading?'complete':'partial';
 test(kind+' usage keeps an earlier correction across missing batches, pagination and verified cache replay',()=>{
  const l=ledger();
  log(l,a,'one',5,10,20);log(l,a,'two',12,16,30);log(l,a,'three',25,30,50);
  l.actual=usage(batch(20,2.5),batch(35,3.1),batch(40,4.1));
  l.actual.complete.add(a);
  const current=()=>l.snapshot(now(),a,{limit:1});
  const corrected=current().rounds[0].weeklyComparison;
  assert.deepEqual([corrected.direction,corrected.count,corrected.actual],['updated',3,4.1]);
  l.actual.update([batch(45,null,{status:'unavailable'})],now());
  assert.equal(current().turnTotals.settled,0);
  const check=()=>{
   const q=current();
   assert.deepEqual([q.official.percent,q.turnTotals.settled,q.turnTotals.actual],[4.1,3,4.1]);
   assert.equal(q.official.table.actual,4.1);
   assert.deepEqual(q.rounds[0].weeklyComparison,corrected);
   assert.deepEqual(q.official.intervals,[]);
   assert.equal(q.official.comparison,null);
   for(const offset of [1,2]){
    const older=l.snapshot(now(),a,{offset,limit:1});
    assert.deepEqual(older.turnTotals,q.turnTotals);
    assert.deepEqual(older.roundPage.continuation,corrected);
    assert.equal(older.rounds[0].weeklyActual.percent,null);
   }
  };
  l.actual.update([batch(50,4.1)],now());check();
  l.actual.update([batch(55,4.1)],now());check();
  const history=l.actual.history.get(a);
  assert.deepEqual(history.map(p=>p.percent),[2.5,3.1,4.1,null,4.1,4.1]);
  l.actual=new ActualUsage(true);
  l.actual.complete.add(a);
  for(const p of history)l.actual.add(p,now(),false);
  l.actual.failed(new Map([[a,history.at(-1).scope]]),now());check();
  l.actual.failed(new Map([[a,'other']]),now());
  assert.equal(current().turnTotals.settled,0);
 });

 test(kind+' usage waits for the first charge and combines the first turns with or without an opening zero',()=>{
  for(const baseline of [true,false]){
   const l=ledger();
   log(l,a,'one',5,10,50);log(l,a,'two',25,30,50);
   l.actual=usage(...(baseline?[batch(3,0)]:[]),batch(15,0));
   l.actual.complete.add(a);
   const view=()=>l.snapshot(now(),a);
   const flat=view();
   assert.equal(flat.rounds[1].weeklyActual.percent,null);
   if(batch===partial && !baseline){
    assert.equal(flat.rounds[1].weeklyComparison.direction,'initial');
    assert.equal(flat.rounds[1].weeklyComparison.actual,0);
   }else{
    assert.equal(flat.rounds[1].weeklyActual.status,'pending');
    assert.equal(flat.turnTotals.settled,0);
   }
   assert.equal(flat.official.comparison,null);
   l.actual.update([batch(20,0),batch(40,1)],now());
   const q=view(),[second,first]=q.rounds;
   assert.deepEqual(q.rounds.map(t=>t.weeklyEstimate.percent),[.5,.5]);
   assert.equal(first.weeklyComparison.anchorId,second.id);
   const g=second.weeklyComparison;
   assert.deepEqual([g.direction,g.count,g.actual],['updated',2,1]);
   assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,1]);
   assert.deepEqual(q.rounds.map(t=>t.weeklyActual.percent),[null,null]);
   assert.equal(q.official.comparison,null);
   assert.deepEqual(view().rounds,q.rounds);
  }
 });
}

const oldWeek=50000;
const afterCard=60+width;
function batchAt(s,value,fetched,cycle=afterCard,opts={}){
 return reading(s,value,{fetchedAt:at(fetched),plan:{...limits,primary:{...limits.primary,resetsAt:at(cycle)/1000}},...opts});
}
const balance=(s,used,cycle=afterCard)=>({at:at(s),origin:'official',used,available:true,resetAt:at(cycle)});
function cardLedger(){
 const l=new QuotaLedger({since:at(0),now,actualEnabled:true,quietMs:1000});
 log(l,a,'one',5,10,20);log(l,a,'two',12,16,30);log(l,a,'three',25,30,50);
 for(const point of [balance(45,99,oldWeek),balance(60,0),balance(65,0,afterCard+3)])l.addPoint('weekly',point);
 l.actual=usage(batchAt(20,2.5,21,oldWeek),batchAt(35,3.1,36,oldWeek),batchAt(40,4.1,42,oldWeek));
 l.actual.complete.add(a);
 return l;
}
test('an early reset needs nearby independent official observations and tolerates drift only once',()=>{
 const old=balance(45,99,oldWeek),first=balance(60,0),second=balance(120,0,afterCard+60);
 assert.deepEqual(earlyWeeklyResets([old,first,second,balance(170,0,afterCard+109),balance(230,1,afterCard+109)]),
  [{oldCycle:at(oldWeek),through:at(45),from:at(60),cycle:at(afterCard)}]);
 for(const sequence of [[old,first],[old,first,{...second,origin:'log'}],[old,first,{...second,requestedAt:at(59)}],
  [old,first,balance(120,99,oldWeek)],[old,first,balance(400,0)],[old,balance(60,0,oldWeek),second],
  [old,balance(60,1),second],[balance(45,99,60),first,second],[balance(-200,99,oldWeek),first,second],
  [old,{...first,available:false},second],[old,{...first,origin:'log'},second]])
  assert.deepEqual(earlyWeeklyResets(sequence),[]);
});
test('an identical delayed batch after reset preserves merged postings on refresh and verified cold replay',()=>{
 const l=cardLedger(),q=()=>l.snapshot(now(),a), before=q();
 assert.equal(before.turnTotals.actual,4.1);
 const duplicate=batchAt(40,4.1,61);
 assert.equal(duplicate.cycle,null);
 const check=()=>{
  const snapshot=q();
  assert.deepEqual(snapshot.turnTotals,before.turnTotals);
  assert.deepEqual(snapshot.rounds.map(r=>r.weeklyComparison),before.rounds.map(r=>r.weeklyComparison));
  assert.equal(snapshot.official.asOf,at(40));
  assert.equal(snapshot.official.historical,true);
  assert.equal(snapshot.official.comparison,null);
  assert.equal(snapshot.official.revised,false);
 };
 for(const fetched of [61,66,90]){
  l.actual.update([batchAt(40,4.1,fetched)],now());
  check();
  assert.equal(q().official.fetchedAt,at(fetched));
 }
 const disk=structuredClone(l.actual.history.get(a));
 assert.equal(disk.at(-1).cycle,null);
 l.actual=new ActualUsage(true);
 for(const p of disk)l.restore(p);
 assert.equal(q().turnTotals.settled,0);
 l.actual.complete.add(a);
 l.actual.failed(new Map([[a,duplicate.scope]]),now());
 check();
 assert.equal(q().official.stale,true);
 assert.equal(l.actual.history.get(a).at(-1).cycle,null);
 l.actual.failed(new Map([[a,'other']]),now());
 assert.equal(q().turnTotals.settled,0);
});
test('real corrections, scope changes and missing observations cannot masquerade as a repeated batch',()=>{
 for(const p of [batchAt(40,4,61),batchAt(40,4.2,61),batchAt(38,4.1,61),
   batchAt(40,4.1,61,afterCard,{status:'partial'}),{...batchAt(40,4.1,61),grouped:true}]){
  const l=cardLedger();
  l.actual.update([p],now());
  const q=l.snapshot(now(),a);
  assert.equal(q.official.revised,true);
  assert.equal(q.turnTotals.settled,0);
 }
 for(const p of [batchAt(40,4.1,61,afterCard,{account:'other'}),batchAt(40,4.1,61,afterCard,{created:2}),
  batchAt(40,null,61,afterCard,{status:'unavailable'}),{...batchAt(40,4.1,61),provisional:true}]){
  const l=cardLedger();
  l.actual.update([p],now());
  assert.equal(l.actual.active.get(a).priorCycle,undefined);
  assert.equal(l.snapshot(now(),a).turnTotals.settled,0);
 }
});
test('early reset isolates later receipts, including a retained balance, late corrections and pagination',()=>{
 for(const opening of [0,4.1]){
  const l=cardLedger(),add=p=>l.actual.update([p],now()),snap=offset=>l.snapshot(now(),a,{offset,limit:1});
  log(l,a,'new',80,85,100);
  add(batchAt(40,4.1,61));
  assert.equal(snap(0).rounds[0].weeklyActual.status,'pending');
  add(batchAt(44,4.1,66));
  assert.equal(snap(0).turnTotals.actual,4.1);
  add(batchAt(70,opening,71,afterCard+3));
  assert.equal(snap(0).turnTotals.actual,4.1);
  add(batchAt(90,opening+.5,91,afterCard+3));
  assert.ok(Math.abs(snap(0).turnTotals.actual-4.6)<1e-9);
  add(batchAt(100,opening+.7,101,afterCard+3));
  for(const offset of [0,1,3]){
   const q=snap(offset);
   assert.equal(q.turnTotals.settled,4);
   assert.ok(Math.abs(q.turnTotals.actual-4.8)<1e-9);
   assert.equal(q.official.table.count,1);
   assert.ok(Math.abs(q.official.table.actual-.7)<1e-9);
   if(offset===1)assert.equal(q.rounds[0].weeklyComparison.actual,4.1);
   if(offset===3)assert.equal(q.roundPage.continuation.count,3);
  }
  add(batchAt(110,opening+.6,111,afterCard+3));
  assert.equal(snap(0).official.revised,true);
  assert.equal(snap(0).turnTotals.actual,4.1);
 }
});
test('a turn crossing the uncertain reset interval gets neither a charge nor an artificial zero',()=>{
 const l=cardLedger();
 log(l,a,'crossing',47,64,50);
 log(l,a,'later',75,80,50);
 for(const p of [batchAt(70,2,71),batchAt(90,2.5,91)])l.actual.update([p],now());
 const q=l.snapshot(now(),a);
 assert.equal(q.rounds[1].weeklyActual.reason,'cycle');
 assert.equal(q.rounds[1].weeklyComparison,undefined);
 assert.equal(q.rounds[0].weeklyComparison.actual,.5);
 assert.equal(q.turnTotals.settled,4);
 assert.ok(Math.abs(q.turnTotals.actual-4.6)<1e-9);
});

test('an old one-second correction needs the verified login even when replaying a closed period',()=>{
 const l=cardLedger();
 const original=l.actual.history.get(a);
 const fixed=batchAt(43,4.1,44,oldWeek,{created:2});
 const echo=batchAt(43,4.1,61,afterCard,{created:2});
 const fresh=batchAt(70,0,71,afterCard,{created:2});
 const q=()=>l.snapshot(now(),a);
 l.actual=usage(...structuredClone([...original,fixed]));
 l.actual.complete.add(a);
 l.actual.update([echo],now());
 assert.equal(q().turnTotals.actual,4.1);
 l.actual.update([fresh],now());
 assert.equal(q().turnTotals.actual,4.1);
 const copy=structuredClone(l.actual.history.get(a));
 l.actual=new ActualUsage(true);
 for(const p of copy)l.restore(p);
 l.actual.complete.add(a);
 l.actual.failed(cacheScopes([{thread_id:a,created_at:iso(2)}],'example','example'),now());
 assert.equal(q().turnTotals.actual,4.1);
 l.actual.failed(cacheScopes([{thread_id:a,created_at:iso(2)}],'other','example'),now());
 assert.equal(q().turnTotals.actual,null);
 l.actual.update([batchAt(90,0,91,afterCard,{created:2,account:'other'})],now());
 assert.equal(q().turnTotals.actual,null);
});
test('partial history survives a reset without turning an unknown opening into a lifetime baseline',()=>{
 const l=cardLedger();
 const point=(s,value,fetched,cycle)=>batchAt(s+delay,value,fetched,cycle,{created:-width-100,status:'partial'});
 const cycle=afterCard+delay;
 l.samples.weekly=[];
 for(const p of [balance(delay+45,99,oldWeek),balance(delay+60,0,cycle),balance(delay+65,0,cycle)])l.addPoint('weekly',p);
 const legacy={...point(2,0,delay+3,oldWeek),createdAt:undefined};
 l.actual=usage(legacy,point(20,2.5,delay+21,oldWeek),point(35,3.1,delay+36,oldWeek),point(40,4.1,delay+42,oldWeek));
 l.actual.complete.add(a);
 l.since=at(-width-200);
 const q=()=>l.snapshot(now(),a);
 const before=q().turnTotals;
 assert.ok(before.settled>0);
 for(const p of [point(40,4.1,delay+61,cycle),point(70,4.1,delay+71,cycle)]){
  l.actual.update([p],now());
  assert.deepEqual(q().turnTotals,before);
  assert.equal(q().official.comparison,null);
 }
});
test('a cutoff in the reset gap cannot provide a new baseline, even if a cycle is attached',()=>{
 const l=cardLedger();
 log(l,a,'new',61,65,10);
 l.actual.update([batchAt(59,0,61,afterCard-1)],now());
 l.actual.update([batchAt(70,1,71,afterCard-1)],now());
 const q=l.snapshot(now(),a);
 assert.equal(q.turnTotals.actual,4.1);
 assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.rounds[0].weeklyComparison,undefined);
});

test('a new week with a cleared or continuous balance cannot replace or double a previous correction',()=>{
 const batch=(s,value,cycle)=>reading(s,value,{fetchedAt:at(s),
  plan:{...limits,primary:{...limits.primary,resetsAt:at(cycle)/1000}}});
 for(const opening of [0,4.1]){
  const l=ledger();
  log(l,a,'one',5,10,20);log(l,a,'two',12,16,30);log(l,a,'three',25,30,50);
  log(l,a,'new',80,85,100);
  l.actual=usage(batch(20,2.5,60),batch(35,3.1,60),batch(40,4.1,60),
   batch(70,opening,60+width),batch(90,opening+.5,60+width),batch(100,opening+.7,60+width));
  l.actual.complete.add(a);
  for(const offset of [0,1,3]){
   const q=l.snapshot(now(),a,{offset,limit:1});
   assert.equal(q.turnTotals.settled,4);
   assert.ok(Math.abs(q.turnTotals.actual-4.8)<1e-9);
   if(!opening && !offset)assert.equal(q.rounds[0].weeklyComparison.actual,.7);
   assert.equal(q.official.comparison,null);
  }
 }
});

for(const batch of [reading,partial]){
 const kind=batch===reading?'lifetime':'partial';
 test(kind+' totals after a gap recheck the same whole group without a cross-gap difference',()=>{
  for(const value of batch===reading?[5.1]:[3.1,5.1]){
   const l=ledger();
   log(l,a,'one',5,10,20);log(l,a,'two',12,16,30);log(l,a,'three',25,30,50);
   l.actual=usage(batch(20,2.5),batch(35,3.1),batch(40,4.1),batch(45,null,{status:'unavailable'}),
     batch(50,value),batch(55,value));
   l.actual.complete.add(a);
   const q=l.snapshot(now(),a);
   assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[3,value]);
   const owner=q.rounds[0].weeklyComparison;
   assert.deepEqual([owner.count,owner.lastAt,owner.actual],[3,batch(55,value).asOf,value]);
   assert.equal(q.official.comparison,null);
   assert.deepEqual(l.snapshot(now(),a,{offset:2,limit:1}).roundPage.continuation,owner);
   assert.deepEqual(l.actual.history.get(a).map(p=>p.percent),[2.5,3.1,4.1,null,value,value]);
  }
 });

 test(kind+' a resumed zero keeps the first turn among the possible recipients of a late posting',()=>{
  const l=ledger();
  log(l,a,'one',5,10,50);log(l,a,'two',25,30,50);
  l.actual=usage(batch(3,0),batch(15,0),batch(16,null,{status:'unavailable'}),batch(20,0),batch(40,1));
  l.actual.complete.add(a);
  const q=l.snapshot(now(),a);
  assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,1]);
  assert.equal(q.rounds[0].weeklyComparison.count,2);
  assert.equal(q.official.comparison,null);
  assert.ok(q.rounds.every(r=>r.weeklyActual.percent===null));
 });
}

test('a gap before the first observed zero still leaves earlier work in contention',()=>{
 for(const batch of [reading,partial])for(const complete of [true,false])for(const gap of [true,false]){
  const l=ledger();log(l,a,'one',5,10,50);log(l,a,'two',25,30,50);
  const start=gap?[batch(3,0),batch(12,null,{status:'unavailable'})]:[];
  l.actual=usage(...start,batch(15,0),batch(20,0),batch(40,1));
  if(complete)l.actual.complete.add(a);
  const q=l.snapshot(now(),a);
  assert.equal(q.turnTotals.settled,2);
  assert.equal(q.turnTotals.actual,1);
  assert.equal(q.rounds[0].weeklyComparison.count,2);
  assert.equal(q.official.comparison,null);
  assert.equal(l.actual.history.get(a).length,start.length+3);
 }
});

// Keep these two-turn cases small enough to exercise replay and paging on
// every run. Check both the individual rows and the independently summed
// header so a stale continuation cannot pass just by matching its owner.
test('groups, estimates and continuation pages agree across gaps, first charges and exits',()=>{
 const close=(x,y)=>Math.abs(x-y)<1e-8;
 function inspect(batch,points,complete=false){
  const l=ledger();
  for(const [id,start,end] of points)log(l,a,id,start,end,id==='one'?25:75);
  l.actual=usage(...batch);
  if(complete)l.actual.complete.add(a);
  const q=l.snapshot(now(),a), totals=q.turnTotals;
  const groups=q.rounds.map(r=>r.weeklyComparison).filter(g=>g?.count);
  const known=q.rounds.filter(r=>r.weeklyEstimate?.percent!=null);
  assert.equal(totals.known,known.length);
  assert.ok(close(totals.estimate??0,known.reduce((sum,r)=>sum+r.weeklyEstimate.percent,0)));
  assert.equal(totals.settled,groups.reduce((sum,g)=>sum+g.count,0));
  assert.ok(close(totals.actual??0,groups.reduce((sum,g)=>sum+g.actual,0)));
  for(const g of groups){
   const members=q.rounds.filter(r=>r.weeklyComparison?.anchorId===g.anchorId);
   assert.equal(members.length,g.count);
   assert.equal(members[0].id,g.anchorId);
   assert.ok(g.actual>=0&&Number.isFinite(g.actual));
   if(g.direction==='updated')assert.ok(members.every(r=>r.weeklyActual.percent===null));
  }
  for(const offset of [0,1]){
   const page=l.snapshot(now(),a,{offset,limit:1});
   assert.deepEqual(page.turnTotals,totals);
   assert.deepEqual(page.official,q.official);
   assert.deepEqual(page.rounds[0],q.rounds[offset]);
   assert.deepEqual(page.roundPage.continuation,offset && groups[0]?.count===2?groups[0]:undefined);
  }
  return q;
 }
 for(const batch of [reading,partial])for(const complete of [false,true]){
  const gap=s=>batch(s,null,{status:'unavailable'});
  for(const before of [.4,1.2,4.1,9])for(const after of [.3,2.4,5,10.1]){
   for(let repeats=1;repeats<=4;repeats++)for(let gaps=1;gaps<=3;gaps++){
    const series=[batch(3,0),batch(13,before/2),batch(14,before)];
    for(let i=0;i<gaps;i++)series.push(gap(15+2*i),batch(16+2*i,after));
    for(let i=1;i<repeats;i++)series.push(batch(25+i,after));
    const q=inspect(series,[['one',5,8],['two',10,12]],complete);
    if(repeats>=2 && (batch===partial || after>before))assert.ok(close(q.turnTotals.actual,after));
    if(batch===reading && after<before)assert.equal(q.official.revised,true);
   }
  }
  // Every combination of six missing/zero cutoffs between the two turns.
  for(let mask=0;mask<64;mask++){
   const series=[batch(3,0)];
   for(let i=0;i<6;i++)series.push((mask & (1<<i))?gap(10+2*i):batch(10+2*i,0));
   series.push(batch(22,0),batch(40,1));
   const q=inspect(series,[['one',5,8],['two',25,30]],complete);
   assert.equal(q.rounds[0].weeklyComparison.count,2);
   assert.equal(q.turnTotals.actual,1);
   assert.equal(q.official.comparison,null);
  }
 }
 for(const first of [.1,1.6,3.3])for(const prior of [3.5,4.1,5.1]){
  for(const cut of [3.2,4.1,4.9])for(const last of [2.9,3,4.1,6])for(const gap of [false,true]){
   const series=[partial(20,first),partial(30,prior)];
   if(gap)series.push(partial(33,null,{status:'unavailable'}));
   series.push(partial(40,cut),partial(50,last));
   const q=inspect(series,[['one',35-width,55-width],['two',10,12]]);
   if(gap || cut>prior || last>cut)assert.equal(q.turnTotals.actual,null);
   else{
    assert.equal(q.turnTotals.actual,prior);
    assert.equal(q.official.rolling.historyAt,at(30+delay));
   }
  }
 }
});

test('a single resumed reading is labelled until a repeated total survives multiple gaps',()=>{
 for(const batch of [reading,partial]){
  const l=ledger();
  log(l,a,'one',5,10,20);log(l,a,'two',12,16,30);log(l,a,'three',25,30,50);
  l.actual=usage(batch(20,2.5),batch(35,3.1),batch(40,4.1));
  l.actual.complete.add(a);
  for(const s of [45,55]){
   l.actual.update([batch(s,null,{status:'unavailable'})],now());
   l.actual.update([batch(s+2,5.1)],now());
   for(const offset of [0,2]){
    const q=l.snapshot(now(),a,{limit:1,offset});
    assert.equal(q.official.priorAt,batch(40,4.1).asOf);
    assert.equal(q.official.comparison,null);
    assert.equal(q.turnTotals.actual,4.1);
   }
  }
  l.actual.update([batch(60,5.1)],now());
  const q=l.snapshot(now(),a);
  assert.equal(q.official.priorAt,undefined);
  assert.equal(q.turnTotals.actual,5.1);
  assert.equal(q.rounds[0].weeklyComparison.count,3);
 }
});

test('an interrupted exit or a rise hidden by a later decline cannot confirm a past merge',()=>{
 for(const tail of [[null,5.1],[null,3.5],[5.1,3.5],[3.5,3.7]]){
  const l=ledger();
  log(l,a,'edge',35-width,55-width,30);log(l,a,'inside',10,12,50);
  l.actual=usage(partial(20,2.5),partial(30,4.1),
   ...tail.map((v,i)=>partial(40+5*i,v,v==null?{status:'unavailable'}:{})));
  const q=l.snapshot(now(),a);
  assert.equal(q.official.reference?.actual,tail.at(-1));
  assert.equal(q.turnTotals.settled,0);
  assert.equal(q.official.rolling?.historyAt,undefined);
 }
});

test('an earlier merged correction cannot evade a conflicting rise during an exit',()=>{
 for(const first of [2.5,4.1]){
  const l=ledger();
  log(l,a,'edge',35-width,55-width,30);log(l,a,'inside',10,12,50);
  l.actual=usage(partial(20,first),partial(30,4.1),partial(40,5.1));
  const q=l.snapshot(now(),a);
  assert.equal(q.official.reference?.actual,5.1);
  assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[0,null]);
  assert.equal(q.official.comparison,null);
  assert.equal(q.official.rolling?.historyAt,undefined);
  assert.ok(q.rounds.every(r=>!r.weeklyComparison));
 }
});

test('a merged correction retained through a clean decline names its historical cutoff',()=>{
 const l=ledger();
 log(l,a,'edge',35-width,55-width,30);log(l,a,'inside',10,12,50);
 l.actual=usage(partial(20,2.5),partial(30,4.1),partial(40,3.5));
 const q=l.snapshot(now(),a);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,4.1]);
 assert.equal(q.official.rolling.historyAt,at(30+delay));
 assert.equal(q.rounds[0].weeklyComparison.historical,true);
 assert.equal(q.official.windowSummary.actual,3.5);
});

test('a shifted renewal or an interrupted last reading cannot release the old pending estimate',()=>{
 for(const kind of ['drift','gap']){
  const l=new QuotaLedger({since:at(0),now:()=>at(4250),actualEnabled:true,quietMs:1000});
  const point=(s,used,resetAt=at(3700))=>l.addPoint('weekly',{at:at(s),origin:'official',available:used!==null,used,resetAt});
  point(3240,98);point(3420,99);
  l.observe(a,event('task_started',3300,'one'));l.observe(a,tokens(a,'one',3360,100));
  const drift=kind==='drift';
  if(drift)point(3470,99,at(3800));
  l.observe(a,tokens(a,'one',drift?3750:3480,300));
  l.observe(a,event('task_complete',drift?3760:3490,'one'));
  const old={fetchedAt:at(drift?3790:3600),plan:{...limits,primary:{...limits.primary,resetsAt:at(drift?3800:3700)/1000}}};
  l.actual=usage(reading(3250,0,old),reading(drift?3780:3540,.8,old));
  function check(s){
   const q=l.snapshot(at(s),a);
   assert.equal(q.rounds[0].weeklyEstimate.pending,true,kind);
   assert.equal(q.turnTotals.incomplete,1);
   assert.equal(q.official.comparison,null);
   assert.equal(q.turnTotals.actual,.8);
  }
  check(drift?3790:3600);
  if(!drift)point(3680,null,null);
  point(4210,0,at(3800+width));check(4220);
 }
});

test('a weekly reset preserves the unsettled part of an estimate without charging the next cycle',()=>{
 const l=new QuotaLedger({since:at(0),now:()=>at(4250),actualEnabled:true,quietMs:1000});
 const point=(s,used,resetAt=at(4100))=>l.addPoint('weekly',{at:at(s),origin:'official',available:true,used,resetAt});
 point(3240,98);point(3420,99);
 l.observe(a,event('task_started',3300,'one'));
 l.observe(a,tokens(a,'one',3360,100));
 l.observe(a,tokens(a,'one',3480,300));
 l.observe(a,event('task_complete',3490,'one'));
 const old={plan:{...limits,primary:{...limits.primary,resetsAt:at(4100)/1000}}};
 l.actual=usage(reading(3250,0,old),reading(3540,.8,old));
 function check(s){
  const q=l.snapshot(at(s),a);
  assert.deepEqual(q.rounds[0].weeklyEstimate,{percent:1,pending:true,partial:false});
  assert.equal(q.turnTotals.incomplete,1);
  assert.equal(q.turnTotals.actual,.8);
  assert.equal(q.official.comparison,null);
 }
 check(4000);
 point(4110,0,at(4100+width));check(4120);
 log(l,b,'next',4150,4160,100);
 point(4200,1,at(4100+width));check(4250);
 assert.deepEqual(l.snapshot(at(4250),b).rounds[0].weeklyEstimate,{percent:1,pending:false,partial:false});
});

test('first numeric partial stands alone after missing batches, then shares its boundary with forward usage',()=>{
 const l=ledger();
 log(l,a,'previous',5-width,10-width,1);
 log(l,a,'one',10,15,40);log(l,a,'two',20,25,40);log(l,a,'three',30,40,20);
 log(l,b,'parallel',12,17,35);
 const first=partial(30,1.938385);
 l.actual=usage(partial(8,null,{status:'unavailable'}),partial(18,null,{status:'unavailable'}),first);
 const page=offset=>l.snapshot(now(),a,{offset,limit:1});
 assert.equal(page(1).rounds[0].weeklyComparison.actual,first.percent);
 l.estimates=new Map([[a+':one',{percent:2.345,partial:true}],[a+':two',{percent:1.2247}],
  [a+':three',{percent:2.0815}],[b+':parallel',{percent:19}]]);
 l.actual.update([partial(50,4.51820)],now());
 const q=l.snapshot(now(),a),[forward,initial,one,old]=q.rounds.map(r=>r.weeklyComparison);
 assert.equal(initial.anchorId,a+':two');assert.equal(initial.direction,'initial');
 assert.deepEqual(one,{anchorId:initial.anchorId,direction:'initial'});assert.equal(old,undefined);
 assert.deepEqual([initial.fromAt,initial.toAt,initial.firstAt],[at(30-width),at(30),first.asOf]);
 assert.equal(initial.count,2);assert.equal(initial.actual,first.percent);
 assert.equal(initial.before,undefined);assert.equal(initial.estimate.known,2);assert.equal(initial.estimate.incomplete,1);
 assert.equal(initial.estimate.percent,2.345+1.2247);
 assert.equal(forward.direction,'forward');assert.equal(forward.fromAt,initial.toAt);
 assert.equal(forward.actual+initial.actual,q.official.percent);assert.equal(q.official.windowSummary.count,3);
 const header=q.official.table;
 assert.equal(header.count,3);assert.equal(header.known,3);assert.equal(header.settled,3);
 assert.equal(header.actual,first.percent+forward.actual);
 assert.equal(header.estimate,q.official.windowSummary.estimate);
 for(const offset of [0,1,2,3])assert.deepEqual(page(offset).official.table,header);
 assert.equal(q.official.rolling.initial,1);assert.equal(q.official.comparison,null);assert.equal(q.official.reference,undefined);
 assert.ok(q.rounds.every(r=>!r.referenceAnchor && r.weeklyActual.percent===null));
 assert.deepEqual(page(1).rounds[0].weeklyComparison,initial);assert.deepEqual(page(2).rounds[0].weeklyComparison,one);
 assert.equal(l.snapshot(now(),b).official.rolling,undefined);
});
test('first total needs a verified scope, clean history and coverage, and never promotes a later reading',()=>{
 const l=ledger();log(l,a,'early',10,20,10);
 const p=partial(25,0.7),later=partial(30,0.9);
 const initial=()=>l.snapshot(now(),a).rounds.find(r=>r.weeklyComparison?.direction==='initial');
 for(const series of [[partial(15,0.6),later],[p,{...later,cycle:p.cycle+10000}],
   [p,partial(30,1,{account:'other'})],[p,partial(25,0.8),later],
   [{...p,coveredFrom:at(26-width)}],[{...p,coveredFrom:null}],
   [{...p,provisional:true}],[{...p,cycle:null}],[reading(5,0.1),later]]){
  l.actual=usage(...series);assert.equal(initial(),undefined);
 }
 l.actual=usage(p);l.actual.truncatedAt=at(26-width);assert.equal(initial(),undefined);
 l.actual=usage(p);const before=initial();
 l.actual.failed(new Map([[a,p.scope]]),now());assert.deepEqual(initial(),before);
 l.actual.failed(null,now());assert.equal(initial(),undefined);
 l.actual=usage(p);log(l,a,'across',22-width,28-width,1);assert.equal(initial(),undefined);
});
test('initial estimate includes only known values and keeps a missing estimate distinct from zero',()=>{
 const l=ledger();log(l,a,'one',10,15,1);log(l,a,'two',16,20,1);
 l.actual=usage(partial(25,0.25,{created:8}));
 const initial=()=>l.snapshot(now(),a).rounds[0].weeklyComparison;
 assert.equal(initial().fromAt,at(8));l.estimates=new Map([[a+':two',{pending:true,percent:null}]]);
 assert.deepEqual(initial().estimate,{percent:null,known:0,incomplete:0});
 l.estimates.set(a+':one',{percent:0});assert.deepEqual(initial().estimate,{percent:0,known:1,incomplete:0});
});
test('initial inference accounts for a linked worker once, and stops at late or unlinked work',()=>{
 for(const [root,end,ok] of [['main',19,true],['main',27,false],['unknown',19,false]]){
  const l=ledger();l.register({id:b,parentId:a});
  log(l,a,'main',5,12,10);log(l,b,'worker',11,end,20,root);
  l.actual=usage(partial(20,0.28));
  const group=()=>l.snapshot(now(),a).rounds[0].weeklyComparison;
  if(ok){assert.equal(group().direction,'initial');assert.equal(group().count,1);assert.equal(group().estimate.percent,1);}
  else assert.equal(group(),undefined);
  l.actual.update([partial(30,0.3)],now());
  if(ok){assert.equal(group().direction,'updated');assert.equal(group().actual,0.3);assert.equal(group().estimate.percent,1);}
  else assert.equal(group(),undefined);
 }
});
test('initial attribution yields to a later reverse difference without assigning the same turns twice',()=>{
 const l=ledger();log(l,a,'old',10-width,15-width,1);log(l,a,'kept',-40,-30,1);
 l.actual=usage(partial(5,0.9));const view=()=>l.snapshot(now(),a);
 assert.equal(view().official.rolling.initial,1);
 l.actual.update([partial(30,0.6)],now());
 const q=view();assert.equal(q.official.rolling.initial,undefined);
 assert.equal(q.rounds[1].weeklyComparison.direction,'reverse');
 assert.equal(q.official.reference,undefined);
 assert.equal(q.official.windowSummary.count,1);assert.equal(q.official.windowSummary.actual,0.6);
 assert.equal(q.rounds[0].weeklyComparison.basis,'window');
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,0.9]);
 assert.equal(q.official.comparison,null);
});
test('the remaining window stays distinct from estimates, cache pages and later corrections',()=>{
 const l=ledger();
 log(l,a,'old',10-width,15-width,1);
 log(l,a,'one',-90,-80,1);log(l,a,'two',-40,-30,null);
 l.actual=usage(partial(5,.553),partial(30,.496),partial(40,.496));
 const view=(offset=0)=>l.snapshot(now(),a,{limit:1,offset});
 const q=view(),g=q.rounds[0].weeklyComparison;
 assert.deepEqual([g.direction,g.basis,g.count,g.actual,g.lastAt],['updated','window',2,.496,at(40+delay)]);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual,q.official.table.actual],[3,.553,.496]);
 assert.equal(q.official.comparison,null);assert.equal(q.official.reference,undefined);
 assert.equal(view(1).rounds[0].weeklyActual.percent,null);assert.deepEqual(view(1).roundPage.continuation,g);
 assert.equal(view(2).rounds[0].weeklyComparison.direction,'reverse');
 assert.equal(l.actual.history.get(a).length,3);
 l.actual.update([partial(45,.526)],now());
 const next=view();
 assert.equal(next.rounds[0].weeklyComparison.direction,'updated');
 assert.equal(next.rounds[0].weeklyComparison.actual,.526);
 assert.ok(Math.abs(next.turnTotals.actual-.583)<1e-10);
 assert.equal(next.official.comparison,null);assert.equal(next.official.rolling.window,undefined);
});

function crossedLedger(kind){
 const l=ledger();
 log(l,a,'old',10-width,15-width,1);
 log(l,a,'edge',35-width,55-width,1);
 if(kind!=='only')log(l,a,'inside',-90,-80,1);
 if(kind==='new')log(l,a,'new',32,36,1);
 const history=[partial(5,.9),partial(30,.6)];
 if(kind==='gap')history.push(partial(32,null,{status:'unavailable'}));
 if(kind==='revision')history.push(partial(30,.61));
 if(kind==='reset')for(const p of history)p.cycle=at(32+delay);
 history.push(partial(40,kind==='rise'?.62:.52),partial(50,.48));
 if(kind==='reset')for(const p of history.slice(2))p.cycle=at(32+delay+width);
 l.actual=usage(...history);
 return l;
}

test('left-edge cuts preserve the last whole sum once, until the next clean exit',()=>{
 const l=crossedLedger(),view=(offset=0,ready=true)=>l.snapshot(now(),a,{limit:1,offset},ready);
 const q=view(),g=q.rounds[0].weeklyComparison;
 assert.deepEqual([g.basis,g.historical,g.count,g.actual,g.lastAt],['window',true,2,.6,at(30+delay)]);
 assert.equal(q.official.rolling.historyAt,g.lastAt);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[3,.9]);
 assert.deepEqual([q.official.windowSummary.actual,q.official.windowSummary.excluded,q.official.table.actual],[.48,1,null]);
 assert.equal(q.official.comparison,null);
 assert.deepEqual(view(1).roundPage.continuation,g);
 assert.equal(view(2).rounds[0].weeklyComparison.direction,'reverse');
 assert.equal(view(0,false).turnTotals.settled,1);
 assert.deepEqual(view().turnTotals,q.turnTotals);
 l.actual.update([partial(60,.42)],now());
 const next=view();
 assert.equal(next.official.rolling.historyAt,undefined);
 assert.equal(next.rounds[0].weeklyComparison.actual,.42);
 assert.equal(next.turnTotals.settled,3);
 assert.ok(Math.abs(next.turnTotals.actual-.9)<1e-9);
});

test('a cut through the sole remaining turn still leaves its earlier whole amount intact',()=>{
 const q=crossedLedger('only').snapshot(now(),a);
 assert.equal(q.official.windowSummary.count,0);
 assert.equal(q.rounds[0].weeklyComparison.historical,true);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,.9]);
});

test('history does not carry past a rise, new work, gap, revision or reset',()=>{
 for(const kind of ['rise','new','gap','revision','reset']){
  const q=crossedLedger(kind).snapshot(now(),a);
  assert.equal(q.official.rolling?.historyAt,undefined,kind);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.historical),kind);
 }
});

test('a prior window cannot replace a forward assignment or include an archived turn',()=>{
 const l=crossedLedger();
 log(l,a,'arrived',31,32,1);
 l.actual=usage(partial(5,.9),partial(30,.6),partial(33,.8),partial(34,.8),partial(40,.7));
 const q=l.snapshot(now(),a);
 assert.equal(q.rounds[0].weeklyComparison.direction,'forward');
 assert.equal(q.official.rolling.historyAt,undefined);
 assert.equal(q.turnTotals.settled,2);
 const other=crossedLedger();
 log(other,a,'aged',31-width,32-width,1);
 assert.equal(other.snapshot(now(),a).turnTotals.settled,4);
 const later=other.snapshot(at(86400+33),a);
 assert.equal(later.turnTotals.count,2);
 assert.equal(later.turnTotals.settled,0);
 assert.equal(later.official.rolling?.historyAt,undefined);
 assert.equal(later.official.reference.actual,.48);
});

test('a confirmed window replaces an ambiguous forward share once and preserves an independent exit',()=>{
 const l=ledger();
 log(l,a,'old',10-width,15-width,1);log(l,a,'one',-90,-80,1);log(l,a,'new',32,36,1);
 l.actual=usage(partial(5,.9),partial(30,.6),partial(40,.7));
 const first=l.snapshot(now(),a);
 assert.equal(first.rounds[0].weeklyComparison.direction,'forward');
 assert.equal(first.turnTotals.settled,2);
 assert.ok(Math.abs(first.turnTotals.actual-.4)<1e-10);
 const last=partial(45,.7);
 l.actual.update([last],now());
 const q=l.snapshot(now(),a),g=q.rounds[0].weeklyComparison;
 assert.deepEqual([g.basis,g.count,g.actual],['window',2,.7]);
 assert.equal(q.rounds[1].weeklyComparison.anchorId,g.anchorId);
 assert.equal(q.rounds[2].weeklyComparison.direction,'reverse');
 assert.deepEqual([q.official.rolling.forward,q.official.rolling.reverse,q.official.rolling.window],[0,1,1]);
 assert.equal(q.official.windowSummary.actual,.7);
 assert.equal(q.official.table.actual,.7);
 assert.equal(q.official.comparison,null);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[3,1]);
 assert.equal(q.turnTotals.estimate,first.turnTotals.estimate);
 l.actual.failed(new Map([[a,last.scope]]),now());
 const page=l.snapshot(now(),a,{offset:1,limit:1});
 assert.deepEqual(page.roundPage.continuation,g);
 assert.deepEqual(page.turnTotals,q.turnTotals);
});

test('a repeated six-turn window can recover a missing five-turn subtotal without charging the sixth twice',()=>{
 const l=ledger();
 for(let i=0;i<5;i++)log(l,a,'prior'+i,-90+i*10,-85+i*10,1);
 log(l,a,'latest',32,36,1);
 // An older reading without a known cycle cannot supply an initial group.
 l.actual=usage({...partial(2,.50),cycle:null},partial(5,.50),partial(30,.50),partial(40,.70),partial(45,.70));
 const q=l.snapshot(now(),a),g=q.rounds[0].weeklyComparison;
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.count,q.turnTotals.actual],[6,6,.70]);
 assert.equal(g.basis,'window');
 assert.ok(q.rounds.every(r=>r.weeklyComparison.anchorId===g.anchorId && r.weeklyActual.percent===null));
 assert.equal(q.official.rolling.forward,0);
 assert.equal(q.official.comparison,null);
 for(const offset of [0,1,5]){
  const page=l.snapshot(now(),a,{offset,limit:1});
  assert.deepEqual(page.turnTotals,q.turnTotals);
  if(offset)assert.deepEqual(page.roundPage.continuation,g);
 }
});

test('unchanged postings do not promote three newly covered turns or merge fully assigned groups',()=>{
 const l=ledger();
 log(l,a,'first',-10,-5,1);
 log(l,a,'second',12,14,1);
 l.actual=usage(partial(5,.6),partial(20,.7),partial(25,.7));
 const before=l.snapshot(now(),a);
 assert.deepEqual(before.rounds.map(r=>r.weeklyComparison?.direction),['forward','initial']);
 for(let i=0;i<3;i++)log(l,a,'new'+i,30+i*3,32+i*3,1);
 for(const s of [40,50,60])l.actual.update([partial(s,.7)],now());
 const after=l.snapshot(now(),a);
 assert.deepEqual([after.turnTotals.settled,after.turnTotals.count,after.turnTotals.actual],[2,5,.7]);
 assert.equal(after.official.rolling.window,undefined);
 const charges=rows=>rows.map(({weeklyComparison:g})=>[g.anchorId,g.direction,g.count,g.actual]);
 assert.deepEqual(charges(after.rounds.slice(3)),charges(before.rounds));
 assert.ok(after.rounds.slice(0,3).every(r=>!r.weeklyComparison && r.weeklyActual.percent===null));
});

test('a possible but unproven posting to the missing turns cannot absorb a forward group',()=>{
 const l=ledger();
 log(l,a,'departed',10-width,15-width,1);
 log(l,a,'unassigned',-90,-80,1);
 log(l,a,'first',31,33,1);log(l,a,'second',34,36,1);
 // The old charge left the window. The later .7 could all be new work,
 // so the unassigned turn has a zero lower bound despite a positive total.
 l.actual=usage(partial(5,.9),partial(30,0),partial(40,.7),partial(45,.7));
 const q=l.snapshot(now(),a),g=q.rounds[0].weeklyComparison;
 assert.deepEqual([g.direction,g.count,g.actual],['forward',2,.7]);
 assert.equal(q.rounds[1].weeklyComparison.anchorId,g.anchorId);
 assert.equal(q.rounds[2].weeklyComparison,undefined);
 assert.equal(q.rounds[3].weeklyComparison.direction,'reverse');
 assert.equal(q.official.rolling.window,undefined);
 assert.equal(q.turnTotals.settled,3);
});

test('window inference cannot bypass missing history, disputed totals, zero, clipping or unlinked work',()=>{
 for(const kind of ['gap','revision','flat-zero','unknown','coverage','truncated','unlinked','cut','decrease','account']){
  const l=ledger();
  log(l,a,'old',10-width,15-width,1);log(l,a,'one',-90,-80,1);
  if(kind==='unlinked'){l.register({id:b,parentId:a});log(l,b,'worker',3,4,1,'other');}
  if(kind==='unknown')l.tasks.get(a+':one').status='unknown';
  if(kind==='cut')log(l,a,'unfinished',22,42,1);
  const p=partial(5,.9), m=partial(30,kind==='flat-zero'?0:.6);
  const e=partial(40,kind==='decrease'?.5:m.percent,kind==='account'?{account:'other'}:{});
  if(kind==='coverage')e.coveredFrom=at(-10);
  const history=[p,m];
  if(kind==='gap')history.push(partial(35,null,{status:'unavailable'}));
  if(kind==='revision')history.push(partial(30,.61));
  l.actual=usage(...history,e);
  if(kind==='truncated')l.actual.truncatedAt=at(-40);
  const q=l.snapshot(now(),a);
  assert.equal(q.official.rolling?.window,undefined,kind);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.basis==='window'),kind);
 }
});

test('forward changes select the new turns, preserve raw totals and never count as exact',()=>{
 const l=ledger();
 log(l,a,'one',10,15,40);log(l,a,'two',20,25,60);
 log(l,b,'parallel',12,17,30);
 l.actual=usage(partial(5,10),partial(30,10.375));
 const q=l.snapshot(now(),a);
 const g=q.rounds[0].weeklyComparison;
 assert.equal(g.direction,'forward');assert.equal(g.count,2);assert.equal(g.actual,0.375);
 assert.equal(g.fromAt,at(5));assert.equal(g.toAt,at(30));
 assert.equal(q.rounds[1].weeklyComparison.anchorId,q.rounds[0].id);
 assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.official.comparison,null);assert.equal(q.official.reference,undefined);
 assert.equal(q.official.windowSummary.actual,10.375);
 assert.equal(q.official.windowSummary.known,2);
 assert.ok(q.rounds.every(r=>!r.referenceAnchor));
 assert.deepEqual(q.official.rolling,{lookbackMinutes:10125,delayMinutes:45,forward:1,reverse:0});
 assert.equal(q.official.asOf,at(30+delay));
 assert.equal(g.firstAt,at(5+delay));assert.equal(g.lastAt,at(30+delay));
 assert.equal(l.snapshot(now(),b).official.rolling,undefined);
});
test('reverse changes and the disjoint remaining window count once across pages and cached replay',()=>{
 const l=ledger();
 log(l,a,'one',10-width,15-width,40);log(l,a,'two',20-width,25-width,60);
 log(l,a,'three',31-width,39-width,20);log(l,a,'kept',-100,-80,100);
 l.actual=usage(partial(5,3),partial(30,2.75),partial(40,2.25));
 const get=offset=>l.snapshot(now(),a,{limit:1,offset});
 assert.equal(get(0).official.reference,undefined);
 assert.equal(get(0).official.windowSummary.count,1);assert.equal(get(0).official.windowSummary.actual,2.25);
 const current=get(0).rounds[0].weeklyComparison;
 assert.equal(current.basis,'window');assert.equal(current.actual,2.25);
 assert.equal(get(0).rounds[0].weeklyActual.percent,null);
 const single=get(1).rounds[0].weeklyComparison;
 assert.equal(single.count,1);assert.equal(single.actual,0.5);assert.equal(single.direction,'reverse');
 const group=get(2).rounds[0].weeklyComparison;
 assert.equal(group.anchorId,a+':two');assert.equal(group.actual,0.25);assert.equal(group.count,2);
 assert.equal(group.fromAt,at(5-width));assert.equal(group.toAt,at(30-width));
 assert.equal(group.firstAt,at(5+delay));assert.equal(group.lastAt,at(30+delay));
 assert.equal(get(3).rounds[0].weeklyComparison.anchorId,group.anchorId);
 assert.equal(get(3).rounds[0].weeklyComparison.actual,undefined);
 const pages=[0,1,2,3].map(i=>get(i).rounds);
 const cached=l.actual.history.get(a).at(-1);
 l.actual.failed(cacheScopes([{thread_id:a,created_at:new Date(cached.createdAt).toISOString()}],'example'),now());
 assert.equal(get(0).official.stale,true);
 assert.deepEqual([0,1,2,3].map(i=>get(i).rounds),pages);
 assert.equal(get(0).official.table.settled,1);
 assert.equal(get(0).official.table.actual,2.25);
 assert.equal(get(0).official.table.count,1);
  const full=get(0).turnTotals;
  assert.deepEqual([full.count,full.settled,full.actual],[4,4,3]);
  assert.deepEqual(get(3).turnTotals,full);
 assert.equal(get(0).official.rolling.reverse,2);
});
test('simultaneous arrivals and departures block either sign even off page',()=>{
 const l=ledger();
 log(l,a,'leaves',6-width,10-width,20);log(l,a,'enters',12,15,80);
 for(const end of [0.9,1,1.1]){
  l.actual=usage(partial(5,1),partial(20,end));
  const q=l.snapshot(now(),a,{limit:1,offset:0});
  assert.equal(q.official.rolling,undefined);
  assert.equal(q.rounds[0].weeklyComparison,undefined);
 }
});
test('rolling inference waits for both clean edges and rejects direction changes mid-turn',()=>{
 for(const offset of [0,-width]){
  const l=ledger();log(l,a,'long',10+offset,35+offset,12);
  const end=offset?1:3;
  l.actual=usage(partial(5,2),partial(20,(end+2)/2));
  assert.equal(l.snapshot(now(),a).official.rolling,undefined);
  l.actual.update([partial(40,end)],now());
  assert.equal(l.snapshot(now(),a).rounds[0].weeklyComparison.actual,1);
  l.actual=usage(partial(5,2),partial(20,4),partial(40,end));
  assert.equal(l.snapshot(now(),a).official.rolling,undefined);
 }
});
test('rolling changes do not cross missing readings, reset, identity, revision or coverage gaps',()=>{
 const l=ledger();log(l,a,'work',10,20,10);
 const p=partial(5,1),e=partial(30,1.2);
 for(const series of [[p,partial(8,null,{status:'unavailable'}),e],[p,partial(30,1.2,{account:'other'})],
  [p,{...e,cycle:e.cycle+10000}],[p,{...e,coveredFrom:at(0)}],[p,partial(30,0.5)],
  [p,partial(30,1)],[p,partial(5,1.1),e],[p,partial(30,2,{status:'available'})],[p,{...e,provisional:true}]]){
  l.actual=usage(...series);
  assert.equal(l.snapshot(now(),a).official.rolling,undefined);
 }
 l.actual=usage(p,e);
 const online=l.snapshot(now(),a);
 l.actual.failed(new Map([[a,p.scope]]),now());
 assert.deepEqual(l.snapshot(now(),a).rounds,online.rounds);
 assert.equal(l.snapshot(now(),a).official.rolling.forward,1);
 l.actual.failed(new Map([[a,'other']]),now());
 assert.equal(l.snapshot(now(),a).official.rolling,undefined);
 l.actual=usage(p,e);l.actual.truncatedAt=at(1);
 assert.equal(l.snapshot(now(),a).official.rolling,undefined);
});
test('partial reference offsets both sides of the raw cutoff before paging',()=>{
 const l=ledger(), cutoff=50, left=cutoff-width;
 log(l,a,'old',left-5,left-1,1);
 log(l,a,'cross',left-2,left+1,2);
 log(l,a,'first',left,left+4,3);
 log(l,a,'last',20,cutoff,4);
 log(l,a,'cut',40,51,5);
 log(l,a,'after',cutoff,65,6);
 log(l,b,'other',15,16,7);
 l.actual.update([partial(cutoff,37.146283,{created:left-100,status:'partial'})],now());
 l.snapshot(now(),a);
 l.estimates=new Map([[a+':first',{percent:0.004,partial:true}],[a+':last',{percent:0.004}],
  [a+':cross',{percent:2}],[b+':other',{percent:9}]]);
 const q=l.snapshot(now(),a,{offset:2,limit:1}),ref=q.official.reference;
 assert.equal(q.rounds.length,1);
 assert.equal(ref.fromAt,at(left));assert.equal(ref.toAt,at(cutoff));
 assert.equal(ref.lookbackMinutes,10125);assert.equal(ref.delayMinutes,45);
 assert.equal(q.official.asOf-ref.fromAt,10125*60000);
 assert.equal(q.official.asOf-ref.toAt,45*60000);assert.equal(ref.kind,'partial');
 assert.equal(ref.count,2);assert.equal(ref.known,2);assert.equal(ref.incomplete,1);
 assert.equal(ref.excluded,2);assert.equal(ref.estimate,0.008);assert.equal(ref.actual,37.146283);
 assert.equal(ref.anchorId,a+':last');assert.equal(q.rounds[0].referenceAnchor,ref.anchorId);
 assert.equal(q.official.comparison,null);assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.rounds[0].weeklyComparison,undefined);
 const all=l.snapshot(now(),a).rounds;
 assert.deepEqual(all.filter(t=>t.referenceAnchor).map(t=>t.turnId),['last','first']);
 assert.equal(l.snapshot(now(),b).official.reference,undefined);
 l.actual.update([partial(60,36,{created:left-100})],now());
 const moved=l.snapshot(now(),a).official.reference;
 assert.equal(moved.actual,36);assert.equal(moved.anchorId,a+':cut');assert.equal(moved.known,1);
 assert.equal(moved.estimate,0.004);
});
test('partial reads leave the most recent 45 minutes out of forward attribution',()=>{
 const l=ledger();
 log(l,a,'ready',5,30,1);
 log(l,a,'waiting',30,90,1);
 l.actual=usage(partial(5,1),partial(30,1.25));
 const q=l.snapshot(now(),a);
 assert.equal(q.official.asOf,at(2730));assert.equal(q.official.windowSummary.toAt,at(30));
 assert.equal(q.official.windowSummary.count,1);
 assert.equal(q.rounds[0].weeklyComparison,undefined);
 assert.equal(q.rounds[1].weeklyComparison.actual,0.25);
 l.actual.update([partial(90,1.75)],now());
 assert.equal(l.snapshot(now(),a).rounds[0].weeklyComparison.actual,0.5);
});
test('recent local work after the adjusted end does not veto a reverse attribution',()=>{
 const l=ledger();
 log(l,a,'leaves',5-width,30-width,1);log(l,a,'recent',31,55,1);
 l.actual=usage(partial(5,1),partial(30,0.5));
 const q=l.snapshot(now(),a);
 assert.equal(q.official.rolling.reverse,1);
 assert.equal(q.rounds[1].weeklyComparison.fromAt,at(2705-10125*60));
 assert.equal(q.rounds[1].weeklyComparison.toAt,at(2730-10125*60));
 assert.equal(q.rounds[0].weeklyComparison,undefined);
});
test('a delayed edge before chat creation cannot supply a baseline',()=>{
 const l=ledger();log(l,a,'early',10,20,1);
 const p=partial(5,1,{created:8}),end=partial(30,1.5,{created:8});
 l.actual=usage(p);assert.equal(l.snapshot(now(),a).official.reference,undefined);
 l.actual.update([end],now());const q=l.snapshot(now(),a);
 assert.equal(q.official.reference.fromAt,at(8));
 assert.equal(q.official.rolling,undefined);
});
test('a partial cutoff inside a turn waits for the next clean edge, keeping original batch times',()=>{
 const l=ledger();
 log(l,a,'before',1,3,1);log(l,a,'first',6,12,2);log(l,a,'split',15,24,3);log(l,a,'last',25,27,4);
 l.actual=usage(partial(5,1),partial(20,1.2));
 const pending=l.snapshot(now(),a);
 assert.equal(pending.official.rolling.forward,0);assert.equal(pending.official.rolling.initial,1);
 assert.ok(pending.rounds.slice(0,-1).every(t=>!t.weeklyComparison));
 l.actual.update([partial(30,1.5)],now());
 const q=l.snapshot(now(),a),g=q.rounds[0].weeklyComparison;
 assert.equal(g.count,3);assert.equal(g.actual,0.5);
 assert.deepEqual([g.firstAt,g.lastAt,g.fromAt,g.toAt],[at(2705),at(2730),at(5),at(30)]);
 assert.equal(q.rounds.at(-1).weeklyComparison.direction,'initial');
 assert.equal(q.rounds.at(-1).weeklyComparison.actual,1);
 assert.equal(q.official.windowSummary.count,4);
});
test('a reference needs a usable reading and never replaces an exact settlement',()=>{
 const l=ledger();log(l,a,'main',10,20,42);
 const view=()=>l.snapshot(now(),a).official.reference;
 for(const p of [reading(25,null,{status:'unavailable'}),reading(null,1,{status:'partial'}),
    {...partial(25,1,{created:1}),provisional:true},partial(15,1,{created:1})]){
  l.actual=usage(p);assert.equal(view(),undefined);
 }
 const p=partial(25,0,{created:1});
 l.actual=usage(p);const zero=l.snapshot(now(),a);
 assert.equal(zero.official.windowSummary.actual,0);assert.equal(zero.rounds[0].weeklyComparison.actual,0);
 assert.equal(zero.rounds[0].weeklyComparison.direction,'initial');assert.equal(view(),undefined);
 l.actual=usage({...p,coveredFrom:null});assert.equal(view().actual,0);
 const cached=view();
 l.actual.failed(new Map([[a,p.scope]]),now());assert.deepEqual(view(),cached);
 l.actual.failed(null,now());assert.equal(view(),undefined);
 l.actual=usage(reading(5,0.1),reading(25,0.6));
 assert.equal(view(),undefined);assert.equal(l.snapshot(now(),a).rounds[0].weeklyActual.percent,0.5);
 l.actual.update([partial(35,1,{created:1})],now());
 assert.equal(view(),undefined);
});
test('a covered historical total is assigned only to the session and must fit the lookback',()=>{
 const l=ledger();log(l,a,'history',-300,-100,12);
 l.actual=usage(reading(25,2.78,{created:-500}));
 const q=l.snapshot(now(),a);
 assert.equal(q.official.reference.kind,'historical');assert.equal(q.official.reference.actual,2.78);
 assert.equal(q.official.reference.assigned,true);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[1,2.78]);
 assert.deepEqual([q.official.table.settled,q.official.table.actual],[0,null]);
 assert.equal(q.official.reference.toAt,at(25));assert.equal(q.official.reference.delayMinutes,undefined);
 assert.equal(q.rounds[0].weeklyActual.percent,null);assert.equal(q.official.comparison,null);
 l.actual=usage(reading(25,2.78,{created:-170*3600}));
 const outside=l.snapshot(now(),a);
 assert.equal(outside.official.reference,undefined);
 assert.deepEqual([outside.turnTotals.settled,outside.turnTotals.actual],[0,null]);
});
test('past usage from a previous cycle counts once across pages, verified cache and later activity',()=>{
 const l=ledger(), opts={created:-800};
 for(let i=0;i<5;i++)log(l,a,'old'+i,-600+i*100,-590+i*100,i===2?null:10);
 const view=offset=>l.snapshot(now(),a,{limit:1,offset});
 const prior=view(0);
 const gap=reading(-10,1.274,opts),first=reading(25,1.274,opts);
 assert.equal(gap.cycle,null);
 l.actual=usage(gap,first,reading(35,1.274,{...opts,coverage:at(-100)}));
 const verify=()=>{
  for(const i of [0,2,4]){
   const q=view(i), row=q.rounds[0];
   assert.equal(q.official.historical,true);assert.equal(q.official.reference.kind,'historical');
   assert.equal(q.official.reference.assigned,true);
   assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[5,5,1.274]);
   assert.equal(row.referenceAnchor,q.official.reference.anchorId);
   assert.equal(row.weeklyComparison,undefined);assert.equal(row.weeklyActual.percent,null);
   assert.equal(q.official.comparison,null);assert.deepEqual(q.official.intervals,[]);
   assert.equal(q.official.rolling,undefined);assert.equal(q.official.table.actual,null);
   assert.deepEqual(q.windows,prior.windows);
   assert.equal(q.turnTotals.estimate,prior.turnTotals.estimate);
  }
 };
 verify();
 l.actual.failed(new Map([[a,first.scope]]),now());verify();
 assert.equal(view(0).official.stale,true);assert.equal(l.actual.history.get(a).length,3);
 l.actual.failed(null,now());assert.equal(view(0).turnTotals.settled,0);
 // Once work resumes, use the new within-cycle difference, never the
 // lifetime amount as a charge to the new week.
 log(l,a,'current',40,50,20);
 l.actual.update([reading(60,1.474,opts)],now());
 const q=view(0);
 assert.equal(q.official.historical,false);assert.equal(q.official.reference,undefined);
 assert.deepEqual([q.turnTotals.count,q.turnTotals.settled],[6,1]);
 assert.ok(Math.abs(q.turnTotals.actual-.2)<1e-10);
 assert.ok(Math.abs(q.rounds[0].weeklyActual.percent-.2)<1e-10);
});
test('repeated identical past totals stay assigned across more than 128 distinct cutoffs',()=>{
 const l=ledger();
 log(l,a,'old',-300,-100,12);
 const points=Array.from({length:129},(_,i)=>reading(i+1,1.274,{created:-500,coverage:i?at(-50):0}));
 l.actual=usage(...points.slice(0,128));
 assert.equal(l.snapshot(now(),a).official.reference.assigned,true);
 l.actual.update([points[128]],now());
 const q=l.snapshot(now(),a);
 assert.equal(l.actual.readings(a).length,129);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[1,1.274]);
 assert.equal(q.official.reference.assigned,true);
 assert.deepEqual([q.official.table.actual,q.official.comparison],[null,null]);
 l.actual.update([reading(130,1.474,{created:-500,coverage:at(-50)})],now());
 const changed=l.snapshot(now(),a);
 assert.equal(l.actual.readings(a).length,130);
 assert.equal(changed.official.intervals.length,1);
 assert.ok(Math.abs(changed.official.intervals[0].percent-.2)<1e-10);
 assert.equal(changed.official.reference.assigned,true);
 assert.deepEqual([changed.turnTotals.settled,changed.turnTotals.actual],[1,1.474]);
 assert.equal(changed.rounds[0].weeklyActual.percent,null);
 assert.deepEqual([changed.official.table.actual,changed.official.comparison],[null,null]);
});
test('a historical posting can update the group without locating it on a turn or losing earlier evidence',()=>{
 const l=ledger(), opts={created:-800};
 log(l,a,'early',-700,-600,10);log(l,a,'late',-300,-200,20);
 l.actual=usage(reading(10,1.2,opts),reading(20,1.2,opts),reading(30,1.45,opts),reading(40,1.45,opts));
 const q=l.snapshot(now(),a);
 assert.equal(q.official.reference.kind,'historical');assert.equal(q.official.reference.assigned,true);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,1.45]);
 assert.deepEqual(q.official.intervals,[{fromAt:at(20),toAt:at(30),percent:.25,clipped:false}]);
 assert.equal(q.official.table.actual,null);assert.equal(q.official.comparison,null);
 assert.ok(q.rounds.every(r=>r.weeklyActual.percent===null && !r.weeklyComparison));
 assert.deepEqual(l.actual.readings(a).map(p=>p.percent),[1.2,1.2,1.45,1.45]);
 const previous={planType:'example',primary:{windowDurationMins:10080,resetsAt:base/1000}};
 const past=(s,n)=>reading(s,n,{...opts,plan:previous,fetchedAt:at(s+1)});
 l.actual=usage(past(-650,.4),past(-500,.6),reading(10,1.2,opts));
 const clipped=l.snapshot(now(),a);
 assert.equal(clipped.official.intervals[0].clipped,true);
 assert.equal(clipped.official.reference,undefined);
 assert.equal(clipped.turnTotals.settled,0);
});
test('uncertain historical ownership never promotes the reference to a session total',()=>{
 for(const reason of ['gap','late','zero','truncated','worker','unknown','started-before','account','revised','empty','incomplete','journal']){
  const l=ledger(),opts={created:-800};
  log(l,a,'prior',-600,-400,10);
  if(reason==='worker'){l.register({id:b,parentId:a});log(l,b,'orphan',-590,-580,10,'missing');}
  if(reason==='unknown')l.tasks.get(a+':prior').status='unknown';
  if(reason==='started-before')log(l,a,'outside',-900,-810,10);
  const history=[];
  if(reason==='gap')history.push(reading(10,1,opts),reading(15,null,{...opts,status:'unavailable'}));
  if(reason==='late')history.push(reading(10,1,opts));
  if(reason==='account')history.push(reading(10,1,{...opts,account:'different'}));
  if(reason==='revised')history.push(reading(10,1.2,opts));
  const coverage=['account','gap'].includes(reason)?at(-100):reason==='late'?at(11):reason==='empty'?null:0;
  l.actual=usage(...history,reading(30,reason==='zero'?0:1,{...opts,coverage}));
  if(reason==='truncated')l.actual.truncatedAt=at(-700);
  if(reason==='journal')l.journal={error:true};
  const q=l.snapshot(now(),a,undefined,reason!=='incomplete');
  assert.ok(!q.official.reference?.assigned,reason);
  assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[0,null],reason);
  assert.equal(q.official.comparison,null,reason);
 }
});
test('historical exact groups win and partial task history cannot be double counted',()=>{
 const l=ledger();
 log(l,a,'pre',-500,-490,10);log(l,a,'later',-200,-190,10);
 const previous={planType:'example',primary:{windowDurationMins:10080,resetsAt:base/1000}};
 // These observations were collected before the reset in the previous cycle.
 const past=(s,n)=>reading(s,n,{created:-600,plan:previous,fetchedAt:at(s+1)});
 l.actual=usage(past(-400,.8),past(-100,1.25),reading(20,1.25,{created:-600}));
 assert.equal(l.actual.history.get(a).length,3);
 const q=l.snapshot(now(),a);
 assert.equal(q.official.historical,true);assert.equal(q.official.reference,undefined);
 assert.equal(q.turnTotals.settled,1);assert.ok(Math.abs(q.turnTotals.actual-.45)<1e-10);
});
test('first lifetime reading requires an intact same-week log; prior weeks remain historical',()=>{
 const tasks=[turn(2,12),turn(13,22)],u=usage(reading(25,0.5));
 assert.equal(u.comparisons(tasks,new Map()).size,0);
 u.complete.add(a);
 assert.equal(u.comparisons(tasks,new Map()).get(tasks[1].key).actual,0.5);
 const before=usage(reading(25,0.5,{created:-1000}));before.complete.add(a);
 assert.equal(before.comparisons(tasks,new Map()).size,0);
 assert.equal(before.summary(a,[turn(-950,-700)]).historical,true);
});
test('an empty response without a batch time is not a connection failure or a baseline',()=>{
 const u=usage(reading(null,null,{status:'unavailable'}));
 assert.equal(u.summary(a).status,'unavailable');
 assert.equal(u.summary(a).asOf,null);
 assert.equal(u.measure(turn(3,5),[]).reason,'unavailable');
 assert.equal(u.history.size,0);
});
test('better quality at the same cutoff, improved coverage and transient account failures recover',()=>{
 const first=reading(2,0.5),last=reading(25,1),t=turn(3,10);
 for(const bad of [reading(25,null,{status:'unavailable'}),reading(25,1,{status:'partial'}),
    reading(25,1,{coverage:null}),reading(25,1,{plan:null})]){
  const u=usage(first,bad);
  assert.equal(u.measure(t,[t]).percent,null);
  u.update([last],now());
  assert.equal(u.measure(t,[t]).percent,0.5);
  assert.equal(u.history.get(a).length,2);
 }
});
test('conflicts, revisions, changing accounts and cycles cannot leak into time ranges',()=>{
 const first=reading(2,0.5),last=reading(25,1),tasks=[turn(1,35)];
 for(const points of [[first,last,reading(30,0.7)],[first,last,reading(25,1.1)],
  [first,reading(25,1,{account:'changed'})],[first,{...last,cycle:last.cycle-30000}],
  [first,reading(25,null,{status:'unavailable'})],[first,reading(25,1,{status:'partial'})]]){
  const u=usage(...points);
  assert.equal(u.summary(a,tasks).intervals.length,0);
  assert.equal(u.measure(turn(3,10),[]).percent,null);
 }
 const u=usage(first,{...last,cycle:last.cycle-1000});
 assert.equal(u.measure(turn(3,10),[]).percent,0.5);
});
test('a failed refresh retains the matching last successful reading only for a verified scope',()=>{
 const first=reading(2,0.5),last=reading(25,1),u=usage(first,last);
 u.failed(new Map([[a,last.scope]]),now());
 assert.equal(u.summary(a).status,'error');
 assert.equal(u.summary(a).lastPercent,1);
 assert.equal(u.measure(turn(3,10),[]).percent,0.5);
 u.failed(new Map([[a,'changed']]),now());
 assert.equal(u.summary(a).lastPercent,null);
 assert.equal(u.summary(a).percent,null);
 assert.equal(u.measure(turn(3,10),[]).percent,null);
});

test('empty batches before the first complete lifetime reading do not permanently block a new session',()=>{
 const u=usage(reading(2,null,{status:'unavailable'}),reading(8,0.125,{status:'partial'}),reading(14,0.25));
 const t=turn(3,12);
 assert.equal(u.measure(t,[t]).percent,null);
 u.complete.add(a);
 assert.equal(u.measure(t,[t]).percent,0.25);
 u.update([reading(16,null,{status:'unavailable'}),reading(21,1)],now());
 assert.equal(u.measure(turn(15,20),[]).percent,null);
});
test('complete comparison samples skip partial estimates, overlapping child bounds stay on the latest main row',()=>{
 const l=ledger();l.register({id:b,parentId:a});
 log(l,a,'first',5,12,10);log(l,a,'second',14,20,20);
 log(l,b,'worker',8,24,30,'first');
 l.actual.update([reading(2,0.5),reading(25,1.75)],now());
 const q=l.snapshot(now(),a);
 assert.equal(q.rounds[0].turnId,'second');
 assert.equal(q.rounds[0].weeklyComparison.count,2);
 assert.deepEqual(q.official.comparison,{count:1,actual:1.25,estimate:1});
 l.estimates.get(a+':first').partial=true;
 assert.equal(l.snapshot(now(),a).official.comparison,null);
});
test('the table can navigate to the latest interval touching its row and retires it on settlement',()=>{
 const l=ledger();log(l,a,'task',4,40,10);
 l.actual.update([reading(2,1),reading(10,1.5),reading(20,2)],now());
 const q=()=>l.snapshot(now(),a);
 assert.equal(q().rounds[0].weeklyActual.reason,'interval');
 assert.equal(q().rounds[0].weeklyActual.toAt,at(20));
 l.actual.update([reading(42,2.5)],now());
 assert.equal(q().rounds[0].weeklyActual.percent,1.5);
 assert.equal(q().turnTotals.settled,1);
 assert.equal(q().turnTotals.actual,1.5);
 assert.deepEqual(q().official.intervals,[]);
});
test('correction warning invalidates old totals and permits a subsequent clean pair',()=>{
 const u=usage(reading(1,2),reading(12,3),reading(20,2.5));
 assert.equal(u.summary(a).revised,true);
 assert.equal(u.measure(turn(5,9),[]).reason,'correction');
 u.update([reading(22,2.6),reading(32,2.8)],now());
 assert.equal(u.measure(turn(23,25),[]).status,'available');
});
test('the full session keeps growing past a frozen 63-turn cutoff and counts each group once',()=>{
 const l=ledger();
 for(let i=0;i<71;i++)log(l,a,'t'+i,2+i*2,3+i*2,1);
 log(l,b,'parallel',10,12,5);
 l.observe(a,event('task_started',144,'t71'));
 l.observe(a,event('turn_aborted',145,'t71',{reason:'interrupted'}));
 l.actual=usage(reading(8,0),reading(114,5.66),reading(128,10.69));
 const page=(offset,limit)=>l.snapshot(now(),a,{offset,limit});
 const before=page(0,20);
 assert.equal(before.turnTotals.count,72);
 l.observe(a,event('task_started',146,'t72'));
 assert.equal(page(0,2).turnTotals.count,73);
 // Keep the test independent of the calibration model. Zero is a known
 // estimate and a pending numeric estimate is still a partial result.
 l.estimates=new Map(Array.from({length:73},(_,i)=>[a+':t'+i,i<69?
  {percent:i===0?11.48264:i===63?1.72862:0,partial:i===1,pending:i===64}:
  {percent:null,pending:true}]));
 const q=page(0,20),totals=q.turnTotals;
 assert.deepEqual([q.official.table.count,q.official.table.known,q.official.table.estimate],[63,63,11.48264]);
 assert.deepEqual([totals.count,totals.known,totals.incomplete,totals.settled],[73,69,2,60]);
 assert.equal(totals.estimate.toFixed(2),'13.21');
 assert.equal(totals.actual.toFixed(2),'10.69');
 for(const [offset,limit] of [[0,2],[20,40],[34,40],[72,1],[0,100]]){
  const older=page(offset,limit);
  assert.equal(older.roundPage.total,totals.count);
  assert.deepEqual(older.turnTotals,totals);
 }
 assert.equal(l.snapshot(now(),b).turnTotals.count,1);
});


test('reopened chat with a one-second creation correction keeps the adjusted total on its original four turns',()=>{
 const l=ledger();
 for(const [i,s] of [5,10,15,20,50,60].entries())log(l,a,'t'+i,s,s+3,10);
 l.actual.complete.add(a);
 const first=1.545481830529595, corrected=1.8290815127725857;
 const saved=[reading(3,null,{status:'unavailable'}),reading(25,first),reading(30,corrected),
  reading(35,corrected),reading(40,corrected,{created:2})];
 const raw=JSON.parse(JSON.stringify(saved));
 for(const p of raw)l.restore(p);
 const original=JSON.stringify(l.actual.history.get(a));
 // A cache file alone is not an account or plan verification.
 assert.equal(l.snapshot(now(),a).rounds[2].weeklyComparison,undefined);
 l.actual.update([raw.at(-1)],now());
 assert.equal(l.snapshot(now(),a).rounds[2].weeklyComparison,undefined);
 const update=()=>l.actual.update([reading(40,corrected,{created:2})],now());
 update();
 const q=l.snapshot(now(),a),g=q.rounds[2].weeklyComparison;
 assert.equal(g.direction,'updated');
 assert.equal(g.count,4);assert.equal(g.actual,corrected);
 assert.deepEqual(q.rounds.slice(0,2).map(t=>t.weeklyActual.reason),['pending','pending']);
 assert.ok(q.rounds.slice(2).every(t=>t.weeklyComparison?.anchorId===g.anchorId));
 assert.equal(q.official.table.count,4);assert.equal(q.official.table.settled,4);
 assert.equal(q.official.table.actual,corrected);
 assert.deepEqual(l.snapshot(now(),a,{offset:5,limit:1}).official.table,q.official.table);
 assert.equal(q.official.intervals.length,0);assert.equal(q.official.comparison,null);
 assert.equal(q.official.revised,false);
 assert.deepEqual(l.snapshot(now(),a,{offset:2,limit:1}).rounds[0].weeklyComparison,g);
 update();
 assert.equal(JSON.stringify(l.actual.history.get(a)),original);
 assert.equal(l.snapshot(now(),a).rounds[2].weeklyComparison.actual,corrected);
 l.actual.update([reading(70,corrected+.1,{created:2})],now());
 const later=l.snapshot(now(),a);
 assert.equal(later.rounds[2].weeklyComparison.actual,corrected);
 assert.equal(later.rounds[0].weeklyComparison.count,2);
 assert.ok(Math.abs(later.rounds[0].weeklyComparison.actual-.1)<1e-9);
});

test('a one-second correction in either direction preserves repeated cutoffs, but not conflicting values',()=>{
 for(const [oldTime,newTime] of [[1,2],[2,1]]){
  const first=reading(4,.1,{created:oldTime}),last=reading(20,.3,{created:oldTime});
  const u=usage(first,last,reading(20,.3,{created:newTime})),t=turn(6,14);
  assert.equal(u.history.get(a).length,3);
  assert.equal(u.readings(a).length,2);
  assert.equal(u.measure(t,[t]).percent,.3-.1);
  assert.equal(u.summary(a).revised,false);
  u.update([reading(20,.31,{created:oldTime})],now());
  assert.equal(u.summary(a).revised,true);
  assert.equal(u.measure(t,[t]).percent,null);
 }
});

test('creation correction cannot join other scopes, cross a renewal, chain drift or bypass missing evidence',()=>{
 const old=reading(4,.1,{created:1}),recent=reading(20,.3,{created:2}),t=turn(6,14);
 for(const pair of [
  [old,reading(20,.3,{created:2,account:'other'})],
  [old,reading(20,.3,{created:2,plan:{...limits,planType:'other'}})],
  [old,reading(20,.3,{created:2,plan:null})],
  [old,reading(20,.3,{created:3})],
  [old,reading(20,.3,{created:1.999})],
  [old,reading(20,.3,{created:2,source:b})],
  [old,reading(12,.2,{created:3}),recent],
  [old,reading(12,null,{created:2,status:'unavailable'}),recent],
  [old,reading(20,.3,{created:2,coverage:null})],
  [{...old,cycle:old.cycle-10000},recent],
  [{...old,createdAt:undefined},recent],
  [reading(4,.1,{created:-1}),reading(20,.3,{created:0})]
 ]){
  const u=usage(...pair);
  assert.equal(u.measure(t,[t]).percent,null);
 }
 const u=usage(old,recent);
 u.update([reading(25,.4,{created:2,account:'other'})],now());
 assert.equal(u.measure(t,[t]).percent,null);
 u.failed(new Map(),now());
 assert.equal(u.summary(a).lastPercent,null);
});

test('partial windows use the same verified creation time and still require coverage',()=>{
 const l=ledger();log(l,a,'first',5,15,10);log(l,a,'second',24,34,15);
 const before=partial(20,.2),after=partial(40,.35,{created:-width-99});
 l.actual=usage(before,after);
 const q=l.snapshot(now(),a);
 assert.equal(q.rounds[1].weeklyComparison.direction,'initial');
 assert.equal(q.rounds[0].weeklyComparison.direction,'forward');
 assert.equal(q.rounds[0].weeklyComparison.actual,.35-.2);
 l.actual=usage(before,partial(40,.35,{created:-width-99,coverage:null}));
 assert.equal(l.snapshot(now(),a).official.rolling,undefined);
});

test('offline replay verifies the current local login, preserves a corrected group and rejects altered or expired scopes',()=>{
 const raw=[reading(3,null,{status:'unavailable'}),reading(25,1.54548),reading(30,1.82908),
  reading(40,1.82908,{created:2})].map(p=>JSON.parse(JSON.stringify(p)));
 const scopes=(account='example',plan,created=2)=>cacheScopes([{thread_id:a,created_at:iso(created)}],account,plan);
 const l=ledger();
 for(const [i,s] of [5,10,15,20,50,60].entries())log(l,a,'t'+i,s,s+3,10);
 l.actual.complete.add(a);
 for(const r of raw)l.restore(r);
 const group=()=>l.snapshot(now(),a).rounds[2].weeklyComparison;
 assert.equal(group(),undefined);
 for(const s of [scopes(),scopes('example','example')]){
  l.actual.failed(s,now());
  assert.equal(group().count,4);assert.equal(group().actual,1.82908);
  assert.equal(group().direction,'updated');
  assert.equal(l.snapshot(now(),a).official.stale,true);
 }
 l.actual.failed(scopes('example',null,3),now());
 assert.equal(group(),undefined);
 for(const v of [scopes('other'),scopes('example','changed'),scopes('example',null,5),null,undefined]){
  l.actual.failed(v,now());assert.equal(group(),undefined);
  assert.equal(l.actual.summary(a).percent,null);
 }
 l.actual.failed(scopes(),now()+8*86400000);assert.equal(group(),undefined);
 raw.at(-1).cacheProof.stamp='0'.repeat(64);
 l.actual.failed(scopes(),now());assert.equal(group(),undefined);
});

test('an old journal gains an offline binding from a successful identical reading once, without a new boundary',()=>{
 const saved=[],u=new ActualUsage(true,{append:(at,p)=>saved.push(p)});
 const p=reading(20,.4),old=JSON.parse(JSON.stringify(p));delete old.cacheProof;
 const scopes=()=>cacheScopes([{thread_id:a,created_at:iso(1)}],'example');
 u.add(old,now(),false);u.failed(scopes(),now());assert.equal(u.summary(a).percent,null);
 u.update([p],now());u.update([reading(20,.4)],now());assert.equal(saved.length,1);
 assert.equal(u.history.get(a).length,1);
 u.failed(scopes(),now());assert.equal(u.summary(a).percent,.4);
 assert.equal(u.summary(a).asOf,at(20));
 assert.equal(u.summary(a).revised,false);
});

test('header counts complete groups once, keeping clipped groups and unassigned cumulative usage out of the sum',()=>{
 const l=ledger();
 log(l,a,'one',10,20,35);log(l,a,'two',22,26,25);log(l,a,'three',27,28,5);
 log(l,a,'later',45,48,10);log(l,b,'parallel',10,15,10);
 l.actual=usage(partial(5,2),partial(30,2.25));
 const q=l.snapshot(now(),a,{limit:1});
 const table=q.official.table;
 assert.equal(table.count,3);assert.equal(table.settled,3);assert.equal(table.actual,.25);
 assert.equal(q.official.percent,2.25);
 const turns=l.accounting.intervals.filter(t=>t.source===a);
 const groups=new Map(turns.map(t=>[t.key,{anchorId:a+':two'}]));
 groups.set(a+':two',{anchorId:a+':two',count:4,actual:1.25});
 const clipped=l.actual.tableSummary(a,turns,l.estimates,groups,null,now()-8*86400000);
 assert.equal(clipped.settled,0);assert.equal(clipped.actual,null);
 l.actual.failed(null,now());
 assert.equal(l.snapshot(now(),a).official.table,undefined);
});
