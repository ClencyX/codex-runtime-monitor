import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {QuotaJournal} from './quota-journal.mjs';
import {QuietInferences,independentWindow} from './quota-conditional.mjs';
import {QuotaLedger,QuotaMonitor} from './quota.mjs';
import {independentGroup} from './quota-reconcile.mjs';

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

test('a confirmed forward term crosses a reset only with a verified flat carry',()=>{
 const oldCycle=at(150),nextCycle=at(183);
 const oldPoint=(i,n)=>point(i,n,{cycle:oldCycle,status:'partial',createdAt:at(-170)});
 function witness(reset,change=0){
  let saved=[];
  const journal={writeTerms:t=>saved=structuredClone(t)};
  const l=ledger();
  l.now=()=>at(21);
  l.inferences=new QuietInferences(journal,l.now());
  turn(l,'before',-22,-21);
  turn(l,'old',1,2);
  const receipts=[oldPoint(0,1),oldPoint(10,1.35),oldPoint(13,1.35),
   {...oldPoint(18,1.35+change),cycle:nextCycle}];
  for(const p of receipts)l.actual.update([p],l.now());
  const groups=new Map([[source+':old',{anchorId:source+':old',count:1,direction:'forward',
   firstAt:at(0),lastAt:at(10),before:1,after:1.35,actual:.35}]]);
  const family=[['before',-22],['old',1]].map(([id,start])=>({key:source+':'+id,source,
   start:at(start),end:at(start+1),status:'completed'}));
  const resets=reset?[{from:at(15),through:at(14),oldCycle,cycle:nextCycle}]:[];
  l.inferences.project({source,groups,now:l.now(),delay:l.quietMs,raw:l.actual,active:receipts.at(-1),
   periods:[],floor:at(-300),family,shown:family,resets});
  return saved;
 }
 const [t]=witness(true);
 assert.equal(t.amount,.35);
 assert.deepEqual(t.ids,[source+':old']);
 assert.equal(t.cycle,nextCycle);
 assert.deepEqual(witness(false),[]);
 assert.deepEqual(witness(true,.3),[]);
});

// The first two samples confirm the old turn. Later both endpoints age
// out of the raw journal before that turn's boundary leaves the ledger.
function equationReplay(journal,h,readings,{end=2,extra=false,split=false}={}){
 const l=ledger();
 l.inferences=new QuietInferences(journal,at(h));
 l.now=()=>at(h);
 turn(l,'old',1,end);
 if(extra)turn(l,'newly-seen',3,4);
 for(const [id,s] of [['early',35],['a',50],['b',52],['later',100]])if(s<h)turn(l,id,s,s+1);
 if(split)turn(l,'another',103,104);
 for(const [i,n,overrides] of readings)l.actual.update([point(i,n,{
  cycle:at(180),status:'partial',createdAt:at(-170),...overrides})],l.now());
 return {l,q:l.snapshot(l.now(),source)};
}
const original=[[15,.35],[17,.35]];
const later=[[45,1],[62,3.5],[64,3.5],[171,4.1],[172,4.1]];

