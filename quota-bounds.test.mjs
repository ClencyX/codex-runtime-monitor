import test from 'node:test';
import assert from 'node:assert/strict';
import {buildUsageBounds} from './quota-bounds.mjs';

const w=(fromAt,toAt,percent)=>({fromAt,toAt,percent});
const t=(key,start,end)=>({key,start,end});
function check(model,keys,min,max=min) {
  const r=model.range(new Set(keys));
  assert.ok(r && Math.abs(r.min-min)<1e-12 && Math.abs(r.max-max)<1e-12,
    JSON.stringify({keys,min,max,actual:r}));
}

test('unchanged coverage can receive backfill without counting the same amount twice',()=>{
  const model=buildUsageBounds([w(0,10,1.545482),w(0,10,1.829082),w(0,10,1.829082)],
    [t('a',1,3),t('b',4,5)]);
  check(model,['a','b'],1.829082);
  check(model,['a'],0,1.829082);
  check(model,['b'],0,1.829082);
});

test('an increase can be earlier usage even when exactly one task enters',()=>{
  const model=buildUsageBounds([w(0,10,3),w(0,20,5)],[t('old',1,4),t('new',11,14)]);
  check(model,['old'],3,5);
  check(model,['new'],0,2);
  check(model,['old','new'],5);
});

test('a decrease only puts a lower bound on what left',()=>{
  const model=buildUsageBounds([w(0,10,3),w(5,15,2)],[t('old',1,4),t('kept',6,9)]);
  check(model,['old'],1,3);
  check(model,['kept'],2);
  check(model,['old','kept'],3,5);
});

test('one out, one in and one retained is underdetermined',()=>{
  const model=buildUsageBounds([w(0,10,3),w(5,15,4)],
    [t('a',1,3),t('b',6,8),t('c',11,14)]);
  check(model,['a'],0,3);
  check(model,['b'],0,4);
  check(model,['c'],0,4);
  check(model,['b','c'],4);
  check(model,['a','b','c'],4,7);
});

test('a single task may cross either boundary and does not need a time-proportional split',()=>{
  const model=buildUsageBounds([w(0,10,1),w(5,15,.5)],[t('a',4,6)]);
  check(model,['a'],1,1.5);
  check(buildUsageBounds([w(0,10,3),w(10,20,1)],[t('a',8,12)]),['a'],4);
});

test('half-open windows exclude tasks in gaps and outside the history',()=>{
  const model=buildUsageBounds([w(0,10,3),w(20,30,0)],
    [t('before',-2,0),t('a',1,10),t('gap',10,20),t('b',20,24),t('active',30,null)]);
  check(model,['a','gap'],3);
  check(model,['b'],0);
  assert.equal(model.range(new Set(['before','gap','active'])),null);
});

test('impossible readings, incomplete evidence and oversized input fail closed',()=>{
  const both=[t('both',6,8)];
  assert.equal(buildUsageBounds([w(0,10,1),w(5,15,.9)],both),null);
  assert.equal(buildUsageBounds([w(0,10,.1),w(10,20,.2)],both),null);
  assert.equal(buildUsageBounds([w(1,10,1),w(0,15,1)],both),null);
  assert.equal(buildUsageBounds([w(1,10,NaN)],both),null);
  assert.equal(buildUsageBounds([w(1,10,-1)],both),null);
  for(const bad of [{unlinked:true},{status:'unknown'},{end:null},{key:'both'}]) {
    assert.equal(buildUsageBounds([w(0,10,1)],[...both,{...t('x',3,5),...bad}]),null);
  }
  assert.equal(buildUsageBounds(Array(129).fill(w(0,10,1)),both),null);
});

test('near-identical decimal readings keep precision and cached results are immutable to callers',()=>{
  const model=buildUsageBounds([w(0,10,.3),w(1,11,.1+.2),w(1,11,.300000001)],[t('a',2,4)]);
  const result=model.range(new Set(['a']));
  result.min=99;
  check(model,['a'],.300000001);
});

test('an intervening zero forces a previous posting to expire before any later backfill',()=>{
  const model=buildUsageBounds([w(0,10,1),w(5,15,0),w(5,15,1)],
    [t('expired',1,3),t('a',6,8),t('b',7,9)]);
  check(model,['expired','a'],1,2);
  check(model,['expired'],1);
  check(model,['a','b'],1);
  check(model,['expired','a','b'],2);
});

const posting=(windows,turns)=>buildUsageBounds(windows,turns,{expiry:'posting'});

test('posting-time expiry admits late batches from before the oldest window',()=>{
  const windows=[w(10,20,.5),w(15,25,.8)];
  const tasks=[t('old',1,3),t('new',20,22)];
  assert.equal(buildUsageBounds(windows,tasks),null);
  const model=posting(windows,tasks);
  check(model,['old'],.5,1.3);
  check(model,['new'],0,.8);
  check(model,['old','new'],.8,1.3);
});

test('posting-time expiry forbids an extra deferral inside a covered cell',()=>{
  const windows=[w(0,10,1),w(0,10,2),w(0,20,3)];
  const tasks=[t('a',4,5)];
  check(buildUsageBounds(windows,tasks),['a'],3);
  assert.equal(posting(windows,tasks),null);
  assert.equal(buildUsageBounds(windows,tasks,{expiry:'typo'}),null);
});

test('a late posting must leave according to its own timestamp',()=>{
  const tasks=[t('a',6,7)];
  const prefix=[w(0,10,0),w(5,15,1)];
  const leaves=[...prefix,w(10,20,0)], stays=[...prefix,w(10,20,1)];
  check(buildUsageBounds(leaves,tasks),['a'],1);
  assert.equal(posting(leaves,tasks),null);
  assert.equal(buildUsageBounds(stays,tasks),null);
  check(posting(stays,tasks),['a'],1);
});

test('posting starts at task start and excludes the right edge even across gaps',()=>{
  const windows=[w(0,10,.2),w(20,30,.3)];
  const gap=t('gap',10,15), future=t('future',30,33);
  assert.equal(posting(windows,[gap,future]),null);
  const model=posting(windows,[t('old',1,3),gap,future]);
  check(model,['old'],.2,.5);
  check(model,['gap'],0,.3);
  check(model,['old','gap'],.5);
  assert.equal(model.range(new Set(['future'])),null);
});
