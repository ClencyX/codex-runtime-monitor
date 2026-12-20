import test from 'node:test';
import assert from 'node:assert/strict';
import {QuotaLedger} from './quota.mjs';

const source='11111111-1111-4111-8111-111111111111';
const child='22222222-2222-4222-8222-222222222222';
const scope='a'.repeat(64);
const hour=3600000,day=24*hour,base=Date.UTC(2026,0,5),at=h=>base+h*hour;
const now=at(48),cycle=base+7*day;

function ledger(complete=true){
 const l=new QuotaLedger({now:()=>now,since:base-15*day,actualEnabled:true});
 if(complete)l.actual.complete.add(source);
 return l;
}
function turn(l,id,start,end,s=source){
 l.restore({type:'task',source:s,turn:id,start:at(start),end:end==null?null:at(end),
  status:end==null?'running':'completed'});
 l.estimates=null;
}
function point(h,percent,opts={}){
 return {type:'thread-usage',source,scope,createdAt:base,cycle,coveredFrom:0,grouped:false,
  status:'available',asOf:at(h),at:at(h)+100,percent,...opts};
}
function query(l,...points){
 for(const p of points)l.actual.update([p],now);
 return l.snapshot(now,source);
}
const result=q=>[q.turnTotals.settled,q.turnTotals.actual];

test('two flat warm cutoffs and repeated polls do not settle a late posting',()=>{
 const l=ledger();
 turn(l,'one',1,2);
 const a=point(4.30,30.558034),b=point(6.23,30.558034);
 const q=query(l,a,b,{...b,at:at(24)});
 assert.equal(q.official.asOf,b.asOf);
 assert.equal(q.official.fetchedAt,at(24));
 assert.equal(q.official.percent,b.percent);
 assert.equal(q.official.quiet.tier,0);
 assert.deepEqual(result(q),[0,null]);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 assert.equal(q.rounds[0].weeklyActual.lowerBound,b.percent);
 assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.official.comparison,null);
 assert.deepEqual(q.official.intervals,[]);
 assert.equal(q.official.table.settled,0);
 assert.equal(l.actual.readings(source).length,2);
 assert.deepEqual(result(l.snapshot(now+day,source)),[0,null]);
 const d=point(8.14,32.033874),mature=query(l,d);
 assert.equal(mature.official.quiet.tier,1);
 assert.deepEqual(result(mature),[1,d.percent]);
 assert.equal(mature.rounds[0].weeklyActual.percent,d.percent);
 assert.equal(query(l,{...d,at:now}).official.quiet.tier,1);
 assert.equal(query(l,point(9,d.percent)).official.quiet.tier,2);
 assert.deepEqual(l.actual.readings(source).map(p=>p.percent),[a.percent,b.percent,d.percent,d.percent]);
});

test('the six and eight hour boundaries are inclusive and use the latest linked worker end',()=>{
 const l=ledger();
 turn(l,'main',1,2);
 l.register({id:child,parentId:source},false);
 turn(l,'worker',1.5,4,child);
 l.link(l.tasks.get(child+':worker'),'main',false,false);
 turn(l,'other',3,null,'unrelated');
 const early=query(l,point(9,1,{asOf:at(10)-1,at:at(10)}));
 assert.equal(early.official.quiet.tier,0);
 assert.deepEqual(result(early),[0,null]);
 assert.equal(query(l,point(10,1)).official.quiet.tier,1);
 assert.equal(query(l,point(12,1.1)).official.quiet.tier,2);
 assert.deepEqual(result(query(l)),[1,1.1]);
 const first=ledger();turn(first,'only',1,2);
 assert.equal(query(first,point(10,2)).official.quiet.tier,2);
});