test('historical equations survive expiry and restart, only adding individually identifiable estimates',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'quota-equation-'));
 try{
  const first=new QuotaJournal(home,at(19));
  equationReplay(first,19,original);
  assert.equal(first.readTerms().length,1);
  assert.doesNotMatch(JSON.stringify(first.readTerms()),/percent|tokens|title|prompt|estimate/);
  const journal=new QuotaJournal(home,at(211));
  const {q,l}=equationReplay(journal,211,later);
  const c=q.official.conditional;
  assert.deepEqual(c.values.map(v=>v.id),c.ids);
  assert.ok(Math.abs(c.values[0].amount-.65)<1e-9);
  assert.ok(Math.abs(c.values[1].amount-.95)<1e-9);
  assert.ok(Math.abs(c.amount-1.6)<1e-9);
  assert.deepEqual(l.snapshot(at(211),source,{offset:1,limit:1}).official.conditional,c);
  const control=equationReplay(null,211,later).q;
  delete c.values;
  assert.deepEqual(q,control);
  assert.deepEqual(result(q),[2,2.5]);
  assert.ok(journal.readTerms().every(t=>t.ids.every(id=>!c.ids.includes(id))));
  l.inferences.expire(at(440));
  assert.deepEqual(journal.readTerms(),[]);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

test('an unchanged window can show the earlier estimate across a cycle change without a reset timestamp',()=>{
 let terms=[],proofs=[];
 equationReplay({writeTerms:t=>terms=t},19,original);
 const journal={readTerms:()=>structuredClone(terms),writeQuiet:p=>proofs=p};
 const before=[...later,[173,4.1,{cycle:null}]];
 const old=equationReplay(journal,211,before).q.official.conditional;
 const newer={cycle:at(341.5)};
 const after=[...before,[174,4.1,newer]];
 assert.equal(old.asOf,at(173));
 assert.equal(old.values.length,2);
 // No stored display proof is needed on a cold restart.
 const {l,q}=equationReplay(journal,211,after);
 assert.deepEqual(l.timelines.resets,[]);
 assert.deepEqual(q.official.conditional,{...old,historical:true});
 assert.equal(q.official.asOf,at(174));
 assert.deepEqual(result(q),[2,2.5]);
 assert.equal(proofs[0].asOf,at(173));
 const restart={readQuiet:()=>structuredClone(proofs),readTerms:journal.readTerms};
 assert.deepEqual(equationReplay(restart,211,after).q,q);
 assert.deepEqual(l.snapshot(at(211),source,{offset:2,limit:1}).official.conditional,q.official.conditional);
 // A normal settlement in the new cycle supersedes the historical display.
 const settled=equationReplay(restart,211,[...after,[175,4.1,newer]]).q;
 assert.equal(settled.official.conditional,undefined);
 assert.deepEqual(result(settled),[4,4.1]);
});

test('a later cycle alone never creates an estimate or carries it through incompatible readings',()=>{
 const newer={cycle:at(341.5)},same=[174,4.1,newer],old=[...later,[173,4.1,{cycle:null}]];
 const cases=[
  [...later.slice(0,-1),same],
  [...old,[174,4.100001,newer]],
  [...old,[174,4.1,{cycle:at(341)}]],
  [...old,[174,4.1,{...newer,scope:'f'.repeat(64)}]],
  [...old,[174,4.1,{...newer,grouped:true}]],
  [...old,[174,4.1,{...newer,coveredFrom:null}]],
  [...old,[173.25,4.2,{cycle:null}],same]
 ];
 for(const points of cases)assert.equal(equationReplay(null,211,points).q.official.conditional,undefined,JSON.stringify(points.at(-1)));
 // A gap has no value to subtract. Independently confirmed, older amounts
 // stay historical whether the following account period is known or not.
 const prior=equationReplay(null,211,old).q.official.conditional;
 const gap=[173.25,null,{status:'unavailable',cycle:null}];
 for(const points of [[...old,gap],[...old,gap,same]]){
  const q=equationReplay(null,211,points).q;
  assert.deepEqual(q.official.conditional,{...prior,historical:true});
  assert.deepEqual(result(q),[2,2.5]);
 }
});

test('a group remainder never becomes an equal split or a new settlement',()=>{
 let saved=[];
 equationReplay({writeTerms:t=>saved=t},19,original);
 const journal={readTerms:()=>structuredClone(saved)};
 const {q}=equationReplay(journal,211,later,{split:true});
 const c=q.official.conditional;
 assert.equal(c.ids.length,3);
 assert.deepEqual(c.values,[{id:source+':early',amount:.65}]);
 assert.deepEqual(result(q),[2,2.5]);
 for(const opts of [{end:2.01},{extra:true}]){
  const r=equationReplay(journal,211,later,opts).q;
  assert.equal(r.official.conditional?.values,undefined);
 }
 const damaged=structuredClone(saved);
 damaged[0].amount=.1;
 assert.equal(equationReplay({readTerms:()=>damaged},211,later).q.official.conditional.values,undefined);
 // Missing before expiry, a different account, or a negative solution.
 for(const [h,points] of [[205,later],[211,later.map(([i,n])=>[i,n,{scope:'c'.repeat(64)}])],
   [211,[[45,.2],...later.slice(1)]]]){
  assert.equal(equationReplay(journal,h,points).q.official.conditional?.values,undefined);
 }
});

test('a lone, changed, unverified or interrupted observation cannot certify a term',()=>{
 for(const readings of [original.slice(0,1),[[15,.35],[17,.36]],[[15,.35],[17,.35,{cycle:null}]],
   [[15,.35],[17,.35,{provisional:true}]],[[15,.35],[16,null,{status:'unavailable'}],[17,.35]],[[15,.35],[17,.35,{cycle:at(181)}]]]){
  let saved=[];
  equationReplay({writeTerms:t=>saved=t},19,readings);
  assert.deepEqual(saved,[],JSON.stringify(readings));
 }
 const {q}=quietGap();
 assert.deepEqual(q.official.conditional.values,[{id:source+':later',amount:q.official.conditional.amount}]);
});

// The first cutoff covers an older turn which later leaves the rolling
// window. The two confirmed middle turns are the difference 3.5 - 1.
// No amount is directly attributable to the other members of the last window.
function quietGap({separated=false,b=35,d=37,earlier,amount=4.1,end=172,final=amount,options={},journal}={}){
 const l=ledger();
 l.inferences=new QuietInferences(journal,at(174));
 l.now=()=>at(174);
 turn(l,'old',1,2);
 if(separated)turn(l,'early',6,7);
 turn(l,'a',17,18);
 turn(l,'b',19,20);
 turn(l,'later',100,101);
 const reading=(h,n,opts)=>point(h,n,{cycle:at(180),status:'partial',createdAt:at(-170),...opts});
 const points=[reading(15,1),reading(b,3.5)];
 if(d)points.push(reading(d,3.5));
 if(earlier)points.push(reading(170,earlier));
 points.push(reading(171,amount),reading(end,final,options));
 for(const p of points)l.actual.update([p],l.now());
 return {l,reading,q:l.snapshot(l.now(),source)};
}

// w=172 covers [a,b] (2.5) and three later turns (1.6). At 187.25 a
// has left the window and a new turn has entered. b alone is unknown.
function movedQuiet({journal,points=[[187.25,3.1]],repeat=true,nowAt=190}={}){
 const l=ledger();
 l.now=()=>at(nowAt);
 l.inferences=new QuietInferences(journal,l.now());
 for(const [name,time] of [['old',1],['a',17],['b',19],['later1',100],['later2',102],['later3',104],['new',185]])
  turn(l,name,time,time+1);
 const rows=[[15,1],[35,3.5],[37,3.5],[171,4.1],[172,4.1]];
 if(!repeat)rows.pop();
 for(const [h,n,opt] of [...rows,...points]){
  l.actual.update([point(h,n,{cycle:at(h<180?180:348),createdAt:at(-170),status:'partial',...opt})],l.now());
 }
 return {l,q:l.snapshot(l.now(),source)};
}

test('an earlier display proof still validates when its entire known group has naturally expired',()=>{
 let saved=[];
 const journal={readQuiet:()=>structuredClone(saved),writeQuiet:p=>saved=structuredClone(p)};
 const expected=movedQuiet({journal,points:[]}).q.official.conditional;
 const original=structuredClone(saved);
 const replay=(nowAt,amount=3.5)=>{
  saved=structuredClone(original);
  return movedQuiet({journal,points:[[188.25,amount],[189.25,3.1]],nowAt}).q;
 };
 // Reopen while just one member of the old group has expired, then
 // reopen again after its last member ages out. Neither poll can invent
 // an amount or erase the only remaining proof of the unrelated subtotal.
 const partial=replay(211.5);
 assert.equal(partial.official.conditional,undefined);
 assert.deepEqual(saved,original);
 const q=movedQuiet({journal,points:[[188.25,3.5],[189.25,3.1]],nowAt:215}).q;
 assert.deepEqual(q.official.conditional,{...expected,historical:true});
 assert.equal(q.turnTotals.count,4);
 assert.equal(q.turnTotals.settled,0);
 assert.equal(replay(215,1.2).official.conditional,undefined);
 assert.equal(replay(228).official.conditional,undefined);
});

test('an unidentified period can show one complete lifetime sum without creating a weekly delta',()=>{
 const l=ledger();
 turn(l,'one',1,2);turn(l,'two',3,4);
 const read=(h,opt)=>point(h,.36,{cycle:null,...opt});
 assert.deepEqual(result(query(l,read(9.99))),[0,null]);
 const full=query(l,read(12));
 assert.deepEqual(result(full),[2,.36]);
 assert.equal(full.official.comparison,null);
 assert.equal(full.official.table.settled,0);
 assert.equal(l.actual.active.get(source).cycle,null);
 assert.equal(full.rounds[0].weeklyComparison.count,2);
 assert.equal(l.snapshot(now,source,{limit:1,offset:1}).roundPage.continuation.actual,.36);
 for(const options of [{coveredFrom:null},{coveredFrom:at(1)},{provisional:true},{stale:true},
                        {sessionReading:true},{percent:0}]){
  const other=ledger();
  turn(other,'one',1,2);
  assert.equal(result(query(other,read(12,options)))[0],0,JSON.stringify(options));
 }
 const repeated=ledger();
 turn(repeated,'one',1,2);
 assert.equal(result(query(repeated,read(8)))[0],0);
 assert.deepEqual(result(query(repeated,read(9))),[1,.36]);
 const incomplete=ledger(false);
 turn(incomplete,'one',1,2);
 assert.equal(result(query(incomplete,read(12)))[0],0);
});

test('one eight-hour partial can close a previously observed posting group without pricing new work',()=>{
 const l=ledger();
 turn(l,'a',1,2);turn(l,'b',3,4);
 const partial=(h,n,opts)=>point(h,n,{createdAt:at(-170),status:'partial',cycle:null,...opts});
 const warm=partial(5,.25,{cycle});
 const first=query(l,warm,partial(12,.4));
 assert.deepEqual(result(first),[2,.4]);
 assert.equal(first.rounds[0].weeklyComparison.basis,'window');
 assert.equal(first.rounds[0].weeklyComparison.count,2);
 assert.equal(first.official.conditional,undefined);
 assert.equal(first.official.table.settled,0);
 assert.equal(first.official.comparison,null);
 turn(l,'later',12.1,12.5);
 // The next cutoff is inside the trailing 45 minutes of the new turn.
 const later=query(l,partial(12.3,.4,{cycle}));
 assert.deepEqual(result(later),[2,.4]);
 assert.equal(later.rounds[0].weeklyComparison,undefined);
 assert.equal(later.rounds[0].weeklyActual.reason,'posting');
 assert.equal(later.rounds[1].weeklyComparison.lastAt,at(12));
 assert.equal(l.snapshot(now,source,{offset:2,limit:1}).roundPage.continuation.actual,.4);
});

test('a rested amount cannot repair missing membership, a correction or a disputed mature total',()=>{
 const partial=(h,n,opts)=>point(h,n,{createdAt:at(-170),status:'partial',cycle:null,...opts});
 for(const mode of ['alone','early','clipped','decrease','mature','revised','new-turn','worker',
                     'scope','grouped','coverage','stale','provisional','session','gap']){
  const l=ledger();
  turn(l,'a',1,2);turn(l,'b',3,4);
  const change={scope:{scope:'d'.repeat(64)},grouped:{grouped:true},coverage:{coveredFrom:null},
   stale:{stale:true},provisional:{provisional:true},session:{sessionReading:true}};
  const warm=partial(mode==='clipped'?4.25:mode==='mature'?10:5,mode==='decrease'?.5:.25,
   {cycle,...change[mode]});
  if(mode==='new-turn')turn(l,'extra',5.25,5.5);
  if(mode==='worker'){
   l.register({id:child,parentId:source},false);
   turn(l,'orphan',1,2,child);
  }
  const points=mode==='alone'?[]:[warm];
  if(mode==='gap')points.push(partial(7,null,{status:'unavailable'}));
  points.push(partial(mode==='early'?11.99:mode==='new-turn'?14:12,.4));
  if(mode==='revised')points.push(partial(14,.43));
  assert.deepEqual(result(query(l,...points)),[0,null],mode);
 }
});

test('a partial window after a simultaneous exit and entry needs two independent quiet receipts',()=>{
 const sample=(opt={},end=177)=>{
  const l=ledger();
  l.now=()=>at(191);
  turn(l,'old',10,11);turn(l,'new',175,end);
  const add=(h,n,opts)=>l.actual.update([point(h,n,{status:'partial',createdAt:at(-170),cycle:null,...opts})],l.now());
  add(170,.22,{cycle:at(175)});add(172,.22,{cycle:at(175)});
  add(186,.26);
  const before=l.snapshot(l.now(),source);
  add(188,.26,opt);
  return {before,q:l.snapshot(l.now(),source)};
 };
 const {before,q}=sample();
 assert.equal(before.official.reference.count,1);
 assert.equal(before.rounds[0].weeklyComparison,undefined);
 assert.equal(q.rounds[0].weeklyComparison.basis,'window');
 assert.equal(q.rounds[0].weeklyComparison.actual,.26);
 assert.equal(q.official.reference,undefined);
 assert.equal(q.official.table.settled,0);
 assert.deepEqual(q.rounds[1].weeklyComparison,before.rounds[1].weeklyComparison);
 assert.deepEqual(result(q),[2,.48]);
 for(const opts of [{asOf:at(186)},{scope:'d'.repeat(64)},{coveredFrom:null},{percent:.27},
                    {grouped:true},{provisional:true},{stale:true},{sessionReading:true}]){
  assert.equal(sample(opts).q.rounds[0].weeklyComparison,undefined,JSON.stringify(opts));
 }
 assert.equal(sample({},181).q.rounds[0].weeklyComparison,undefined);
});

test('an intermediate edge cut defers a proof until a complete compatible window, including restart',()=>{
 let saved=[];
 const journal={readQuiet:()=>structuredClone(saved),writeQuiet:p=>saved=structuredClone(p)};
 const expected=movedQuiet({journal,points:[]}).q.official.conditional;
 const cut=[188.25,3.5];
 const held=movedQuiet({journal,points:[cut]}).q;
 assert.equal(held.official.conditional,undefined);
 assert.equal(saved.length,1);
 const clear=movedQuiet({journal,points:[cut,[189.25,3.1]]}).q;
 assert.deepEqual(clear.official.conditional,{...expected,historical:true});
 for(const amount of [1.2,2.9]){
  // Even a partial exit cannot require a negative part of the old task.
  const bad=movedQuiet({points:[[188.25,amount],[189.25,3.1]]}).q;
  assert.equal(bad.official.conditional,undefined);
 }
});

test('a repeated independent window requires corroboration of the prior group, even after new work starts',()=>{
 const sample=({delta=0,oldCount=2,change,drop=false,tail}={})=>{
  const l=ledger();
  l.now=()=>at(194);
  for(const [id,h] of [['a',30],['b',40],['new',100],['more',102],['active',189]])turn(l,id,h,h+1);
  const points=[[20,1],[22,1],[64,3.5],[66,3.5],[186,4.1],[188,4.1]];
  if(drop)points.splice(2,1);
  if(tail)points.push(tail);
  for(const [h,n] of points)l.actual.update([point(h,n,{createdAt:at(-170),status:'partial',
   cycle:h<180?at(180):h<189?null:at(355)})],l.now());
  const family=[['old',1],['a',30],['b',40],['new',100],['more',102],['active',189]].map(([id,h])=>
   ({key:source+':'+id,source,start:at(h),end:at(h+1),status:'completed'}));
  const id=source+':b',groups=new Map([[id,{anchorId:id,retained:true,count:oldCount,actual:2.5+delta,toAt:at(41)}],
   [source+':a',{anchorId:id}]]);
  if(change)change(family);
  const raw=l.actual,active=raw.active.get(source);
  const ctx={now:l.now(),source,raw,active,groups,delay:l.quietMs,family,floor:at(-200),resets:[],
   periods:[{summary:{},quiet:{settledAsOf:at(188)}}],render:()=>({weeklyActual:{reason:'incomplete'}}),shown:family};
  ctx.window=independentWindow(ctx);
  return l.inferences.project(ctx);
 };
 const c=sample();
 assert.deepEqual(c.ids,[source+':more',source+':new']);
 assert.ok(Math.abs(c.amount-1.6)<1e-9);
 assert.equal(c.values,undefined);
 assert.deepEqual(sample({tail:[193,4.4]}),{...c,historical:true});
 for(const opts of [{delta:.01},{oldCount:3},{drop:true},{tail:[193,4]},
    {change:family=>family[1].start=at(18.5)},{change:family=>family[2].unlinked=true}])
  assert.equal(sample(opts),undefined);
});

test('a moving window keeps an independently verified quiet subtotal without using new turns as evidence',()=>{
 const original=movedQuiet({points:[]}).q.official.conditional;
 assert.equal(original.ids.length,3);
 assert.ok(Math.abs(original.amount-1.6)<1e-9);
 assert.equal(original.values,undefined);
 const points=[[187.25,3.1],[189.25,1.8]];
 const expected={...original,historical:true};
 let saved=[];
 const journal={readQuiet:()=>structuredClone(saved),writeQuiet:p=>saved=structuredClone(p)};
 const {q,l}=movedQuiet({points,journal});
 assert.deepEqual(q.official.conditional,expected);
 assert.equal(q.official.asOf,at(189.25));
 assert.equal(q.official.percent,1.8);
 assert.equal(q.official.unallocated,undefined);
 assert.deepEqual(result(q),[2,2.5]);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 for(const t of q.rounds.filter(r=>original.ids.includes(r.id))){
  assert.equal(t.weeklyComparison,undefined);
  assert.equal(t.weeklyActual.percent,null);
 }
 assert.equal(saved.length,1);
 assert.equal(saved[0].asOf,at(172));
 assert.deepEqual(l.snapshot(l.now(),source,{offset:2,limit:1}).official.conditional,expected);
 assert.deepEqual(movedQuiet({points,journal}).q,q);
 assert.deepEqual(movedQuiet({points}).q,q);
 assert.equal(movedQuiet({points,repeat:false}).q.official.conditional,undefined);
 // Once ordinary settlement covers these turns it replaces the whole estimate.
 const closed=movedQuiet({points:[[187.25,3.1],[194,1.8],[197,1.8]],journal,nowAt:198}).q;
 assert.equal(closed.official.conditional,undefined);
 assert.deepEqual(result(closed),[6,4.3]);
 assert.deepEqual(saved,[]);
});

test('a window shift cannot hide contradictory evidence or a broken receipt chain',()=>{
 const cases=[
  [[187.25,1.5]], // Below the old estimate even before adding other turns.
  [[187.25,3.1],[189.25,3.2]], // Only an exit, yet the reported amount rises.
  [[187.25,3.1],[187.5,3.2],[187.75,3.1]], // Same members changed, then reverted.
  [[187.25,3.1],[187.5,null,{status:'unavailable'}],[187.75,3.1]],
  [[186.25,3.1]], // Boundary cuts through a task.
  ...[{scope:'c'.repeat(64)},{grouped:true},{cycle:null},{cycle:at(340)},{coveredFrom:null},
      {stale:true},{provisional:true}].map(opts=>[[187.25,3.1,opts]])
 ];
 for(const points of cases){
  let proofs=[];
  const journal={readQuiet:()=>structuredClone(proofs),writeQuiet:p=>proofs=structuredClone(p)};
  assert.ok(movedQuiet({points:[],journal}).q.official.conditional);
  assert.equal(movedQuiet({points,journal}).q.official.conditional,undefined,JSON.stringify(points));
 }
});

test('a quiet difference is one conditional subtotal even across a confirmed group and separate pages',()=>{
 const {l,q}=quietGap({separated:true});
 const c=q.official.conditional;
 assert.deepEqual(c.ids,[source+':early',source+':later']);
 assert.equal(c.asOf,at(172));
 assert.ok(Math.abs(c.amount-1.6)<1e-9);
 assert.equal(c.amount,q.official.unallocated);
 assert.deepEqual(result(q),[2,2.5]);
 assert.equal(q.turnTotals.count,5);
 for(const [i,r] of q.rounds.entries()){
  const page=l.snapshot(l.now(),source,{offset:i,limit:1});
  assert.deepEqual(page.official.conditional,c);
  assert.equal(page.roundPage.quietGroup,undefined);
  if(c.ids.includes(r.id)){
   assert.equal(r.weeklyActual.reason,'unallocated');
   assert.equal(r.weeklyActual.percent,null);
   assert.equal(r.weeklyComparison,undefined);
  }
 }
 assert.equal(l.actual.readings(source).length,5);
 assert.equal(l.snapshot(l.now(),source,null,false,false).official.conditional,undefined);
});

test('a positive surplus needs independent mature cutoffs and a clean history',()=>{
 for(const args of [{b:25.99,d:27},{b:26,d:27},{b:28,d:null},{end:171},{amount:2.5},
  {amount:2.5+1e-11},{earlier:3.1},{final:3.1},{final:5.1},{end:169},
  ...[{cycle:at(190)},{coveredFrom:null},{provisional:true},{grouped:true},{scope:'f'.repeat(64)}]
   .map(options=>({options}))]){
  const {q}=quietGap(args);
  assert.equal(q.official.conditional,undefined,JSON.stringify(args));
 }
 for(const args of [{b:28,d:29},{options:{cycle:null}}])assert.ok(quietGap(args).q.official.conditional);
});

test('a newer independent settlement supersedes the quiet estimate and a revision cannot revive it',()=>{
 const {l,reading,q}=quietGap();
 assert.ok(q.official.conditional);
 l.actual.update([reading(173,5.1)],l.now());
 const revised=l.snapshot(l.now(),source);
 assert.equal(revised.official.conditional,undefined);
 assert.equal(l.inferences.proofs.size,0);
 assert.deepEqual(result(revised),[3,5.1]);
 l.actual.update([reading(174,4.1)],l.now());
 assert.equal(l.snapshot(l.now(),source).official.conditional,undefined);
});

test('a quiet display proof survives natural expiry and restart only for identical evidence',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'quota-quiet-'));
 try{
  const journal=new QuotaJournal(home,at(174));
  const {l,q}=quietGap({journal});
  const saved=journal.readQuiet(),c=q.official.conditional;
  assert.equal(saved.length,1);
  assert.deepEqual(journal.readDisplay(),[]);
  assert.doesNotMatch(JSON.stringify(saved),/title|tokens|prompt|percent/);
  const family=l.accounting.intervals.filter(t=>t.source===source);
  const groups=new Map(q.rounds.filter(t=>t.weeklyComparison).map(t=>[t.id,t.weeklyComparison]));
  const replay=(mode,h=208)=>{
   const now=at(h),raw=Object.create(l.actual);
   const points=structuredClone(l.actual.readings(source).filter(p=>p.asOf>=now-8*day));
   raw.readings=()=>points;
   const active=points.at(-1),tasks=structuredClone(family),known=structuredClone(groups);
   const entry=tasks.find(t=>t.turn==='later');
   let shown=tasks.filter(t=>t.end>=now-8*day);
   const copy=structuredClone(saved);
   switch(mode){
    case 'early':points.shift();break;
    case 'amount':active.percent+=1;break;
    case 'stale':active.stale=true;break;
    case 'cutoff':active.asOf++;break;
    case 'cycle':active.cycle=at(182);break;
    case 'account':active.scope='c'.repeat(64);break;
    case 'missing':shown=shown.filter(t=>t!==entry);break;
    case 'worker':entry.end++;break;
    case 'orphan':entry.unlinked=true;break;
    case 'new':known.set(entry.key,{anchorId:entry.key,count:1,actual:1});break;
    case 'old':known.get(source+':b').actual++;break;
    case 'receipt':points.splice(1,1);break;
    case 'damaged':copy[0].amount++;break;
    case 'truncated':raw.truncatedAt=now;break;
    case 'no-cycle':active.cycle=null;break;
   }
   raw.active=new Map([[source,active]]);
   const history=new QuietInferences({readQuiet:()=>copy},now);
   return history.project({now,source,raw,active,family:tasks,groups:known,shown,periods:[],
    floor:now-16*day,delay:l.quietMs,resets:[],render:()=>({weeklyActual:{reason:'incomplete'}})});
  };
  assert.deepEqual(replay('ok'),{...c,historical:true});
  assert.deepEqual(replay('ok',215),{...c,historical:true});
  assert.equal(replay('early',200),undefined);
  for(const mode of ['amount','stale','cutoff','cycle','account','missing','worker','orphan',
    'new','old','receipt','damaged','truncated','no-cycle'])assert.equal(replay(mode),undefined,mode);
  const restored=new QuietInferences(journal,at(208));
  restored.expire(at(228));
  assert.deepEqual(journal.readQuiet(),[]);
 }finally{fs.rmSync(home,{recursive:true,force:true});}
});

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

