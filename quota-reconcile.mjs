import {ActualUsage,estimateTotals,rollingPolicy,rollingEdges,sameCycle} from './quota-actual.mjs';
import {closedForUsage,reportedEstimate} from './quota-estimate.mjs';
import {buildUsageBounds} from './quota-bounds.mjs';

const epsilon=1e-9;
const close=(a,b)=>Math.abs(a-b)<=epsilon;
const touches=(t,w)=>t.start<w.toAt && (t.end??Infinity)>w.fromAt;
const covered=(t,w)=>t.start>=w.fromAt && t.end!=null && t.end<=w.toAt;
const keysOf=items=>new Set(items.map(t=>t.key));
const sum=(items,fn)=>items.reduce((a,t)=>a+fn(t),0);
const hasTokens=t=>!!(t.tokenSample?.counts?.input || t.tokenSample?.counts?.output);

// A single family of Token evidence. K measures the same activity as the
// shared 1% allocation. Use their envelope, never multiply their likelihoods.
// These margins are conservative decision rules, not confidence intervals.
function expected(members,shares,calibration) {
  let low=0, high=0;
  for(const t of members) {
    const s=shares.get(t.key), k=calibration?.get(t.key);
    if(!s && reportedEstimate(t,s)?.stoppedZero)continue;
    if(!s || s.partial || s.pending || !(s.percent>0)) {
      if(!k || k.weak || !(k.lower>0) || !(k.upper>=k.lower))return null;
      low+=Math.min(k.lower,k.percent*.7);
      high+=Math.max(k.upper,k.percent*1.3);
      continue;
    }
    const margin=k?.weak ? .35 : k ? .15 : .30;
    low+=Math.min(s.percent*(1-margin),k?.lower??Infinity);
    high+=Math.max(s.percent*(1+margin),k?.upper??0);
  }
  return high>0 ? {low,high} : null;
}

function observation(p,createdAt) {
  const {oldEdge,newEdge}=rollingEdges(p.asOf);
  return {asOf:p.asOf,percent:p.percent,cycle:p.cycle,
    fromAt:p.status==='partial'?Math.max(oldEdge,createdAt):createdAt,
    toAt:p.status==='partial'?newEdge:p.asOf};
}

// Include earlier, unobserved work as an unknown competitor if a delayed
// posting could outlive its task. Never use missing history as a zero.
function models(windows,work,createdAt,partial) {
  const current=buildUsageBounds(windows,work);
  if(!current)return null;
  const all=[current];
  if(partial) {
    const older=createdAt<windows[0].fromAt;
    const extended=older?[...work,{key:Symbol(),start:createdAt,end:windows[0].fromAt}]:work;
    const immediate=windows.map(w=>({...w,toAt:w.asOf}));
    const edgeChanged=windows.slice(-2).some(w=>work.some(t=>t.start>=w.toAt && t.start<w.asOf ||
      t.start<w.toAt && (t.end??Infinity)>w.toAt));
    if(edgeChanged)return {current,allows:()=>false};
    for(const series of [windows,immediate]) {
      const alternatives=[buildUsageBounds(series,extended,{expiry:'posting'})];
      if(series===immediate)alternatives.push(buildUsageBounds(series,work));
      for(const alt of alternatives)if(alt)all.push(alt);
    }
  }
  return {current,allows:(keys,value)=>all.every(m=>{
    const r=m.range(keys);
    return r && r.min<=value+epsilon && r.max>=value-epsilon;
  })};
}

// A narrow attribution is only a conditional inference. Require disjoint
// groups covering the entire previous amount, a dominant positive shortfall
// which can absorb the whole increase, and a feasible allocation. Otherwise
// retain the combined amount, including any unassigned remainder.
function target(members,groups,before,delta,shares,calibration,bounds,additions=[]) {
  const map=new Map();
  for(const t of members) {
    const id=groups.get(t.key)?.anchorId;
    if(!id)return null;
    if(!map.has(id))map.set(id,[]);
    map.get(id).push(t);
  }
  if(map.size<2 || map.size>32)return null;
  const candidates=[];
  for(const [id,items] of map) {
    const group=groups.get(id), band=expected(items,shares,calibration);
    if(!band || group?.count!==items.length || group.direction==='reverse')return null;
    candidates.push({items,group,low:band.low-group.actual,high:band.high-group.actual});
  }
  if(!close(sum(candidates,c=>c.group.actual),before))return null;
  candidates.sort((a,b)=>b.low-a.low);
  const [best,...others]=candidates;
  if(best.low+epsilon<delta || others.some(c=>c.high+epsilon>=best.low))return null;
  // When new work also entered, the split between the shortfall and
  // new arrivals is unknown. Only merge a contiguous suffix, keeping
  // earlier, already supported groups intact.
  const items=additions.length?members.slice(members.indexOf(best.items[0])).concat(additions):best.items;
  const owners=new Set(items.map(t=>groups.get(t.key)?.anchorId));
  const amount=sum(candidates.filter(c=>owners.has(c.group.anchorId)),c=>c.group.actual)+delta;
  if(!bounds.allows(keysOf(items),amount))return null;
  return {items,amount};
}

function collect(usage,source,work,latest,floor,from,carry) {
  const partial=latest.status==='partial';
  const cycles=partial?usage.rollingCycles(source,work,floor):null;
  const segments=[];
  let segment, first, lastGood, gap, periodStart=Math.max(latest.createdAt,from);
  const readings=usage.readings(source);
  for(const p of readings) {
    // A lower balance at renewal cannot contain the full earlier total.
    // Separate the work, without assuming a nonzero opening was zero.
    // With a continuous balance the earlier work remains in the equation.
    if(!partial && lastGood && p.status==='available' && p.percent+epsilon<lastGood.percent &&
       p.scope===latest.scope && !p.provisional && p.asOf>=lastGood.cycle &&
       p.cycle>lastGood.cycle && sameCycle(p,p) && p.createdAt===latest.createdAt) {
      periodStart=Math.max(periodStart,lastGood.cycle,p.cycle-7*86400000);
    }
    const w=observation(p,periodStart);
    // Lifetime differences in the table can belong to a completed week.
    // Recheck those within their own cycle. Partial history still needs
    // the verified, unchanged bridge supplied by rollingCycles.
    const eligible=partial?cycles.has(p):sameCycle(p,latest) ||
      (p.asOf<p.cycle && p.cycle<=latest.asOf);
    if(p.scope!==latest.scope || p.status!==latest.status || p.provisional ||
       p.createdAt!=null && p.createdAt!==latest.createdAt ||
       !eligible || p.asOf>latest.asOf ||
       p.asOf<=usage.revisions.get(source) || w.fromAt<floor || w.fromAt>=w.toAt ||
       !usage.complete.has(source) && (latest.coveredFrom==null || latest.coveredFrom>w.fromAt) ||
       p.asOf<=segment?.at(-1)?.asOf) {
      gap=p.status==='unavailable' && !p.provisional && p.scope===latest.scope &&
        p.createdAt===latest.createdAt && lastGood && sameCycle(lastGood,p) &&
        p.asOf>lastGood.asOf && (segment || gap) ? lastGood : null;
      segment=null;
      continue;
    }
    // A gap ends a chain of differences, but cannot undo earlier corrections.
    if(!segment || !partial && !sameCycle(first,p)) {
      if(gap && sameCycle(gap,p))w.resumed=observation(gap,periodStart);
      // Without a verified opening, a lone first zero is not enough.
      // Keep it only to check for a second zero over the same work.
      if(!partial && p===readings[0] && p.percent===0 && p.createdAt>=p.cycle-7*86400000 &&
         Number.isFinite(p.coveredFrom) && p.coveredFrom<=p.createdAt)w.firstZero=true;
      first=p;
      segment=[];
      segments.push(segment);
    }
    segment.push(w);
    lastGood=p;
    gap=null;
  }
  const last=segment?.at(-1);
  if(last?.asOf!==latest.asOf || last.percent!==latest.percent)return [];
  // Subtract an observed opening in preference to an inherited balance.
  // Keep the inference local to replay; never alter an official receipt.
  if(from && !partial) {
    const [windows]=segments, opening=windows[0];
    if(opening.percent>0) {
      if(segments.length!==1 || opening.resumed)return [];
      const inherited=work.some(t=>touches(t,opening));
      const balance=inherited?carry:opening.percent;
      if(!(balance>0) || balance>opening.percent)return [];
      for(const w of windows)w.percent-=balance;
      if(inherited) {
        const posted=windows.find(w=>w.percent>0);
        if(!posted)return [];
        posted.inherited=true;
      }
    }
  }
  // A single fresh cutoff is not a difference. It can still invalidate
  // an old group, especially if its left edge now cuts through a turn.
  return segments;
}

