import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActualUsage,usagePoints,cacheScopes} from './quota-actual.mjs';
import {threadUsageEnabled,ThreadUsageReader,queryThreads} from './thread-usage.mjs';
import {QuotaLedger,QuotaMonitor} from './quota.mjs';
import {QuotaJournal} from './quota-journal.mjs';

const a='11111111-1111-4111-8111-111111111111', b='22222222-2222-4222-8222-222222222222';
const c='33333333-3333-4333-8333-333333333333', d='44444444-4444-4444-8444-444444444444';
const base=Date.UTC(2026,11,15), time=n=>base+n*1000, iso=n=>new Date(time(n)).toISOString();
const quiet=6*3600;
const limits={planType:'plan',primary:{windowDurationMins:10080,resetsAt:time(80000)/1000,usedPercent:4},secondary:null};
const thread=(id=a,children=[])=>({thread_id:id,created_at:iso(-100),descendant_thread_ids:children});
const row=(percent,id=a,status='available')=>({thread_id:id,weekly_limit_percent:percent,data_status:status,usage_source:'included_plan'});
const turn=(start,end,source=a)=>({source,key:source+':'+start,start:time(start),end:end?time(end):null,status:end?'completed':'running'});
const target=turn(10,20);
function point(n,percent,options={}) {
  const {account='account',plan=limits,status='available',children=[],coverage=0,source=a}=options;
  return usagePoints({data_as_of:iso(n),threads:[row(percent,source,status)]},[thread(source,children)],
    account,plan,time(n+3000),()=>coverage)[0];
}
function measure(samples,tasks=[target]) {
  const usage=new ActualUsage(true);
  for (const p of samples) usage.update([p],time(5000));
  return usage.measure(target,tasks);
}
const start=point(5,100.244), end=point(25,100.256);
function temp(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-usage-test-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}

test('a session-only refresh keeps the verified history separate from a new provisional total',()=>{
  const journal={restore(_,receive){for(const p of [start,end])receive(p);}};
  const ledger=new QuotaLedger({journal,now:()=>time(5000),actualEnabled:false});
  const actual=ledger.actual;
  assert.equal(actual.summary(a).percent,null);
  assert.equal(actual.measure(target,[target]).reason,'disabled');
  actual.setEnabled(true);
  const provisional=point(30,101,{plan:null});
  const verified=cacheScopes([thread()],'account',null);
  actual.update([provisional],time(5000),verified,true);
  assert.equal(actual.summary(a).sessionReading.percent,101);
  assert.equal(actual.summary(a).percent,end.percent);
  assert.equal(actual.measure(target,[target]).percent,end.percent-start.percent);
  assert.equal(actual.history.get(a).length,2);
  actual.setEnabled(false);actual.setEnabled(true);
  assert.equal(actual.summary(a).percent,null);
  actual.update([provisional],time(5010),cacheScopes([thread()],'another',null),true);
  assert.equal(actual.summary(a).provisional,true);
  assert.equal(actual.measure(target,[target]).percent,null);
});

test('different simultaneous threads keep independent unrounded deltas despite delayed retrieval',()=>{
  const tasks=[target,turn(7,24,b)];
  const points=[start,point(14,100.245),end];
  const result=measure(points,tasks);
  assert.equal(result.status,'available');
  assert.equal(result.percent,100.256-100.244);
  assert.equal(result.percent.toFixed(2),'0.01');
  const usage=new ActualUsage(true);
  usage.update([start,point(5,0.3,{source:b})],time(5000));
  usage.update([end,point(25,0.8,{source:b})],time(5000));
  assert.equal(usage.measure(tasks[1],tasks).percent,0.5);
  assert.equal(usage.summary(a).percent,100.256);
  assert.equal(usage.summary(b).percent,0.8);
  assert.equal(usage.summary(c).percent,null);
});

test('server cutoffs, never request times or a zero baseline, bracket complete turns',()=>{
  assert.equal(measure([start,start]).status,'pending');
  assert.equal(measure([start,point(19,100.25)]).status,'pending');
  assert.equal(measure([end]).reason,'baseline');
  assert.equal(measure([start,end],[turn(6,9),target]).reason,'ambiguous');
  assert.equal(measure([start,end],[target,turn(21,29)]).reason,'ambiguous');
  assert.equal(measure([start,end],[target,turn(21,null)]).reason,'ambiguous');
  assert.equal(measure([start,end],[target,turn(25,31)]).status,'available');
  assert.equal(measure([start,{...end,coveredFrom:time(6)}]).reason,'coverage');
  assert.equal(measure([start,{...end,coveredFrom:null}]).reason,'coverage');
});

