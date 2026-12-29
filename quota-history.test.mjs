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

// The last eight rows below the assigned window form a display group.
// They have no shared actual charge. The cutoff must not allocate one.
function displayFixture(){
 const edge=now-8*day,src=a;
 const rows=[];
 const store=(type,at,data)=>rows.push({type,at,...data});
 const add=(turn,start)=>{
  const end=start+60000;
  rows.push(task(src,turn,start,end));
  store('turn-tokens',end,{source:src,turn,counts:{input:200,output:5,cached:150},origin:'native'});
 };
 for(let i=0;i<8;i++)add('tail'+i,edge+(i-2)*hour+1000);
 for(let i=0;i<25;i++)add('in'+i,now-4*day+i*hour);
 for(let i=0;i<10;i++)store('point',edge+(i-3)*hour+31000,{kind:'weekly',origin:'official',used:10+i,resetAt:now-2*day});
 rows.push(partial(now-12*hour,7.29),partial(now-6*hour,7.29));
 return {rows,before:now-5*hour,until:edge+5*hour+61000+8*day};
}
function displayedLedger(rows,before){
 const l=new QuotaLedger({since:now-20*day,now:()=>before,actualEnabled:true});
 for(const r of rows)l.restore(r);
 activate(l);
 return l;
}
test('a closed unassigned tail stays together across pages until the last end plus eight days',()=>{
 const {rows,before,until}=displayFixture(), l=displayedLedger(rows,before);
 const full=l.snapshot(before,a), known=full.rounds.slice(-8);
 assert.deepEqual([full.turnTotals.settled,full.turnTotals.count,full.turnTotals.actual],[25,33,7.29]);
 assert.ok(known.every(r=>!r.weeklyComparison && r.tokens && r.weeklyEstimate));
 for(const time of [now,until-1,until]){
  const q=l.snapshot(time,a);
  assert.deepEqual(q.turnTotals,full.turnTotals);
  assert.deepEqual(q.rounds.slice(-8),known);
  assert.equal(q.official.table.count,25);
  assert.equal(q.official.table.actual,7.29);
  assert.equal(q.official.comparison,null);
  const old=l.tasks.get(known.at(-1).id);
  assert.equal(old.boundaryOnly,true);
  assert.equal(old.tokenSample,undefined);
  assert.ok(!l.estimates.has(old.key));
  const page=l.snapshot(time,a,{limit:2,offset:31});
  assert.deepEqual(page.roundPage,{offset:31,limit:2,total:33});
  assert.deepEqual(page.rounds,known.slice(-2));
  assert.deepEqual(page.turnTotals,q.turnTotals);
 }
 const done=l.snapshot(until+1,a);
 assert.deepEqual([done.turnTotals.settled,done.turnTotals.count,done.turnTotals.actual],[25,25,7.29]);
 assert.ok(!done.rounds.some(row=>row.turnId.startsWith('tail')));
});

test('display details survive a restart, expire together and never contain a title or a prompt',t=>{
 const {rows,before,until}=displayFixture(),home=temp(t), j=open(home,now-20*day).journal;
 for(const r of rows){const at=r.at??r.end;j.append(at,r,at);}
 const l=open(home,before);activate(l);
 l.tasks.get(a+':tail0').title='private message';
 const first=l.snapshot(before,a,{limit:1});
 const q=l.snapshot(now,a);
 assert.equal(q.rounds.length,33);
 assert.deepEqual(q.turnTotals,first.turnTotals);
 const saved=fs.readFileSync(path.join(j.dir,'display-groups.json'),'utf8');
 assert.doesNotMatch(saved,/private message|title|prompt|tokenHistory|cacheProof/);
 const restarted=open(home,now);activate(restarted);
 const page=restarted.snapshot(now,a,{limit:2,offset:31});
 assert.deepEqual(page.turnTotals,first.turnTotals);
 assert.equal(page.rounds.at(-1).tokens.input,200);
 assert.equal(page.rounds.at(-1).title,'');
 assert.equal(restarted.snapshot(now,a,null,false,false).turnTotals.count,31);
 assert.equal(restarted.snapshot(now,a).turnTotals.count,33);
 const finish=open(home,until+1);activate(finish);
 assert.equal(finish.snapshot(until+1,a).turnTotals.count,25);
 assert.doesNotMatch(fs.readFileSync(path.join(j.dir,'display-groups.json'),'utf8'),/tail0/);
});

