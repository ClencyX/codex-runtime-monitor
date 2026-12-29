import {createHash} from 'node:crypto';
import {ActualUsage,rollingEdges,sameCycle,threadId} from './quota-actual.mjs';
import {quotaRetention,boundaryRetention} from './quota-journal.mjs';
import {quietSettlement,stableTime} from './quota-quiet.mjs';
import {resetDrift} from './quota-turns.mjs';
import {unallocatedWindow} from './quota-reconcile.mjs';
import {buildUsageBounds} from './quota-bounds.mjs';

const epsilon=1e-9;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const subset=(a,b)=>a.size<=b.size && [...a].every(key=>b.has(key));
const equalKeys=(a,b)=>a.size===b.size && subset(a,b);
const same=(a,b)=>equalKeys(a.keys,b.keys);
const flat=(a,b)=>a.clean && b.clean && a.p.status===b.p.status &&
 a.p.percent===b.p.percent && same(a,b);

// Boundaries are the effective parent/worker intervals. Include the trailing
// 45 minutes in the veto, even though a partial amount excludes that time.
function windowAt(p,{active,family,floor,delay}){
 const partial=p.status==='partial',{oldEdge,newEdge}=rollingEdges(p.asOf);
 const left=partial?Math.max(p.createdAt,oldEdge):p.createdAt,right=partial?newEdge:p.asOf;
 const ok=p.source===active.source && (partial||p.status==='available') && !p.stale && !p.provisional && !p.sessionReading &&
  p.scope===active.scope && p.createdAt===active.createdAt && p.grouped===active.grouped &&
  Number.isFinite(p.percent) && Number.isFinite(p.coveredFrom) && p.coveredFrom<=left && left>=floor;
 const members=family.filter(t=>t.start<=p.asOf && (t.end??Infinity)>left);
 const closed=ok && members.length>0 && members.every(t=>!t.unlinked && !t.internal &&
  t.start>=left && t.end!=null && t.end<=right && t.end+delay<=p.asOf &&
  (t.status==='completed'||t.status==='terminated'));
 return {p,ok,closed,clean:closed&&!members.some(t=>t.historyClipped),keys:new Set(members.map(t=>t.key))};
}

// Recover only a previously corroborated subtotal. The membership and
// amount must still fit every later receipt. A missing row cannot confirm
// the subtotal, create a difference, or provide an opening zero.
export function priorPartialWindow(ctx){
 const {raw,source,active,periods,family,delay,posting}=ctx;
 if(!delay || !source || !raw.enabled || raw.truncatedAt || raw.revisions.get(source)>=0 ||
    active?.source!==source || !active.scope || active.stale || active.provisional || active.sessionReading ||
    periods.some(p=>p.summary.revised || p.summary.priorAt || p.summary.reference?.assigned))return;
 const list=raw.readings(source),last=list.at(-1);
 if(!last || last.asOf!==active.asOf || last.status!==active.status || last.percent!==active.percent)return;
 let next,point,index;
 for(let i=list.length-1;i>=0;i--){
  const p=list[i];
  if(p.source!==source || p.scope!==active.scope || p.createdAt!==active.createdAt || p.grouped!==active.grouped ||
     p.stale || p.provisional || p.sessionReading || next && (p.asOf>=next.asOf || p.at>next.at))return;
  next=p;
  if(p.status==='unavailable' && p.percent===null && p.coveredFrom===0)continue;
  const row=windowAt(p,ctx);
  if(!row.ok || p.status!=='partial' || !(p.percent>epsilon) || point && p.percent>point.p.percent)return;
  if(i+1<list.length-1 && point?.p===list[i+1] && flat(row,point)){index=i+1;break;}
  point=row;
 }
 if(index==null)return;
 const target=windowAt(list[index],ctx);
 const old=family.filter(t=>target.keys.has(t.key));
 if(old.some(t=>t.boundaryOnly || posting?.members.has(t.key) ||
    periods.some(part=>part.within(t) && (part.pending?.has(t.key)||part.withheld?.has(t.key)))))return;
 for(const p of list.slice(index+1)){
  if(p.status==='unavailable')continue;
  const {oldEdge,newEdge}=rollingEdges(p.asOf);
  if(old.some(t=>t.start<oldEdge) || p.percent>target.p.percent &&
     !family.some(t=>t.start>target.p.asOf && t.start<newEdge && !t.unlinked && !t.internal))return;
 }
 let first=index-1;
 while(first>0 && list[first-1].asOf<list[first].asOf && list[first-1].at<=list[first].at &&
       flat(windowAt(list[first-1],ctx),target))first--;
 return {...target,first,historical:true};
}

// A reading during posting can establish membership, not the amount.
// Use only the later, fully rested total, never a new difference.
function firstStablePartial(ctx,prev,target){
 if(!prev || prev.status!=='partial' || !(prev.percent>epsilon) || prev.percent>target.p.percent ||
    (prev.cycle!==null && !sameCycle(prev,prev)))return false;
 const earlier=windowAt(prev,{...ctx,delay:0});
 if(!earlier.clean || !same(earlier,target))return false;
 let end=-Infinity;
 for(const t of ctx.family)if(target.keys.has(t.key))end=Math.max(end,t.end);
 return prev.asOf-end<ctx.delay && target.p.asOf-end>=stableTime;
}