test('grouped roots use the official total once, regardless of overlapping child turns',()=>{
  const usage=new ActualUsage(true);
  usage.update([point(5,2,{children:[b]}),point(5,1,{source:b})],time(5000));
  usage.update([point(25,2.5,{children:[b]}),point(25,1.25,{source:b})],time(5000));
  assert.equal(usage.summary(a).grouped,true);
  const result=usage.measure(target,[target,turn(11,19,b)]);
  assert.equal(result.status,'available');
  assert.equal(result.percent,0.5);
});

test('adding descendants preserves the baseline, repeated cutoffs and previously settled turns',()=>{
  const usage=new ActualUsage(true);
  usage.update([start],time(5000));
  usage.update([point(5,start.percent,{children:[b]})],time(5000));
  assert.equal(usage.summary(a).grouped,true);
  assert.equal(usage.history.get(a).length,1);
  assert.equal(usage.measure(target,[target]).status,'pending');
  usage.update([point(14,100.245,{children:[b]})],time(5000));
  usage.update([point(25,end.percent,{children:[b,c]})],time(5000));
  assert.equal(usage.measure(target,[target]).percent,end.percent-start.percent);
  usage.update([point(35,101,{children:[b,c,d]})],time(5000));
  assert.equal(usage.measure(target,[target]).percent,end.percent-start.percent);
});

test('grouped roots still require complete, comparable readings and a single root turn',()=>{
  const first=point(5,2,{children:[b]});
  const last=point(25,2.5,{children:[b,c]});
  assert.equal(measure([first,last],[target,turn(21,24)]).reason,'ambiguous');
  assert.equal(measure([first,{...last,cycle:time(12000)}]).reason,'cycle');
  assert.equal(measure([first,{...last,percent:1}]).reason,'correction');
  for(const opts of [{account:'other'},{plan:{...limits,planType:'other'}},{status:'partial'}]){
    assert.equal(measure([first,point(25,2.5,{children:[b,c],...opts})]).reason,'incomplete');
  }
});

test('partial, missing, revised, out-of-order, cross-week or differently scoped totals cannot settle',()=>{
  for(const samples of [
    [start,point(25,101,{status:'partial'})],
    [start,point(12,null,{status:'unavailable'}),end],
    [start,point(15,100.9),end],
    [start,end,point(25,100.29)],
    [start,end,point(23,100.28)],
    [start,point(25,101,{account:'other'})],
    [start,point(25,101,{plan:{...limits,planType:'other'}})],
    [start,point(25,101,{plan:null})],
    [start,{...end,cycle:time(12000)}],
    [{...start,cycle:null},end],
  ]) assert.equal(measure(samples).percent,null);
  assert.equal(point(1,0.5,{plan:{...limits,primary:{...limits.primary,resetsAt:time(604805)/1000}}}).cycle,null);
  assert.equal(point(3,null).status,'unavailable');
  assert.equal(point(3,-0.1).status,'unavailable');
  assert.throws(()=>usagePoints({data_as_of:iso(1),threads:[row(1),row(2)]},[thread()],'id',limits,time(50),()=>0));
});

function comparisons(points,tasks,shares) {
  const usage=new ActualUsage(true);
  for(const p of points)usage.update([p],time(5000));
  const estimates=new Map(tasks.map((task,i)=>[task.key,shares?.[i]]));
  return usage.comparisons(tasks,estimates);
}

test('one comparison on the last completed turn sums raw estimates for the same root only',()=>{
  const tasks=[turn(23,24),turn(7,8),turn(12,18,b),target,turn(29,null)];
  const estimates=[{percent:0.004},{percent:0.004},{percent:0.9},{percent:0.004},{percent:5}];
  const rows=comparisons([start,point(25,100.5,{children:[b]})],tasks,estimates);
  assert.equal(rows.size,3);
  assert.deepEqual(rows.get(target.key),{anchorId:tasks[0].key});
  const sum=rows.get(tasks[0].key);
  assert.equal(sum.count,3);
  assert.equal(sum.actual,100.5-start.percent);
  assert.deepEqual(sum.estimate,{percent:0.012,pending:false});
  assert.equal(sum.fromAt,time(5));assert.equal(sum.toAt,time(25));
});