function resetDuringTurn({complete=true,oldAt=10,stop=27,withLater=true}={}){
 const l=ledger(complete);
 turn(l,'old',1,2);turn(l,'a',11,13);turn(l,'b',14,16.5);turn(l,'c',17,18);
 if(withLater)turn(l,'later',28,29);
 const reset=at(16),next=reset+7*day;
 for(const [at,used,resetAt] of [[reset-30000,95,cycle],[reset,0,next],[reset+30000,0,next]])
  l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
 const fresh=(h,n,opts)=>point(h,n,{cycle:next,...opts});
 const points=[point(oldAt,2),point(15,2.5),fresh(19,3),fresh(stop,6)];
 if(withLater)points.push(fresh(39,7));
 return {l,points,fresh};
}

test('two stable lifetime totals recover a gap across resets once, leaving the independent readings intact',()=>{
 const {l,points}=resetDuringTurn();
 const q=query(l,...points),[later,c,b,a,old]=q.rounds;
 assert.deepEqual(result(q),[5,7]);
 assert.equal(later.weeklyActual.percent,1);
 assert.equal(old.weeklyActual.percent,2);
 const g=c.weeklyComparison;
 assert.equal(g.direction,'crossCycle');
 assert.deepEqual([g.count,g.fromAt,g.toAt,g.before,g.after,g.actual],[3,at(10),at(27),2,6,4]);
 for(const r of [a,b,c]){
  assert.equal(r.weeklyComparison.anchorId,c.id);
  assert.equal(r.weeklyActual.percent,null);
 }
 assert.equal(q.official.comparison,null);
 assert.deepEqual([q.official.table.settled,q.official.table.actual],[1,1]);
 assert.equal(l.display.settled.has(c.id),false);
 const page=l.snapshot(now,source,{offset:2,limit:1});
 assert.deepEqual(page.roundPage.continuation,g);
 assert.deepEqual(page.turnTotals,q.turnTotals);
 assert.deepEqual(l.actual.readings(source),points);
 const cold=ledger();
 for(const r of l.tasks.values())turn(cold,r.turn,(r.start-base)/hour,(r.end-base)/hour);
 for(const p of l.samples.weekly)cold.addPoint('weekly',{...p});
 for(const p of points)cold.restore(p);
 assert.deepEqual(query(cold,points.at(-1)).rounds,q.rounds);
});