test('loading previous daily details recovers only the matching tail, without a pre-upgrade display file',t=>{
 const {rows,before,until}=displayFixture(),home=temp(t),j=open(home,now-20*day).journal;
 for(const r of rows){const at=r.at??r.end;j.append(at,r,at);}
 const expected=displayedLedger(rows,before).snapshot(before,a);
 const l=open(home,now);activate(l);
 const first=l.snapshot(now,a,{limit:1});
 assert.deepEqual(first.turnTotals,expected.turnTotals);
 assert.equal(first.roundPage.total,33);
 assert.deepEqual(l.snapshot(now,a,{limit:10,offset:25}).rounds,expected.rounds.slice(-8));
 const next=open(home,until);activate(next);
 assert.deepEqual(next.snapshot(until,a).turnTotals,expected.turnTotals);
 assert.equal(next.snapshot(until+1,a).rounds.length,25);
});

test('display group membership never leaks across logins or a missing task boundary',()=>{
 const {rows,before}=displayFixture();
 for(const mode of ['account','missing','disabled']){
  const l=displayedLedger(rows,before);
  l.snapshot(before,a);
  if(mode==='account')l.actual.activate({...l.actual.active.get(a),scope:'a'.repeat(64)});
  if(mode==='disabled')l.actual.setEnabled(false);
  if(mode==='missing')l.tasks.delete(a+':tail0');
  const q=l.snapshot(now,a);
  assert.equal(q.turnTotals.count,31,mode);
  assert.equal(q.rounds.length,31,mode);
  assert.ok(!q.rounds.some(r=>['tail0','tail1'].includes(r.turnId)),mode);
 }
});

test('a late posting and new tasks use live figures and do not extend the display group',()=>{
 const {rows,before,until}=displayFixture();
 const l=displayedLedger(rows,before);
 const first=l.snapshot(before,a);
 const update={...partial(now-hour,7.89),at:now};
 const newTask=task(a,'new',now-30000);
 l.now=()=>now;
 l.restore(newTask);l.actual.update([update],now);
 const fresh=displayedLedger([...rows,newTask,update],now).snapshot(now,a);
 const view=l.snapshot(now,a);
 assert.deepEqual(view.official,fresh.official);
 assert.equal(view.turnTotals.actual,7.89);
 assert.equal(view.turnTotals.settled,25);
 assert.equal(view.turnTotals.count,34);
 assert.equal(view.rounds[0].turnId,'new');
 assert.deepEqual(view.rounds.slice(-8),first.rounds.slice(-8));
 assert.equal(l.snapshot(until+1,a).turnTotals.count,26);
});

test('retained details cannot pull in adjacent archive rows, make zeros from gaps or extend past 16 days',t=>{
 const {rows,before}=displayFixture();
 const l=displayedLedger([task(a,'unrelated',now-11*day),...rows],before);
 l.snapshot(before,a);
 const q=l.snapshot(now,a);
 assert.equal(q.turnTotals.count,33);
 assert.ok(q.rounds.every(row=>row.turnId!=='unrelated'));
 assert.ok(q.rounds.slice(-8).every(r=>r.weeklyActual.percent===null&&!r.weeklyComparison));
 assert.equal(l.snapshot(now+9*day,a).rounds.length,0);
 assert.equal(l.display.saved.size,0);
 const home=temp(t),j=open(home,now-20*day).journal;
 for(const r of rows){
  if(r.type==='turn-tokens'&&r.turn==='tail0')continue;
  const at=r.at??r.end;j.append(at,r,at);
 }
 const incomplete=open(home,now);activate(incomplete);
 assert.equal(incomplete.snapshot(now,a).turnTotals.count,31);
});