// Compare a resumed reading with the groups actually on screen. Another
// isolated reading in between may itself be unsupported. Never subtract
// either side of a gap to invent a charge for a single turn.
function priorTotal(work,groups,w) {
  const before=w.resumed;
  if(!before)return null;
  const owners=new Set();
  let actual=0, at=0, size=0, included=0;
  for(const t of work) {
    if(!touches(t,w) && !touches(t,before))continue;
    if(!covered(t,w) || !covered(t,before) || t.unlinked)return null;
    const id=groups.get(t.key)?.anchorId, g=groups.get(id);
    if(!g?.count || g.direction==='reverse' || g.toAt>before.toAt)return null;
    included++;
    if(owners.has(id))continue;
    owners.add(id);
    size+=g.count;
    actual+=g.actual;
    at=Math.max(at,g.lastAt??g.firstAt??g.toAt);
  }
  return included && included===size && !close(actual,w.percent)?{at,owners}:null;
}

function install(members,groups,shares,w,actual,partial) {
  const anchorId=members.at(-1).key, direction='updated';
  const {estimate:percent,known,incomplete}=estimateTotals(members,shares);
  for(const t of members)groups.set(t.key,{anchorId,direction});
  groups.set(anchorId,{anchorId,direction,count:members.length,actual,
    fromAt:members[0].start,toAt:Math.max(...members.map(t=>t.end)),
    lastAt:w.asOf,partial,estimate:{percent,known,incomplete}});
}

function summaries(summary,groups) {
  const anchors=[...groups.values()].filter(g=>g.count);
  const exact=anchors.filter(g=>!g.direction && !g.unconfirmed && Number.isFinite(g.estimate.percent) && !g.estimate.pending);
  summary.comparison=exact.length?{count:exact.length,actual:sum(exact,g=>g.actual),
    estimate:sum(exact,g=>g.estimate.percent)}:null;
  const r=summary.rolling;
  if(r) {
    r.forward=anchors.filter(g=>g.direction==='forward').length;
    r.reverse=anchors.filter(g=>g.direction==='reverse').length;
    if(!anchors.some(g=>g.direction==='initial'))delete r.initial;
    if(!anchors.some(g=>g.basis==='window')){
      delete r.window;
      delete r.historyAt;
    }
    if(!r.initial && !r.forward && !r.reverse && !r.window)delete summary.rolling;
  }
}

// The same last check applies to measured, rolling and replayed amounts.
// An invalid group must disappear as a unit, including the single-turn
// fallback and the independent comparison. Never mutate the replay cache.
export function finalizeUsage({usage,source,groups,summary,turns,visible,readable,ready,candidate,pending,retainedFrom,missing}) {
  const rows=new Set(visible.map(t=>t.key));
  const work=new Map(turns.map(t=>[t.key,t]));
  const counts=new Map(), invalid=new Set(), withheld=new Set();
  for(const [key,g] of groups) {
    const t=work.get(key), id=g.anchorId, owner=groups.get(id);
    counts.set(id,(counts.get(id)??0)+1);
    if(!readable || missing?.has(key) || !rows.has(key) || !t || t.unlinked || t.end==null ||
       !closedForUsage(t) || !owner || owner.anchorId!==id ||
       !Number.isFinite(owner.actual) || owner.actual<0 || !covered(t,owner) ||
       g.direction!==owner.direction || key!==id && g.count!=null)invalid.add(id);
  }
  // Compare only owners whose actual task spans are wholly in this
  // receipt. A lower amount after a real window exit is not a correction.
  const point=usage?.active.get(source);
  if(point && !point.stale && !point.provisional && !point.sessionReading &&
     Number.isFinite(point.percent) && !summary.priorAt && groups.size){
    // A lifetime counter may have restarted with a verified new opening.
    const start=point.status==='available' && sameCycle(point,point)?
      Math.max(point.createdAt,point.cycle-7*86400000):point.createdAt;
    const w=observation(point,start);
    const inside=new Set(counts.keys());
    for(const [key,g] of groups)if(invalid.has(g.anchorId) || !covered(work.get(key),w))inside.delete(g.anchorId);
    if(sum([...inside],id=>groups.get(id).actual)>point.percent+epsilon)
      for(const id of inside)invalid.add(id);
  }
  for(const [id,count] of counts)if(groups.get(id)?.count!==count)invalid.add(id);
  for(const [key,g] of groups)if(invalid.has(g.anchorId)) {
    groups.delete(key);
    withheld.add(key);
  }
  if(!readable)for(const key of rows)withheld.add(key);
  // A partial reading can still be shown as an unassigned reference.
  if(missing)for(const key of missing)if(rows.has(key))withheld.add(key);
  if(invalid.size)delete summary.priorAt;
  summaries(summary,groups);
  if(!source)summary.comparison=null;
  // Pick the newest row only after rejecting whole groups. A reference
  // overlapping any surviving group belongs above the table, never on it.
  const reference=candidate?.members.size || summary.rolling?.historyAt ? candidate : null;
  const overlaps=reference && visible.some(t=>reference.members.has(t.key) && groups.has(t.key));
  const anchorId=reference && !overlaps && visible.find(t=>reference.members.has(t.key))?.key;
  if(overlaps || summary.rolling?.historyAt)summary.windowSummary=reference.value;
  if(anchorId) {
    summary.reference={...reference.value,anchorId};
    // A historical total can only own the entire visible session. It
    // cannot replace a disputed group or enter the weekly accuracy sample.
    if(ready && readable && reference.value.kind==='historical' && !groups.size && !withheld.size &&
       !pending?.size && rows.size===reference.members.size && visible.every(t=>reference.members.has(t.key)) &&
       verifiedHistory(usage,source,turns,reference,retainedFrom))summary.reference.assigned=true;
  }
  return {withheld,reference,anchorId};
}

// Only a continuous lifetime series can span confirmed early resets.
// Check the unfiltered receipts as well: quiet settlement hides warm gaps
// and corrections, neither of which may be crossed by a new difference.
function continuousTotals(periods,active,fromAt) {
  let previous;
  for(const {receipts,from,through} of periods) {
    let first;
    for(const p of receipts) {
      if(p.asOf<fromAt && !previous)continue;
      first??=p;
      if(p.status!=='available' || p.provisional || !Number.isFinite(p.percent) ||
         p.scope!==active.scope || p.createdAt!==active.createdAt || p.grouped!==active.grouped ||
         p.asOf<from || p.asOf>through || !sameCycle(first,p) ||
         previous && (p.asOf<=previous.asOf || p.percent<previous.percent))return false;
      previous=p;
    }
  }
  return previous && previous.asOf===active.asOf && previous.percent===active.percent;
}

