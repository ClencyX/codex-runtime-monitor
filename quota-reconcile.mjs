import {estimateTotals,rollingEdges,sameCycle} from './quota-actual.mjs';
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