function settledFixture(){
 const edge=now-8*day;
 const rows=[];
 for(const [i,at] of [edge-hour,edge+2*hour,edge+10*hour].entries()){
  rows.push(task(a,'row'+i,at),{type:'turn-tokens',source:a,turn:'row'+i,at:at+500,
    counts:{input:100+i,output:10,cached:55},origin:'native'});
 }
 rows.push(partial(now-30*hour,7.29),partial(now-27*hour,7.29));
 return {rows,before:now-2*hour,until:edge+10*hour+1000+8*day};
}

test('a verified multi-turn subtotal stays together on every page and expires only once',()=>{
 const {rows,before,until}=settledFixture(),l=displayedLedger(rows,before);
 const original=l.snapshot(before,a);
 assert.equal(original.turnTotals.actual,7.29);
 for(const time of [now,until-1,until]){
  const q=l.snapshot(time,a,{offset:0,limit:1}), page=l.snapshot(time,a,{offset:2,limit:1});
  assert.deepEqual(page.turnTotals,original.turnTotals);
  assert.deepEqual(q.turnTotals,original.turnTotals);
  assert.equal(q.rounds[0].weeklyComparison.retained,true);
  assert.equal(q.rounds[0].weeklyComparison.count,3);
  assert.deepEqual(page.roundPage.continuation,q.rounds[0].weeklyComparison);
  assert.equal(page.rounds[0].tokens.input,100);
  assert.equal(l.tasks.get(a+':row0').tokenSample,undefined);
  assert.equal(q.official.comparison,null);
  assert.equal(q.official.table.actual,null);
 }
 const gone=l.snapshot(until+1,a);
 assert.equal(gone.turnTotals.count,0);
 assert.equal(l.display.settled.size,0);
});

test('separate assigned groups keep their own membership and expiry without doubling a live amount',()=>{
 const edge=now-8*day,before=now-4*hour;
 const rows=[...[-3,1,4,6].map((h,i)=>task(a,'r'+i,edge+h*hour)),
  partial(now-29*hour,7.29),partial(now-22*hour,3),partial(now-21*hour,3)];
 const l=displayedLedger(rows,before);
 assert.equal(l.snapshot(before,a).turnTotals.settled,4);
 const combined=l.snapshot(now,a);
 assert.equal(combined.turnTotals.actual,7.29);
 assert.deepEqual(combined.rounds.filter(r=>r.weeklyComparison?.count).map(r=>r.weeklyComparison.actual),[3,4.29]);
 for(const t of [now+2*hour,now+5*hour]){
  const q=l.snapshot(t,a);
  assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[2,2,3]);
 }
 assert.equal(l.snapshot(now+7*hour,a).turnTotals.count,0);
});

test('a cached sum cannot survive a change in scope, correction, missing member, or incomplete coverage',()=>{
 for(const mode of ['identity','correction','missing','unreadable','tamper','worker']){
  const {rows,before}=settledFixture(),l=displayedLedger(rows,before);
  l.snapshot(before,a);
  l.now=()=>now;
  if(mode==='identity')l.actual.activate({...l.actual.active.get(a),scope:'1'.repeat(64)});
  if(mode==='correction')l.actual.update([partial(now-26*hour,8.1)],now);
  if(mode==='missing'){l.tasks.delete(a+':row0');l.estimates=null;}
  if(mode==='tamper')l.display.settled.get(a+':row2').proof.actual=72.9;
  if(mode==='worker'){
   l.register({id:b,parentId:a},false);
   l.restore(task(b,'late',now-31*hour));l.estimates=null;
  }
  const q=l.snapshot(now,a,null,true,mode!=='unreadable');
  assert.equal(q.turnTotals.actual,null,mode);
  assert.ok(!q.rounds.some(r=>r.weeklyComparison?.retained),mode);
 }
});

