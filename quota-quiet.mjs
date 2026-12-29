import {ActualUsage,rollingEdges,sameCycle} from './quota-actual.mjs';
import {closedForUsage} from './quota-estimate.mjs';

const hour=3600000;
export const quietTime=6*hour;
export const stableTime=8*hour;
const numeric=p=>p && !p.provisional && Number.isFinite(p.asOf) && Number.isFinite(p.percent) &&
 (p.status==='available'||p.status==='partial');

function comparable(a,b){
 return a?.clean && b.clean && a.members.length===b.members.length &&
  a.members.every((t,i)=>t===b.members[i]) && a.p.scope===b.p.scope &&
  a.p.createdAt===b.p.createdAt && a.p.grouped===b.p.grouped &&
  a.p.status===b.p.status && sameCycle(a.p,b.p) && b.p.asOf>a.p.asOf;
}

// Use the server cutoff, including work in the last 45 minutes of a
// partial report. Polling later cannot age the same observation.
function classify(p,turns,previous,delay){
 const left=p.status==='partial'?rollingEdges(p.asOf).oldEdge:-Infinity;
 let end=-Infinity,clean=true;
 const members=[];
 for(const t of turns){
  if(t.start>p.asOf || (t.end??Infinity)<=left)continue;
  if(t.start<left || t.unlinked || !closedForUsage(t))clean=false;
  end=Math.max(end,t.status==='running'?Infinity:t.end??Infinity);
  members.push(t);
 }
 const age=p.asOf-end;
 const batch={p,members,clean,tier:null};
 if(age<delay)batch.tier=0;
 else if(clean && members.length){
  const confirmed=previous?.tier>0 && previous.p.percent===p.percent && comparable(previous,batch);
  batch.windowStable=age>=stableTime || confirmed;
  // Only an identified period may participate in differences.
  if(p.cycle)batch.tier=batch.windowStable?2:1;
 }
 return batch;
}

// Keep the journal, login verification and reset detection on raw data.
// Only settlement uses this view. Missing readings still break a chain.
export function quietSettlement(raw,source,turns,delay=quietTime){
 if(!source && delay && raw.active.size){
  // An unselected ledger still computes per-source comparisons. Each
  // conversation must use its own clock and verified history.
  const all=new ActualUsage(raw.enabled);
  all.complete=raw.complete;
  all.truncatedAt=raw.truncatedAt;
  all.status=raw.status;
  for(const id of raw.active.keys()){
   const {usage}=quietSettlement(raw,id,turns.filter(t=>t.source===id),delay);
   all.history.set(id,usage.readings(id));
   if(usage.active.has(id))all.active.set(id,usage.active.get(id));
   all.revisions.set(id,usage.revisions.get(id));
  }
  return {usage:all};
 }
 const active=raw.active.get(source);
 if(!delay || !numeric(active) || !turns.length)return {usage:raw};
 const rows=raw.readings(source),accepted=[],stable=[];
 let previous,lastEligible,through=0,filtered=false;
 for(const p of rows){
  if(!numeric(p) || p.scope!==active.scope || p.createdAt!==active.createdAt){
   accepted.push(p);
   previous=null;
   if(p.scope!==active.scope || p.createdAt!==active.createdAt)lastEligible=null;
   continue;
  }
  const batch=classify(p,turns,previous,delay);
  // A single higher reading over exactly the same set needs confirmation
  // before replacing a stable one. Genuine downward revisions still veto it.
  const wait=batch.tier===1 && lastEligible?.tier===2 && p.percent>lastEligible.p.percent &&
    comparable(lastEligible,batch);
  if(batch.tier!==0 && !wait){
   accepted.push(p);
   if(batch.tier===2)stable.push(p);
   lastEligible=batch;
   through=accepted.length;
  }else{
   filtered=true;
   // Omitting a warm amount must not join two otherwise incompatible
   // series. A barrier has no numeric value and cannot resume a posting.
   if(lastEligible && (p.status!==lastEligible.p.status || !sameCycle(lastEligible.p,p)))
    accepted.push({...p,status:'unavailable',percent:null,provisional:true});
  }
  previous=batch;
 }
 if(!previous || previous.p.asOf!==active.asOf)return {usage:raw};
 const held=previous!==lastEligible;
 const quiet={tier:previous.tier,settledAsOf:lastEligible?.p.asOf??null};
 if(active.cycle===null && previous.windowStable)quiet.windowStable=true;
 if(!filtered)return {usage:raw,quiet,stable};
 const view=new ActualUsage(raw.enabled);
 view.complete=raw.complete;
 view.truncatedAt=raw.truncatedAt;
 view.replayKey=raw.replayKey??raw;
 // While waiting, replay exactly the last eligible prefix. On maturity
 // the intervening gaps are back in the series and still bar differences.
 view.history.set(source,held?accepted.slice(0,through):accepted);
 view.status=raw.status;
 if(lastEligible){
  view.activate(held?lastEligible.p:active);
  if(!held)view.revisions.set(source,raw.revisions.get(source));
 }
 return {usage:view,quiet,held,stable};
}