// A quota reset can be newer than the statistics cutoff. Check the
// observation on its own clock without giving it a synthetic cycle.
export function independentWindow(ctx){
 const {raw,source,active,periods,family,delay,posting}=ctx;
 if(!delay || !source || !raw.enabled || raw.truncatedAt || raw.revisions.get(source)>=0 ||
    active?.source!==source || !(active.percent>epsilon) || !active.scope ||
    periods.some(part=>part.summary.revised || part.summary.priorAt || part.summary.reference?.assigned))return;
 const list=raw.readings(source),last=list.at(-1),quiet=periods.at(-1).quiet;
 const at=quiet?.settledAsOf;
 if(at==null || !last ||
    last.asOf!==active.asOf || last.percent!==active.percent ||
    last.cycle!==active.cycle || last.status!==active.status || !windowAt(active,ctx).ok)return;
 const index=list.findLastIndex(r=>r.asOf===at),p=list[index];
 if(!p || p.status!==last.status || (p.cycle!==null && !sameCycle(p,p)))return;
 const target=windowAt(p,ctx);
 if(!target.clean || family.some(t=>target.keys.has(t.key) && (t.boundaryOnly || posting?.members.has(t.key) ||
    periods.some(part=>(!part.within || part.within(t)) &&
      (part.pending?.has(t.key)||part.withheld?.has(t.key))))))return;

 // Look for independent, identical observations first. Re-querying the
 // same cutoff is never corroboration.
 let first=index,unknown=p.cycle===null;
 for(;first>0;first--){
  const prev=list[first-1],next=list[first];
  if(prev.asOf>=next.asOf || prev.at>next.at)return;
  const row=windowAt(prev,ctx);
  if(row.clean && same(row,target) && prev.status===p.status && prev.percent>p.percent)return;
  if(!flat(row,target))break;
  unknown||=prev.cycle===null;
 }
 // The ordinary known-cycle solver owns current differences. Only a
 // blocked whole-window total may need the independent check as well.
 if(!unknown && !(p.status==='partial' && periods.some(part=>part.summary.intervals?.length)))return;
 const wholeOnly=p.status==='partial' && first===index;
 if(wholeOnly && !firstStablePartial(ctx,list[index-1],target))return;
 if(p.status!=='partial'){
  if(!raw.complete.has(source) || p.createdAt<rollingEdges(p.asOf).oldEdge ||
     family.some(t=>t.start<p.createdAt) || first===index && !quiet.windowStable)return;
  for(const r of list)if(r.asOf>=p.createdAt && (!windowAt(r,ctx).ok ||
     r.status!=='available' || r.percent>p.percent))return;
 }

 // New work may still be posting. Keep the earlier result only while
 // every intervening window still covers it and permits its amount.
 for(let i=index+1;i<list.length;i++){
  const r=list[i],prev=list[i-1],row=windowAt(r,ctx);
  if(!row.ok || r.status!=='partial' || r.asOf<=prev.asOf || r.at<prev.at ||
     r.percent<prev.percent || !subset(target.keys,row.keys))return;
  const {oldEdge,newEdge}=rollingEdges(r.asOf);
  if(family.some(t=>target.keys.has(t.key) && t.start<oldEdge) ||
     r.percent>p.percent && !family.some(t=>t.start>at && t.start<newEdge && !t.unlinked && !t.internal))return;
 }
 return {...target,first,wholeOnly,historical:index<list.length-1};
}

// Account for every member exactly once. A saved display subtotal can only
// corroborate its own old display, never serve as an input to a new difference.
function knownGroups(keys,groups,historical=false){
 const owners=new Map();
 for(const key of keys){
  const id=groups.get(key)?.anchorId;
  if(!id||!keys.has(id))return;
  if(!owners.has(id))owners.set(id,[]);
  owners.get(id).push(key);
 }
 let amount=0,through=0;
 const blocks=[];
 for(const [id,ids] of owners){
  const g=groups.get(id);
  if(g?.count!==ids.length||g.unconfirmed||!Number.isFinite(g.actual)||g.actual<=0)return;
  if(!historical && (g.retained||g.historical||g.basis==='window'||
     ![undefined,'updated','forward'].includes(g.direction)))return;
  through=Math.max(through,g.toAt,g.lastAt??0);
  amount+=g.actual;
  blocks.push(digest([ids.sort(),g.actual]));
 }
 return {amount,through,blocks:blocks.sort()};
}

function resetBetween(prior,p,resets){
 return resets.some(r=>prior.asOf<=r.through && p.asOf>=r.from &&
      Math.abs(prior.cycle-r.oldCycle)<=2000 && Math.abs(p.cycle-r.cycle)<=resetDrift);
}

// Unknown-cycle readings may only repeat a verified observation. Across a
// reset require the recorded account transition and the same carry balance.
function compatible(rows,a,b,known,amount,resets){
 let prior=rows[a].p;
 for(let i=a+1;i<rows.length;i++){
  const t=rows[i],last=rows[i-1],p=t.p;
  if(!t.ok || p.asOf<=last.p.asOf || p.at<last.p.at)return false;
  if(i<=b){
   if(p.status!==prior.status || !subset(last.keys,t.keys) || p.percent<last.p.percent)return false;
  }else if(!subset(known,t.keys) || p.percent+epsilon<amount ||
           (p.percent>last.p.percent+epsilon && subset(t.keys,last.keys)))return false;
  if((last.high||i>b) && same(t,last) && p.percent!==last.p.percent)return false;
  if(p.cycle===null){
   if(!flat(last,t))return false;
   continue;
  }
  if(!sameCycle(p,p))return false;
  if(!sameCycle(prior,p) && (i>b || p.percent!==prior.percent ||
     !resetBetween(prior,p,resets)))return false;
  prior=p;
 }
 return true;
}

// Independently reproduce K = B - A before observing W. Only under the
// assumption of no further postings to K may we display W - K for its
// complement. Do not insert the result into any accounting or bound map.
function infer(ctx,target,rows){
 const {source,family,groups,gap,resets,visible,active}=ctx;
 if(!(gap?.amount>epsilon)||!gap.missing.size||!target.clean||
    !subset(gap.missing,target.keys)||!subset(target.keys,visible)||
    family.some(t=>target.keys.has(t.key)&&t.boundaryOnly))return;
 const known=new Set([...target.keys].filter(k=>!gap.missing.has(k)));
 const prior=knownGroups(known,groups);
 if(!known.size||!prior||!Number.isFinite(prior.through)||
    Math.abs(prior.amount+gap.amount-active.percent)>epsilon)return;
 let w=rows.length-2;
 while(w>=0 && flat(rows[w],target) && !rows[w].high)w--;
 if(w<0 || !rows[w].high || !flat(rows[w],target))return;
 for(let b=w-2;b>=1;b--){
  const end=rows[b],repeat=rows[b+1];
  if(end.p.asOf<prior.through)break;
  if(!end.high||!repeat.high||!flat(end,repeat)||!sameCycle(end.p,repeat.p)||!subset(known,end.keys))continue;
  for(let a=b-1;a>=0;a--){
   const start=rows[a];
   if(!start.high || start.p.status!==end.p.status || start.keys.size+known.size!==end.keys.size ||
      Math.abs(end.p.percent-start.p.percent-prior.amount)>epsilon || !subset(start.keys,end.keys) ||
      [...known].some(k=>start.keys.has(k)) || !compatible(rows,a,b,known,prior.amount,resets))continue;
   return {source,first:start.p.asOf,basis:end.p.asOf,asOf:active.asOf,
    ids:[...gap.missing].sort(),amount:gap.amount,blocks:prior.blocks};
  }
 }
}