test('later activity cannot join or extend a retained group',()=>{
 const {rows,before,until}=settledFixture(),l=displayedLedger(rows,before);
 l.snapshot(before,a);
 l.now=()=>now;
 l.register({id:b,parentId:a},false);
 l.restore(task(b,'outside',now-26*hour));
 l.restore(task(a,'new',now-10000));l.estimates=null;
 const q=l.snapshot(now,a);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual,q.turnTotals.count],[3,7.29,4]);
 assert.equal(q.rounds[0].weeklyActual.reason,'posting');
 assert.equal(q.rounds[1].weeklyComparison.retained,true);
 assert.equal(l.snapshot(until+1,a).turnTotals.count,1);
});

test('settled display snapshots survive compaction without retaining raw records or private text',t=>{
 const {rows,until}=settledFixture(), home=temp(t), j=open(home,now-20*day).journal;
 const before=now-14*hour;
 // The first turn belongs to a UTC file compacted before the cold start.
 rows[0].start-=12*hour;rows[0].end-=12*hour;rows[1].at-=12*hour;
 rows.splice(-2,2,partial(now-40*hour,7.29),partial(now-38*hour,7.29));
 for(const r of rows){const at=r.at??r.end;j.append(at,r,at);}
 const l=open(home,before);activate(l);
 l.tasks.get(a+':row0').title='private task';
 const approved=l.snapshot(before,a).turnTotals;
 const file=path.join(j.dir,'display-groups.json');
 assert.doesNotMatch(fs.readFileSync(file,'utf8'),/private task|title|prompt|tokenHistory|cacheProof|thread-usage/);
 const cold=open(home,now);activate(cold);
 assert.ok(fs.existsSync(path.join(j.dir,new Date(rows[0].start).toISOString().slice(0,10)+'.bounds.jsonl')));
 const q=cold.snapshot(now,a);
 assert.deepEqual(q.turnTotals,approved);
 assert.equal(q.turnTotals.actual,7.29);
 assert.equal(q.rounds.at(-1).tokens.input,100);
 assert.equal(q.rounds.at(-1).title,'');
 assert.equal(open(home,until+1).display.settled.size,0);
 assert.doesNotMatch(fs.readFileSync(file,'utf8'),/row0/);
});

test('a pre-upgrade journal can rebuild a confirmed display group from a matching earlier view',t=>{
 const {rows,before}=settledFixture(),home=temp(t),j=open(home,now-20*day).journal;
 rows.push({...partial(now-26*hour,7.29),at:before-hour});
 for(const r of rows){const at=r.at??r.end;j.append(at,r,at);}
 const l=open(home,now);activate(l);
 const q=l.snapshot(now,a);
 assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[3,3,7.29]);
 assert.equal(q.rounds.at(-1).tokens.input,100);
 assert.equal(q.rounds[0].weeklyComparison.retained,true);
});

test('a mismatched saved amount or a different user cannot authorize a display sum on restart',()=>{
 const {rows,before}=settledFixture(),l=displayedLedger(rows,before);
 l.snapshot(before,a);
 for(const kind of ['amount','scope','timestamp','missing']){
  const [entry]=structuredClone([...l.display.settled.values()]);
  if(kind==='amount')entry.proof.actual=99;
  if(kind==='scope')entry.scope='4'.repeat(64);
  if(kind==='timestamp')entry.rows[0].endAt+=100;
  if(kind==='missing')entry.rows.pop();
  const journal={readDisplay:()=>[entry],restore:(_,consume)=>rows.forEach(consume)};
  const cold=new QuotaLedger({now:()=>now,since:now-20*day,actualEnabled:true,journal});
  activate(cold);
  assert.equal(cold.snapshot(now,a).turnTotals.actual,null,kind);
 }
});