test('new activity cannot split mature groups or claim older delayed postings as a minimum',()=>{
 const l=ledger();
 turn(l,'one',1,2);turn(l,'two',3,4);
 const prior=query(l,point(6,1),point(10,2.5),point(11,2.5));
 assert.deepEqual(result(prior),[2,2.5]);
 turn(l,'three',12,13);turn(l,'four',16,17);
 const warm=query(l,point(14,3.1),point(21,4.1));
 assert.deepEqual(result(warm),[2,2.5]);
 assert.deepEqual(warm.rounds.slice(2).map(r=>r.weeklyComparison),prior.rounds.map(r=>r.weeklyComparison));
 assert.equal(warm.official.percent,4.1);
 assert.equal(warm.official.quiet.settledAsOf,at(11));
 for(const r of warm.rounds.slice(0,2)){
  assert.equal(r.weeklyActual.reason,'posting');
  assert.equal(r.weeklyActual.count,2);
  assert.equal(r.weeklyActual.lowerBound,undefined);
  assert.equal(r.weeklyComparison,undefined);
 }
 const q=query(l,point(23,4.1));
 assert.deepEqual(result(q),[4,4.1]);
 assert.equal(q.rounds[0].weeklyComparison.count,2);
 assert.equal(q.rounds[0].weeklyComparison.anchorId,q.rounds[1].weeklyComparison.anchorId);
 assert.deepEqual(q.rounds.slice(2).map(r=>r.weeklyComparison),prior.rounds.map(r=>r.weeklyComparison));
});

test('a continuous sequence stays together across pages and settles at the first mature cutoff',()=>{
 const l=ledger();
 for(let i=0;i<25;i++){
  turn(l,'t'+i,i+.1,i+.2);
  l.actual.update([point(i+.4,i+1)],now);
 }
 const q=l.snapshot(now,source,{offset:10,limit:5});
 assert.deepEqual(result(q),[0,null]);
 assert.equal(q.roundPage.total,25);
 assert.equal(q.roundPage.continuation,undefined);
 assert.ok(q.rounds.every(r=>r.weeklyActual.reason==='posting' && r.weeklyActual.count===25 &&
   r.weeklyActual.lowerBound===25 && !r.weeklyComparison));
 assert.equal(q.official.comparison,null);
 const after=query(l,point(31,26));
 assert.deepEqual(result(after),[25,26]);
 assert.equal(after.rounds[0].weeklyComparison.count,25);
 assert.equal(l.snapshot(now,source,{offset:10,limit:2}).roundPage.continuation.count,25);
});

test('a running turn and a partial report inside the 45-minute margin keep the old group intact',()=>{
 const l=ledger(),p=(h,n)=>point(h,n,{status:'partial',createdAt:base-10*day});
 turn(l,'old',1,2);
 const first=query(l,p(10,1));
 assert.deepEqual(result(first),[1,1]);
 turn(l,'live',12,null);
 const active=query(l,p(12.25,1.5),p(22,2));
 assert.deepEqual(result(active),[1,1]);
 assert.equal(active.official.quiet.tier,0);
 assert.equal(active.official.reference,undefined);
 assert.equal(active.rounds[0].weeklyActual.reason,'posting');
 assert.equal(active.rounds[0].weeklyActual.lowerBound,undefined);
 turn(l,'live',12,23);
 const early=query(l,p(28,2));
 assert.deepEqual(result(early),[1,1]);
 const mature=query(l,p(29,2));
 assert.deepEqual(result(mature),[2,2]);
 assert.equal(mature.rounds[0].weeklyComparison.direction,'forward');
});

test('equal totals require the same covered turns, scope and independent cutoff for confirmation',()=>{
 for(const change of [{grouped:true},{scope:'b'.repeat(64)},{status:'partial'}]){
  const l=ledger();turn(l,'one',1,2);
  assert.equal(query(l,point(8,1),point(9,1,change)).official.quiet.tier,1);
 }
 const l=ledger(),p=h=>point(h,1,{createdAt:base-10*day,status:'partial'});
 turn(l,'old',-160.5,-160.4);turn(l,'current',1,2);
 const q=query(l,p(8),p(9));
 assert.equal(q.official.quiet.tier,1);
 const gap=ledger();turn(gap,'one',1,2);
 assert.equal(query(gap,point(8,1),point(8.5,null,{status:'unavailable'}),point(9,1)).official.quiet.tier,1);
});