// After per-period settlement, fill at most one continuous gap spanning
// a confirmed reset. Neither a turn nor the total is split between weeks.
export function crossCycleGroup({periods,source,raw,ordered,turns,groups,posting,estimates,replay=false}) {
  const active=raw.active.get(source);
  if(periods.length<2 || !raw.complete.has(source) || raw.truncatedAt || !raw.enabled ||
     !Number.isFinite(active?.createdAt) || active.stale || active.sessionReading || active.provisional || active.status!=='available' ||
     raw.revisions.get(source)>=0 || turns.length!==ordered.length || turns.some(t=>t.unlinked) ||
     periods.some(p=>p.summary.revised || p.summary.priorAt || p.reference || p.pending?.size || p.withheld.size))return;

  const rows=ordered.filter(t=>!posting?.members.has(t.key)).reverse();
  const start=rows.findIndex(t=>!groups.has(t.key)), end=rows.findLastIndex(t=>!groups.has(t.key));
  if(start<=0 || end<=start)return;
  const members=rows.slice(start,end+1);
  if(members.some(t=>groups.has(t.key)) ||
     !periods.some((p,i)=>i && members[0].start<periods[i-1].through && members.at(-1).end>p.from))return;

  // Both outer cutoffs must be high confidence. The last independent
  // groups can start later, after another cutoff has confirmed the sum.
  const stable=periods.flatMap(p=>p.stable??[]);
  const left=stable.findLast(p=>p.asOf<members[0].start);
  const right=stable.findLast(p=>p.asOf<(rows[end+1]?.start??Infinity));
  const last=periods.findLast(p=>p.quiet?.settledAsOf)?.usage.active.get(source);
  if(!left || !right || !last || !(left.percent>0) || !(right.percent>left.percent) ||
     right.asOf-left.createdAt>7*86400000 || !continuousTotals(periods,active,left.asOf))return;

  const bounds=new Map(turns.map(t=>[t.key,t]));
  let before=0,after=0;
  for(const [i,row] of rows.entries()) {
    const t=bounds.get(row.key), g=groups.get(row.key);
    if(!t || (t.historyClipped || t.boundaryOnly) && !(replay && i<start && !g?.direction) ||
       !closedForUsage(t) || t.end==null ||
       t.start<active.createdAt || t.end>last.asOf || g?.unconfirmed || g?.partial || g?.historical)return;
    if(i<start) {
      if(t.end>left.asOf)return;
      if(g.count)before+=g.actual;
    } else if(i>end) {
      if(t.start<=right.asOf)return;
      if(g.count)after+=g.actual;
    } else if(t.start<=left.asOf || t.end>right.asOf)return;
  }
  if(!close(before,left.percent) || !close(right.percent+after,last.percent))return;

  const anchorId=members.at(-1).key,direction='crossCycle';
  const extra=new Map(members.map(t=>[t.key,{anchorId,direction}]));
  const {estimate:percent,known,incomplete}=estimateTotals(members,estimates);
  Object.assign(extra.get(anchorId),{count:members.length,fromAt:left.asOf,toAt:right.asOf,
    before:left.percent,after:right.percent,actual:right.percent-left.percent,estimate:{percent,known,incomplete}});
  if(members.some(t=>bounds.get(t.key).status==='ended'))extra.get(anchorId).unconfirmed=true;
  finalizeUsage({groups:extra,source,turns,visible:members,summary:{},readable:true});
  if(extra.size)return extra;
}

// Rebuild the last settled lifetime view independently of the later
// rolling windows. Never subtract a partial reading from a lifetime one.
export function lifetimeGroups({raw,source,periods,ordered,turns,groups,posting,estimates,settle,resets,retained,coverage}) {
  const active=raw.active.get(source), current=periods.at(-1);
  if(active?.status!=='partial' || !raw.enabled || !coverage ||
     active.stale || active.provisional || active.sessionReading || raw.truncatedAt ||
     raw.revisions.get(source)>=0 || current.usage.active.get(source)?.status!=='partial' ||
     groups.size===ordered.length || current.summary.priorAt || current.summary.reference?.assigned)return;
  const {receipts,stable}=current;
  const full=stable?.findLast(p=>p.status==='available');
  if(!full || !(full.percent>0) || !Number.isFinite(full.createdAt) ||
     active.scope!==full.scope || active.createdAt!==full.createdAt || active.grouped!==full.grouped)return;
  const index=receipts.indexOf(full), tail=receipts.slice(index+1);
  if(!raw.complete.has(source)){
    // A later flat lifetime sample can age beyond seven days. Keep the
    // original in-range proof only through an uninterrupted identical run.
    const proof=stable.findLast(p=>p.status==='available' && p.coveredFrom===0 &&
      p.asOf-p.createdAt<=7*86400000 && p.percent===full.percent);
    if(!proof || turns.some(t=>t.start>proof.asOf && t.start<=full.asOf) ||
       receipts.slice(receipts.indexOf(proof),index+1).some(p=>p.status!=='available' ||
         p.provisional || p.percent!==full.percent || p.scope!==full.scope || p.grouped!==full.grouped ||
         p.createdAt!==full.createdAt || !sameCycle(p,full)))return;
  }
  // Establish the transition in the original cycle. Later windows only veto
  // incompatible sums below, never set a baseline or assign new charges.
  if(index<0 || !tail.length || !sameCycle(tail[0],full) ||
     tail.at(-1).asOf!==active.asOf || tail.at(-1).percent!==active.percent ||
     tail.some(p=>p.status!=='partial' || p.provisional || !Number.isFinite(p.percent) ||
       p.scope!==full.scope || p.createdAt!==full.createdAt || p.grouped!==full.grouped ||
       p.cycle!==null && !sameCycle(p,p) || p.asOf<=full.asOf))return;
  const past=turns.filter(t=>t.start<=full.asOf);
  const visible=keysOf(ordered.filter(t=>t.start<=full.asOf));
  if(!past.length || past.filter(t=>!t.boundaryOnly).length!==visible.size ||
     past.some(t=>!t.boundaryOnly && !visible.has(t.key) || t.unlinked || t.start<full.createdAt ||
       !closedForUsage(t) || t.end==null || t.end>full.asOf))return;

  // Replay the same settlement pipeline up to the historical cutoff.
  // Boundary records can verify an earlier direct subtotal, never a new row.
  const prior=new ActualUsage(true);
  prior.complete.add(source);
  prior.history.set(source,raw.readings(source).filter(p=>p.asOf<=full.asOf));
  prior.activate(full);
  const history=prior.periods(source,resets);
  if(history.length!==periods.length || history.some((p,i)=>p.from!==periods[i].from ||
     p.through!==periods[i].through))return;
  const rows=[...past].sort((a,b)=>b.start-a.start || a.key.localeCompare(b.key));
  const priorGroups=new Map();
  for(const [i,part] of history.entries()) {
    part.usage.replayKey=part.usage.active.get(source);
    settle(part,i,history,rows,past);
    if(part.summary.revised || part.summary.priorAt || part.pending?.size || part.withheld.size)return;
    for(const [key,g] of part.groups)priorGroups.set(key,g);
  }
  const saved=new Set();
  for(const {proof,rows} of retained) {
    const key=source+':'+rows[0].turnId, g=priorGroups.get(key);
    if(g?.count===rows.length && proof.fromAt===g.fromAt && proof.toAt===g.toAt &&
       close(proof.actual,g.actual) && rows.every(r=>priorGroups.get(source+':'+r.turnId)?.anchorId===key))saved.add(key);
  }
  const retired=new Set();
  for(const t of past)if(t.boundaryOnly || t.historyClipped) {
    const g=priorGroups.get(priorGroups.get(t.key)?.anchorId);
    if(!g || g.direction || g.unconfirmed || g.toAt>current.from)return;
    if(t.boundaryOnly || saved.has(g.anchorId))retired.add(g.anchorId);
  }
  const bridge=crossCycleGroup({periods:history,source,raw:prior,ordered:rows,
    turns:past,groups:priorGroups,estimates,replay:true});
  // A bridge is needed only for a gap. A fully assigned history still
  // has to pass the membership, sum and later-window checks below.
  if(bridge)for(const [key,g] of bridge)priorGroups.set(key,g);

  // Keep existing matches intact. A split, disputed or missing member
  // invalidates a proposed whole-session reconciliation.
  const spans=new Map(), extra=new Map(), narrowed=new Set();
  for(const t of past) {
    const g=priorGroups.get(t.key), live=groups.get(t.key);
    if(!g || posting?.members.has(t.key))return;
    if(live) {
      if(live.anchorId!==g.anchorId || g.count && !close(g.actual,live.actual))return;
      if(live.count!==g.count) {
        // Only an independently verified, retained group may supersede
        // the same interval charged to a smaller set of surviving rows.
        if(!saved.has(t.key) || live.direction || !(live.count<g.count) ||
           live.fromAt!==g.fromAt || live.toAt!==g.toAt)return;
        narrowed.add(t.key);
      }
    } else if(!retired.has(g.anchorId)) {
      // A reverse comparison may be withheld outside this period even
      // when the earlier period has independently verified the same row.
      if(groups.has(g.anchorId) || current.pending?.has(t.key) ||
         current.withheld.has(t.key) && t.end>current.from)return;
      extra.set(t.key,g);
    }
    const span=spans.get(g.anchorId)??{start:Infinity,end:-Infinity,actual:priorGroups.get(g.anchorId).actual};
    span.start=Math.min(span.start,t.start);
    span.end=Math.max(span.end,t.end);
    spans.set(g.anchorId,span);
  }
  const limits=[...spans.values()];
  if(!extra.size || !close(sum(limits,g=>g.actual),full.percent))return;

  // A window cutting a group can contain any portion of its amount.
  // Whole groups still inside give a lower bound; newer turns can add usage.
  const newer=turns.filter(t=>t.start>full.asOf);
  let previous=full, left=full.createdAt;
  for(const p of tail) {
    const window=observation(p,full.createdAt);
    if(window.toAt<full.asOf && past.some(t=>t.end>window.toAt))return;
    const minimum=sum(limits,g=>covered(g,window)?g.actual:0);
    const added=sum(newer,t=>{
      const g=groups.get(t.key);
      return g?.count && g.fromAt>=window.fromAt && g.toAt<=window.toAt?g.actual:0;
    });
    if(p.percent+epsilon<minimum+added)return;
    if(!newer.some(t=>t.start<p.asOf)) {
      const maximum=sum(limits,g=>touches(g,window)?g.actual:0);
      if(p.percent>Math.min(previous.percent,maximum)+epsilon)return;
      if(!close(previous.percent,p.percent) && !past.some(t=>t.start<window.fromAt && t.end>left))return;
    }
    previous=p;
    left=window.fromAt;
  }
  return {extra,narrowed,proof:full};
}