test('a background refresh captures an unselected display group without a second request',async t=>{
 const {rows,before}=displayFixture(),home=temp(t),j=open(home,now-20*day).journal;
 for(const r of rows){const at=r.at??r.end;j.append(at,r,at);}
 let time=before,reads=0;
 const usageReader={async read(){reads++;return rows.filter(r=>r.type==='thread-usage').slice(-1);},stop(){}};
 const m=new QuotaMonitor(home,{persist:true,now:()=>time,usageReader,reader:{enabled:false,stop(){}}});
 t.after(()=>m.stop());
 const files=[a,b].map(id=>{
  const file=path.join(home,id+'.jsonl');fs.writeFileSync(file,'');
  return {id,file,originalId:id,createdAt:now-30*day};
 });
 await m.poll(files,b);await m.usagePending;
 await m.poll(files,b);
 assert.equal(reads,1);
 assert.equal(m.selected,b);
 assert.equal(m.snapshot(b).turnTotals.count,0);
 time=now;
 const q=m.snapshot(a);
 assert.deepEqual([q.turnTotals.count,q.turnTotals.settled,q.turnTotals.actual],[33,25,7.29]);
 assert.equal(reads,1);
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

test('expanding an image session skips only the outer image completion and preserves quota',async t=>{
 const home=temp(t),file=path.join(home,'image.jsonl');
 const line=payload=>JSON.stringify({timestamp:new Date(now-9*hour).toISOString(),ordinal:42,type:'event_msg',payload})+'\n';
 const image={type:'item_completed',thread_id:a,turn_id:'image',
  item:{type:'Extension',kind:'image_gen.generation',id:'one',status:'completed',result:'x'.repeat(2800000)}};
 for(const payload of [image,{type:'task_started',nested:image},{...image,item:{...image.item,kind:'other'}}]){
  const m=new QuotaMonitor(home,{now:()=>now,usageReader:{stop(){}}});
  t.after(()=>m.stop());
  const l=m.ledger;l.since=now-20*day;
  const entry={id:a,file,mtime:now};
  const start=now-10*hour;
  fs.writeFileSync(file,line(payload)+line({type:'task_complete',turn_id:'image'}));
  for(const r of [task(a,'image',start,now-9*hour),partial(now-2*hour,.61),partial(now-hour,.61)])l.restore(r);
  activate(l);
  await m.read(entry);
  const cursor=m.files.get(a);
  m.pendingHistory.clear();cursor.scanned=true;cursor.coveredFrom=0;
  const before=m.snapshot(a);
  assert.equal(before.turnTotals.actual,.61);
  await m.read(entry,true);
  assert.equal(cursor.complete,true);
  assert.equal(cursor.latest.status,'completed');
  assert.equal(m.windowReady(a),payload===image);
  assert.equal(m.snapshot(a).turnTotals.actual,payload===image ? .61 : null);
  if(payload===image){
   assert.equal(cursor.coveredFrom,0);
   assert.equal(m.errors,0);
   assert.deepEqual(l.gaps,[]);
   assert.deepEqual(m.snapshot(a).turnTotals,before.turnTotals);
  }
 }
});

test('a confirmed successor bounds an unfinished turn for the posted sum without inventing a result',()=>{
 const l=new QuotaLedger({now:()=>now,actualEnabled:true,since:now-20*day});
 const event=(at,type,turn_id)=>l.observe(a,{type:'event_msg',timestamp:new Date(at).toISOString(),payload:{type,turn_id}});
 const start=now-day, retry=start+20*60000;
 event(start,'task_started','first');
 event(retry,'task_started','retry');
 for(const p of [partial(now-3*hour,.21),partial(now-hour,.21)])l.restore(p);
 activate(l);
 const snap=()=>l.snapshot(now,a);
 assert.equal(snap().turnTotals.settled,0);
 assert.ok(!snap().rounds[1].endInferred);
 event(retry+4*60000,'task_complete','retry');
 const q=snap(),[last,first]=q.rounds;
 assert.equal(first.endInferred,true);
 assert.equal(first.endAt,retry);
 assert.equal(first.status,'unknown');
 assert.equal(l.tasks.get(a+':first').status,'unknown');
 assert.equal(last.weeklyComparison.count,2);
 assert.equal(first.weeklyComparison.anchorId,last.id);
 assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,.21]);
 assert.equal(q.official.comparison,null);
 assert.equal(q.turnTotals.estimate,null);
 assert.equal(first.weeklyActual.percent,null);
 assert.equal(l.snapshot(now,a,{offset:1,limit:1}).roundPage.continuation.actual,.21);
 assert.equal(l.snapshot(now,a,null,false,false).turnTotals.actual,null);
 event(retry-5000,'turn_aborted','first');
 assert.equal(snap().rounds[1].status,'terminated');
 assert.ok(!snap().rounds[1].endInferred);
 assert.equal(snap().rounds[1].endAt,retry-5000);
});