test('a single inconsistent initial reading cannot displace a confirmed total; confirmation can',()=>{
 const l=ledger();turn(l,'one',1,2);
 const held=query(l,point(8,1),point(8.25,1),point(8.5,1.25));
 assert.equal(held.official.percent,1.25);
 assert.equal(held.official.quiet.tier,1);
 assert.equal(held.official.quiet.settledAsOf,at(8.25));
 assert.deepEqual(result(held),[1,1]);
 const next=query(l,point(9,1.25));
 assert.equal(next.official.quiet.tier,2);
 assert.deepEqual(result(next),[1,1.25]);
 const correction=query(l,point(10,.5));
 assert.equal(correction.official.revised,true);
 assert.deepEqual(result(correction),[0,null]);
});

test('no lower bound from a baseline, unknown coverage, an empty posting or cached evidence',()=>{
 for(const kind of ['baseline','coverage','zero','stale','partial','reset']){
  const l=ledger(kind!=='coverage');
  turn(l,'one',1,2);
  if(kind==='baseline')query(l,point(.5,1));
  query(l,point(3,kind==='zero'?0:1.5,kind==='partial'?{status:'partial'}:kind==='reset'?{createdAt:base-day}:{}));
  if(kind==='stale')l.actual.failed(new Map([[source,scope]]),now);
  const q=query(l);
  assert.deepEqual(result(q),[0,null],kind);
  assert.equal(q.rounds[0].weeklyActual.lowerBound,undefined,kind);
  assert.equal(q.rounds[0].weeklyActual.reason,'posting',kind);
  assert.equal(l.snapshot(now,source,null,false,false).rounds[0].weeklyActual.reason,'incomplete');
 }
});

test('an unverified login and an unavailable batch never release pending amounts',()=>{
 const l=ledger();turn(l,'one',1,2);
 query(l,point(4,1));
 l.actual.failed(new Map([[source,'different']]),now);
 assert.equal(query(l).official.percent,null);
 const gap=query(l,point(12,null,{status:'unavailable'}));
 assert.equal(gap.official.status,'unavailable');
 assert.equal(gap.official.quiet,undefined);
 assert.deepEqual(result(gap),[0,null]);
});

test('a verified restart replays immutable readings without letting wall time mature them',()=>{
 const original=ledger();turn(original,'one',1,2);
 query(original,point(8,3));turn(original,'two',10,11);query(original,point(12,4));
 const saved=structuredClone(original.actual.readings(source));
 const cold=ledger();turn(cold,'one',1,2);turn(cold,'two',10,11);
 for(const p of saved)cold.restore(p);
 assert.deepEqual(result(query(cold)),[0,null]);
 cold.actual.failed(new Map([[source,scope]]),now);
 const q=query(cold);
 assert.equal(q.official.stale,true);
 assert.deepEqual(result(q),[1,3]);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 assert.deepEqual(saved,cold.actual.readings(source));
 assert.deepEqual(result(query(cold,point(17,4))),[2,4]);
});

test('historical references retain their original owner and count while a new turn is posting',()=>{
 const l=ledger();turn(l,'old',-6,-5);
 const p=(h,n)=>point(h,n,{createdAt:at(-9)});
 const before=query(l,p(3,1));
 assert.equal(before.official.reference.assigned,true);
 turn(l,'warm',8,9);
 for(const q of [query(l),query(l,p(10,2)),l.snapshot(now,source,{offset:1,limit:1})]){
  assert.deepEqual(result(q),[1,1]);
  assert.equal(q.turnTotals.count,2);
  assert.deepEqual(q.official.reference,before.official.reference);
  assert.equal(q.official.comparison,null);
  assert.equal(q.official.table.actual,null);
 }
 assert.equal(query(l).rounds[0].weeklyActual.reason,'posting');
});

test('an intervening gap does not split old evidence or create a new exact difference',()=>{
 const l=ledger();turn(l,'old',1,2);turn(l,'warm',10,11);
 const q=query(l,point(8,2),point(9,null,{status:'unavailable'}),point(12,2.5));
 assert.deepEqual(result(q),[1,2]);
 const next=query(l,point(18,3));
 assert.equal(next.rounds[0].weeklyActual.percent,null);
 assert.equal(next.rounds[0].weeklyComparison,undefined);
 assert.deepEqual(result(next),[1,2]);
});