// A later quota period cannot confirm the previous one. When every
// intervening observation repeats exactly the same complete window,
// replay only the prefix that already supported an estimate on its own.
function earlierWindow(rows,target){
 if(!target.clean)return;
 let newer;
 for(let i=rows.length-1;i>=0;i--){
  const row=rows[i],next=rows[i+1];
  if(!flat(row,target) || next && (row.p.asOf>=next.p.asOf || row.p.at>next.p.at))return;
  if(row.p.cycle===null)continue;
  if(!sameCycle(row.p,row.p))return;
  if(newer && !sameCycle(row.p,newer.p)){
   const start=newer.p.cycle-7*86_400_000;
   if(!newer.high || newer.p.cycle<=row.p.cycle || start<=rows[newer.index-1].p.asOf)return;
   return rows.slice(0,newer.index);
  }
  newer=row;
 }
}

// An older difference can be displayed only if it was already provable at
// its own cutoff. Later windows may veto it, never establish it or split it.
function movedEstimate(ctx,rows,saved){
 const {source,raw,family,groups,periods,posting,floor,delay,visible,render}=ctx;
 for(let i=rows.length-2;i>=1;i--){
  const cut=rows[i];
  if(cut.p.status!=='partial'||!cut.ok)return;
  const cached=saved?.asOf===cut.p.asOf;
  if(!cached && (i<4 || !flat(rows[i-1],cut)))continue;
  if(!cached && !subset(cut.keys,visible))continue;
  const basis=rows.slice(0,i+1),list=basis.map(r=>r.p);
  const gap=unallocatedWindow(raw,source,family,groups,periods,posting,floor,delay,list);
  const view={...ctx,active:cut.p,gap};
  const fresh=infer(view,cut,basis);
  const prior=!fresh && cached && retained(saved,view,cut,list);
  const proof=fresh??(prior?saved:null);
  if(!proof)continue;
  if(fresh){
   fresh.stamp=stamp(fresh,list,family);
   if(!valid(fresh,ctx.now) || cached && saved.stamp!==fresh.stamp)return;
  }
  const ids=new Set(proof.ids);
  if(ctx.gap && (!equalKeys(ids,ctx.gap.missing) ||
     ctx.gap.amount!=null && Math.abs(ctx.gap.amount-proof.amount)>epsilon))return;
  for(const t of family)if(ids.has(t.key)){
   if(groups.has(t.key)||posting?.members.has(t.key)||t.boundaryOnly||t.historyClipped||
      periods.some(p=>p.pending?.has(t.key)||p.withheld?.has(t.key))||
      !['incomplete','unallocated'].includes(render(t).weeklyActual.reason))return;
  }
  const state=compatibleWindows(ctx,rows,i,ids,proof.amount);
  if(!state)return;
  return {proof,basis,deferred:prior==='pending'||state==='pending'};
 }
}

// Split a cut task into nonnegative variables at observed boundaries.
// No fractions are assigned by duration. A later slice may be zero.
function consistentWindows(family,equations,windows,cuts){
 if(!cuts.size)return consistentTotals(family,equations);
 const pieces=new Map(),ordered=[];
 for(const task of family){
  const edges=cuts.get(task.key);
  if(!edges){ordered.push(task);continue;}
  const parts=[],times=[task.start,...[...edges].sort((a,b)=>a-b),task.end];
  for(let i=1;i<times.length;i++){
   const piece={key:Symbol(),start:times[i-1],end:times[i]};
   ordered.push(piece);
   parts.push(piece);
  }
  pieces.set(task.key,parts);
 }
 return consistentTotals(ordered,equations.map(({ids,amount,lowerOnly},i)=>{
  const w=windows[i];
  return {amount,lowerOnly,ids:ids.flatMap(id=>pieces.has(id)?pieces.get(id)
   .filter(t=>!w || t.start>=w.fromAt && t.end<=w.toAt).map(t=>t.key):[id])};
 }));
}