test('a whole gap can span two confirmed resets and an inferred end without splitting an amount by week',()=>{
 const {l,points}=resetDuringTurn();
 const reset=at(10.5),next=reset+7*day;
 for(const [at,used,resetAt] of [[reset-30000,90,cycle],[reset,0,next],[reset+30000,0,next]])
  l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
 l.samples.weekly.find(p=>p.at===at(16)-30000).resetAt=next;
 points[1].cycle=next;
 points.splice(1,0,point(12,2,{cycle:next}));
 const t=l.tasks.get(source+':b');
 t.status='unknown';t.end=at(17);
 const q=query(l,...points);
 assert.equal(l.timelines.resets.length,2);
 assert.deepEqual(result(q),[5,7]);
 assert.equal(q.rounds[2].endInferred,true);
 assert.equal(q.rounds[1].weeklyComparison.unconfirmed,true);
 assert.equal(q.rounds[1].weeklyComparison.actual,4);
 assert.equal(q.official.table.actual,1);
});

test('a cross-cycle estimate needs high confidence at both ends and leaves newer posting rows alone',()=>{
 const left=resetDuringTurn({oldAt:9});
 assert.deepEqual(result(query(left.l,...left.points)),[2,3]);
 const {l,points,fresh}=resetDuringTurn({stop:24,withLater:false});
 const warm=query(l,...points);
 assert.equal(warm.official.quiet.tier,1);
 assert.deepEqual(result(warm),[1,2]);
 assert.deepEqual(result(query(l,{...points.at(-1),at:at(25)})),[1,2]);
 const confirmed=query(l,fresh(25,6));
 assert.deepEqual(result(confirmed),[4,6]);
 turn(l,'new',28,29);
 const busy=query(l,fresh(30,7));
 assert.deepEqual(busy.rounds[1].weeklyComparison,confirmed.rounds[0].weeklyComparison);
 assert.equal(busy.rounds[0].weeklyActual.reason,'posting');
 assert.deepEqual(result(busy),[4,6]);
 const revised=query(l,fresh(31,5));
 assert.equal(revised.rounds.some(r=>r.weeklyComparison?.direction==='crossCycle'),false);
});

