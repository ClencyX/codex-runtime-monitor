import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QuotaLedger,QuotaMonitor} from './quota.mjs';
import {ActualUsage,usagePoints,cacheScopes} from './quota-actual.mjs';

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
  account,plan,now(),()=>coverage)[0];
}
const turn=(s,e)=>({source:a,key:a+':'+s,start:at(s),end:e==null?null:at(e),status:e==null?'running':'completed'});
function usage(...points){
 const u=new ActualUsage(true);
 for(const p of points)u.update([p],now());
 return u;
}
function ledger(){
 const l=new QuotaLedger({since:at(0),now,actualEnabled:true});
 for(const [s,value] of [[1,0],[100,1]])l.addPoint('weekly',{at:at(s),origin:'official',available:true,used:value,resetAt:at(604800)});
 return l;
}
function log(l,source,id,s,e,amount,root=id,internal=false){
 l.observe(source,event('task_started',s,id,{root_turn_id:root}),internal);
 if(amount!=null)l.observe(source,tokens(source,id,s+0.5,amount,root),internal);
 l.observe(source,event('task_complete',e,id),internal);
}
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
 assert.equal(q.official.reference.count,1);assert.equal(q.official.reference.actual,0.6);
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
test('reverse changes land on old turns across pages, leaving the current reference intact',()=>{
 const l=ledger();
 log(l,a,'one',10-width,15-width,40);log(l,a,'two',20-width,25-width,60);
 log(l,a,'three',31-width,39-width,20);log(l,a,'kept',-100,-80,100);
 l.actual=usage(partial(5,3),partial(30,2.75),partial(40,2.25));
 const get=offset=>l.snapshot(now(),a,{limit:1,offset});
 assert.equal(get(0).official.reference.count,1);assert.equal(get(0).official.reference.actual,2.25);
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
 assert.equal(get(0).official.table.settled,0);
 assert.equal(get(0).official.table.actual,null);
 assert.equal(get(0).official.table.count,1);
  const full=get(0).turnTotals;
  assert.deepEqual([full.count,full.settled,full.actual],[4,3,0.75]);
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
test('a historical lifetime total stays out of the actual bill and must fit the lookback',()=>{
 const l=ledger();log(l,a,'history',-300,-100,12);
 l.actual=usage(reading(25,2.78,{created:-500}));
 const q=l.snapshot(now(),a);
 assert.equal(q.official.reference.kind,'historical');assert.equal(q.official.reference.actual,2.78);
 assert.equal(q.official.reference.toAt,at(25));assert.equal(q.official.reference.delayMinutes,undefined);
 assert.equal(q.rounds[0].weeklyActual.percent,null);assert.equal(q.official.comparison,null);
 l.actual=usage(reading(25,2.78,{created:-170*3600}));
 assert.equal(l.snapshot(now(),a).official.reference,undefined);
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