// Check the actual rolling ranges, not just the newer session total. A
// partial exit from a known group leaves an unknown nonnegative remainder.
function compatibleWindows(ctx,rows,start,ids,amount){
 const {family,groups}=ctx;
 const windows=[],equations=[],owners=new Map(),cuts=new Map();
 let deferred=false,previousCut=false;
 let previous,cycle=rows.slice(0,start+1).findLast(r=>r.p.cycle!==null)?.p;
 let moved=false;
 for(let i=start;i<rows.length;i++){
  const {p,ok}=rows[i],last=rows[i-1].p;
  if(!ok || p.status!=='partial' || p.asOf<=last.asOf || p.at<last.at)return false;
  if(i>start){
   if(p.cycle===null){
    // Never establish a difference across an unidentified cycle.
    // Keep a moving observation as a constraint on the old proof.
    if(i===rows.length-1 && !flat(rows[i-1],rows[i]))deferred=true;
   }else{
    if(!sameCycle(p,p) || !cycle || !sameCycle(cycle,p) &&
       (p.cycle<=cycle.cycle || p.cycle-7*86_400_000<=last.asOf))return false;
    cycle=p;
   }
  }
  const {oldEdge,newEdge:toAt}=rollingEdges(p.asOf),fromAt=Math.max(p.createdAt,oldEdge);
  const keys=new Set();
  let clipped=false;
  for(const t of family){
   if(t.start>=toAt || t.end!=null && t.end<=fromAt)continue;
   if(t.end==null || t.unlinked || t.internal ||
      t.historyClipped && (ids.has(t.key) || t.start>=ctx.now-quotaRetention) ||
      t.boundaryOnly && (ids.has(t.key) || t.end>=ctx.now-quotaRetention) ||
      !['completed','terminated'].includes(t.status))return false;
   if(t.start<fromAt || t.end>toAt){
    if(ids.has(t.key) || i===start)return false;
    clipped=true;
    if(i===rows.length-1)deferred=true;
    if(!cuts.has(t.key))cuts.set(t.key,new Set());
    if(t.start<fromAt)cuts.get(t.key).add(fromAt);
    if(t.end>toAt)cuts.get(t.key).add(toAt);
   }
   keys.add(t.key);
   const owner=groups.get(t.key)?.anchorId;
   if(owner){
    if(!owners.has(owner))owners.set(owner,new Set());
    owners.get(owner).add(t.key);
   }
  }
  if(!subset(ids,keys) || p.percent+epsilon<amount)return false;
  if(previous){
   // A left-edge cut alone cannot explain growth without any entry.
   if(subset(keys,previous) && p.percent>last.percent+epsilon &&
      !family.some(t=>keys.has(t.key) && t.end>windows.at(-1).toAt))return false;
   if(clipped || previousCut || !equalKeys(previous,keys))moved=true;
   else if(p.percent!==last.percent)return false;
  }
  previous=keys;
  previousCut=clipped;
  // Warm work may gain late postings. Its current amount is only a
  // floor on the final sum, still checked by both expiry models below.
  const warm=family.some(t=>keys.has(t.key) && t.end+ctx.delay>p.asOf);
  windows.push({fromAt,toAt,asOf:p.asOf,percent:p.percent});
  equations.push({ids:[...keys],amount:p.percent,lowerOnly:warm});
 }
 if(!moved)return false;
 for(const [id,members] of owners){
  const g=groups.get(id);
  if(g?.count!==members.size || g.unconfirmed)return false;
  equations.push({ids:[...members],amount:g.actual});
 }
 // The original window minus its full known groups already constrains
 // the subtotal, even when its unassigned members are not consecutive.
 if(!consistentWindows(family,equations,windows,cuts))return false;
 const extended=ctx.active.createdAt<windows[0].fromAt?
  [...family,{key:Symbol(),start:ctx.active.createdAt,end:windows[0].fromAt}]:family;
 for(const series of [windows,windows.map(w=>({...w,toAt:w.asOf}))]){
  for(const model of [buildUsageBounds(series,family),buildUsageBounds(series,extended,{expiry:'posting'})]){
   const range=model?.range(ids);
   if(!range || amount<range.min-epsilon || amount>range.max+epsilon)return false;
  }
 }
 return deferred?'pending':true;
}

// Keep one display proof per source. Bind the amount to the same effective
// tasks and the surviving receipts from B onward, without retaining copies
// of official readings, tokens, task titles or prompts.
function stamp(proof,list,family){
 const {source,first,basis,asOf,ids,amount,blocks}=proof;
 const rows=list.filter(p=>p.asOf>=basis);
 if(rows[0]?.asOf!==basis || rows.at(-1).asOf!==asOf)return;
 const left=rows[0].status==='partial'?rollingEdges(basis).oldEdge:rows[0].createdAt;
 const tasks=family.filter(t=>t.start<=asOf&&(t.end??Infinity)>left)
  .map(t=>[t.key,t.start,t.end,t.status,!!t.unlinked,!!t.internal]).sort(([a],[b])=>a<b?-1:a>b?1:0);
 return digest([source,first,basis,asOf,ids,amount,blocks,tasks,
  rows.map(p=>[p.scope,p.createdAt,p.grouped,p.status,p.asOf,p.percent,p.cycle,p.coveredFrom,
   !!p.stale,!!p.provisional])]);
}

function retained(proof,ctx,target,list){
 const {now,source,active,family,groups,visible,render,posting,periods,gap}=ctx;
 const cutoff=now-quotaRetention;
 if(proof.first>=cutoff || proof.asOf!==active.asOf || proof.source!==source ||
    proof.stamp!==stamp(proof,list,family) || !target.closed)return false;
 const pending=new Set(proof.ids);
 if(!subset(pending,target.keys)||!subset(pending,visible)||
    (gap && (gap.amount!==proof.amount||!subset(pending,gap.missing)||pending.size!==gap.missing.size)))return false;
 const live=new Set();
 let expired=false,unverified=false;
 for(const t of family){
  if(!target.keys.has(t.key))continue;
  if(pending.has(t.key)){
   if(groups.has(t.key)||t.historyClipped||t.boundaryOnly||posting?.members.has(t.key)||
      periods.some(p=>p.pending?.has(t.key))||
      !['unallocated','incomplete'].includes(render(t).weeklyActual.reason))return false;
  }else if(visible.has(t.key)){
   if(groups.has(t.key))live.add(t.key);
   else unverified=true;
  }else if(t.end>=cutoff)return false;
  else expired=true;
 }
 // Whole old groups can age off the table. The visible ones must still
 // match the previous membership and amount; never restore hidden details.
 const prior=knownGroups(live,groups,true);
 if(!prior || !prior.blocks.every(hash=>proof.blocks.includes(hash)))return false;
 // A group may straddle the retention boundary between two refreshes.
 // Keep the fingerprint dormant until its remaining members also expire
 // or their original subtotal is independently verified again.
 if(unverified)return expired?'pending':false;
 return true;
}

const limit=10000;
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
function valid(proof,now){
 return threadId(proof?.source) && [proof.first,proof.basis,proof.asOf].every(Number.isSafeInteger) &&
  proof.first>0 && proof.first<proof.basis && proof.basis<proof.asOf && proof.asOf<=now+5000 &&
  proof.basis>=now-quotaRetention && Number.isFinite(proof.amount) && proof.amount>epsilon &&
  Array.isArray(proof.ids) && proof.ids.length>0 && proof.ids.every(id=>typeof id==='string'&&id.startsWith(proof.source+':')) &&
  Array.isArray(proof.blocks) && proof.blocks.length>0 && proof.blocks.every(hash) && hash(proof.stamp);
}

// Keep a confirmed equation independently of the display cache. An
// expiring receipt can be replaced by its fingerprint, never by a total
// inferred here. Bind it to the effective parent/worker intervals.
function termSeal(term,ctx){
 const {source,ids,amount,receipts,cycle,until}=term;
 const {active,delay,family}=ctx;
 const left=Math.max(active.createdAt,rollingEdges(receipts[0].at).oldEdge);
 const right=receipts.at(-1).at;
 const tasks=family.filter(t=>t.start<=right && (t.end??Infinity)>left)
  .map(t=>[t.key,t.start,t.end,t.status,!!t.internal,!!t.unlinked,!!t.historyClipped])
  .sort(([a],[b])=>a<b?-1:a>b?1:0);
 return digest([source,active.scope,active.createdAt,active.grouped,delay,ids,amount,receipts,cycle,until,tasks]);
}