test('an unselected ledger cannot borrow a quiet cutoff from a different session',()=>{
 const l=ledger();turn(l,'old',1,2);turn(l,'recent',7,8,child);
 l.actual.complete.add(child);
 l.actual.update([point(9,2),point(9,3,{source:child})],now);
 const q=l.snapshot(now);
 assert.deepEqual(result(q),[1,2]);
 assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.rounds[1].weeklyActual.percent,2);
});

test('discarding a warm amount cannot bridge a status, cycle, or account break',()=>{
 for(const change of [{status:'partial'},{cycle:null},{cycle:cycle-hour},{scope:'b'.repeat(64)}]){
  const l=ledger(false);turn(l,'one',1,2);
  const warm=point(3,1,change);
  const q=query(l,point(.5,0),warm,point(9,2));
  assert.deepEqual(result(q),[0,null]);
  assert.equal(q.rounds[0].weeklyActual.percent,null);
  assert.deepEqual(l.actual.readings(source)[1],warm);
 }
});

function resetWithWork(){
 const l=ledger();turn(l,'old',1,2);turn(l,'fresh1',13,14);turn(l,'fresh2',16,17);
 const reset=at(12),renewed=reset+7*day;
 for(const [at,used,resetAt] of [[reset-30000,95,cycle],[reset,0,renewed],[reset+30000,0,renewed]])
  l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
 return {l,renewed,fresh:(h,n,opts)=>point(h,n,{cycle:renewed,...opts})};
}

test('an equal first receipt after a verified reset preserves the old balance without settling warm work',()=>{
 const {l,renewed}=resetWithWork(),prior=point(10,2);
 const warm=query(l,prior,point(15,2,{cycle:renewed}),point(19,3,{cycle:renewed}));
 assert.deepEqual(result(warm),[1,2]);
 assert.equal(warm.rounds[0].weeklyActual.count,2);
 assert.equal(warm.rounds[0].weeklyActual.lowerBound,undefined);
 const final=query(l,point(24,4,{cycle:renewed}));
 assert.equal(final.official.percent,4);
 assert.equal(final.official.quiet.tier,1);
 assert.deepEqual(result(final),[3,4]);
 const [b,a,old]=final.rounds;
 assert.deepEqual(old.weeklyComparison,warm.rounds[2].weeklyComparison);
 assert.equal(b.weeklyComparison.count,2);
 assert.equal(b.weeklyComparison.actual,2);
 assert.equal(b.weeklyComparison.direction,'updated');
 assert.equal(a.weeklyComparison.anchorId,b.id);
 assert.equal(a.weeklyActual.percent,null);
 assert.equal(b.weeklyActual.percent,null);
 assert.equal(final.official.comparison,null);
 assert.equal(final.official.table.actual,2);
 assert.equal(final.official.table.settled,2);
 assert.deepEqual(l.actual.readings(source).map(p=>[p.asOf,p.percent]),[[10,2],[15,2],[19,3],[24,4]].map(([h,n])=>[at(h),n]));
 const page=l.snapshot(now,source,{offset:1,limit:1});
 assert.deepEqual(page.turnTotals,final.turnTotals);
 assert.equal(page.roundPage.continuation.actual,2);
 const clean=ledger();turn(clean,'old',1,2);turn(clean,'new',13,14);
 for(const p of l.samples.weekly)clean.addPoint('weekly',{...p});
 const ok=query(clean,prior,point(12.5,2,{cycle:renewed}),point(15,3,{cycle:renewed}),point(21,4,{cycle:renewed}));
 assert.deepEqual(result(ok),[2,4]);
 assert.equal(ok.rounds[0].weeklyActual.percent,2);
});

test('only a high confidence previous balance qualifies, including two matching mature cutoffs',()=>{
 for(const hours of [[9],[8,9],[10]]){
  const {l,fresh}=resetWithWork();
  const q=query(l,...hours.map(h=>point(h,2)),fresh(15,2),fresh(19,3),fresh(24,4));
  if(hours.length===1 && hours[0]===9){
   assert.deepEqual(result(q),[1,2]);
   assert.ok(q.rounds.slice(0,2).every(r=>!r.weeklyComparison && r.weeklyActual.percent===null));
  }else assert.deepEqual(result(q),[3,4]);
 }
});

