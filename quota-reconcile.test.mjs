import test from 'node:test';
import assert from 'node:assert/strict';
import {ActualUsage} from './quota-actual.mjs';
import {finalizeUsage,reconcileUsage} from './quota-reconcile.mjs';

const source='11111111-1111-4111-8111-111111111111';
const day=86400000, minute=60000, at=t=>Date.UTC(2026,11,15)+t*minute;
const now=at(300), since=now-8*day;
const task=(key,start,end,extra={})=>({source,key,start:at(start),end:at(end),status:'completed',...extra});
const first=task('a',1,8),second=task('b',12,16),third=task('c',24,26);
const point=(t,percent,props={})=>({source,scope:'a'.repeat(64),createdAt:at(0),at:at(t),
  asOf:at(t),cycle:at(0)+7*day,coveredFrom:0,grouped:false,status:'available',percent,...props});
const partial=(t,p,props={})=>point(t+45,p,{status:'partial',createdAt:at(0)-7*day,...props});
function fixture(turns,values,points,calibration=new Map(),complete=true) {
  const usage=new ActualUsage(true);
  if(complete)usage.complete.add(source);
  const shares=new Map(turns.map((t,i)=>[t.key,{percent:values[i]}]));
  const add=p=>usage.update([p],now);
  points.forEach(add);
  function view() {
    const groups=usage.comparisons(turns,shares);
    const summary=usage.summary(source,turns,groups);
    usage.rollingComparisons(source,turns,shares,groups,summary,since);
    reconcileUsage(usage,source,turns,shares,calibration,groups,summary,since);
    return {groups,summary,anchors:[...groups.values()].filter(g=>g.count)};
  }
  return {view,add,shares,usage};
}

test('idle increases replace a lifetime group once, survive repeated polling and retire interval slices',()=>{
  const {view,add}=fixture([first,second],[.8,.9],[point(20,1.545482)]);
  assert.equal(view().summary.comparison.count,1);
  add(point(30,1.829082));
  const v=view(),g=v.groups.get('b');
  assert.deepEqual([g.direction,g.count,g.actual,g.lastAt],['updated',2,1.829082,at(30)]);
  assert.equal(v.summary.comparison,null);
  assert.deepEqual(v.summary.intervals,[]);
  assert.deepEqual(view(),v);
  add(point(30,1.829082));add(point(40,1.829082));
  assert.deepEqual(view().anchors,[g]);
  add(point(50,1.9));
  assert.equal(view().groups.get('b').actual,1.9);
  assert.equal(view().anchors.length,1);
});

test('a large discrepancy combines the earlier shortfall and the tiny new turn, respecting a later cutoff',()=>{
  const {view}=fixture([first,second,third],[3.5697,2.0815,.02277],
    [partial(10,1.938385),partial(14,4.249716),partial(20,4.518201),partial(30,5.637592),partial(40,5.637592)]);
  const v=view(),g=v.groups.get('c');
  assert.equal(v.anchors.length,1);
  assert.deepEqual([g.direction,g.count,g.actual],['updated',3,5.637592]);
  assert.equal(g.estimate.percent,3.5697+2.0815+.02277);
  assert.equal(v.summary.rolling,undefined);
});

test('after a flat reading, the next increase includes the waiting turns, never just the latest one',()=>{
  const later=task('c',80,85);
  const {view}=fixture([first,second,later],[.2,.4,.7],[partial(10,.2),partial(20,.2),partial(90,.9)]);
  assert.equal(view().groups.get('a').actual,.2);
  assert.deepEqual([view().groups.get('c').count,view().groups.get('b').anchorId],[2,'c']);
  assert.equal(view().groups.get('c').actual,.9-.2);
});

test('a clear positive deficit can absorb a known adjustment, a tie keeps the whole amount together',()=>{
  const {view,shares}=fixture([first,second],[.9,.1],[point(10,.2),point(20,.3),point(30,.5)]);
  let v=view();
  assert.equal(v.groups.get('a').actual,.4);
  assert.equal(v.groups.get('b').actual,.3-.2);
  assert.equal(v.summary.comparison,null);
  shares.get('b').percent=.8;
  v=view();
  assert.equal(v.anchors.length,1);
  assert.equal(v.groups.get('b').actual,.5);
  assert.equal(v.groups.get('b').count,2);
});

test('model calibration is one soft envelope, a wide range vetoes a narrow allocation',()=>{
  const k=new Map([['a',{percent:.23,lower:.18,upper:1.4,weak:true}]]);
  const {view}=fixture([first,second],[.9,.1],[point(10,.2),point(20,.3),point(30,.5)],k);
  const result=view();
  assert.equal(result.anchors.length,1);
  assert.equal(result.groups.get('b').actual,.5);
  assert.doesNotMatch(JSON.stringify([result.summary,result.anchors]),/weak|median|bounds|calibration|shortfall/);
});