function receipt(p){
 return {at:p.asOf,hash:digest([p.scope,p.createdAt,p.grouped,p.status,p.cycle,p.percent])};
}

function validTerm(t,now){
 return threadId(t?.source) && Number.isFinite(t.amount) && t.amount>epsilon &&
  Array.isArray(t.ids) && t.ids.length>0 && t.ids.every(id=>typeof id==='string'&&id.startsWith(t.source+':')) &&
  new Set(t.ids).size===t.ids.length && Number.isSafeInteger(t.cycle) && hash(t.seal) &&
  Array.isArray(t.receipts) && [2,3].includes(t.receipts.length) &&
  t.receipts.every((r,i)=>Number.isSafeInteger(r?.at) && r.at>0 && hash(r.hash) &&
    (!i||r.at>t.receipts[i-1].at)) && t.receipts.at(-1).at<=now+5000 &&
  Number.isSafeInteger(t.until) && now<=t.until && t.until<=t.receipts[0].at+boundaryRetention;
}

function confirmedTerm(g,ctx,rows,byTime){
 if(!g.count || g.retained || g.historical || g.unconfirmed || !(g.actual>epsilon))return;
 const whole=g.direction==='initial'||g.direction==='updated';
 const b=byTime.get(g.direction==='initial'?g.firstAt:g.lastAt);
 if(!b?.high)return;
 const a=whole?b:byTime.get(g.firstAt);
 if(whole){
  if(g.actual!==b.p.percent || g.count!==b.keys.size)return;
 }else if(!['forward','reverse'].includes(g.direction) || !a?.high || b.index!==a.index+1 ||
    !sameCycle(a.p,b.p) || g.before!==a.p.percent || g.after!==b.p.percent)return;
 const [small,big]=g.direction==='reverse'?[b,a]:[a,b];
 if(!whole && (!subset(small.keys,big.keys) || Math.abs(big.p.percent-small.p.percent-g.actual)>epsilon))return;
 const ids=[...big.keys].filter(id=>whole || !small.keys.has(id)).sort();
 if(ids.length!==g.count || !ids.includes(g.anchorId) ||
    ids.some(id=>ctx.groups.get(id)?.anchorId!==g.anchorId))return;

 // A repeated high-confidence balance is mandatory. Move the witness
 // through a recorded reset only if the whole window stays identical.
 let witness,prior=b.p;
 for(let i=b.index+1;i<rows.length;i++){
  const row=rows[i],p=row.p;
  if(!same(row,b))break;
  if(!flat(row,b) || p.asOf<=rows[i-1].p.asOf || p.at<rows[i-1].p.at)return;
  if(p.cycle===null)continue;
  if(!row.high || (!sameCycle(prior,p) && !resetBetween(prior,p,ctx.resets)))return;
  prior=p;
  witness=p;
 }
 if(!witness)return;
 let oldest=a.p.asOf;
 for(const t of ctx.family)if(big.keys.has(t.key))oldest=Math.min(oldest,t.start);
 const term={source:ctx.source,ids,amount:g.actual,receipts:(whole?[b.p,witness]:[a.p,b.p,witness]).map(receipt),
  cycle:witness.cycle,until:oldest+boundaryRetention};
 term.seal=termSeal(term,ctx);
 return term;
}

function intact(term,ctx,byTime,rows){
 if(term.until<ctx.now || termSeal(term,ctx)!==term.seal)return false;
 for(const {at,hash} of term.receipts){
  const row=byTime.get(at);
  if(!row){if(at>=ctx.now-quotaRetention)return false;continue;}
  if(!row.clean || receipt(row.p).hash!==hash)return false;
 }
 // A correction inside a repeated balance voids the old witness, even
 // when its endpoints have not changed.
 const last=term.receipts.at(-1),start=term.receipts.at(-2);
 const witness=byTime.get(last.at);
 if(witness)for(let i=witness.index-1;i>=0;i--){
  const r=rows[i];
  if(r.p.asOf<start.at)break;
  if(!flat(r,witness))return false;
 }
 return true;
}

// Every complete interval [i,j) gives S[j]-S[i]=amount for cumulative usage S.
function prefixGraph(family,equations){
 const keys=new Set(equations.flatMap(e=>e.ids));
 const ordered=family.filter(t=>keys.has(t.key)).sort((a,b)=>a.start-b.start);
 if(ordered.length!==keys.size)return;
 const indices=new Map(ordered.map((t,i)=>[t.key,i]));
 const edges=Array.from({length:keys.size+1},()=>[]);
 for(const e of equations){
  let lo=keys.size,hi=0;
  for(const id of e.ids){
   const index=indices.get(id);
   lo=Math.min(lo,index);
   hi=Math.max(hi,index+1);
  }
  if(hi-lo!==e.ids.length || !Number.isFinite(e.amount) || e.amount<0)return;
  if(!e.lowerOnly)edges[lo].push([hi,e.amount]);
  edges[hi].push([lo,-e.amount]);
 }
 return {indices,edges};
}

// Add S[i] <= S[j] for consecutive observed boundaries i < j. A negative
// cycle would require negative usage somewhere in the overlapping windows.
function consistentTotals(family,equations){
 const graph=prefixGraph(family,equations);
 if(!graph)return false;
 const {edges}=graph,active=[];
 // Lower bounds have only one directed edge, but both endpoints must
 // participate in the nonnegative prefix constraints.
 const endpoints=new Set();
 for(const outgoing of edges)for(const [j] of outgoing)endpoints.add(j);
 for(let i=0;i<edges.length;i++)if(edges[i].length || endpoints.has(i)){
  if(active.length)edges[i].push([active.at(-1),0]);
  active.push(i);
 }
 const sums=new Float64Array(edges.length);
 for(let pass=0;pass<active.length;pass++){
  let changed=false;
  for(const i of active)for(const [j,delta] of edges[i]){
   if(sums[j]<=sums[i]+delta+epsilon)continue;
   sums[j]=sums[i]+delta;
   changed=true;
  }
  if(!changed)return true;
 }
 return false;
}