test('do not split turns at a cutoff or reuse a turn across consecutive intervals',()=>{
  const tasks=[turn(6,9),target,turn(25,28)];
  const points=[start,point(14,100.25)];
  assert.equal(comparisons(points,tasks).size,0);
  const rows=comparisons([...points,end,point(30,100.8)],tasks);
  assert.equal(rows.size,3);
  assert.deepEqual(rows.get(tasks[0].key),{anchorId:target.key});
  assert.equal(rows.get(target.key).count,2);
  assert.equal(rows.get(target.key).actual,end.percent-start.percent);
  assert.equal(rows.get(tasks[2].key).count,1);
  assert.equal(rows.get(tasks[2].key).actual,100.8-end.percent);
  assert.equal(comparisons([start,end],[target,turn(24,null)]).size,0);
  assert.equal(comparisons([start,end],[turn(1,9),target]).size,0);
});

test('incomplete and unsettled estimates never look like a full comparison',()=>{
  const tasks=[turn(6,9),target];
  const get=(share,other=tasks[0])=>comparisons([start,end],[other,target],[share,{percent:0.25}]).get(target.key);
  assert.deepEqual(get({percent:0.01,pending:true}).estimate,{percent:null,pending:true});
  assert.deepEqual(get({percent:0.4,partial:true}).estimate,{percent:null,pending:false});
  assert.equal(get(null).estimate.percent,null);
  assert.equal(get(null).actual,end.percent-start.percent);
  // Keep the known total for display only. An inferred zero is not a settled share.
  assert.deepEqual(get(null,{...tasks[0],status:'terminated',interrupted:true}).estimate,
    {percent:null,pending:false,subtotal:.25,known:2,incomplete:0});
});

test('stopped turns preserve known shares without manufacturing a zero or clearing pending status',()=>{
  const stopped={...turn(6,9),status:'terminated'};
  const get=(left,right)=>comparisons([start,end],[stopped,target],[left,right]).get(target.key).estimate;
  assert.deepEqual(get(null,null),{percent:null,pending:false});
  assert.deepEqual(get(null,{percent:0}),{percent:null,pending:false,subtotal:0,known:1,incomplete:0});
  assert.deepEqual(get({percent:.004,partial:true},{percent:.004}),
    {percent:null,pending:false,subtotal:.008,known:2,incomplete:1});
  assert.deepEqual(get({percent:null,pending:true},{percent:1}),{percent:null,pending:true});
  assert.deepEqual(get({percent:.4},{percent:.6}),{percent:1,pending:false});
});

test('range totals preserve account, reset, correction, cutoff and full-history checks',()=>{
  const tasks=[turn(6,9),target];
  for (const samples of [[start,point(25,101,{account:'new'})],[start,{...end,cycle:time(12000)}],
    [start,{...end,coveredFrom:time(6)}],[start,point(14,100.25,{status:'partial'}),end],
    [start,{...end,percent:99}],[start,end,point(25,101)],[start,{...end,status:'partial'}]]) {
    assert.equal(comparisons(samples,tasks).size,0);
  }
  assert.equal(comparisons([start,end],[turn(6,9),{...target,status:'unknown'}]).size,0);
  assert.equal(comparisons([start,end],[target,{...turn(6,8),internal:true}]).size,0);
});