test('a replayed handoff keeps its prior window after early reset without a new charge',()=>{
 const retry=now-day, reset=now-2*hour, oldCycle=now+4*day, cycle=reset+7*day;
 const balance=(at,used,resetAt)=>({type:'point',kind:'weekly',origin:'official',at,used,resetAt});
 const rows=[{...task(a,'missing',retry-hour,retry),status:'unknown'},task(a,'retry',retry),
  partial(now-5*hour,.21),partial(now-4*hour,.21),
  balance(reset-1000,88,oldCycle),balance(reset,0,cycle),balance(reset+60000,0,cycle)];
 for(const initial of [true,false])for(const amount of [0,.21]){
  // A reading before the account cycle was known cannot be an opening.
  const earlier=initial?[]:[{...partial(now-6*hour,.21),cycle:null}];
  const l=displayedLedger([...earlier,...rows,{...partial(now-hour,amount),cycle}],now);
  const q=l.snapshot(now,a);
  assert.equal(l.timelines.resets.length,1);
  assert.equal(q.official.percent,amount);
  assert.equal(q.official.comparison,null);
  assert.equal(q.official.table,undefined);
  assert.equal(q.rounds[1].endInferred,true);
  const group=q.rounds[0].weeklyComparison;
  assert.equal(group.direction,initial?'initial':'updated');
  assert.equal(group.lastAt??group.firstAt,initial?rows[2].asOf:rows[3].asOf);
  assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[2,.21]);
 }
});

test('a missing official row keeps a verified direct subtotal with a successor-bounded end',()=>{
 const retry=now-day;
 const full=(at,percent)=>({...partial(at-45*60000,percent),createdAt:now-2*day,status:'available'});
 const rows=[{...task(a,'missing',retry-hour,retry),status:'unknown'},
  task(a,'retry',retry),task(a,'last',retry+hour),
  full(retry-hour-1000,0),full(retry+10*hour,.21),full(retry+14*hour,.21)];
 const gap={...full(now-2*hour,null),status:'unavailable'};
 const initial=displayedLedger(rows,now).snapshot(now,a);
 assert.deepEqual([initial.turnTotals.settled,initial.turnTotals.actual],[3,.21]);
 for(const tail of [[gap],[gap,{...full(now-hour,null),status:'unavailable',cycle:null}]]){
  const l=displayedLedger([...rows,...tail],now);
  const q=l.snapshot(now,a);
  assert.deepEqual(q.turnTotals,initial.turnTotals);
  assert.equal(q.official.status,'unavailable');
  assert.equal(q.official.percent,null);
  assert.equal(q.official.comparison,null);
  assert.equal(q.official.intervals.length,0);
  assert.equal(q.rounds[0].weeklyComparison.unconfirmed,true);
  assert.equal(q.rounds[2].endInferred,true);
  assert.equal(q.rounds[2].status,'unknown');
  assert.equal(q.rounds[2].weeklyActual.percent,null);
  assert.equal(l.snapshot(now,a,{offset:2,limit:1}).roundPage.continuation.actual,.21);
 }
 for(const mode of ['running','unknown','other','clipped','scope','correction']){
  const history=structuredClone([...rows,gap]);
  if(mode==='running')Object.assign(history[1],{status:'running',end:null});
  if(mode==='unknown')history[1].status='unknown';
  if(mode==='other')history[1].source=b;
  if(mode==='clipped')history[3]=full(retry-hour/2,0);
  if(mode==='scope')history.at(-1).scope='c'.repeat(64);
  if(mode==='correction')history.push(full(now-hour,.14));
  const q=displayedLedger(history,now).snapshot(now,a);
  assert.deepEqual([q.turnTotals.settled,q.turnTotals.actual],[0,null],mode);
 }
});