// A sum is unique only if both bounding prefixes are connected.
function intervalTotals(family,equations){
 const graph=prefixGraph(family,equations);
 if(!graph)return;
 const {edges,indices}=graph;
 const component=[],value=[],last=[];
 for(let i=0;i<edges.length;i++){
  if(component[i]==null){
   const stack=[i];
   component[i]=i;
   value[i]=0;
   while(stack.length){
    const n=stack.pop();
    for(const [k,delta] of edges[n]){
     const next=value[n]+delta;
     if(component[k]!=null){
      if(Math.abs(value[k]-next)>epsilon)return;
     }else{
      component[k]=i;
      value[k]=next;
      stack.push(k);
     }
    }
   }
  }
  const c=component[i];
  if(value[i]+epsilon<last[c])return;
  last[c]=value[i];
 }
 return ids=>{
  let lo=indices.size,hi=0;
  for(const id of ids){
   const i=indices.get(id);
   if(i==null)return;
   lo=Math.min(lo,i);
   hi=Math.max(hi,i+1);
  }
  if(ids.length && hi-lo===ids.length && component[lo]===component[hi])return value[hi]-value[lo];
 };
}

// Only adjacent prefixes connected by evidence fix a single turn.
function separate(ids,amount,family,equations){
 const total=intervalTotals(family,equations);
 if(!total)return;
 const values=[];
 let sum=0;
 for(const id of ids){
  const n=total([id]);
  if(n==null)continue;
  if(!(n>epsilon))return;
  sum+=n;
  values.push({id,amount:n});
 }
 if(values.length && sum<=amount+epsilon && (values.length<ids.length || Math.abs(sum-amount)<=epsilon))return values;
}

// The original settled groups, official amounts and bounds have already
// been finalized. Resolve only the members of the conditional remainder.
function details(proof,rows,terms,ctx){
 if(proof.ids.length===1)return [{id:proof.ids[0],amount:proof.amount}];
 const first=rows.find(r=>r.p.asOf===proof.first);
 if(!first)return;
 const target=rows.at(-1);
 const relevant=new Set([...first.keys,...target.keys]);
 const known=terms.filter(t=>t.ids.every(k=>relevant.has(k)) &&
  t.receipts.at(-1).at<=proof.first && sameCycle({asOf:t.receipts.at(-1).at,cycle:t.cycle},first.p));
 if(!known.length)return;
 const equations=known.slice();
 const since=Math.min(...known.map(t=>t.receipts.at(-1).at));
 for(const r of rows){
  if(r.p.asOf<since)continue;
  if(!r.ok || r.p.status!=='partial' || (r.p.asOf<proof.first && !sameCycle(r.p,first.p)))return;
  const prev=rows[r.index-1];
  if(prev && (r.p.asOf<=prev.p.asOf || r.p.at<prev.p.at ||
     (prev.high && same(prev,r) && prev.p.percent!==r.p.percent)))return;
  if(r.high || r===target)equations.push({ids:[...r.keys],amount:r.p.percent});
 }
 return separate(proof.ids,proof.amount,ctx.family,equations);
}

// Verify the old part of a newly corroborated rolling total. An archived
// display amount is a check only. Its full group AND the part still in the
// window must be independently solvable from earlier confirmed equations.
function windowRemainder(ctx,rows,terms,stable){
 const {window,groups,render,visible,family}=ctx;
 if(!window || window.wholeOnly || window.p.status!=='partial' || window.first===0 || !subset(window.keys,visible))return;
 const missing=[],owners=new Set();
 for(const key of window.keys){
  const g=groups.get(key);
  if(!g)missing.push(key);
  else owners.add(g.anchorId);
 }
 if(!owners.size || !missing.length)return;
 const wanted=new Set(missing);
 const tasks=family.filter(t=>wanted.has(t.key));
 const reasons=['incomplete','unallocated'];
 if(window.historical)reasons.push('unavailable');
 if(tasks.some(t=>!reasons.includes(render(t).weeklyActual.reason)))return;
 // Try the original quiet inference on its verified prefix. Nothing
 // after that cutoff can supply a term or become part of the result.
 if(window.historical && !ctx.gap){
  const end=rows.findIndex(row=>row.p===window.p);
  const prefix=rows.slice(0,end+1);
  const gap=unallocatedWindow(ctx.raw,ctx.source,family,groups,ctx.periods,ctx.posting,
   ctx.floor,ctx.delay,prefix.map(row=>row.p));
  if(gap?.amount>epsilon && equalKeys(gap.missing,wanted)){
   const view={...ctx,active:window.p,gap};
   const proof=infer(view,window,prefix);
   if(proof){
    const values=details(proof,prefix,[],view);
    return {ids:proof.ids,amount:proof.amount,asOf:proof.asOf,historical:true,...(values&&{values})};
   }
  }
 }
 const first=Math.min(...tasks.map(t=>t.start));
 const blocks=new Map([...owners].map(id=>[id,[]]));
 for(const [key,g] of groups)blocks.get(g.anchorId)?.push(key);
 for(const [id,ids] of blocks){
  const g=groups.get(id);
  if(!g || g.unconfirmed || !(g.actual>epsilon) || ids.length!==g.count ||
     ids.some(key=>!visible.has(key)) || !(g.toAt<=first))return;
 }
 const batches=[];
 // Derive each candidate using one period and one reporting convention.
 // A reset, scope change or missing report cannot bridge two equations.
 let batch;
 for(let i=0;i<window.first;i++){
  const row=rows[i],p=row.p,prev=rows[i-1];
  if(!row.ok || prev && (p.asOf<=prev.p.asOf || p.at<prev.p.at))return;
  if(!sameCycle(p,p)){batch=null;continue;}
  if(!batch || p.status!==batch.start.status || !sameCycle(batch.start,p)){
   batch={start:p,equations:[]};
   batches.push(batch);
  }
  if(prev?.high && same(prev,row) && p.percent!==prev.p.percent)return;
  if(!prev || p.asOf>=first || !sameCycle(prev.p,p))continue;
  // A lifetime difference cancels the same old prefix on both sides.
  // Token detail expiry there cannot change the covered task boundaries.
  if(p.status==='available'){
   if(!ctx.complete || !prev.closed || !row.closed || !stable.has(prev.p) || !stable.has(p) ||
      prev.p.status!==p.status || prev.p.percent!==p.percent || !same(prev,row))continue;
  }else if(!row.high || !prev.high || !flat(prev,row))continue;
  batch.equations.push({ids:[...row.keys],amount:p.percent});
 }
 let verified;
 for(const {start,equations} of batches){
  if(!equations.length)continue;
  if(start.status==='partial')for(const term of terms){
   const at=term.receipts.at(-1).at;
   if(at<first && sameCycle(start,{cycle:term.cycle,asOf:at}))equations.push(term);
  }
  if(!consistentTotals(family,equations))return;
  const total=intervalTotals(family,equations);
  if(!total)return;
  let sum=0;
  for(const [id,ids] of blocks){
   const whole=total(ids),part=total(ids.filter(k=>window.keys.has(k)));
   if(whole!=null && Math.abs(whole-groups.get(id).actual)>epsilon)return;
   if(whole==null || !(part>epsilon) || part>whole+epsilon){sum=null;break;}
   sum+=part;
  }
  if(sum==null)continue;
  if(verified!=null && Math.abs(verified-sum)>epsilon)return;
  verified=sum;
 }
 if(verified==null)return;
 const amount=window.p.percent-verified;
 if(!(amount>epsilon) || ctx.gap && (!equalKeys(ctx.gap.missing,wanted) ||
    ctx.gap.amount!=null && Math.abs(ctx.gap.amount-amount)>epsilon))return;
 return {ids:missing.sort(),amount,asOf:window.p.asOf,...(window.historical && {historical:true}),
  ...(missing.length===1 && {values:[{id:missing[0],amount}]})};
}