test('a rounded match, missing or incompatible first reading and a warm revision cannot prove continuity',()=>{
 for(const change of [{percent:2.000001},{percent:1.999999},{status:'partial'},{grouped:true},
    {status:'unavailable',percent:null},{cycle:null},
    {scope:'c'.repeat(64)},{createdAt:at(-1),scope:'d'.repeat(64)}]){
  const {l,fresh}=resetWithWork();
  const q=query(l,point(10,2),fresh(15,2,change),fresh(19,2),fresh(24,4));
  assert.ok(q.rounds.slice(0,2).every(r=>!r.weeklyComparison),JSON.stringify(change));
 }
 // A provisional response is never journalled. It cannot stand in for
 // an unchanged receipt if the first verified reading already increased.
 const {l,fresh}=resetWithWork();
 const noMatch=query(l,point(10,2),fresh(15,2,{provisional:true}),fresh(19,3),fresh(24,4));
 assert.deepEqual(result(noMatch),[1,2]);
 assert.equal(l.actual.readings(source).some(p=>p.asOf===at(15)),false);
 for(const change of [{percent:2.5},{status:'unavailable',percent:null},{grouped:true},{status:'partial'}]){
  const {l,fresh}=resetWithWork();
  const q=query(l,point(10,2),fresh(15,2),fresh(18,3),fresh(19,3,change),fresh(24,4));
  assert.deepEqual(result(q),[1,2],JSON.stringify(change));
 }
});

test('gaps in task coverage, work near reset and unverifiable worker ownership block inheritance',()=>{
 for(const variant of ['later','crossing','worker','missing','coverage','truncated']){
  const {l,fresh}=resetWithWork();
  if(variant==='later')turn(l,'extra',11,11.5);
  if(variant==='crossing')turn(l,'extra',11,12.5);
  if(variant==='coverage')l.actual.complete.delete(source);
  if(variant==='truncated')l.actual.truncatedAt=base;
  if(variant==='worker'||variant==='missing'){
   l.register({id:child,parentId:source},false);
   turn(l,'worker',11,12.5,child);
   if(variant==='worker')l.link(l.tasks.get(child+':worker'),'old',false,false);
  }
  const q=query(l,point(10,2),fresh(15,2),fresh(24,4));
  assert.ok(q.rounds.filter(r=>r.turnId.startsWith('fresh')).every(r=>!r.weeklyComparison),variant);
 }
});

test('the new group needs six hours after its last worker and a positive posting, including later corrections',()=>{
 const {l,fresh}=resetWithWork();
 l.register({id:child,parentId:source},false);
 turn(l,'worker',16.5,19,child);
 l.link(l.tasks.get(child+':worker'),'fresh2',false,false);
 const warm=query(l,point(10,2),fresh(15,2),fresh(24,2));
 assert.equal(warm.official.quiet.tier,0);
 assert.equal(warm.rounds[0].weeklyActual.reason,'posting');
 assert.deepEqual(result(warm),[1,2]);
 const flat=query(l,fresh(25,2));
 assert.equal(flat.official.quiet.tier,1);
 assert.deepEqual(result(flat),[1,2]);
 const paid=query(l,fresh(26,4));
 assert.deepEqual(result(paid),[3,4]);
 assert.deepEqual(paid.official.intervals,[]);
 assert.deepEqual(query(l).official.intervals,[]);
 const more=query(l,fresh(28,5));
 assert.deepEqual(result(more),[3,5]);
 assert.equal(more.rounds[0].weeklyComparison.actual,3);
 const revised=query(l,fresh(29,4.5));
 assert.equal(revised.official.revised,true);
 assert.deepEqual(result(revised),[1,2]);
});