// A missing session reading supplies no equation. It can interrupt a
// difference without contradicting an older, independently closed group.
function missingReceipt(p){
  return p.status==='unavailable' && p.percent===null &&
    Number.isFinite(p.coveredFrom) && p.coveredFrom<=Math.max(p.createdAt,rollingEdges(p.asOf).oldEdge);
}

// The current period also checks older work for window overlap. Its
// exclusions apply to new allocations, not to another period's owners.
function historyBlocks(periods,turns,archived=false){
  const blocked=new Set();
  for(const t of turns){
    const part=periods.find(p=>p.within(t));
    if(!part || !archived && t.historyClipped || part.pending?.has(t.key) || part.withheld.has(t.key))blocked.add(t.key);
  }
  return blocked;
}

// Replay the original receipts with today's task boundaries. The result
// only supplies historical owners, never a current-period opening.
function previousSettlement({raw,source,periods,turns,ordered,settle,resets,floor,groups,posting,estimates,independentWindow,delay}) {
  const latest=raw.active.get(source), current=periods.at(-1);
  if(current.summary.priorAt ||
     groups.size===ordered.length || !Number.isFinite(latest.asOf))return;
  const list=raw.readings(source);
  const verified=p=>p && !p.stale && !p.sessionReading && !p.provisional &&
    p.scope===latest.scope && p.createdAt===latest.createdAt && p.grouped===latest.grouped;
  const numeric=p=>['available','partial'].includes(p.status) && Number.isFinite(p.percent);
  // Start before a gap or a change of period, including an unknown one.
  // Neither supplies evidence against the last independently closed group.
  const gap=list.findLastIndex(missingReceipt);
  let index=list.findLastIndex((p,i)=>numeric(p) && sameCycle(p,p) &&
    (i<gap || !numeric(latest) || !sameCycle(p,latest)));
  // The older amount itself may have been an independent whole-window
  // reading without any cycle label. Reproduce it using its own cutoff.
  if(index<0 && independentWindow)index=list.findLastIndex((p,i)=>i<list.length-1 &&
    numeric(p) && p.cycle===null && (i<gap || latest.cycle!==null));
  if(index<0 || index===list.length-1)return;
  const point=list[index], later=list.slice(index+1);
  if(!verified(point) || !verified(latest) || later.at(-1).asOf!==latest.asOf ||
     later.at(-1).percent!==latest.percent || later.at(-1).status!==latest.status)return;

  let previous=point;
  for(const [i,p] of later.entries()){
    const last=i?later[i-1]:point;
    if(!verified(p) || p.asOf<=last.asOf || p.at<last.at)return;
    if(p.status==='unavailable'){
      if(!missingReceipt(p))return;
      continue;
    }
    if(!numeric(p) || p.status!==point.status ||
       !Number.isFinite(p.coveredFrom) || p.coveredFrom>observation(p,p.createdAt).fromAt)return;
    const before=observation(previous,point.createdAt), after=observation(p,point.createdAt);
    // With no exits, a decrease is a correction. With no entries, a
    // higher reading may be a backfill to the very groups being restored.
    const left=after.fromAt>before.fromAt && turns.some(t=>t.start<after.fromAt && (t.end??Infinity)>before.fromAt);
    const entered=after.toAt>before.toAt && turns.some(t=>t.start<after.toAt && (t.end??Infinity)>before.toAt);
    if(p.percent<previous.percent-epsilon && !left ||
       p.percent>previous.percent+epsilon && !entered)return;
    previous=p;
  }
  const prior=new ActualUsage(true);
  prior.complete=raw.complete;
  prior.history.set(source,list.slice(0,index+1));
  prior.activate(point);
  const history=prior.periods(source,resets);
  const window=observation(point,point.createdAt);
  if(!raw.complete.has(source) && (window.fromAt<floor ||
     !Number.isFinite(point.coveredFrom) || point.coveredFrom>window.fromAt))return;
  const past=turns.filter(t=>t.start<=point.asOf);
  const rows=ordered.filter(t=>t.start<=point.asOf);
  const proposed=new Map();
  for(const [i,part] of history.entries()){
    part.usage.replayKey=point;
    settle(part,i,history,rows,past);
    if(part.summary.revised || part.summary.priorAt)return;
    for(const [key,g] of part.groups)proposed.set(key,g);
  }
  const part=history.at(-1);
  if(part.quiet?.settledAsOf!==point.asOf)return;
  if(point.cycle===null){
    const window=independentWindow({raw:prior,source,active:point,family:past,periods:history,floor,delay});
    const whole=window && independentGroup(window,rows,proposed,estimates,part.reference,part.summary);
    if(!whole)return;
    for(const [key,g] of whole)proposed.set(key,g);
  }else if(!part.quiet.tier)return;
  const bridge=crossCycleGroup({raw:prior,source,periods:history,ordered:rows,
    turns:past,groups:proposed,estimates});
  if(bridge)for(const [key,g] of bridge)proposed.set(key,g);
  intactWindow({source,turns:past,estimates,floor},part,proposed,groups);
  // A delayed observation cannot be lower than the sum of wholly
  // contained groups. Count each owner once, including live assignments.
  const spans=new Map();
  for(const t of turns){
    const g=groups.get(t.key)??proposed.get(t.key);
    if(!g)continue;
    const span=spans.get(g.anchorId)??{start:Infinity,end:-Infinity,actual:0};
    span.start=Math.min(span.start,t.start);
    span.end=Math.max(span.end,t.end??Infinity);
    if(g.count)span.actual=g.actual;
    spans.set(g.anchorId,span);
  }
  for(const p of later)if(numeric(p)){
    const w=observation(p,p.createdAt);
    if(sum([...spans.values()],g=>covered(g,w)?g.actual:0)>p.percent+epsilon)return;
  }
  return {proposed,point};
}