test('a simultaneous exit and arrival followed by a late posting updates only the surviving group',()=>{
  const old=task('old',12-10080,16-10080);
  const {view}=fixture([old,first,second],[.344,.18,.185],
    [partial(10,.525034),partial(20,.365829),partial(30,.550837)]);
  const v=view();
  assert.equal(v.groups.has('old'),false);
  assert.equal(v.groups.get('b').count,2);
  assert.equal(v.groups.get('b').actual,.550837);
});

test('verified cache preserves adjustments while missing, revised, incomplete or mismatched data cannot create one',()=>{
  const x=partial(10,.3),y=partial(30,.5);
  for(const points of [[x,partial(20,null,{status:'unavailable'}),y],[x,{...y,scope:'b'.repeat(64)}],
    [x,{...y,coveredFrom:at(2)}],[x,{...y,provisional:true}],[x,partial(10,.4),y],[x,{...y,cycle:y.cycle+3000}]]) {
    const v=fixture([first],[.7],points,new Map(),false).view();
    assert.equal(v.anchors.some(g=>g.direction==='updated'),false);
  }
  const {view,usage}=fixture([first],[.7],[x,y]);
 const verified=view().anchors;
 assert.ok(verified.some(g=>g.direction==='updated'));
  usage.failed(new Map([[source,x.scope]]),now);
 assert.deepEqual(view().anchors,verified);
 usage.failed(new Map([[source,'other']]),now);
  assert.equal(view().anchors.some(g=>g.direction==='updated'),false);
});

test('unknown work or clipped boundaries cannot establish unchanged coverage',()=>{
  for(const t of [task('unknown',14,16,{unlinked:true}),task('running',15,40),task('cut',8,22)]) {
    const {view}=fixture([first,t],[.2,.1],[partial(10,.2),partial(30,.4)]);
    assert.ok(view().anchors.every(g=>g.direction!=='updated'));
  }
});

test('a weekly reset preserves earlier partial groups only across an equal verified bridge',()=>{
  const reset=at(60), next=reset+7*day;
  const before=partial(10,.2,{cycle:reset}), after=partial(16,.2,{cycle:next});
  const upcoming=task('new',20,23);
  const end=partial(30,.5,{cycle:next});
  const v=fixture([first,upcoming],[.2,.3],[before,after,end]).view();
  assert.equal(v.groups.get('a').direction,'initial');
  assert.equal(v.groups.get('new').direction,'forward');
  assert.equal(v.summary.comparison,null);
  for(const changed of [{...after,percent:.21},{...after,cycle:next+5000},{...after,scope:'b'.repeat(64)}]){
    const q=fixture([first,upcoming],[.2,.3],[before,changed,end]).view();
    assert.ok(!q.groups.has('a'));
  }
});

test('new unfinished work does not undo a previously reconciled lifetime amount',()=>{
  const open={...second,end:null,status:'running'};
  const {view,add}=fixture([first,open],[.5,null],[point(9,.2),point(10,.5)]);
  assert.equal(view().groups.get('a').actual,.5);
  add(point(20,.6));
  assert.equal(view().groups.get('a').actual,.5);
  assert.equal(view().summary.comparison,null);
  assert.equal(view().summary.intervals.length,1);
});

test('a completed weekly correction stays separate from the next opening zero and new charge',()=>{
  const prior=(t,p)=>point(t,p,{cycle:at(60)});
  const next=(t,p)=>point(t,p,{cycle:at(60)+7*day});
  const later=task('new',80,85);
  const {view,add}=fixture([first,second,third,later],[.8,.8,.8,.5],
    [prior(20,2.5),prior(30,3.1),prior(40,4.1)]);
  const corrected=view().groups.get('c');
  assert.equal(corrected.actual,4.1);
  add(next(70,0));add(next(90,.5));
  const v=view();
  assert.deepEqual(v.groups.get('c'),corrected);
  assert.equal(v.groups.get('new').actual,.5);
  assert.deepEqual(v.summary.comparison,{count:1,actual:.5,estimate:.5});
  assert.deepEqual(v.summary.intervals,[]);
  add(next(100,.7));
  const posted=view();
  assert.deepEqual(posted.groups.get('c'),corrected);
  assert.equal(posted.groups.get('new').actual,.7);
  assert.equal(posted.groups.get('new').count,1);
  assert.equal(posted.summary.comparison,null);
  assert.equal(posted.anchors.length,2);
});