test('missing, incompatible or declining raw receipts veto a bridge even when filtered out by quiet settlement',()=>{
 for(const change of [{status:'unavailable',percent:null},{status:'partial'},{cycle:null},
    {grouped:true},{scope:'b'.repeat(64)},{createdAt:base-1000},{percent:2.4},{percent:7}]){
  const {l,points}=resetDuringTurn();
  Object.assign(points[2],change);
  const q=query(l,...points);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.direction==='crossCycle'),JSON.stringify(change));
 }
});

test('a cross-cycle sum never overrides missing history, workers, a disabled view or zero growth',()=>{
 for(const mode of ['incomplete','truncated','orphan','late','disabled','stale','zero','open','no-reset']){
  const {l,points}=resetDuringTurn({complete:mode!=='incomplete'});
  if(mode==='truncated')l.actual.truncatedAt=base;
  if(mode==='orphan'||mode==='late'){
   l.register({id:child,parentId:source},false);
   turn(l,'worker',17,21,child);
   if(mode==='late')l.link(l.tasks.get(child+':worker'),'c',false,false);
  }
  if(mode==='zero')for(const p of points.slice(1,-1))p.percent=2;
  if(mode==='open')l.tasks.get(source+':a').status='running';
  if(mode==='no-reset')l.samples.weekly.pop();
  if(mode==='stale')points.at(-1).stale=true;
  let q=query(l,...points);
  if(mode==='disabled')q=l.snapshot(now,source,null,false,true);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.direction==='crossCycle'),mode);
 }
});

function rollingBatch({l,fresh},h,percent,opts={}){
 const p=fresh(h,percent,{status:'partial',...opts});
 l.now=()=>at(h)+1000;
 l.actual.update([p],l.now());
 return l.snapshot(l.now(),source);
}

test('a reset outside the observed work does not clip a corroborated rolling subtotal',()=>{
 for(const mode of ['ok','missing','worker','short','cut','scope','change']){
  const l=ledger(false),reset=at(16),renewed=reset+7*day;
  for(const [at,used,resetAt] of [[reset-30000,95,cycle],[reset,0,renewed],[reset+30000,0,renewed]])
   l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
  turn(l,'only',20,mode==='short'?168:21);
  if(mode==='cut')turn(l,'straddles',1,6);
  if(mode==='worker'){
   l.register({id:child,parentId:source},false);
   turn(l,'orphan',23,24,child);
  }
  const partial=(h,n,opts)=>point(h,n,{status:'partial',cycle:renewed,...opts});
  l.now=()=>at(178);
  for(const p of [point(10,1),partial(17,1),partial(169,null,{status:'unavailable'}),
     partial(172,.22,{coveredFrom:mode==='missing'?null:0}),partial(174,.22),
     partial(176,mode==='change'?.24:.22,{cycle:null,scope:mode==='scope'?'b'.repeat(64):scope})])
   l.actual.update([p],l.now());
  const q=l.snapshot(l.now(),source);
  assert.deepEqual(result(q),mode==='ok'?[1,.22]:[0,null],mode);
  if(mode==='ok'){
   assert.equal(q.rounds[0].weeklyComparison.basis,'window');
   assert.equal(q.official.comparison,null);
   assert.equal(q.official.table.settled,0);
   assert.equal(l.actual.active.get(source).cycle,null);
  }
 }
});

test('complete historical groups need no cross-cycle gap, even when a flat lifetime cutoff passes seven days',()=>{
 for(const mode of ['verified','gap','rise','incomplete','correction']){
  const l=ledger(false),reset=at(14),renewed=reset+7*day,time=at(192.25);
  l.now=()=>time;
  turn(l,'early',1,2);
  turn(l,'late',60,61);
  for(const [at,used,resetAt] of [[reset-30000,95,cycle],[reset,0,renewed],[reset+30000,0,renewed]])
   l.addPoint('weekly',{origin:'official',at,used,resetAt,available:true});
  if(mode!=='incomplete')l.boundaryComplete.add(source);
  const fresh=(h,n,opts)=>point(h,n,{cycle:renewed,...opts});
  const receipts=[point(10,2),fresh(20,2),fresh(70,5),fresh(166,5)];
  if(mode==='gap')receipts.push(fresh(167,null,{status:'unavailable'}));
  receipts.push(fresh(168.5,mode==='rise'?6:5),fresh(181,mode==='correction'?2:3,{status:'partial'}));
  for(const p of receipts)l.actual.update([p],time);
  const q=l.snapshot(time,source);
  assert.deepEqual(result(q),mode==='verified'?[2,5]:[0,null],mode);
  if(mode==='verified')assert.deepEqual(q.rounds.map(t=>t.weeklyComparison.actual),[3,2]);
 }
});

test('a flat new cycle may confirm an old allocation but never assign the remainder to new work',()=>{
 const l=ledger();
 turn(l,'old',1,2);
 turn(l,'new',18,19);
 const a=point(10,2.5),b=point(30,2.5,{cycle:null});
 assert.deepEqual(result(query(l,a,b)),[1,2.5]);
 assert.deepEqual(result(query(l,point(35,2.5,{cycle:at(199)}))),[1,2.5]);
 assert.equal(l.snapshot(now,source).rounds[0].weeklyComparison,undefined);
});