test('a 53-turn comparison carries one summary across pages without duplicating its owner',()=>{
  const now=()=>time(2*quiet+5500),ledger=new QuotaLedger({now,actualEnabled:true,since:time(-1)});
  for(let i=0;i<60;i++){
    const n=10+i*3+(i>=53?quiet:0);
    for(const [type,at] of [['task_started',n],['task_complete',n+1]]){
      ledger.observe(a,{type:'event_msg',timestamp:iso(at),payload:{type,turn_id:'turn-'+i}});
    }
  }
  ledger.actual.update([start],now());
  ledger.actual.update([point(168+quiet,105.904)],now());
  ledger.actual.update([point(190+2*quiet,106.404)],now());
  const page=(offset,limit)=>ledger.snapshot(now(),a,{offset,limit});
  const first=page(0,20),owner=first.rounds[7].weeklyComparison;
  assert.equal(owner.count,53);
  assert.equal(first.roundPage.continuation,undefined);
  const part=page(20,40);
  assert.equal(part.rounds.length,40);
  assert.deepEqual(part.roundPage.continuation,owner);
  assert.ok(part.rounds.every(r=>r.weeklyComparison.anchorId===owner.anchorId&&r.weeklyComparison.actual===undefined));
  assert.deepEqual(page(1,40).roundPage.continuation,first.rounds[0].weeklyComparison);
  assert.equal(page(7,40).roundPage.continuation,undefined);
  assert.equal(ledger.snapshot(now(),b,{offset:20,limit:40}).roundPage.continuation,undefined);
});

test('journal reopens without exposing stale account data and detects off-page same-thread work',t=>{
  const home=temp(t), now=()=>time(quiet+5500), closing=point(quiet+25,end.percent);
  const journal=new QuotaJournal(home,time(-1));
  const ledger=new QuotaLedger({journal,now,actualEnabled:true,since:journal.since});
  for(const [turn_id,n] of [['first',10],['second',21]]) {
    for (const [type,at] of [['task_started',n],['task_complete',n+1]]) {
      ledger.observe(a,{type:'event_msg',timestamp:iso(at),payload:{type,turn_id}});
    }
  }
  ledger.actual.update([start],now());
  ledger.actual.update([closing],now());
  const reload=new QuotaLedger({journal,now,since:journal.since,actualEnabled:true});
  assert.equal(reload.snapshot(now(),a).official.percent,null);
  reload.actual.update([closing],now());
  assert.equal(reload.actual.history.get(a).length,2);
  for (const offset of [0,1]) {
    const q=reload.snapshot(now(),a,{offset,limit:1});
    assert.equal(q.rounds[0].weeklyActual.reason,'ambiguous');
    const sum=q.rounds[0].weeklyComparison;
    if(offset===0){
      assert.equal(sum.count,2);
      assert.equal(sum.actual,end.percent-start.percent);
      assert.equal(q.roundPage.continuation,undefined);
    }else{
      assert.deepEqual(sum,{anchorId:a+':second'});
      assert.deepEqual(q.roundPage.continuation,reload.snapshot(now(),a).rounds[0].weeklyComparison);
    }
    assert.equal(q.official.percent,end.percent);
  }
  assert.equal(new QuotaLedger({journal,now,since:journal.since}).snapshot(now(),a).official.status,'disabled');
  const contents=fs.readFileSync(path.join(journal.dir,'2026-12-15.jsonl'),'utf8');
  assert.doesNotMatch(contents,/account|Authorization|token|prompt|plan/);
});

function fixture(t) {
  const home=temp(t);
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT,created_at INTEGER,creator_account_id TEXT,archived INTEGER,thread_source TEXT);CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  for(const id of [a,b,c,d])db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(id,time(-100)/1000,id===d?'other':'mine',id===c?1:0,id===b?'subagent':'user');
  db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(a,b);
  db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(b,c);
  db.close();
  return {home,entries:[a,b,c,d].map(id=>({id,mtime:base,title:'local only',file:'secret path'}))};
}

test('opt-in is local to the home and both offline switches take priority',t=>{
  const home=temp(t);
  assert.equal(threadUsageEnabled(home,{}),false);
  const dir=path.join(home,'cache','codex-runtime-monitor');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'thread-usage.enabled'),'1');
  assert.equal(threadUsageEnabled(home,{}),true);
  assert.equal(threadUsageEnabled(home,{CODEX_MONITOR_THREAD_USAGE:'0'}),false);
  for (const key of ['NETWORK','QUOTA'])assert.equal(threadUsageEnabled(home,{['CODEX_MONITOR_'+key+'_DISABLED']:'1',CODEX_MONITOR_THREAD_USAGE:'1'}),false);
  assert.equal(new QuotaMonitor(home,{live:false}).usageReader,null);
});

