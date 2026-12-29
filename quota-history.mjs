import path from 'node:path';
import {createHash} from 'node:crypto';
import {QuotaLedger} from './quota.mjs';
import {readArchive,listArchives} from './quota-archive.mjs';

// Snapshots of a day are normally append-only. Skip identical members and
// consume only new suffixes. Retain receipt order, including A -> B -> A
// revisions at a single cutoff. A later compacted file cannot replace detail.
const digest=b=>createHash('sha256').update(b).digest('hex');
const dayFile=/^(\d{4}-\d\d-\d\d)(\.bounds)?\.jsonl$/;
function parse(rows){
 const records=[];
 for(const line of rows.toString('utf8').split('\n')){
  if(!line.trim())continue;
  const r=JSON.parse(line);
  if(!r||typeof r.type!=='string')throw Error('invalid-archive');
  if(r.type!=='scan')records.push(r);
 }
 return records;
}
function absorb(days,data,files){
 const pending=[];
 for(const [name,b] of data){
  if(!dayFile.test(name))continue;
  const old=days.get(name),hash=files?.[name].sha256??digest(b);
  if(old?.hash===hash)continue;
  const prefix=old&&b.length>=old.length&&digest(b.subarray(0,old.length))===old.hash;
  if(old&&b.length<old.length&&digest(old.raw.subarray(0,b.length))===hash)continue;
  pending.push({name,hash,raw:b,rows:parse(prefix?b.subarray(old.length):b),merge:old&&!prefix});
 }
 for(const {name,hash,raw,rows,merge} of pending){
  const events=days.get(name)?.events??[];
  if(merge){
   // Non-prefix snapshots can include repaired or re-scanned rows. Compare
   // occurrences, not just (source, asOf), so genuine revisions survive.
   const seen=new Map();
   for(const r of events){const k=JSON.stringify(r);seen.set(k,(seen.get(k)??0)+1);}
   for(const r of rows){
    const k=JSON.stringify(r),n=seen.get(k)??0;
    if(n)seen.set(k,n-1);else events.push(r);
   }
  }else for(const r of rows)events.push(r);
  days.set(name,{hash,length:raw.length,raw,events});
 }
}

const key=r=>r.source+':'+r.turn;
function receiptScopes(files){
 const result=new Set();
 for(const [name,bytes] of files){
  if(!dayFile.test(name)||name.includes('.bounds.'))continue;
  for(const line of bytes.toString('utf8').split('\n')){
   if(!line.includes('thread-usage'))continue;
   const r=JSON.parse(line);
   if(r.type==='thread-usage'&&!r.provisional&&r.source&&/^[a-f0-9]{64}$/.test(r.scope))
    result.add(JSON.stringify([r.source,r.createdAt,r.scope]));
  }
 }
 return result;
}

export class QuotaHistory {
 constructor(dir,current,now=Date.now()){
  const live=new Map([...current].map(([k,v])=>[k,Buffer.from(v)]));
  const days=new Map();
  this.loaded=0;this.rejected=0;
  const marker=Number(live.get('enabled-at'));
  let since=marker||now,localScopes;
  for(const item of listArchives(dir)){
   try{
    const {manifest,data}=readArchive(path.join(dir,item.name));
    const start=Number(data.get('enabled-at'));
    if(!Number.isSafeInteger(start)||start<=0||start>now||Date.parse(manifest.capturedAt)>now+5000)throw Error('invalid-time');
    // Quota points have no account identifier. A moved cache must have a
    // common scoped thread before any of its account-wide samples are used.
    if(start!==marker){
     localScopes??=receiptScopes(live);
     if(![...receiptScopes(data)].some(k=>localScopes.has(k)))throw Error('unrelated-cache');
    }
    absorb(days,data,manifest.summary.files);
    since=Math.min(since,start);
    this.loaded++;
   }catch{this.rejected++;}
  }
  if(!this.loaded)return;
  absorb(days,live);
  for(const name of live.keys())if(dayFile.test(name))live.delete(name);
  // A fresh, non-persistent ledger: display subtotals are never observations.
  // Reuse only the live cache's own proof checks, never imported derived sums.
  const groups=name=>live.has(name)?JSON.parse(live.get(name)):[];
  const journal={
   restore(){},readDisplay:()=>groups('display-groups.json'),
   readQuiet:()=>groups('quiet-proofs.json'),readTerms:()=>groups('confirmed-terms.json')
  };
  this.now=now;
  this.ledger=new QuotaLedger({now:()=>this.now,since,actualEnabled:true,archive:true,journal});
  // Installation can predate the oldest surviving file by months. Missing
  // days before the first retained boundary cannot certify an empty window.
  const first=Date.parse([...days.keys()].sort()[0].slice(0,10));
  if(Number.isFinite(first))journal.boundarySince=Math.max(since,first);
  this.full=new Set();
  this.version=0;
  this.receipts=[];
  for(const [name,{events}] of [...days].sort(([a],[b])=>a.localeCompare(b))){
   const boundary=name.includes('.bounds.');
   for(const r of events){
    if(r.type==='thread-usage')this.receipts.push(r);
    else this.append(r,boundary,now);
   }
  }
  // Preserve file order for same-time corrections and coverage upgrades.
  this.receipts.sort((a,b)=>a.at-b.at);
  for(const r of this.receipts)this.ledger.restore(r);
  this.receipts=null;
 }
 append(r,boundary,now=Date.now()){
  if(!this.ledger||r.type==='scan')return;
  this.now=now;
  const l=this.ledger;
  if(r.type==='task'){
   if(boundary&&this.full.has(key(r)))return;
   if(!boundary)this.full.add(key(r));
   l.estimates=null;
  }
  l.restore(r);
  if(r.type==='task'){
   const task=l.tasks.get(key(r));
   if(task)task.historyClipped=!this.full.has(task.key);
  }
  this.version++;
 }
 page({source,page,now,active,proof,complete,boundaryComplete,enabled,ready,status,truncatedAt}){
  if(!this.ledger||!source)return null;
  this.now=now;
  const l=this.ledger,actual=l.actual;
  // Never select a login from a backup. Only the verified current reader
  // may activate the selected thread; keep gaps and scope changes in order.
  const rows=actual.history.get(source)??[];
  if(active&&!active.provisional&&rows.length&&!rows.some(r=>r.scope===active.scope))return null;
  const cacheKey=JSON.stringify([source,page,this.version,active,complete,boundaryComplete,enabled,ready,status,truncatedAt]);
  if(cacheKey===this.cacheKey&&now-this.cachedAt<15000)return this.cached;
  actual.enabled=enabled;
  actual.status=status;
  actual.truncatedAt=truncatedAt;
  actual.complete.clear();l.boundaryComplete.clear();
  actual.active.clear();actual.revisions.clear();actual.aligned.clear();
  if(active&&enabled){
   if(active.createdAt>=(l.journal.boundarySince??l.since)){
    if(complete)actual.complete.add(source);
    else if(boundaryComplete)l.boundaryComplete.add(source);
   }
   actual.activate(active,proof);
  }
  const result=l.snapshot(now,source,page,ready,ready);
  for(const row of result.rounds)if(!this.full.has(row.id))row.boundaryOnly=true;
  this.cacheKey=cacheKey;this.cachedAt=now;this.cached=result;
  return result;
 }
}