// A rolling window may start before a confirmed reset even though all
// work in it is later. Verify both complete ranges before using the usual
// window solver. Never turn the reset into an artificial opening zero.
function intactWindow({source,turns,estimates,floor},part,groups,live){
  const p=part.usage.active.get(source);
  if(p?.status!=='partial' || part.quiet?.tier!==2 || !part.from ||
     part.summary.revised || part.summary.priorAt || part.pending?.size || part.withheld.size)return;
  const w=observation(p,p.createdAt);
  if(w.fromAt>=part.from || !(p.percent>0))return;
  const i=part.receipts.findLastIndex(r=>r.asOf===p.asOf);
  const a=part.receipts[i-1];
  if(!a || a.status!=='partial' || a.provisional || a.asOf>=p.asOf || a.scope!==p.scope ||
     a.grouped!==p.grouped || a.createdAt!==p.createdAt || !sameCycle(a,p) ||
     a.percent!==p.percent || !part.stable.includes(a))return;
  const before=observation(a,p.createdAt);
  if(before.fromAt<floor || ![a,p].every(r=>Number.isFinite(r.coveredFrom) && r.coveredFrom<=before.fromAt))return;
  const items=turns.filter(t=>touches(t,before)||touches(t,w));
  if(!items.length || items.some(t=>t.start<part.from || !covered(t,before) || !covered(t,w) ||
     t.boundaryOnly || t.historyClipped || t.unlinked || !closedForUsage(t) ||
     groups.has(t.key) || live.has(t.key)))return;
  const ref=part.usage.reference(source,items,estimates,groups,part.summary);
  if(!ref || ref.value.excluded)return;
  windowTotal([before,w],items,groups,estimates,p,{intervals:[]},ref,{pending:new Set()});
}

// An aged-out calculation can still have a verifiable display proof.
// Compare complete groups (including live owners) against every newer
// window. Never use a cached subtotal to solve for another task.
function retainedHistory(input,extra){
  const {raw,source,turns,groups,posting,periods,archived,ordered,retained,priorWindow}=input;
  if(!archived?.length || periods.some(p=>p.summary.revised||p.summary.priorAt))return;
  const active=raw.active.get(source),list=raw.readings(source);
  if((active.status!=='partial' && !missingReceipt(active)) || active.coveredFrom!==0||list.at(-1)?.asOf!==active.asOf ||
     list.at(-1).percent!==active.percent)return;
  const live=new Map([...groups,...extra]), owners=new Map(), visible=keysOf(ordered);
  const blocked=historyBlocks(periods,turns,true);
  for(const key of live.keys())blocked.add(key);
  for(const key of posting?.members??[])blocked.add(key);
  for(const g of retained)for(const r of g.rows)blocked.add(source+':'+r.turnId);
  for(const t of turns){
    const g=live.get(t.key);
    if(!g)continue;
    const owner=owners.get(g.anchorId)??{start:Infinity,end:-Infinity,actual:live.get(g.anchorId).actual};
    owner.start=Math.min(owner.start,t.start);
    owner.end=Math.max(owner.end,t.end);
    owners.set(g.anchorId,owner);
  }
  const accepted=[],work=new Map(turns.map(t=>[t.key,t]));
  for(const {g,point} of archived){
    const keys=g.rows.map(r=>source+':'+r.turnId);
    if(keys.some(k=>blocked.has(k))||!keys.some(k=>visible.has(k)))continue;
    // Receipt boundaries may be hours wider than the tasks they prove.
    const items=keys.map(k=>work.get(k));
    if(items.some(t=>!t))continue;
    const span={start:Math.min(...items.map(t=>t.start)),end:Math.max(...items.map(t=>t.end)),actual:g.proof.actual};
    const later=list.slice(list.indexOf(point)+1);
    const corroborated=priorWindow && priorWindow.p.asOf>=point.asOf &&
      keys.every(key=>priorWindow.keys.has(key));
    let prior=point,last=point;
    for(const p of later){
      if(p.scope!==point.scope||p.createdAt!==point.createdAt||p.grouped!==point.grouped||
         p.provisional||p.stale||p.sessionReading||p.asOf<=last.asOf||p.at<last.at)return;
      last=p;
      if(missingReceipt(p))continue;
      if(!Number.isFinite(p.percent)||
         p.status!=='partial'&&p.status!==prior.status)return;
      const w=observation(p,p.createdAt),prev=observation(prior,p.createdAt);
      if(p.percent>prior.percent+epsilon && touches(span,w) &&
         !turns.some(t=>t.start<w.toAt&&(t.end??Infinity)>prev.toAt) &&
         !(corroborated && prior.asOf>=priorWindow.p.asOf))return;
      if(p.percent+epsilon<prior.percent &&
         !turns.some(t=>t.start<w.fromAt&&(t.end??Infinity)>prev.fromAt))return;
      prior=p;
    }
    owners.set(keys[0],span);
    for(const key of keys)blocked.add(key);
    accepted.push(g);
  }
  if(!accepted.length)return;
  const first=Math.min(...accepted.map(g=>g.proof.asOf));
  for(const p of list)if(p.asOf>=first && Number.isFinite(p.percent)){
    const w=observation(p,p.createdAt);
    if(sum([...owners.values()],g=>covered(g,w)?g.actual:0)>p.percent+epsilon)return;
  }
  retained.push(...accepted);
}

// A new reporting period may prove the total of an old window again
// without reproducing its partition. Prefer the finer original solution
// only when the full amount still agrees. A later superset at the same
// amount has no positive posting evidence for the extra members.
function previousPartition(input){
  const {groups,ordered,turns,periods,posting}=input;
  const ref=periods.at(-1).summary.reference;
  const owner=ref?.assigned?ref:groups.get(groups.values().next().value?.anchorId);
  if(!owner || !ref?.assigned && owner.basis!=='window' || owner.count!==ordered.length || owner.count<2)return;
  const saved=previousSettlement({...input,groups:new Map()});
  const extra=saved?.proposed;
  if(!extra?.size || extra.size>ordered.length)return;
  const subset=extra.size<ordered.length;
  if(subset && (saved.point.percent!==owner.actual ||
     ordered.some(t=>!extra.has(t.key) && t.start<=saved.point.asOf)))return;
  const blocked=historyBlocks(periods,turns);
  for(const key of extra.keys())if(blocked.has(key) || posting?.members.has(key))return;
  const count=extra.size;
  finalizeUsage({groups:extra,turns,visible:ordered,summary:{},readable:true});
  const owners=[...extra.values()].filter(g=>g.count);
  if(extra.size!==count || !subset && owners.length<2 || owners.some(g=>g.unconfirmed || !(g.actual>0)) ||
     !close(sum(owners,g=>g.actual),owner.actual))return;
  const first=input.raw.readings(input.source)[0].asOf;
  const witnesses=new Map(owners.map(g=>[g.anchorId,{first,point:saved.point}]));
  return {extra,witnesses,narrowed:new Set(),replaceWindow:true};
}

