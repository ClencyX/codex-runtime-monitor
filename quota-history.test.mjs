import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {QuotaLedger,QuotaMonitor} from './quota.mjs';
import {QuotaJournal} from './quota-journal.mjs';
import {rollingEdges} from './quota-actual.mjs';

const day=86400000, hour=3600000, now=Date.UTC(2026,11,17,12);
const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
function temp(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-history-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}
function open(home,time){
 const journal=new QuotaJournal(home,time);
 const l=new QuotaLedger({journal,actualEnabled:true,now:()=>time,since:journal.since});
 assert.equal(journal.error,false);
 return l;
}
function task(source,turn,start,end=start+1000){
 return {type:'task',source,turn,start,end,status:'completed',internal:false};
}
function partial(end,percent){
 const asOf=end+45*60000;
 return {type:'thread-usage',source:a,asOf,at:asOf,cycle:now+4*day,scope:'f'.repeat(64),
  createdAt:now-30*day,coveredFrom:0,status:'partial',percent,grouped:false};
}
function activate(l){
 const points=l.actual.history.get(a);
 l.actual.activate(points.at(-1));
 return points;
}

test('a pre-upgrade journal never claims coverage of missing days; history grows across restarts',t=>{
 const home=temp(t),dir=path.join(home,'cache','codex-runtime-monitor','quota-v2');
 fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'enabled-at'),String(now-45*day));
 for(const days of [0,3,8,10]){
  const time=now+days*day,l=open(home,time);
  assert.equal(l.boundaryFloor(time),Math.max(now-8*day,time-16*day));
  l.journal.error=true;
  assert.equal(l.boundaryFloor(time),time-8*day);
 }
});

test('old daily files keep only task boundaries, links and the fork origin bit until day 16',t=>{
 const home=temp(t),l=open(home,now-20*day),j=l.journal,when=now-9*day;
 const write=r=>j.append(when,r,when);
 write({...task(a,'one',when),title:'discard',prompt:'discard'});
 write({type:'parent',id:b,parentId:a,forked:true,createdAt:when});
 write(task(b,'one',when,when+2000));
 write({type:'turn-link',source:b,turn:'one',rootTurn:'one'});
 write({type:'turn-model',source:a,turn:'one',model:'discard'});
 for(let i=0;i<2;i++)write({type:'turn-tokens',source:b,turn:'one',origin:'native',at:when+i,counts:{input:10,output:2,cached:1}});
 write({...partial(when-45*60000,.2),at:when});
 write({type:'point',at:when,kind:'weekly',origin:'official',used:12,resetAt:now});
 const current=open(home,now);
 const names=fs.readdirSync(j.dir).filter(n=>n.endsWith('.jsonl'));
 assert.deepEqual(names,['2026-12-08.bounds.jsonl']);
 const cache=fs.readFileSync(path.join(j.dir,names[0]),'utf8');
 assert.doesNotMatch(cache,/discard|input|token|counts|scope|percent|weekly|point|thread-usage|prompt|model|title/);
 assert.equal(cache.match(/turn-native/g).length,1);
 assert.equal(current.snapshot(now,a).turnTotals.count,0);
 assert.equal(current.actual.history.size,0);
 assert.equal(current.accounting.evidence.find(t=>t.source===a).end,when+2000);
 assert.equal(current.tasks.get(b+':one').tokenSample,undefined);
 assert.deepEqual(open(home,now).snapshot(now,a).rounds,[]);
 const expired=open(home,when+17*day);
 assert.equal(expired.tasks.size,0);
 assert.equal(fs.readdirSync(j.dir).some(n=>n.endsWith('.jsonl')),false);
});