test('two mature rolling cutoffs with an ambiguous surplus do not manufacture a new settlement',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 query(l,...points);
 l.now=()=>at(171);
 turn(l,'next',100,101);
 const q=rollingBatch(data,171,6);
 assert.equal(q.official.unallocated,undefined);
 const corroborated=rollingBatch(data,172,6,{cycle:null});
 assert.equal(corroborated.official.unallocated,1);
 assert.equal(corroborated.official.conditional,undefined);
 assert.equal(corroborated.rounds[0].weeklyActual.reason,'unallocated');
 assert.equal(corroborated.rounds[0].weeklyComparison,undefined);
 assert.deepEqual(result(corroborated),[5,7]);
 for(const [h,cycle] of [[173,null],[174,at(330)]]){
  const next=rollingBatch(data,h,6,{cycle});
  assert.equal(next.official.unallocated,1);
  assert.equal(next.rounds[0].weeklyComparison,undefined);
  assert.deepEqual(result(next),[5,7]);
 }
 l.now=()=>at(175);
 turn(l,'running',174.1,null);
 const active=rollingBatch(data,175,6,{cycle:at(330)});
 assert.equal(active.official.unallocated,1);
 assert.notEqual(active.rounds[0].weeklyActual.reason,'unallocated');
 assert.equal(active.rounds[1].weeklyActual.reason,'unallocated');
 assert.deepEqual(result(active),[5,7]);
 const clipped=rollingBatch(data,180,6,{cycle:at(330)});
 assert.equal(clipped.official.unallocated,undefined);
 assert.equal(clipped.rounds[1].weeklyActual.reason,'unallocated');
 assert.deepEqual(result(clipped),[5,7]);
 assert.equal(rollingBatch(data,181,7,{cycle:at(330)}).official.unallocated,undefined);
});

test('a replay proof survives earlier receipt expiry, not a correction, damaged coverage or changed family',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 let saved=[];
 l.display.journal={writeDisplay:rows=>saved=structuredClone(rows)};
 query(l,...points);
 const q=rollingBatch(data,171,5);
 assert.deepEqual(result(q),[5,7]);
 const group=saved.find(g=>g.proof?.history&&g.rows.length===3);
 assert.ok(group);
 assert.equal(group.proof.actual,4);
 const records=[...l.tasks.values()].map(({source,turn,start,end,status})=>
  ({type:'task',source,turn,start,end,status}));
 const receipts=l.actual.readings(source);
 function cold(mode,h=204){
  const rows=structuredClone(saved);
  if(mode==='tamper')rows.find(g=>g.rows.length===3).proof.actual=40;
  const journal={boundarySince:base,append(){},readDisplay:()=>rows,restore:(_,cb)=>{
   for(const t of records)if(mode!=='lost'||t.turn!=='a')cb(t);
   for(const p of receipts)cb(p);
  }};
  const v=new QuotaLedger({now:()=>at(h),journal,since:base,actualEnabled:true});
  v.boundaryComplete.add(source);
  v.actual.activate(receipts.at(-1));
  if(mode==='change')v.actual.update([data.fresh(173,4,{status:'partial'})],at(h));
  if(mode==='worker'){
   v.register({id:child,parentId:source},false);
   turn(v,'unknown',17,18,child);
  }
  return v.snapshot(at(h),source,{limit:2},true,mode!=='unreadable');
 }
 const restored=cold();
 assert.deepEqual(result(restored),[4,5]);
 assert.equal(restored.rounds[1].weeklyComparison.retained,true);
 for(const mode of ['change','unreadable','tamper','worker','lost']){
  assert.ok(!cold(mode).rounds.some(r=>r.weeklyComparison?.actual>=4),mode);
 }
 assert.equal(cold('ok',211).rounds.some(r=>r.weeklyComparison?.actual===4),false);
});

test('the first partial after a reset replays only verified lifetime groups, once across pages',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 const before=query(l,...points);
 // The rolling left edge now falls between the first and second turns.
 const q=rollingBatch(data,171,5);
 assert.deepEqual(result(q),[5,7]);
 assert.deepEqual(q.rounds[1].weeklyComparison,before.rounds[1].weeklyComparison);
 assert.equal(q.rounds[0].weeklyActual.percent,1);
 assert.deepEqual(q.rounds.at(-1).weeklyActual,before.rounds.at(-1).weeklyActual);
 assert.deepEqual([q.official.status,q.official.percent,q.official.asOf],['partial',5,at(171)]);
 assert.deepEqual(q.official.intervals,[]);
 assert.equal(q.official.comparison,null);
 assert.deepEqual([q.official.table.settled,q.official.table.actual],[0,null]);
 const page=l.snapshot(l.now(),source,{offset:2,limit:1});
 assert.deepEqual(page.roundPage.continuation,q.rounds[1].weeklyComparison);
 assert.deepEqual(page.turnTotals,q.turnTotals);
 assert.equal(l.display.settled.has(q.rounds[1].id),false);
 const cold=resetDuringTurn();
 for(const p of points)cold.l.restore(p);
 const replay=rollingBatch(cold,171,5);
 assert.deepEqual(replay.rounds,q.rounds);
 assert.deepEqual(replay.turnTotals,q.turnTotals);
 assert.equal(l.actual.readings(source).length,points.length+1);
});

test('later windows can veto established groups without a known cycle or a new baseline',()=>{
 for(const next of [null,at(172+168)-hour]){
  const data=resetDuringTurn(),{l,points}=data;
  query(l,...points);
  const before=rollingBatch(data,171,5);
  const q=rollingBatch(data,172,5,{cycle:next});
  assert.deepEqual(result(q),[5,7]);
  assert.deepEqual(q.rounds[1].weeklyComparison,before.rounds[1].weeklyComparison);
  assert.equal(l.actual.active.get(source).cycle,next);
  assert.equal(q.official.table.settled,0);
  const conflict=rollingBatch(data,173,4,{cycle:next});
  assert.equal(conflict.rounds[1].weeklyComparison,undefined);
 }
});

test('an unknown cycle after a verified window cannot assign a new charge',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 query(l,...points);
 rollingBatch(data,171,5);
 l.now=()=>at(173);
 turn(l,'new',171.1,172);
 const q=rollingBatch(data,181,6,{cycle:null});
 assert.deepEqual(result(q),[5,7]);
 assert.equal(q.rounds[0].weeklyComparison,undefined);
 assert.equal(q.official.table.settled,0);
});

test('later partials can remove older turns but cannot contradict the remaining groups',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 turn(l,'earlier',.3,.7);
 query(l,...points);
 assert.deepEqual(result(rollingBatch(data,169.6,6)),[6,7]);
 assert.deepEqual(result(rollingBatch(data,171,5)),[6,7]);
 assert.deepEqual(result(rollingBatch(data,172,5)),[6,7]);
 const conflict=rollingBatch(data,173,4);
 assert.deepEqual(result(conflict),[2,2]);
 assert.equal(conflict.rounds[1].weeklyComparison,undefined);
 assert.equal(conflict.official.intervals[0].percent,1);
 assert.deepEqual(result(rollingBatch(data,174,5)),[2,2]);
});

test('historical replay refuses gaps, corrections, incomplete coverage and incompatible reports',()=>{
 for(const mode of ['gap','rise','time','scope','renewal','grouping','incomplete','weak','stale','disabled','truncated','worker']){
  const data=resetDuringTurn({oldAt:mode==='weak'?9:10}),{l,points}=data;
  query(l,...points);
  if(mode==='gap')rollingBatch(data,170,null,{status:'unavailable'});
  if(mode==='time')rollingBatch(data,170,6,{asOf:at(38)});
  if(mode==='incomplete')l.actual.complete.clear();
  if(mode==='truncated')l.actual.truncatedAt=base;
  if(mode==='worker'){
   l.register({id:child,parentId:source},false);
   turn(l,'worker',28,42,child);
   l.link(l.tasks.get(child+':worker'),'later',false,false);
  }
  const changed={grouping:{grouped:true},scope:{scope:'c'.repeat(64)},renewal:{cycle:null},stale:{stale:true}};
  let q=rollingBatch(data,171,mode==='rise'?6:5,changed[mode]);
  if(mode==='disabled')q=l.snapshot(l.now(),source,null,false,false);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.direction==='crossCycle'),mode);
 }
});