class ConfirmedTerms {
 constructor(journal,now){
  this.journal=journal;
  this.saved=new Map();
  this.size=0;
  this.nextExpiry=Infinity;
  const saved=journal?.readTerms?.()??[];
  for(const t of saved)if(validTerm(t,now)&&this.size+t.ids.length<=limit){
   if(!this.saved.has(t.source))this.saved.set(t.source,[]);
   this.saved.get(t.source).push(t);
   this.size+=t.ids.length;
   this.nextExpiry=Math.min(this.nextExpiry,t.until);
  }
  if(saved.length!==[...this.saved.values()].flat().length)this.save();
 }
 save(){this.journal?.writeTerms?.([...this.saved.values()].flat());}
 expire(now){
  if(now<=this.nextExpiry)return;
  this.nextExpiry=Infinity;
  for(const [source,terms] of this.saved){
   const keep=terms.filter(t=>{
    if(t.until<now){this.size-=t.ids.length;return false;}
    this.nextExpiry=Math.min(this.nextExpiry,t.until);
    return true;
   });
   if(keep.length)this.saved.set(source,keep);
   else this.saved.delete(source);
  }
  this.save();
 }
 observe(ctx,rows){
  const {source,groups}=ctx;
  const saved=this.saved.get(source)??[],byTime=new Map(rows.map(r=>[r.p.asOf,r]));
  const next=new Map();
  for(const t of saved){
   this.size-=t.ids.length;
   if(intact(t,ctx,byTime,rows))next.set(JSON.stringify(t.ids),t);
  }
  for(const g of groups.values()){
   const t=confirmedTerm(g,ctx,rows,byTime);
   if(t&&validTerm(t,ctx.now))next.set(JSON.stringify(t.ids),t);
  }
  const terms=[];
  for(const t of next.values())if(this.size+t.ids.length<=limit){
   terms.push(t);
   this.size+=t.ids.length;
   this.nextExpiry=Math.min(this.nextExpiry,t.until);
  }
  if(terms.length!==saved.length || terms.some((t,i)=>saved[i].seal!==t.seal)){
   if(terms.length)this.saved.set(source,terms);
   else this.saved.delete(source);
   this.save();
  }
  return terms;
 }
}

// A lifetime receipt can cover a complete, quiet session even when a
// missing recovery label prevents the ordinary per-turn differences.
// Show just the whole amount, never a synthetic zero or a new charge.
export function lifetimeSubtotal(ctx){
 const {raw,source,active,family,groups,periods,posting,ordered,delay,floor}=ctx;
 if(!delay || !source || !raw.enabled || !active || active.stale || active.provisional || active.sessionReading ||
    !['available','unavailable'].includes(active.status) || !raw.complete.has(source) || raw.truncatedAt || raw.revisions.get(source)>=0 ||
    !active.scope || active.createdAt<floor)return;
 const list=raw.readings(source);
 if(list.at(-1)?.asOf!==active.asOf ||
    list.at(-1).percent!==active.percent || list.at(-1).status!==active.status ||
    periods.some(p=>p.summary.revised || p.summary.priorAt || p.summary.reference?.assigned))return;
 let end=list.length-1;
 const valid=p=>p.source===source && p.scope===active.scope && p.grouped===active.grouped &&
  p.createdAt===active.createdAt && !p.provisional && !p.stale && !p.sessionReading &&
  Number.isFinite(p.coveredFrom) && p.coveredFrom<=p.createdAt;
 const settled=periods.at(-1).quiet?.settledAsOf;
 for(;end>=0;end--){
  const p=list[end],prev=list[end-1];
  if(!valid(p))return;
  if(p.status==='available' && (settled==null || p.asOf<=settled))break;
  if(!prev || p.asOf<=prev.asOf || p.at<prev.at)return;
  if(p.status==='unavailable' && p.percent===null)continue;
  if(p.status!=='available' || !Number.isFinite(p.percent) || p.percent<prev.percent)return;
 }
 const point=list[end];
 if(!point || !(point.percent>epsilon) ||
    point.createdAt<rollingEdges(point.asOf).oldEdge)return;
 const visible=new Set(ordered.map(t=>t.key)),members=family.filter(t=>t.start<=point.asOf);
 const lastClosed=members.reduce((last,t)=>['completed','terminated'].includes(t.status)?Math.max(last,t.start):last,0);
 if(members.length<2 || members.some(t=>!visible.has(t.key) || t.historyClipped || t.boundaryOnly ||
    t.unlinked || t.internal || t.start<point.createdAt || t.end==null || t.end+delay>point.asOf ||
    posting?.members.has(t.key) || periods.some(p=>p.pending?.has(t.key)||p.withheld.has(t.key)) ||
    !['completed','terminated'].includes(t.status) && !(t.status==='ended' && t.end<=lastClosed)))return;
 // A partial owner containing an inferred end is only tentative. A
 // complete session subtotal may replace it, never a confirmed owner.
 if(groups.size){
  const owner=groups.get(groups.values().next().value.anchorId);
  if(!owner?.unconfirmed || owner.count!==groups.size || groups.size>=members.length ||
     members.filter(t=>groups.has(t.key)).length!==groups.size)return;
 }
 // Require an independently mature earlier balance, observed again and
 // then exceeded by a continuous series in the same reporting scope.
 for(let i=end-1;i>=0;i--){
  const p=list[i],next=list[i+1];
  if(!valid(p) || p.status!=='available' || !(p.percent>epsilon) ||
     p.percent>next.percent || p.asOf>=next.asOf || p.at>next.at)return;
  if(p.percent!==next.percent || point.percent<=p.percent+epsilon)continue;
  const earlier=windowAt(p,ctx);
  if(!earlier.clean || earlier.keys.size>=members.length ||
     members.some(t=>earlier.keys.has(t.key) && t.end+stableTime>p.asOf))continue;
  if(groups.size && (members.some(t=>groups.has(t.key)===earlier.keys.has(t.key)) ||
     Math.abs(groups.get(groups.values().next().value.anchorId).actual+p.percent-point.percent)>epsilon))continue;
  return {ids:members.map(t=>t.key).sort(),amount:point.percent,asOf:point.asOf,
   ...(end<list.length-1 && {historical:true})};
 }
}