test('an expired worker blocks a fake zero on its interrupted parent without retaining its counts',t=>{
 const home=temp(t),j=open(home,now-20*day).journal,edge=now-8*day;
 const records=[{type:'parent',id:b,parentId:a},task(b,'worker',edge-2*hour,edge-hour),
  {type:'turn-link',source:b,turn:'worker',rootTurn:'root'},
  {type:'turn-tokens',source:b,turn:'worker',origin:'native',counts:{input:500,output:0,cached:0},at:edge-hour-5000},
  {...task(a,'root',edge-3*hour,edge+hour),status:'terminated',interrupted:true}];
 for(const r of records){const when=r.at??r.end??edge-2*hour;j.append(when,r,when);}
 const live=open(home,now-hour);
 for(const [l,time] of [[live,now-hour],[live,now],[open(home,now),now]]){
  const q=l.snapshot(time,a);
  assert.equal(q.turnTotals.count,1);assert.equal(q.turnTotals.known,0);
  assert.equal(q.rounds[0].weeklyEstimate?.workers,1);
  assert.equal(q.rounds[0].weeklyEstimate?.partial,true);
  assert.ok(!q.rounds[0].weeklyEstimate?.stoppedZero);
  if(time===now)assert.equal(l.tasks.get(b+':worker').tokenSample,undefined);
 }
});

test('losing a sample at the retention boundary never turns a previously active task into zero',t=>{
 const edge=now-8*day;
 for(const origin of ['native','legacy']){
  const home=temp(t),j=open(home,now-20*day).journal;
  const start=edge-18*hour,end=edge+hour;
  j.append(start,{...task(a,'one',start),status:'running',end:null},start);
  j.append(start,{type:'turn-tokens',source:a,turn:'one',origin,at:start+100,counts:{input:500,cached:0,output:0}},start+100);
  j.append(end,{...task(a,'one',start,end),status:'terminated',interrupted:true},end);
  const l=open(home,now);
  assert.equal(l.snapshot(now,a).turnTotals.known,0,origin);
  l.saveTokens(l.tasks.get(a+':one'),{input:0,output:0,cached:0},origin,end-1,false);
  assert.equal(l.snapshot(now,a).turnTotals.known,0,origin);
 }
});

test('the last lower observation survives the old 23h15 cutoff without changing the displayed history',()=>{
 const l=new QuotaLedger({now:()=>now,actualEnabled:true,since:now-20*day});
 const p=partial(now-day,.32),next=partial(now-day+hour,.55);
 l.restore(task(a,'one',now-6*day));l.restore(task(a,'two',now-2*day));
 l.restore(p);l.restore(next);activate(l);
 const edge=rollingEdges(p.asOf).oldEdge+8*day;
 for(const time of [edge,edge+1,edge+2*hour]){
  const q=l.snapshot(time,a);
  assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[2,2,.55]);
  assert.equal(q.rounds[0].weeklyComparison.direction,'updated');
  assert.equal(q.official.comparison,null);
 }
});

test('an archived departure still constrains the later correction across cold starts; no hidden row leaks',t=>{
 const home=temp(t),j=open(home,now-20*day).journal;
 const first=partial(now-60*hour,.53), second=partial(now-54*hour,.36),last=partial(now-51*hour,.55);
 for(const r of [task(a,'old',now-225*hour),task(a,'kept',now-6*day),task(a,'new',now-57*hour),
   first,second,last,partial(now-hour,.55)]){
  const time=r.at??r.end;
  j.append(time,r,time);
 }
 for(let i=0;i<2;i++){
  const l=open(home,now);
  assert.equal(activate(l).length,4);
  const q=l.snapshot(now,a,{limit:1,offset:0});
  assert.equal(l.accounting.evidence.length,3);
  assert.equal(q.roundPage.total,2);assert.equal(q.rounds[0].weeklyComparison.direction,'updated');
  assert.equal(q.rounds[0].weeklyComparison.count,2);
  assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[2,2,.55]);
  const page=l.snapshot(now,a,{limit:1,offset:1});
  assert.equal(page.rounds[0].turnId,'kept');
  assert.deepEqual(page.roundPage.continuation,q.rounds[0].weeklyComparison);
  assert.doesNotMatch(JSON.stringify([q,page]),/:old/);
 }
});

test('a reverse group split across the eight-day boundary cannot charge its hidden member to a visible row',()=>{
 const l=new QuotaLedger({since:now-20*day,now:()=>now,actualEnabled:true});
 for(const r of [task(a,'hidden',now-8*day-1*hour),task(a,'visible',now-8*day+hour),task(a,'kept',now-3*day),
   partial(now-30*hour,1),partial(now-18*hour,.4)])l.restore(r);
 activate(l);
 const q=l.snapshot(now,a);
 assert.deepEqual(q.rounds.map(r=>r.turnId),['kept','visible']);
 assert.equal(q.rounds[1].weeklyComparison,undefined);
 assert.equal(q.official.rolling.reverse,0);
 assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[2,1,.4]);
});