test('an unexplained nonzero opening cannot absorb a previous week into a smaller amount',()=>{
 const prior=(t,p)=>point(t,p,{cycle:at(60)});
 const next=(t,p)=>point(t,p,{cycle:at(60)+7*day});
 for(const opening of [.2,3.3]){
  const later=task('new',80,85);
  const {view}=fixture([first,second,third,later],[.8,.8,.8,.5],
   [prior(20,2.5),prior(30,3.1),prior(40,4.1),next(70,opening),next(90,opening+.5),next(100,opening+.7)]);
  const v=view();
  assert.equal(v.groups.get('c').actual,4.1);
  assert.ok(Math.abs(v.groups.get('new').actual-.5)<1e-9);
  assert.equal(v.anchors.length,2);
  assert.ok(Math.abs(v.summary.intervals[0].percent-.2)<1e-9);
 }
});

test('final validation rejects a broken group as a whole on every attribution path',()=>{
 for(const direction of [undefined,'initial','forward','reverse','updated']){
  for(const flaw of ['hidden','bad count','missing owner','negative','wrong edge','running','orphan','unreadable']){
   const turns=[{...first},{...second}];
   const owner={anchorId:'b',direction,count:2,actual:.5,estimate:{percent:.5},fromAt:at(0),toAt:at(20)};
   const groups=new Map([['a',{anchorId:'b',direction}],['b',owner]]);
   const summary={comparison:{count:1,estimate:.5,actual:.5},rolling:{initial:1,forward:1,reverse:1,window:1}};
   if(flaw==='bad count')owner.count=3;
   if(flaw==='missing owner')groups.delete('b');
   if(flaw==='negative')owner.actual=-1;
   if(flaw==='wrong edge')owner.toAt=at(15);
   if(flaw==='running')turns[0].end=null;
   if(flaw==='orphan')turns[0].unlinked=true;
   const visible=flaw==='hidden'?turns.slice(1):turns;
   const result=finalizeUsage({source,groups,summary,turns,visible,readable:flaw!=='unreadable'});
   assert.equal(groups.size,0,flaw);
   assert.ok(result.withheld.has('a'),flaw);
   assert.equal(summary.comparison,null);
   assert.equal(summary.rolling,undefined);
  }
 }
});

test('separate segments retain their own corrections without computing a difference across a gap',()=>{
  for(const batch of [point,partial]){
    const later=task('new',80,85);
    const gap=t=>batch(t,null,{status:'unavailable'});
    const {view,add}=fixture([first,second,later],[.3,.3,.4],
      [batch(10,.3),batch(20,.6),batch(30,.8),gap(35),batch(40,.9)]);
    const before=view().groups.get('b');
    assert.deepEqual([before.count,before.actual],[2,.8]);
    add(batch(90,1.3));add(gap(100));add(batch(110,1.3));
    const v=view();
    assert.deepEqual(v.groups.get('b'),before);
    assert.equal(v.groups.get('new').actual,1.3-.9);
    add(batch(120,1.5));
    assert.equal(view().groups.get('new').actual,1.5);
    assert.equal(view().anchors.length,1);
  }
});

test('an interrupted zero with no usage remains separate from a normal first charge',()=>{
  const stopped={...first,status:'terminated',interrupted:true};
  const {view}=fixture([stopped,second],[null,.5],[point(10,0),point(20,.5)]);
  const v=view();
  assert.equal(v.groups.get('a').actual,0);
  assert.equal(v.groups.get('b').actual,.5);
  assert.equal(v.anchors.length,2);
});

test('a clean baseline after a revision can support later corrections',()=>{
  const {view}=fixture([second],[.5],[point(1,.1),point(2,0),point(3,0),point(20,.2),point(30,.5)]);
  assert.equal(view().summary.revised,true);
  assert.equal(view().groups.get('b').actual,.5);
  assert.equal(view().summary.comparison,null);
});

test('a long sequence of distinct batch cutoffs retains the final observed total',()=>{
  const {view}=fixture([first],[.5],Array.from({length:150},(_,i)=>point(i+10,(i+1)/100)));
  assert.equal(view().groups.get('a').actual,1.5);
  assert.equal(view().summary.intervals.length,0);
});

test('when new work overlaps a strong earlier shortfall, keep the earlier settled prefix separate',()=>{
  const {view}=fixture([first,second,third],[.2,1,.01],[point(10,.2),point(20,.3),point(30,.8)]);
  const v=view();
  assert.equal(v.groups.get('a').actual,.2);
  assert.equal(v.groups.get('b').anchorId,'c');
  assert.equal(v.groups.get('c').count,2);
  assert.ok(Math.abs(v.groups.get('c').actual-.6)<1e-9);
  assert.equal(v.summary.comparison,null);
});

test('a competing delay changes the admission set and prevents a narrow attribution',()=>{
  const {view}=fixture([first,second,third],[.2,.4,.7],[partial(10,.2),partial(20,.2),partial(30,.9)]);
  assert.equal(view().anchors.length,1);
  assert.equal(view().groups.get('c').actual,.9);
  assert.equal(view().groups.get('c').count,3);
});