test('a replayed direct group keeps its own proof and leaves new work posting',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 turn(l,'another',29.2,30);
 const before=query(l,...points),key=before.rounds[0].id;
 const stamp=l.display.settled.get(key).proof.stamp;
 assert.deepEqual(result(rollingBatch(data,171,5)),[6,7]);
 l.now=()=>at(173);
 turn(l,'new',171.1,172);
 const q=rollingBatch(data,173,6);
 assert.deepEqual(result(q),[6,7]);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 assert.equal(q.rounds[0].weeklyComparison,undefined);
 assert.equal(q.rounds[1].weeklyComparison.actual,1);
 assert.equal(l.display.settled.get(key).proof.stamp,stamp);
});

test('a confirmed prefix ages out as one group without taking the later cross-cycle sum with it',()=>{
 const data=resetDuringTurn(),{l,points}=data;
 turn(l,'earlier',.3,.7);
 query(l,...points);
 rollingBatch(data,169.6,6);
 rollingBatch(data,171,5);
 l.actual.complete.clear();
 const view=h=>l.snapshot(at(h),source);
 assert.equal(view(192.1).rounds[1].weeklyComparison,undefined);
 l.boundaryComplete.add(source);
 assert.deepEqual(result(view(192.2)),[6,7]);
 for(const h of [192.4,192.8,193.9]){
  const q=view(h);
  assert.deepEqual(result(q),[6,7]);
  assert.equal(q.rounds[4].weeklyComparison.count,2);
  assert.equal(q.rounds[4].weeklyComparison.retained,true);
  assert.equal(q.rounds[1].weeklyComparison.actual,4);
 }
 const rest=view(194.1);
 assert.deepEqual(result(rest),[4,5]);
 assert.equal(rest.turnTotals.count,4);
 assert.equal(rest.rounds[1].weeklyComparison.actual,4);
 assert.equal(l.actual.complete.has(source),false);
 assert.equal(view(203).rounds[1].weeklyComparison,undefined);
});

test('the monitor distinguishes expired details from an incomplete scan when verifying old cutoffs',async()=>{
 const data=resetDuringTurn(),{l,points}=data;
 query(l,...points);
 rollingBatch(data,171,5);
 const now=()=>at(192.2);
 const monitor=new QuotaMonitor('',{now,reader:{enabled:false}});
 monitor.ledger=l;
 const entry={id:source,originalId:source,createdAt:base};
 const file={complete:true,scanned:true,coveredFrom:0};
 monitor.read=async()=>monitor.files.set(source,file);
 const view=async()=>{
  await monitor.poll([entry],source);
  return monitor.snapshot(source);
 };
 assert.deepEqual(result(await view()),[5,7]);
 assert.equal(l.actual.complete.has(source),false);
 file.coveredFrom=at(1);
 assert.ok(!(await view()).rounds.some(r=>r.weeklyComparison?.direction==='crossCycle'));
 file.coveredFrom=0;
 file.damaged=true;
 assert.deepEqual(result(await view()),[0,null]);
 file.damaged=false;
 assert.deepEqual(result(await view()),[5,7]);
});