// All routes must have a complete, contiguous set of visible rows. A
// conflict, an unresolved worker or a live owner vetoes the entire group.
export function historicalGroups(input){
  const {raw,source,periods,ordered,turns,groups,posting}=input;
  const active=raw.active.get(source),current=periods.at(-1);
  if(!raw.enabled || !active || active.stale || active.sessionReading || active.provisional ||
     raw.truncatedAt || raw.revisions.get(source)>=0 ||
     !ordered.length)return;
  if(groups.size===ordered.length || current.summary.reference?.assigned)return previousPartition(input);
  const replay=lifetimeGroups(input);
  const extra=replay?.extra??new Map(), narrowed=replay?.narrowed??new Set();
  const witnesses=new Map(),first=raw.readings(source)[0]?.asOf;
  for(const [key,g] of extra)if(g.count)witnesses.set(key,{first,point:replay.proof});
  const live=new Map([...groups,...extra]);
  const saved=previousSettlement({...input,groups:live});
  const proposed=saved?.proposed??new Map();
  const priorKeys=new Set(proposed.keys());
  if(current.quiet?.settledAsOf===active.asOf)intactWindow(input,current,proposed,live);
  if(proposed.size){
    const invalid=new Set(), candidates=new Map(), blocked=historyBlocks(periods,turns);
    // Keep the original unconfirmed flag for calibration. A successor
    // proves an end bound for a whole direct subtotal, not a split.
    const inferred=new Set();
    for(const t of turns)if(t.status==='ended' && priorKeys.has(t.key)){
      const id=proposed.get(t.key).anchorId;
      if(!proposed.get(id)?.direction)inferred.add(id);
    }
    for(const [key,g] of proposed){
      const owner=proposed.get(g.anchorId);
      if(!owner || (owner.unconfirmed && !inferred.has(g.anchorId)) || !(owner.actual>0) ||
         groups.has(key) || extra.has(key) ||
         narrowed.has(key) || blocked.has(key) || posting?.members.has(key))invalid.add(g.anchorId);
    }
    for(const [key,g] of proposed)if(!invalid.has(g.anchorId))candidates.set(key,g);
    finalizeUsage({groups:candidates,turns,visible:ordered,summary:{},readable:true});
    for(const [key,g] of candidates){
      extra.set(key,g);
      if(g.count)witnesses.set(key,{first,point:priorKeys.has(key)?saved.point:active});
    }
  }
  retainedHistory(input,extra);
  if(extra.size||narrowed.size)return {extra,narrowed,witnesses};
}

// A corroborated window can exceed the known groups without proving
// that any particular remaining turn has posted. Expose the difference
// once, without manufacturing an owner, a lower bound or a new receipt.
export function unallocatedWindow(raw,source,turns,groups,periods,posting,floor,delay,receipts){
  const p=receipts?.at(-1)??raw.active.get(source);
  if(!delay || !groups.size || !raw.enabled || raw.truncatedAt || p?.status!=='partial' ||
     p.provisional || p.sessionReading || p.stale || !(p.percent>0) || raw.revisions.get(source)>=0 ||
     periods.some(part=>part.summary.revised || part.summary.priorAt || part.summary.reference?.assigned))return;
  // A delayed batch may have no cycle until the next refresh. A new
  // warm turn must neither erase an earlier corroborated difference nor
  // inherit it. Require two matching cutoffs before that turn began.
  const list=receipts??raw.readings(source);
  let warm=Infinity;
  for(const t of turns)if(t.start<p.asOf && (t.end??Infinity)+delay>p.asOf)
    warm=Math.min(warm,t.start);
  const i=list.findLastIndex((r,j)=>list[j+1]?.asOf<warm&&sameCycle(r,r));
  if(i<0 || list.at(-1).asOf!==p.asOf || p.cycle!==null&&!sameCycle(p,p))return;
  const prev=list[i];
  if(i===list.length-2&&p.cycle!==null&&!sameCycle(prev,p))return;
  const a=observation(prev,p.createdAt), confirmed=observation(list[i+1],p.createdAt);
  const b=observation(p,p.createdAt);
  if(a.fromAt<floor || list.slice(i).some((r,j)=>r.status!=='partial' || r.provisional ||
     r.scope!==p.scope || r.grouped!==p.grouped || r.createdAt!==p.createdAt || r.percent!==p.percent ||
     !Number.isFinite(r.coveredFrom) || r.coveredFrom>a.fromAt || j&&r.asOf<=list[i+j-1].asOf))return;
  const missing=new Set(), owners=new Map();
  let clipped=false;
  for(const t of turns){
    if(t.start>=p.asOf || t.end!=null && t.end<=a.fromAt)continue;
    if(t.start>=warm){
      if(t.unlinked || t.boundaryOnly || groups.has(t.key))return;
      continue;
    }
    if(!covered(t,a)||!covered(t,confirmed)||!closedForUsage(t)||t.unlinked||t.boundaryOnly||
       t.end+delay>prev.asOf || posting?.members.has(t.key) ||
       periods.some(part=>part.pending?.has(t.key)||part.withheld.has(t.key)))return;
    // Once a newer window cuts an old group, the ambiguity remains but
    // subtracting the entire group would no longer prove the difference.
    if(!covered(t,b))clipped=true;
    const g=groups.get(t.key);
    if(!g)missing.add(t.key);
    else owners.set(g.anchorId,(owners.get(g.anchorId)??0)+1);
  }
  if(!owners.size||!missing.size)return;
  let assigned=0;
  for(const [id,n] of owners){
    const g=groups.get(id);
    if(g?.count!==n || g.unconfirmed || !Number.isFinite(g.actual))return;
    assigned+=g.actual;
  }
  if(p.percent>assigned+epsilon)return {missing,amount:clipped?undefined:p.percent-assigned};
}

// A lifetime reading may describe a whole completed session even when its
// creation-week baseline is unknown. This proves only the posted sum of the
// set. Do not create an opening zero or install it as a weekly difference.
function verifiedHistory(usage,source,work,reference,retainedFrom) {
  const latest=usage.active.get(source), ref=reference.value;
  if(ref.kind!=='historical' || ref.excluded || !(ref.actual>0) || !latest?.cycle ||
     latest.status!=='available' || latest.provisional || ref.fromAt!==latest.createdAt ||
     ref.toAt!==latest.asOf || ref.actual!==latest.percent ||
     ref.fromAt<Math.max(retainedFrom,usage.truncatedAt??0) ||
     !work.length || work.length!==reference.members.size ||
     work.some(t=>!reference.members.has(t.key) || !covered(t,ref) || t.end>=latest.cycle-7*86400000 || t.unlinked ||
       !closedForUsage(t)))return false;

  // The latest scan may only cover the tail of a large log. An older
  // verified scan can extend it back to creation only through an overlap.
  let start=usage.complete.has(source)?ref.fromAt:latest.coveredFrom;
  if(!Number.isFinite(start))return false;
  const history=usage.readings(source), windows=[];
  for(let i=history.length-1;i>=0;i--){
    const p=history[i];
    if(p.status!=='available' || p.provisional || p.scope!==latest.scope ||
       p.createdAt!==latest.createdAt || !sameCycle(p,latest))break;
    if(p.asOf>=start && Number.isFinite(p.coveredFrom))start=Math.min(start,p.coveredFrom);
    // Every turn ended before this cycle and every cutoff is in it. Equal
    // consecutive totals therefore impose the same whole-session equation.
    // Check coverage for every reading above, and keep replay's inputs intact.
    if(windows.at(-1)?.percent!==p.percent)windows.push(observation(p,latest.createdAt));
  }
  if(start>ref.fromAt || windows[0]?.asOf!==ref.toAt || windows[0].percent!==ref.actual)return false;
  const range=buildUsageBounds(windows.reverse(),work)?.range(reference.members);
  return !!range && close(range.min,ref.actual) && close(range.max,ref.actual);
}