test('read-only fixed endpoint sends only whitelisted metadata, including nested archived descendants',async t=>{
  const {home,entries}=fixture(t);
  const expected=[thread(a,[b,c])];
  assert.deepEqual(queryThreads(home,entries,a,'mine',base),expected);
  fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({tokens:{account_id:'mine',access_token:'dummy-test-value'}}));
  const reader=new ThreadUsageReader(home,{now:()=>time(5000),request:async(url,init)=>{
    assert.equal(url,'https://chatgpt.com/backend-api/wham/usage/thread_usage/query_v2');
    assert.equal(init.redirect,'error');
    assert.equal(init.method,'POST');
    assert.deepEqual(JSON.parse(init.body),{threads:expected});
    return {ok:true,json:async()=>({data_as_of:iso(24),threads:[row(1.89,a,'partial')]})};
  }});
  const points=await reader.read(entries,a,limits,()=>0);
  assert.equal(points[0].grouped,true);
  assert.equal(points[0].status,'partial');
  assert.doesNotMatch(JSON.stringify(points),/mine|dummy|secret|local only/);
});

test('background failure leaves account readings intact and retries on cooldown',async t=>{
  let n=5000, count=0;
  const reader={read:async()=>({rateLimits:limits}),stop(){}};
  const usageReader={read:async()=>{count++;throw Error('sensitive response');},stop(){}};
  const monitor=new QuotaMonitor(temp(t),{now:()=>time(n),reader,usageReader});
  t.after(()=>monitor.stop());
  monitor.entries=[{id:a}];
  await monitor.refresh(false);await monitor.usagePending;
  const q=monitor.snapshot(a);
  assert.equal(q.official.status,'error');
  assert.equal(q.windows.weekly.usedPercent,4);
  assert.doesNotMatch(JSON.stringify(q),/sensitive/);
  n+=29;await monitor.refresh();assert.equal(count,1);
  n+=1;await monitor.refresh();assert.equal(count,2);
  n+=295;await monitor.refresh(false);assert.equal(count,2);
  n+=5;await monitor.refresh(false);assert.equal(count,3);
});

test('one eligible turn settles from a durable baseline after restarting the monitor',async t=>{
  const home=temp(t), file=path.join(home,'turn.jsonl');
  const entry={id:a,file,mtime:time(100)};
  fs.writeFileSync(file,'');
  const reader={read:async()=>({rateLimits:limits}),stop(){}};
  let now=0,sample=start;
  const usageReader={read:async(entries,selected,limits,coverage)=>{
    assert.equal(selected,a);
    return [{...sample,at:time(now),coveredFrom:coverage(a)}];
  },stop(){}};
  const open=()=>new QuotaMonitor(home,{persist:true,now:()=>time(now),reader,usageReader});
  const monitor=open();
  now=6;
  await monitor.poll([entry],a);await monitor.refreshing;await monitor.usagePending;
  monitor.stop();
  const log=[['task_started',10],['task_complete',20]].map(([type,n])=>
    JSON.stringify({type:'event_msg',timestamp:iso(n),payload:{type,turn_id:'turn'}}));
  fs.writeFileSync(file,log.join('\n')+'\n');
  now=quiet+400;sample=point(quiet+25,end.percent,{children:[b]});
  const resumed=open();
  t.after(()=>resumed.stop());
  await resumed.poll([entry],a);await resumed.refreshing;await resumed.usagePending;
  const {official,rounds}=resumed.snapshot(a);
  assert.equal(official.percent,end.percent);
  assert.equal(official.grouped,true);
  assert.equal(rounds[0].weeklyActual.status,'available');
  assert.equal(rounds[0].weeklyActual.percent,end.percent-start.percent);
  assert.equal(rounds[0].weeklyEstimate,null);
});

test('shutting down cancels a pending official request and prevents subsequent reads',async t=>{
  const {home,entries}=fixture(t);
  fs.writeFileSync(path.join(home,'auth.json'),JSON.stringify({tokens:{account_id:'mine',access_token:'fake'}}));
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const reader=new ThreadUsageReader(home,{now:()=>time(5000),request:async(url,{signal})=>{
    started();
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));
  }});
  const pending=reader.read(entries,a,limits,()=>0);
  await ready;reader.stop();
  await assert.rejects(pending,/cancelled/);
  await assert.rejects(reader.read(entries,a,limits,()=>0),/unavailable/);
});