test('a quiet monitor expires official samples after eight days without discarding older task boundaries',()=>{
 const l=new QuotaLedger({since:now-20*day,now:()=>now,actualEnabled:true});
 const p=partial(now-3*hour,.5),last=partial(now-hour,.5);
 for(const r of [task(a,'old',now-6*day),p,last])l.restore(r);
 activate(l);
 l.snapshot(p.asOf+8*day,a);
 assert.equal(l.actual.history.get(a).length,2);
 l.snapshot(p.asOf+8*day+1,a);
 assert.deepEqual(l.actual.history.get(a),[last]);
 const expired=l.snapshot(last.asOf+8*day+1,a);
 assert.equal(expired.official.percent,null);
 assert.equal(l.actual.history.has(a),false);
 assert.equal(l.actual.active.has(a),false);
 assert.equal(expired.turnTotals.count,0);
 assert.equal(l.tasks.get(a+':old').boundaryOnly,true);
});

test('expanding a verified tail past a large compaction preserves coverage, but a lost task still breaks it',async t=>{
 for(const type of ['compacted','event_msg']){
  const home=temp(t), file=path.join(home,'session.jsonl');
  const monitor=new QuotaMonitor(home,{now:()=>now});
  t.after(()=>monitor.stop());
  const line=(kind,payload)=>JSON.stringify({timestamp:new Date(now-hour).toISOString(),ordinal:1,type:kind,payload})+'\n';
  const large=line(type,{type:'task_started',nested:{type:'compacted'},text:'a'.repeat(3900000)});
  fs.writeFileSync(file,line('other',{text:'b'.repeat(5000000)})+large+line('event_msg',{type:'task_complete',turn_id:'one'}));
  const entry={id:a,file,mtime:now};
  await monitor.read(entry);
  const cursor=monitor.files.get(a);
  // Simulate a completed metadata pass before selecting this large file.
  monitor.pendingHistory.clear();cursor.scanned=true;cursor.coveredFrom=0;
  await monitor.read(entry,true);
  assert.equal(cursor.complete,true);
  assert.equal(cursor.coveredFrom,type==='compacted'?0:now-hour);
  assert.equal(monitor.errors,type==='compacted'?0:1);
 }
});

test('losing an expected worker log cannot turn unlinked work into an assigned window',async t=>{
 for(const mode of ['ok','missing','corrupt']){
  const home=temp(t), file=path.join(home,'worker.jsonl');
  const monitor=new QuotaMonitor(home,{now:()=>now,usageReader:{stop(){}}});
  t.after(()=>monitor.stop());
  const l=monitor.ledger;l.since=now-20*day;
  const entry={id:b,parentId:a,file,mtime:now};
  const lines=['task_started','task_complete'].map((type,i)=>JSON.stringify({
   timestamp:new Date(now-3*day+i*1000).toISOString(),type:'event_msg',
   payload:{type,turn_id:'worker',root_turn_id:'missing'}
  }));
  if(mode!=='missing')fs.writeFileSync(file,lines.map(x=>mode==='ok'?x:x.slice(0,-1)).join('\n')+'\n');
  for(const r of [task(a,'old',now-191*hour),task(a,'kept',now-3*day),
    partial(now-30*hour,.8),partial(now-18*hour,.4)])l.restore(r);
  activate(l);
  await monitor.read(entry);
  const q=monitor.snapshot(a);
  assert.equal(monitor.windowReady(a),mode==='ok',mode);
  assert.equal(monitor.windowReady('other'),true,mode);
  assert.ok(q.turnTotals.settled<=1,mode);
  assert.ok((q.turnTotals.actual??0)<=.4,mode);
  assert.equal(q.official.rolling?.window,undefined,mode);
  assert.equal(q.official.comparison,null);
  if(mode==='ok')assert.equal(q.turnTotals.actual,.4);
  if(mode==='missing'){
   fs.writeFileSync(file,lines.join('\n')+'\n');await monitor.read(entry);
   assert.equal(monitor.windowReady(a),true);
   assert.equal(monitor.snapshot(a).turnTotals.actual,.4);
  }
 }
});