// Only walk back through uninterrupted left-edge cuts. A rise despite
// departures is evidence of posting, even if the final reading is lower.
function lastWholeWindow(windows,work,latest,groups,state) {
  const last=windows.at(-1);
  if(!work.some(t=>t.start<last.fromAt && (t.end??Infinity)>last.fromAt))return -1;
  let rise=false, index=-1;
  for(let i=windows.length-1;i>0;i--) {
    const w=windows[i], prior=windows[i-1];
    if(!sameCycle(w,latest) || !sameCycle(prior,latest))break;
    if(w.percent>prior.percent+epsilon)rise=true;
    if(work.some(t=>t.start<prior.fromAt && (t.end??Infinity)>prior.fromAt))continue;
    index=i-1;
    break;
  }
  const whole=windows[index], invalid=new Set();
  const arrivals=whole && work.some(t=>t.start<last.toAt && (t.end??Infinity)>whole.toAt);
  // Do not let an earlier merge bypass the historical proof just because
  // replay populated the group first. An unexplained rise also disputes
  // narrower forward assignments, but not already departed reverse groups.
  for(const t of work) {
    const g=groups.get(t.key);
    if(!g || g.direction==='reverse')continue;
    if(g.direction==='updated' && t.start<last.fromAt && t.end>last.fromAt ||
       rise && whole && !arrivals && touches(t,whole))invalid.add(g.anchorId);
  }
  for(const [key,g] of groups)if(invalid.has(g.anchorId)) {
    groups.delete(key);
    state.changed=true;
  }
  if(rise || !whole || work.some(t=>(t.end??Infinity)>whole.toAt))return -1;
  return index;
}

// A known window total does not prove that newly covered turns have
// posted. Only replace whole, ambiguous inferences when the unassigned
// remainder has a positive lower bound but no unique attribution.
function canCombineWindow(keys,groups,bounds) {
  const missing=new Set(), members=new Map();
  for(const key of keys) {
    const g=groups.get(key);
    if(!g){missing.add(key);continue;}
    const id=g.anchorId;
    if(!members.has(id))members.set(id,new Set());
    members.get(id).add(key);
  }
  // A group extending beyond the window must survive as a unit.
  for(const [key,g] of groups)if(members.has(g.anchorId) && !keys.has(key))return false;
  const remainder=bounds.range(missing);
  if(!remainder || remainder.min<=epsilon || close(remainder.min,remainder.max))return false;
  for(const [id,subset] of members) {
    const g=groups.get(id);
    if(!g || !subset.has(id) || g.count!==subset.size || !Number.isFinite(g.actual) || g.historical || g.unconfirmed ||
       !['initial','forward','updated'].includes(g.direction))return false;
    const r=bounds.range(subset);
    if(!r || close(r.min,r.max) || g.actual<r.min-epsilon || g.actual>r.max+epsilon)return false;
  }
  return true;
}

// An older, unresolved interval may be entirely inside a newly corroborated
// window. It is evidence about that window, not a second amount to add.
function enclosedIntervals(summary,w,members){
  if(!summary?.intervals.length || summary.revised || summary.priorAt)return false;
  let edge=w.fromAt,amount=0,used=0;
  for(const i of [...summary.intervals].sort((a,b)=>a.fromAt-b.fromAt)){
    if(i.clipped || !(i.percent>0) || !(i.fromAt>=edge && i.toAt<=w.toAt && i.toAt>i.fromAt))return false;
    const block=members.filter(t=>touches(t,i));
    if(!block.length || block.some(t=>!covered(t,i)))return false;
    edge=i.toAt;
    used+=block.length;
    amount+=i.percent;
  }
  return used<members.length && w.percent>amount+epsilon;
}

// Whole-scope readings need no opening balance. Install only a disjoint
// group, after ordinary attribution and history replay have finished.
export function independentGroup(window,ordered,groups,shares,reference,summary){
  const {keys,p}=window, partial=p.status==='partial';
  const members=ordered.filter(t=>keys.has(t.key)).reverse(),w=observation(p,p.createdAt);
  if(members.length!==keys.size || members.some(t=>groups.has(t.key)))return;
  const enclosed=partial && !reference && window.clean &&
    ordered.every(t=>keys.has(t.key)?covered(t,w):!touches(t,w)) && enclosedIntervals(summary,w,members);
  const ref=reference?.value;
  if(partial && !enclosed && (ref?.kind!=='partial' || ref.excluded || ref.actual!==p.percent ||
     ref.count!==keys.size || [...keys].some(k=>!reference.members.has(k))))return;
  const extra=new Map();
  install(members,extra,shares,w,p.percent,partial);
  if(partial)Object.assign(extra.get(members.at(-1).key),{basis:'window',fromAt:w.fromAt,toAt:w.toAt,
    ...rollingPolicy});
  if(enclosed)summary.intervals=[];
  return extra;
}

// Test the whole window in the normal task-expiry model after all
// corrections. Never feed this inference back as an observation.
function windowTotal(windows,work,groups,shares,latest,summary,reference,state) {
  const current=windows.at(-1), ref=reference?.value;
  if(latest.status!=='partial' || current.asOf!==latest.asOf || current.percent!==latest.percent)return false;
  const previous=lastWholeWindow(windows,work,latest,groups,state);
  if(!ref || ref.kind!=='partial' || summary.revised ||
     current.fromAt!==ref.fromAt || current.toAt!==ref.toAt)return false;
  const historical=ref.excluded>0;
  const index=historical?previous:windows.length-1;
  if(index<1)return false;
  const history=historical && buildUsageBounds(windows,work);
  if(historical && !history)return false;
  const w=windows[index], prior=windows[index-1];
  if(!(w.percent>0))return false;
  // A worker crossing the last cutoff or an arrival alongside an exit
  // needs another complete observation. A pure exit leaves a known subset.
  const items=work.filter(t=>touches(t,w));
  if(!items.length || items.some(t=>!covered(t,w) || !covered(t,prior) || t.unlinked ||
     !closedForUsage(t) || state.pending.has(t.key)))return false;
  const overlaps=items.some(t=>groups.has(t.key));
  if(overlaps && (historical || items.every(t=>groups.has(t.key)) ||
     summary.intervals.some(i=>i.fromAt<w.toAt && i.toAt>w.fromAt)))return false;
  const keys=keysOf(items);
  if(!historical && keys.size!==reference.members.size)return false;
  for(const key of reference.members)if(!keys.has(key))return false;
  const prefix=historical?windows.slice(0,index+1):windows;
  const bounds=buildUsageBounds(prefix,work);
  const range=bounds?.range(keys);
  if(!range || !close(range.min,w.percent) || !close(range.max,w.percent))return false;
  if(overlaps && !canCombineWindow(keys,groups,bounds))return false;
  if(historical) {
    // The old amount must still be feasible, not necessarily final.
    // Later cuts can hide simultaneous expiry and delayed posting.
    const check=history.range(keys);
    if(!check || check.min>w.percent+epsilon || check.max<w.percent-epsilon ||
       summary.intervals.some(i=>i.fromAt<w.toAt && i.toAt>w.fromAt))return false;
  }
  // Keep the combined-group wire format for dashboards still open during
  // an upgrade. Older clients treat unknown directions as two-point deltas.
  install(items,groups,shares,w,w.percent,true);
  const {lookbackMinutes,delayMinutes}=ref;
  Object.assign(groups.get(items.at(-1).key),{basis:'window',fromAt:w.fromAt,toAt:w.toAt,lookbackMinutes,delayMinutes});
  summary.rolling??={lookbackMinutes,delayMinutes,forward:0,reverse:0};
  summary.rolling.window=1;
  if(historical){
    groups.get(items.at(-1).key).historical=true;
    summary.rolling.historyAt=w.asOf;
  }
  return true;
}