test('offline cache survives both network failures, cold start and paging, then follows the next official batch',async t=>{
  const {home,entries}=fixture(t);
  const auth=path.join(home,'auth.json');
  const signIn=account_id=>fs.writeFileSync(auth,JSON.stringify({tokens:{account_id,access_token:'fake-secret'}}));
  signIn('mine');
  let n=quiet+5000, offline=false, response=5, percent=1, loginPlan=limits;
  const now=()=>time(n);
  const reader={read:async()=>{
    if(offline)throw Error('timeout');
    return {rateLimits:loginPlan};
  },stop(){}};
  const request=async()=>{
    if(response==='offline')throw Error('connection lost');
    if(response===401 || response===403)return {ok:false,status:response};
    return {ok:true,json:async()=>({data_as_of:iso(response),threads:[row(percent)]})};
  };
  const journal=new QuotaJournal(home,time(-150));
  const open=()=>{
    const m=new QuotaMonitor(home,{now,reader,usageReader:new ThreadUsageReader(home,{now,request}),persist:true});
    m.entries=entries;m.selected=a;m.files.set(a,{complete:true,coveredFrom:0});
    t.after(()=>m.stop());
    return m;
  };
  let m=open();
  const refresh=async()=>{n+=305;await m.refresh(false);await m.usagePending;return m.snapshot(a);};
  const log=(turn_id,start,end)=>{
    for(const [type,at] of [['task_started',start],['task_complete',end]])
      m.ledger.observe(a,{type:'event_msg',timestamp:iso(at),payload:{type,turn_id}});
  };
  log('first',6,9);log('later',10,20);
  await refresh();
  response=quiet+25;percent=1.25;
  const online=await refresh();
  const group=online.rounds[0].weeklyComparison;
  assert.equal(group.actual,.25);assert.equal(group.count,2);
  const cacheFile=path.join(journal.dir,'2026-12-15.jsonl');
  const saved=()=>fs.readFileSync(cacheFile,'utf8').split('\n').filter(line=>line.includes('"thread-usage"'));
  const before=saved();
  assert.equal(before.length,2);assert.doesNotMatch(before.join(''),/mine|fake-secret|Authorization|account_id|plan/);
  const check=q=>{
    assert.equal(q.official.stale,true);assert.equal(q.official.cachedStatus,'available');
    assert.equal(q.official.asOf,time(quiet+25));assert.equal(q.official.fetchedAt,now());
    assert.equal(q.official.percent,1.25);
    assert.deepEqual(q.rounds.find(r=>r.turnId==='later').weeklyComparison,group);
    assert.deepEqual(saved(),before);
  };
  response='offline';check(await refresh());
  offline=true;check(await refresh());
  m.stop();m=open();
  assert.equal(m.snapshot(a).official.percent,null);
  check(await refresh());
  const older=m.snapshot(a,{offset:1,limit:1});
  assert.deepEqual(older.rounds[0].weeklyComparison,{anchorId:group.anchorId});
  assert.deepEqual(older.roundPage.continuation,group);
  log('new',quiet+28,quiet+30);
  const pending=await refresh();check(pending);
  assert.equal(pending.rounds[0].weeklyActual.reason,'posting');
  assert.equal(pending.rounds[0].weeklyComparison,undefined);
  n+=quiet;
  response=2*quiet+35;percent=1.5;check(await refresh()); // ranking came back first
  offline=false;
  const fresh=await refresh();
  assert.equal(fresh.official.stale,false);assert.equal(fresh.official.asOf,time(2*quiet+35));
  assert.equal(fresh.rounds[0].weeklyActual.percent,.25);
  assert.deepEqual(fresh.rounds[1].weeklyComparison,group);
  assert.equal(saved().length,3);
  response='offline';loginPlan={...limits,planType:'different'};
  assert.equal((await refresh()).official.percent,null);
  loginPlan=limits;signIn('other');
  assert.equal((await refresh()).official.percent,null);
  signIn('mine');
  for(const status of [401,403]){
    response=status;assert.equal((await refresh()).official.percent,null);
    response='offline';assert.equal((await refresh()).official.percent,null);
    response=2*quiet+35;assert.equal((await refresh()).official.percent,1.5);
  }
  fs.writeFileSync(auth,'{}');response='offline';
  assert.equal((await refresh()).official.percent,null);
});