test('a query during startup gains local coverage only after both the parent and child finish scanning',async t=>{
 const atQuery=point(30,3,{status:'partial',cycle:null,coveredFrom:null});
 const entry={id:source,originalId:source,createdAt:base};
 let queries=0;
 const usageReader={read:async(_entries,_selected,_limits,coverage)=>{
  queries++;
  return [{...atQuery,coveredFrom:coverage(source)}];
 },stop(){}};
 const m=new QuotaMonitor('',{now:()=>now,reader:{enabled:false,stop(){}},usageReader});
 t.after(()=>m.stop());
 m.read=async()=>{};
 m.ledger.register({id:child,parentId:source},false);
 const parent={complete:false,scanned:false,coveredFrom:null};
 const worker={complete:false};
 m.files.set(source,parent);
 m.files.set(child,worker);
 await m.poll([entry],source);
 await m.usagePending;
 const raw=m.ledger.actual;
 assert.deepEqual(raw.readings(source),[atQuery]);
 Object.assign(parent,{complete:true,scanned:true,coveredFrom:0});
 await m.poll([entry],source);
 assert.equal(raw.active.get(source).coveredFrom,null);
 Object.assign(worker,{complete:true,damaged:true});
 await m.poll([entry],source);
 assert.equal(raw.active.get(source).coveredFrom,null);
 worker.damaged=false;
 await m.poll([entry],source);
 assert.deepEqual(raw.readings(source),[{...atQuery,coveredFrom:0}]);
 assert.deepEqual(raw.active.get(source),{...atQuery,coveredFrom:0});
 assert.equal(queries,1);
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

test('a missing period label cannot revoke an earlier settlement or price a later task',()=>{
 const {l,gap}=missingAfterReset();
 const q=query(l,{...gap(28),cycle:null});
 assert.deepEqual(result(q),[2,.21279]);
 assert.equal(q.official.percent,null);
 assert.equal(q.official.comparison,null);
 assert.equal(q.rounds[0].weeklyActual.percent,null);
 assert.equal(q.rounds[0].weeklyActual.lowerBound,undefined);
 assert.equal(q.rounds[0].weeklyComparison,undefined);
});

test('missing readings do not bridge changed identity, invalid cutoffs or grouping',()=>{
 for(const change of [{scope:'d'.repeat(64)},{createdAt:at(-1)},{grouped:true},
  {asOf:at(20)},{provisional:true}]){
  const {l,gap}=missingAfterReset();
  const q=query(l,{...gap(28),...change});
  assert.deepEqual(result(q),[0,null],JSON.stringify(change));
  assert.ok(q.rounds.every(r=>r.weeklyActual.reason!=='posting'));
 }
 const {l,gap}=missingAfterReset();
 query(l,gap(28));
 assert.deepEqual(result(l.snapshot(now,source,null,false,false)),[0,null]);
});

// Keep the session journal fixed and vary only the account observations
// and timing of the next statistics response. Compare owners, not just
// totals: two earlier groups must not silently collapse into one.
const resetCases={
 unchanged:{unchanged:true},early:{},atLimit:{gap:180},outsideLimit:{gap:181},
 overnight:{gap:30118},lateConfirmation:{confirm:181},oneSample:{once:true},
 alreadyUsed:{used:2},logOnly:{origin:'log'},natural:{natural:true},twice:{twice:true}
};

function resetFixture(options,partial,split){
 const {unchanged,natural,twice,once,gap=60,confirm=45,used=0,origin='official'}=options;
 const reset=natural?168:32,offset=reset-32,renewed=unchanged?cycle:at(reset+168);
 const fresh=twice?renewed+5*hour:renewed,unknown=unchanged?cycle:null;
 const sample=(time,used,resetAt)=>({type:'point',kind:'weekly',available:true,at:time,used,resetAt,origin});
 const t=at(reset);
 const account=[sample(t-gap*1000,9,cycle),sample(t,unchanged?9:used,renewed)];
 if(!once)account.push(sample(t+confirm*1000,unchanged?9:used,renewed));
 if(twice)account.push(sample(t+5*hour-60000,10,renewed),sample(t+5*hour,0,fresh),sample(t+5*hour+60000,0,fresh));
 const task=(turn,start,end)=>({type:'task',source,turn,start:at(offset+start),end:at(offset+end),status:'completed'});
 const receipt=(h,amount,opts)=>point(h,amount,{status:amount==null?'unavailable':partial?'partial':'available',
  createdAt:at(offset+(partial?-200:0)),...opts});
 const before=[task('a',1,1.5),task('b',2,2.5)];
 if(split)before.push(receipt(offset+10,1),receipt(offset+11,1),task('c',12,13),task('d',13.5,14));
 before.push(receipt(offset+21,3),receipt(offset+22,3));
 const read=(h,n=3,cycle=unknown)=>receipt(reset+h,n,{cycle,at:at(reset+Math.max(.15,h+.1))});
 const sequences={
  hold:[],repeat:[read(-10)],before:[read(-9.5)],lag:[read(-1)],gap:[read(-1,null)],
  same:[read(1,3,renewed)],missing:[read(1,null,renewed)],
  resume:[read(-1),read(1,3,renewed),read(11,3,fresh)],
  gapResume:[read(-1,null),read(1,null,renewed),read(11,3,fresh)],
  repeatedGap:[read(-2,null),{...read(-1,null),at:at(reset+.4)}],
  sameCycleGap:[read(-1),read(1,null,renewed)]
 };
 function replay(next){
  const l=ledger(!partial);
  l.now=()=>at(reset+12);
  for(const r of next?[...before,...account,...next]:before)l.restore(r);
  l.actual.activate(l.actual.history.get(source).at(-1));
  return l.snapshot(l.now(),source);
 }
 return {replay,sequences,read};
}

function ownership(q){
 const owners=[];
 for(const r of q.rounds){
  const g=r.weeklyComparison;
  if(!g?.count)continue;
  const members=q.rounds.filter(t=>t.weeklyComparison?.anchorId===r.id).map(t=>t.turnId).sort();
  assert.equal(g.count,members.length);
  owners.push([members,g.actual]);
 }
 if(q.official.reference?.assigned)
  owners.push([q.rounds.filter(r=>r.referenceAnchor).map(r=>r.turnId).sort(),q.official.reference.actual]);
 return owners;
}

test('484 account and query sequences preserve the same settled amounts and owners',()=>{
 let checked=0;
 for(const [name,options] of Object.entries(resetCases))for(const partial of [false,true])for(const split of [false,true]){
  const {replay,sequences}=resetFixture(options,partial,split),prior=replay();
  const expected=split?[[['c','d'],2],[['a','b'],1]]:[[['a','b'],3]];
  assert.deepEqual(ownership(prior),expected);
  for(const [stage,rows] of Object.entries(sequences)){
   const q=replay(rows),context=JSON.stringify({name,partial,split,stage});
   assert.deepEqual(result(q),[split?4:2,3],context);
   assert.deepEqual(ownership(q),expected,context);
   assert.equal(q.official.conditional,undefined,context);
   if(rows.at(-1)?.status==='unavailable')assert.equal(q.official.percent,null,context);
   checked++;
  }
 }
 assert.equal(checked,484);
});

test('account timing cannot hide contradictory session evidence or create an owner on a bad gap',()=>{
 for(const options of Object.values(resetCases))for(const partial of [false,true])for(const split of [false,true]){
  const {replay,read}=resetFixture(options,partial,split);
  for(const change of [{scope:'b'.repeat(64)},{grouped:true},{coveredFrom:null}]){
   const q=replay([{...read(-1,null),...change}]);
   assert.deepEqual(result(q),[0,null]);
   assert.equal(q.official.conditional,undefined);
  }
  // Provisional points are never admitted on journal restore.
  assert.deepEqual(replay([{...read(-1,null),provisional:true}]).official,replay([]).official);
  assert.deepEqual(result(replay([read(-1,2)])),[0,null]);
 }
});

test('a delayed refresh preserves the earlier conditional amount, never assigning it to later work',()=>{
 const {l,reading,q}=quietGap();
 const previous=q.official.conditional;
 assert.ok(previous);
 turn(l,'newer',172.2,172.45);
 for(const [time,amount] of [[174,4.4],[175,null],[176,null]]){
  l.now=()=>at(time+.1);
  l.actual.update([reading(time,amount,{cycle:null,status:amount==null?'unavailable':'partial'})],l.now());
  const now=l.snapshot(l.now(),source);
  assert.deepEqual(result(now),[2,2.5]);
  assert.deepEqual(now.official.conditional,{...previous,historical:true});
  assert.equal(now.rounds[0].weeklyComparison,undefined);
  assert.equal(now.rounds[0].weeklyActual.percent,null);
  assert.equal(now.official.percent,amount);
 }
});

test('even a whole amount first proved without a period survives gaps and does not acquire new members',()=>{
 for(const partial of [false,true])for(const addTask of [false,true]){
  const l=ledger(!partial);
  turn(l,'a',1,1.5);turn(l,'b',2,2.5);
  const read=(h,n=3,period=null)=>point(h,n,{cycle:period,status:n===null?'unavailable':partial?'partial':'available',
   createdAt:partial?at(-200):base});
  const before=query(l,read(21),read(22));
  assert.deepEqual(result(before),[2,3]);
  if(addTask)turn(l,'new',25,26);
  const fresh=at(200);
  for(const p of [read(31,null),read(33,null,fresh),read(40,3,fresh),read(41,3,fresh)]){
   const q=query(l,p);
   assert.deepEqual(result(q),[2,3]);
   assert.deepEqual(ownership(q),[[['a','b'],3]]);
   if(addTask){
    assert.equal(q.rounds[0].weeklyComparison,undefined);
    assert.equal(q.rounds[0].weeklyActual.percent,null);
   }
  }
 }
});

test('a corroborated whole window replaces only strictly enclosed unresolved intervals, once',()=>{
 const rows=[10,12,14].map((h,i)=>({key:String(i),start:at(h),end:at(h+.5)})).reverse();
 const w={p:point(40,3,{status:'partial'}),clean:true,keys:new Set(rows.map(t=>t.key))};
 const span={fromAt:at(9),toAt:at(13),percent:1};
 const take=(summary,owners=new Map())=>independentGroup(w,rows,owners,new Map(),null,summary);
 for(const intervals of [[span,span],[{...span,percent:3}],[{...span,clipped:true}],
    [{...span,toAt:at(10.25)}],[{...span,toAt:at(15)}],[{...span,fromAt:at(-1)}]]){
  const summary={intervals};
  assert.equal(take(summary),undefined);
  assert.equal(summary.intervals,intervals);
 }
 const summary={intervals:[span]};
 assert.equal(take(summary,new Map([['0',{}]])),undefined);
 const whole=take(summary);
 assert.equal(whole.get('2').actual,3);
 assert.equal(whole.get('2').count,3);
 assert.deepEqual(summary.intervals,[]);
 assert.equal(take(summary,whole),undefined);
});

test('a quiet lifetime receipt covers the entire group with or without an account renewal',()=>{
 function example(period,options={}){
  const l=ledger();
  for(const [name,a,b] of [['a',1,2],['b',3,4],['c',18,19],['d',19,20],['e',28,29]])turn(l,name,a,b);
  l.tasks.get(source+':c').status='unknown';
  const read=(h,value,opt)=>point(h,value,{grouped:true,...opt});
  const points=[point(12,.35,{cycle:null}),read(16,.35),read(21,.35),read(24,2.1),read(35,4.05,{cycle:period,...options})];
  return {l,read,q:query(l,...points)};
 }
 for(const period of [null,cycle]){
  const {l,q,read}=example(period);
  const c=q.official.conditional;
  assert.equal(c.amount,4.05);
  assert.equal(c.ids.length,5);
  assert.equal(c.values,undefined);
  assert.deepEqual(result(q),[0,null]);
  assert.equal(q.official.comparison,null);
  assert.ok(q.rounds.every(r=>!r.weeklyComparison && r.weeklyActual.reason==='unallocated'));
  const part=l.snapshot(now,source,{offset:3,limit:2});
  assert.deepEqual(part.official.conditional,c);
  assert.equal(part.roundPage.quietGroup.first,0);
  assert.equal(part.roundPage.quietGroup.span,2);
  assert.deepEqual(part.turnTotals,q.turnTotals);
  const missing=query(l,read(36,null,{cycle:null,status:'unavailable'}));
  assert.deepEqual(missing.official.conditional,{...c,historical:true});
  assert.equal(missing.official.percent,null);
 }
 for(const change of [{asOf:at(34.999)},{percent:2},{coveredFrom:null},{grouped:false},{scope:'c'.repeat(64)}]){
  assert.equal(example(null,change).q.official.conditional,undefined,JSON.stringify(change));
 }
});