test('an inferred end is not a full comparison sample or a reason to split at a clipped cutoff',()=>{
 const retry=now-day;
 const point=(at,percent)=>({...partial(at-45*60000,percent),createdAt:now-2*day,status:'available'});
 const l=displayedLedger([{...task(a,'missing',retry-hour,retry),status:'unknown'},
  task(a,'retry',retry),point(retry-hour-1000,0),point(retry+7*hour,.21)],now);
 l.snapshot(now,a);
 for(const key of l.tasks.keys())l.estimates.set(key,{percent:.1,partial:false,pending:false});
 const q=l.snapshot(now,a);
 assert.equal(q.turnTotals.actual,.21);
 assert.equal(q.turnTotals.known,2);
 assert.equal(q.rounds[0].weeklyComparison.unconfirmed,true);
 assert.equal(q.official.comparison,null);
 const clipped=displayedLedger([...l.tasks.values()].map(t=>({...t,type:'task'}))
  .concat(partial(retry-30000,.21)),now).snapshot(now,a);
 assert.equal(clipped.turnTotals.settled,0);
 assert.equal(clipped.turnTotals.actual,null);
});

test('missing evidence, other sessions and unresolved workers cannot prove a turn ended',()=>{
 for(const mode of ['other','gap','worker','running','late','orphan','internal']){
  const l=new QuotaLedger({now:()=>now,actualEnabled:true,since:now-20*day});
  const retry=now-day;
  l.restore({...task(a,'first',retry-hour,retry),status:'unknown'});
  l.restore({...task(mode==='other'?b:a,'retry',retry+(mode==='gap'?1:0)),internal:mode==='internal'});
  if(mode==='late')l.saveTokens(l.tasks.get(a+':first'),{input:12,cached:0,output:5},'native',retry+100,false);
  if(['worker','running','orphan'].includes(mode)){
   l.register({id:b,parentId:a},false);
   l.restore({...task(b,'child',retry-5000,mode==='running'?null:retry-100),status:mode==='running'?'running':'unknown'});
   if(mode!=='orphan')l.restore({type:'turn-link',source:b,turn:'child',rootTurn:'first'});
  }
  for(const p of [partial(now-3*hour,.21),partial(now-hour,.21)])l.restore(p);
  activate(l);
  const q=l.snapshot(now,a);
  assert.equal(q.turnTotals.actual,null,mode);
  assert.equal(q.turnTotals.settled,0,mode);
  if(mode!=='orphan')assert.ok(!q.rounds.at(-1).endInferred,mode);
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
 for(const r of [task(a,'one',now-8*hour),point(now-9*hour,0),point(now-1000,.6)])l.restore(r);
 activate(l);
 const text=['task_started','task_complete'].map((type,i)=>JSON.stringify({
  timestamp:new Date(now-8*hour+i*500).toISOString(),type:'event_msg',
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