test('later independent differences stay separate and a second reset never charges the same balance twice',()=>{
 const {l,renewed,fresh}=resetWithWork();
 turn(l,'later',27,28);
 const q=query(l,point(10,2),fresh(15,2),fresh(24,4),fresh(36,5));
 assert.deepEqual(result(q),[4,5]);
 assert.equal(q.rounds[0].weeklyComparison.actual,1);
 assert.equal(q.rounds[0].weeklyComparison.direction,undefined);
 assert.equal(q.rounds[1].weeklyComparison.actual,2);
 const reset=at(37),next=reset+7*day;
 for(const [at,used,resetAt] of [[reset-30000,5,renewed],[reset,0,next],[reset+30000,0,next]])
  l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
 const nextBatch=point(45,5,{cycle:next});
 const after=query(l,nextBatch);
 assert.deepEqual(result(after),[4,5]);
 assert.deepEqual(after.rounds.map(r=>r.weeklyComparison),q.rounds.map(r=>r.weeklyComparison));
 const cold=ledger();
 for(const p of l.samples.weekly)cold.addPoint('weekly',{...p});
 for(const r of l.tasks.values())cold.restore({type:'task',source,turn:r.turn,start:r.start,end:r.end,status:r.status});
 const receipts=structuredClone(l.actual.readings(source));
 for(const p of receipts)cold.restore(p);
 assert.deepEqual(result(query(cold,nextBatch)),[4,5]);
 assert.deepEqual(cold.actual.readings(source),receipts);
});

function missingAfterReset(){
 const l=ledger(),reset=at(12),renewed=reset+7*day;
 for(const [at,used,resetAt] of [[reset-30000,95,cycle],[reset,0,renewed],[reset+30000,0,renewed]])
  l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
 turn(l,'old-a',1,2);turn(l,'old-b',2.5,3);turn(l,'new',25,26);
 const before=query(l,point(10,.21279),point(21,.21279,{cycle:renewed}));
 assert.deepEqual(result(before),[2,.21279]);
 const gap=h=>point(h,null,{cycle:renewed,status:'unavailable'});
 return {l,gap,renewed};
}

test('a missing row preserves a separately closed period without supplying a new charge or floor',()=>{
 const {l,gap,renewed}=missingAfterReset();
 for(const t of [27,28]){
  const q=query(l,gap(t));
  assert.deepEqual(result(q),[2,.21279]);
  assert.equal(q.official.status,'unavailable');
  assert.equal(q.official.asOf,at(t));
  assert.equal(q.official.percent,null);
  assert.equal(q.official.comparison,null);
  assert.equal(q.rounds[0].weeklyActual.reason,'posting');
  assert.equal(q.rounds[0].weeklyActual.lowerBound,undefined);
  assert.equal(l.snapshot(now,source,{offset:2,limit:1}).roundPage.continuation.actual,.21279);
 }
 assert.equal(query(l,gap(33)).rounds[0].weeklyActual.reason,'unavailable');
 const after=query(l,point(35,.6,{cycle:renewed}));
 assert.deepEqual(result(after),[2,.21279]);
 assert.equal(after.rounds[0].weeklyActual.percent,null);
 assert.equal(l.actual.readings(source).filter(p=>p.status==='unavailable').length,3);
});

test('an empty first batch in a verified new period cannot cancel an earlier confirmed amount',()=>{
 const {l,gap}=missingAfterReset();
 const prior=l.actual.readings(source)[0];
 const fresh=ledger();
 for(const p of l.samples.weekly)fresh.addPoint('weekly',{...p});
 turn(fresh,'old-a',1,2);turn(fresh,'old-b',2.5,3);turn(fresh,'new',25,26);
 const q=query(fresh,prior,gap(28));
 assert.deepEqual(result(q),[2,.21279]);
 assert.equal(q.official.percent,null);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 assert.equal(q.rounds[0].weeklyActual.lowerBound,undefined);
});

test('missing readings do not bridge changed identity, invalid cutoffs, cycle or grouping',()=>{
 for(const change of [{scope:'d'.repeat(64)},{createdAt:at(-1)},{grouped:true},
  {cycle:null},{asOf:at(20)},{provisional:true}]){
  const {l,gap}=missingAfterReset();
  const q=query(l,{...gap(28),...change});
  assert.deepEqual(result(q),[0,null],JSON.stringify(change));
  assert.ok(q.rounds.every(r=>r.weeklyActual.reason!=='posting'));
 }
 const {l,gap}=missingAfterReset();
 query(l,gap(28));
 assert.deepEqual(result(l.snapshot(now,source,null,false,false)),[0,null]);
});