test('a later terminal record cannot hide a damaged nested worker, and repair restores exact usage',async t=>{
 const home=temp(t),file=path.join(home,'nested.jsonl');
 const monitor=new QuotaMonitor(home,{now:()=>now,usageReader:{stop(){}}});
 t.after(()=>monitor.stop());
 const l=monitor.ledger;l.since=now-20*day;
 const entry={id:'nested',parentId:b,file,mtime:now};
 l.register({id:b,parentId:a},false);
 const point=(time,percent)=>({...partial(time-45*60000,percent),createdAt:now-day,status:'available'});
 for(const r of [task(a,'one',now-hour),point(now-2*hour,0),point(now-1000,.6)])l.restore(r);
 activate(l);
 const text=['task_started','task_complete'].map((type,i)=>JSON.stringify({
  timestamp:new Date(now-hour+i*500).toISOString(),type:'event_msg',
  payload:{type,turn_id:'child',root_turn_id:'one'}
 })).join('\n')+'\n';
 fs.writeFileSync(file,text.replace('{','!'));
 for(let i=0;i<2;i++){
  await monitor.read(entry);
  assert.equal(monitor.windowReady(a),false);
  assert.equal(monitor.windowReady('elsewhere'),true);
  const q=monitor.snapshot(a);
  assert.equal(q.turnTotals.settled,0);
  assert.equal(q.official.table.actual,null);
  assert.equal(q.rounds[0].weeklyActual.percent,null);
  assert.equal(q.official.comparison,null);
 }
 fs.writeFileSync(file,text);fs.utimesSync(file,new Date(now),new Date(now));
 await monitor.read(entry);
 assert.equal(monitor.windowReady(a),true);
 assert.equal(monitor.snapshot(a).turnTotals.actual,.6);
});

test('a temporarily missing worker cannot manufacture a stopped zero and does not affect other families',async t=>{
 const home=temp(t),monitor=new QuotaMonitor(home,{now:()=>now,usageReader:{stop(){}}});
 t.after(()=>monitor.stop());
 const l=monitor.ledger;l.since=now-20*day;
 for(const source of [a,'other'])l.restore({...task(source,'stopped',now-hour),status:'terminated',interrupted:true});
 const entry={id:b,parentId:a,file:path.join(home,'missing.jsonl'),mtime:now};
 assert.equal(monitor.snapshot(a).turnTotals.known,1);
 await monitor.read(entry);
 monitor.errors=0;
 assert.equal(monitor.snapshot(a).turnTotals.known,0);
 assert.ok(monitor.snapshot(a).readErrors);
 assert.equal(monitor.snapshot('other').turnTotals.known,1);
 assert.equal(monitor.snapshot('other').readErrors,0);
 fs.writeFileSync(entry.file,'');
 await monitor.read(entry);
 assert.equal(monitor.snapshot(a).turnTotals.known,1);
});

test('window inference waits for worker history and does not affect automatic session following',t=>{
 const monitor=new QuotaMonitor(temp(t),{now:()=>now,usageReader:{stop(){}}});
 t.after(()=>monitor.stop());
 const l=monitor.ledger;l.since=now-20*day;
 l.register({id:b,parentId:a},false);
 const c='33333333-3333-4333-8333-333333333333';
 for(const r of [task(a,'old',now-8*day+hour),task(a,'kept',now-3*day),task(c,'archived',now-10*day),
    partial(now-30*hour,.8),partial(now-18*hour,.4)])l.restore(r);
 activate(l);
 assert.equal(monitor.sessionStarts().has(c),false);
 monitor.files.set(b,{complete:true});
 const view=()=>monitor.snapshot(a).official.rolling?.window;
 assert.equal(view(),1);
 monitor.pendingHistory.add(b);
 assert.equal(view(),undefined);
 monitor.pendingHistory.clear();monitor.files.get(b).complete=false;
 assert.equal(view(),undefined);
 monitor.files.get(b).complete=true;
 assert.equal(view(),1);assert.equal(monitor.sessionStarts().get(a),now-3*day);
});