// Only a verified early reset can split these adjacent periods. An unchanged
// first receipt corroborates the old balance, even if new work has begun.
// It is never an observation at reset time, or a settlement of that work.
export function inheritedBalance(previous,raw,source,from,family){
 if(!from || previous?.quiet?.tier!==2 || previous.summary.revised ||
    !raw.complete.has(source) || raw.truncatedAt || raw.revisions.get(source)>=0)return;
 const old=previous.usage.active.get(source), latest=raw.active.get(source);
 const valid=p=>numeric(p) && p.status==='available' && !p.stale && !p.sessionReading;
 if(!valid(old) || !latest || !(old.percent>0) || !sameCycle(old,old) ||
    old.asOf>previous.through || old.cycle<=from || latest.cycle<=old.cycle)return;
 const rows=raw.readings(source), first=rows[0];
 if(first?.percent!==old.percent || first.asOf<from || first.at<old.at ||
    !family.some(t=>t.start>=from && t.start<first.asOf) ||
    family.some(t=>t.start<from && (t.end??Infinity)>old.asOf))return;
 // Check the unfiltered receipts too: a warm gap, correction or change of
 // identity must not be hidden by the six-hour filter.
 const compatible=p=>valid(p) && p.scope===old.scope && p.createdAt===old.createdAt &&
  p.grouped===old.grouped && sameCycle(p,latest);
 if(!compatible(latest) || !rows.every(compatible))return;
 const {work,groups}=previous;
 if(!work.length || work.some(t=>!groups.has(t.key)))return;
 let total=0;
 for(const g of groups.values())if(g.count){
  if(g.unconfirmed)return;
  total+=g.actual;
 }
 if(Math.abs(total-old.percent)<=1e-9)return old.percent;
}

// A positive delta may be a late posting to an older turn. Only show a
// floor if the entire verified lifetime total belongs to the pending block.
export function postingBlock({periods,ordered,turns,groups,reference,raw,source,delay=quietTime}){
 const p=raw.active.get(source),current=periods.at(-1);
 const gap=current.gapAfter!=null && delay>0 && groups.size>0;
 if((!current.quiet && !gap) || !p?.cycle || p.sessionReading || current.summary.revised)return;
 const anchor=current.gapAfter??periods.findLast(part=>part.quiet?.settledAsOf!=null)?.quiet.settledAsOf;
 const start=Math.max(p.createdAt??0,p.status==='partial'?rollingEdges(p.asOf).oldEdge:0);
 const bounds=gap?new Map(turns.map(t=>[t.key,t])):null;
 const members=new Set();
 for(const t of ordered){
  if(groups.has(t.key) || reference?.members.has(t.key) || t.start<start ||
     t.start<=anchor || t.status==='unknown')break;
  // A verified gap supplies a clock only. It cannot establish a floor
  // or make older, unresolved work part of the new posting block.
  if(gap){
   const root=bounds.get(t.key);
   if(!root || root.unlinked || root.start<=anchor || !current.within(root) ||
      p.asOf-(root.end??Infinity)>=delay)break;
  }
  members.add(t.key);
 }
 if(!members.size)return;
 const block={status:'pending',reason:'posting',percent:null,anchorId:ordered[0].key,count:members.size};
 if(!gap && p.percent>0 && current.quiet.tier===0 && p.status==='available' && !p.stale &&
    p.createdAt>=p.cycle-7*24*hour && p.createdAt>=current.from && !raw.truncatedAt &&
    raw.complete.has(source) && turns.some(t=>t.start<p.asOf) &&
    turns.every(t=>t.start>p.asOf || members.has(t.key) && !t.unlinked && t.start>=p.createdAt) &&
    raw.readings(source).every(r=>r.scope===p.scope && r.createdAt===p.createdAt && r.grouped===p.grouped &&
      (r.status==='unavailable'||r.status==='available' && sameCycle(p,r) &&
       (r.asOf>ordered[members.size-1].start || !r.percent)))){
  block.lowerBound=p.percent;
 }
 return {members,block};
}