// Work only with complete observations. Keep clipped intermediate readings
// in the equations without turning them into artificial per-turn boundaries.
function replay(windows,work,groups,shares,calibration,latest,summary,state) {
  const partial=latest.status==='partial';
  let previous, waiting;
  const applied=w=>{
    summary.intervals=summary.intervals.filter(i=>i.fromAt<w.fromAt || i.toAt>w.toAt);
    state.changed=true;
  };
  for(const [index,w] of windows.entries()) {
    const items=work.filter(t=>touches(t,w));
    if(items.some(t=>!covered(t,w)))continue;
    const keys=keysOf(items), prior=previous;
    previous={...w,keys,items};
    if(!items.length || prior && (w.percent<prior.percent || prior.items.some(t=>!keys.has(t.key)))) {
      waiting=null;
      continue;
    }
    if(w.inherited) {
      // A positive, mature difference supports the whole block, not its
      // individual turns. Keep it out of independent accuracy comparisons.
      if(items.some(t=>groups.has(t.key) || t.unlinked || !closedForUsage(t)))continue;
      const range=buildUsageBounds(windows.slice(0,index+1),work)?.range(keys);
      if(!range || !close(range.min,w.percent) || !close(range.max,w.percent))continue;
      install(items,groups,shares,w,w.percent,false);
      applied(w);
      waiting=null;
      continue;
    }
    // A zero before the first posting is not proof of zero cost. Require
    // an observed opening or a supported initial group, never promote a
    // bare first cutoff in an incomplete history into a lifetime baseline.
    if(w.percent===0) {
      const owner=groups.get(groups.get(items[0].key)?.anchorId);
      const opening=(prior?.firstZero && prior.items.length===items.length) ||
        prior?.items.length===0 || waiting?.keys.size===0 ||
        (w.resumed?.percent===0 && (items.some(t=>state.pending.has(t.key)) ||
          !work.some(t=>touches(t,w.resumed)))) ||
        (owner?.actual===0 && owner.toAt===w.toAt);
      if(opening && items.every(t=>!t.unlinked && closedForUsage(t)) &&
         items.some(t=>hasTokens(t) || shares.get(t.key)?.percent>0 || shares.get(t.key)?.pending)) {
        waiting={keys:new Set()};
        for(const key of keys)state.pending.add(key);
        continue;
      }
    }
    if(!prior?.items.length){waiting=null;continue;}
    const additions=items.filter(t=>!prior.keys.has(t.key));
    const delta=w.percent-prior.percent;
    // After a gap only compare membership. Two new complete readings
    // may certify a replacement total, never a difference across the gap.
    const replacement=!delta && !additions.length && w.percent>0 && priorTotal(work,groups,prior);
    if(!delta && !replacement) {
      if(additions.length)waiting??=prior;
      continue;
    }
    const idle=!additions.length;
    const band=expected(additions,shares,calibration);
    const oversized=band && delta>Math.max(2*band.high,band.high+.02);
    const delayed=waiting;
    waiting=null;
    if(!idle && !oversized && !delayed)continue;

    // Replacing a portion of an existing group would duplicate the rest.
    const owners=new Map();
    for(const t of items) {
      const g=groups.get(t.key);
      if(g)owners.set(g.anchorId,(owners.get(g.anchorId)??0)+1);
    }
    if([...owners].some(([id,count])=>{
      const g=groups.get(id);
      return !g || g.count!==count || g.direction==='reverse' || g.toAt>w.toAt;
    }))continue;
    if(!partial && !owners.size)continue;
    if(items.some(t=>t.unlinked || !closedForUsage(t)))continue;
    // Work can be missing before the first retained cutoff. A nonzero
    // observation with no possible work must not be explained away.
    // Never let a later unfinished task erase an earlier correction.
    // Over budget, retain the observed total without narrowing its owner.
    const narrow=state.passes++<12 && index<64;
    const prefix=narrow?windows.slice(0,index+1):[prior,w];
    const bounds=narrow?models(prefix,work,latest.createdAt,partial):
      {current:buildUsageBounds(prefix,work),allows:()=>false};
    if(!bounds?.current)continue;
    const range=bounds.current.range(keys);
    if(!range || !close(range.min,w.percent) || !close(range.max,w.percent))continue;

    let pick;
    if(idle && !delayed && !replacement)pick=target(items,groups,prior.percent,delta,shares,calibration,bounds);
    if(oversized && !delayed)pick=target(prior.items,groups,prior.percent,delta,shares,calibration,bounds,additions);
    if(delayed && !oversized) {
      // A flat observation need not mean zero use. Include the waiting
      // turns as well as new arrivals in the next conditional difference.
      const joined=items.filter(t=>!delayed.keys.has(t.key));
      const combined=expected(joined,shares,calibration);
      if(joined.length && combined && delta<=combined.high*2 &&
          bounds.allows(keysOf(joined),delta))pick={items:joined,amount:delta};
    }
    if(pick) {
      // Ranking a candidate changes the interpretation of the other
      // groups as well. Keep them out of the independent accuracy sample.
      for(const id of owners.keys()) {
        const others=items.filter(t=>groups.get(t.key)?.anchorId===id);
        if(!others.length || others.some(t=>pick.items.includes(t)))continue;
        const g=groups.get(id);
        if(!g.direction)install(others,groups,shares,w,g.actual,partial);
      }
      install(pick.items,groups,shares,w,pick.amount,partial);
    } else {
      install(items,groups,shares,w,w.percent,partial);
    }
    applied(w);
  }
}

// Bound the expensive solve to a single selected chat; snapshots can poll
// multiple times each second. Cache only derived rows, never raw prompts.
const cache=new WeakMap();
export function reconcileUsage(usage,source,turns,shares,calibration,groups,summary,retainedFrom,reference,from=0,carry) {
  const latest=usage.active.get(source);
  if(!latest || latest.provisional || !Number.isFinite(latest.createdAt) ||
     !Number.isFinite(latest.asOf) || !latest.cycle ||
     !['partial','available'].includes(latest.status))return;
  const work=turns.filter(t=>t.source===source && !t.internal)
    .sort((a,b)=>a.start-b.start || a.key.localeCompare(b.key));
  if(!work.length || work.length>12000)return;
  const segments=collect(usage,source,work,latest,Math.max(retainedFrom,usage.truncatedAt??0,from),from,carry);
  if(!segments.length)return;
  const signature=JSON.stringify([source,latest.scope,latest.status,latest.cycle,summary.revised,segments,
    reference && [reference.value,[...reference.members]],
    work.map(t=>[t.key,t.start,t.end,t.status,t.unlinked,!!t.interrupted,!!t.tokenHistory?.size,
      hasTokens(t),
      reportedEstimate(t,shares.get(t.key)),calibration?.get(t.key)]),[...groups],summary.intervals,summary.rolling]);
  const cacheKey=usage.replayKey??usage;
  const old=cache.get(cacheKey);
  if(signature===old?.signature) {
    groups.clear();
    for(const [id,g] of old.groups)groups.set(id,{...g, ...(g.estimate?{estimate:{...g.estimate}}:{})});
    summary.intervals=old.intervals.map(i=>({...i}));
    summary.comparison=old.comparison?{...old.comparison}:null;
    if(old.priorAt)summary.priorAt=old.priorAt;
    if(old.rolling)summary.rolling={...old.rolling};
    else delete summary.rolling;
    return old.pending;
  }
  const state={passes:0,changed:false,pending:new Set()};
  for(const windows of segments)replay(windows,work,groups,shares,calibration,latest,summary,state);
  const last=segments.at(-1);
  if(windowTotal(last,work,groups,shares,latest,summary,reference,state))state.changed=true;
  const prior=last.length===1 && priorTotal(work,groups,last[0]);
  if(prior) {
    summary.priorAt=prior.at;
    for(const id of prior.owners)if(!groups.get(id).direction)groups.get(id).unconfirmed=true;
    state.changed=true;
  }
  // Keep the original groups available to the solver. Only withhold a
  // zero that is still unresolved after replay, including its whole group.
  const {pending}=state;
  if(pending.size) {
    const withheld=new Set();
    for(const key of pending) {
      const id=groups.get(key)?.anchorId;
      const owner=groups.get(id);
      // A first partial total is already labelled as provisional usage.
      if(owner?.actual===0 && !owner.direction)withheld.add(id);
    }
    for(const [key,g] of groups) {
      if(!withheld.has(g.anchorId)){pending.delete(key);continue;}
      groups.delete(key);
      pending.add(key);
      state.changed=true;
    }
  }
  if(state.changed)summaries(summary,groups);
  cache.set(cacheKey,{signature,pending,priorAt:summary.priorAt,groups:structuredClone(groups),intervals:structuredClone(summary.intervals),
    comparison:summary.comparison && {...summary.comparison},rolling:summary.rolling && {...summary.rolling}});
  return pending;
}