export class QuietInferences {
 constructor(journal,now){
  this.journal=journal;
  this.terms=new ConfirmedTerms(journal,now);
  this.proofs=new Map();
  this.nextExpiry=Infinity;
  const saved=journal?.readQuiet?.()??[];
  for(const proof of saved)if(valid(proof,now))this.keep(proof);
  if(saved.length!==this.proofs.size)this.save();
 }
 save(){this.journal?.writeQuiet?.([...this.proofs.values()]);}
 keep(proof){
  let size=proof.ids.length+proof.blocks.length;
  for(const p of this.proofs.values())if(p.source!==proof.source)size+=p.ids.length+p.blocks.length;
  if(size>limit)return false;
  this.proofs.set(proof.source,proof);
  this.nextExpiry=Math.min(this.nextExpiry,proof.basis+quotaRetention);
  return true;
 }
 expire(now){
  this.terms.expire(now);
  if(now<=this.nextExpiry)return;
  this.nextExpiry=Infinity;
  for(const [source,p] of this.proofs){
   if(p.basis<now-quotaRetention)this.proofs.delete(source);
   else this.nextExpiry=Math.min(this.nextExpiry,p.basis+quotaRetention);
  }
  this.save();
 }
 project(ctx){
  const {source,raw,active,periods,gap,delay,shown}=ctx;
  const saved=this.proofs.get(source);
  if(!source||!delay||!raw.enabled||active?.source!==source||active.stale||
     active.provisional||active.sessionReading)return;
  const list=raw.readings(source),last=list.at(-1);
  if(!raw.truncatedAt && !(raw.revisions.get(source)>=0) && (active.status==='partial' || ctx.window && active.status==='unavailable') &&
     last && last.asOf===active.asOf && last.percent===active.percent && last.scope===active.scope &&
     last.grouped===active.grouped && last.createdAt===active.createdAt && last.status===active.status &&
     !periods.some(p=>p.summary.revised||p.summary.priorAt||p.summary.reference?.assigned)){
   const replay=(saved || ctx.groups.size) && ctx.render && list.length>=2 && shown.some(t=>
    !ctx.groups.has(t.key) && !ctx.posting?.members.has(t.key) && t.end!=null && t.end+delay<=active.asOf);
   if(!replay&&!saved&&!gap?.amount&&!this.terms.saved.has(source)&&(!this.journal?.writeTerms||!ctx.groups.size))return;
   const {family}=ctx;
   // A missing point has no quiet tier. Recheck the proof on its own
   // prefix without turning it into a live observation.
   let basisUsage=raw;
   if(active.status==='unavailable'){
    basisUsage=new ActualUsage(true);
    basisUsage.history.set(source,list.slice(0,list.indexOf(ctx.window.p)+1));
    basisUsage.activate(ctx.window.p);
   }
   const stable=new Set(quietSettlement(basisUsage,source,family,delay).stable??[]);
   const rows=list.map((p,index)=>{
    const row=windowAt(p,ctx);
    row.high=row.clean && stable.has(p) && sameCycle(p,p);
    row.index=index;
    return row;
   });
   if(active.status==='unavailable'){
    ctx.visible=new Set(shown.map(t=>t.key));
    return windowRemainder(ctx,rows,[],stable);
   }
   const terms=this.terms.observe(ctx,rows);
   if(!saved&&!gap?.amount&&!replay)return;
   const target=windowAt(active,ctx);
   ctx.visible=new Set(shown.map(t=>t.key));
   let basis=rows,view=ctx,cut=target;
   let fresh=infer(ctx,target,rows);
   if(!fresh && gap?.amount>epsilon){
    const prefix=earlierWindow(rows,target);
    if(prefix){
     basis=prefix;
     cut=prefix.at(-1);
     view={...ctx,active:cut.p};
     fresh=infer(view,cut,prefix);
    }
   }
   const receipts=basis===rows?list:list.slice(0,basis.length);
   if(fresh)fresh.stamp=stamp(fresh,receipts,ctx.family);
   const prior=!fresh && saved && retained(saved,view,cut,receipts);
   let proof=fresh??(prior?saved:null);
   let deferred=prior==='pending';
   if(!proof && replay){
    const moved=movedEstimate(ctx,rows,saved);
    if(moved){
     ({proof,basis,deferred}=moved);
     view=ctx;
    }
   }
   if(proof){
    if(proof.stamp!==saved?.stamp && valid(proof,ctx.now) && this.keep(proof))this.save();
    // A new cutoff must pass every intervening constraint before this
    // cached proof can become visible again.
    if(deferred)return windowRemainder(ctx,rows,terms,stable);
    const values=details(proof,basis,terms,view);
    const historical=!fresh || basis!==rows;
    return {ids:proof.ids,amount:proof.amount,asOf:proof.asOf,...(historical&&{historical}),...(values&&{values})};
   }
   const remainder=windowRemainder(ctx,rows,terms,stable);
   if(remainder)return remainder;
  }
  if(saved){this.proofs.delete(source);this.save();}
 }
}
