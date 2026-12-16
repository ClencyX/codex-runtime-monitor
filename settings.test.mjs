import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {MonitorSettings,changeSettings} from './settings.mjs';
import {QuotaMonitor} from './quota.mjs';
import {QuotaReader} from './quota-reader.mjs';
import {ThreadUsageReader} from './thread-usage.mjs';
import {NetworkMonitor} from './network.mjs';

const createHome=t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-pref-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:3}));
 return home;
};
const origin='http://127.0.0.1:47831';
function post(settings,body,apply=()=>{},headers={}){
 const req=Readable.from([JSON.stringify(body)]);
 req.headers={origin,'x-monitor-action':'change-settings','content-type':'application/json',...headers};
 return changeSettings(req,origin,settings,apply);
}

test('all eight collection combinations survive restart without changing sibling settings',async t=>{
 const home=createHome(t),settings=new MonitorSettings(home,{});
 assert.deepEqual(settings.values,{account:true,session:false,traffic:true});
 for(const bits of [4,0,1,3,2,6,7,5]){
  const values={account:!!(bits&1),session:!!(bits&2),traffic:!!(bits&4)};
  for(const [key,enabled] of Object.entries(values)){
   const before={...settings.values};
   assert.equal(await post(settings,{key,enabled,confirmed:true}),200);
   assert.deepEqual(settings.values,{...before,[key]:enabled});
  }
  assert.deepEqual(new MonitorSettings(home,{}).values,values);
 }
 const previous=new MonitorSettings(home,{CODEX_MONITOR_THREAD_USAGE:'1'});
 assert.equal(previous.values.session,true);
 assert.equal(await post(previous,{key:'session',enabled:false}),403);
 const offline=new MonitorSettings(home,{CODEX_MONITOR_NETWORK_DISABLED:'1'});
 assert.deepEqual(offline.values,{account:false,session:false,traffic:false});
});

test('no cross-origin, unconfirmed, invalid, or unwritable update can start collection',async t=>{
 const home=createHome(t),settings=new MonitorSettings(home,{});
 let count=0;
 const send=(body,headers)=>post(settings,body,()=>count++,headers);
 const on={key:'session',enabled:true,confirmed:true};
 assert.equal(await send(on,{origin:'https://example.org'}),403);
 assert.equal(await send(on,{'x-monitor-action':''}),403);
 assert.equal(await send(on,{'content-type':'text/plain'}),415);
 assert.equal(await send({...on,confirmed:false}),403);
 assert.equal(await send({...on,enabled:'1'}),400);
 assert.equal(await send({...on,key:'__proto__'}),400);
 assert.equal(await send({...on,key:'../other'}),400);
 assert.equal(await send({...on,extra:'x'.repeat(550)}),413);
 fs.writeFileSync(path.join(home,'cache'),'fixture');
 assert.equal(await send(on),500);
 assert.equal(settings.values.session,false);
 assert.equal(count,0);
});

test('session-only collection has its own five-minute clock and never wakes account reader',async t=>{
 let accounts=0,sessions=0,now=Date.now();
 const home=createHome(t),file=path.join(home,'demo.jsonl');
 fs.writeFileSync(file,'');
 t.mock.method(QuotaReader.prototype,'read',async()=>{accounts++;return {rateLimits:{primary:null,secondary:null}};});
 t.mock.method(ThreadUsageReader.prototype,'read',async()=>{sessions++;return [];});
 const m=new QuotaMonitor(home,{live:false,usageEnabled:true,now:()=>now});
 t.after(()=>m.stop());
 const poll=async()=>{await m.poll([{id:'demo',file,mtime:now}],'demo');await m.refreshing;await m.usagePending;};
 await poll();
 assert.deepEqual([accounts,sessions],[0,1]);
 now+=299999;await poll();assert.equal(sessions,1);
 now++;await poll();assert.deepEqual([accounts,sessions],[0,2]);
 now+=30000;await m.refresh();await m.usagePending;assert.deepEqual([accounts,sessions],[0,3]);
 m.setUsageEnabled(false);now+=310000;await poll();
 assert.equal(m.snapshot().refreshAvailable,false);
 assert.equal(await m.refresh(),false);
 m.setAccountEnabled(true);await m.refreshing;assert.deepEqual([accounts,sessions],[1,3]);
 m.setUsageEnabled(true);await m.usagePending;assert.deepEqual([accounts,sessions],[1,4]);
 m.setAccountEnabled(false);now+=310000;await poll();
 assert.deepEqual([accounts,sessions],[1,5]);
 assert.equal(m.snapshot().official.enabled,true);
});

test('a cancelled request cannot overwrite a newer state or schedule a disabled query',async t=>{
 const home=createHome(t);
 let finishAccount,finishUsage;
 const reader={enabled:true,read:()=>new Promise(resolve=>{finishAccount=resolve;}),stop(){}};
 const usageReader={read:()=>new Promise(resolve=>{finishUsage=resolve;}),stop(){}};
 const m=new QuotaMonitor(home,{live:true,reader,usageReader});
 t.after(()=>m.stop());m.entries=[{id:'demo'}];
 const pending=m.refresh();
 m.setAccountEnabled(false);
 const old=m.usagePending;
 m.setUsageEnabled(false);
 finishAccount({rateLimits:{primary:null,secondary:null}});finishUsage([]);
 await Promise.all([pending,old]);
 assert.equal(m.snapshot().refreshAt,null);
 assert.equal(m.snapshot().official.status,'disabled');
 assert.equal(m.ledger.samples.weekly.length,0);
 assert.equal(m.usagePending,null);
});

test('traffic pause stops the sampler and resume establishes a new baseline without resetting totals',t=>{
 const m=new NetworkMonitor();
 t.mock.method(NetworkMonitor.prototype,'start',function(){this.started=true;});
 let killed=false;m.child={kill(){killed=true;}};
 const c=m.counters;
 c.connections.set('active',{download:120});c.totalReceived=120;c.sampledAt=Date.now();
 c.history=[{at:1}];
 const off=m.setEnabled(false);
 assert.ok(killed);assert.equal(off.snapshot().status,'disabled');
 assert.equal(off.snapshot().receivedPerSecond,null);
 const next=off.setEnabled(true);
 assert.notEqual(next,off);assert.ok(next.started);
 assert.equal(next.counters.connections.size,0);
 assert.equal(next.snapshot().totalReceived,120);
 assert.equal(next.snapshot().status,'starting');
 next.stop();
});
