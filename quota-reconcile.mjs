import {rollingEdges,sameCycle} from './quota-actual.mjs';
import {buildUsageBounds} from './quota-bounds.mjs';

const epsilon=1e-9;
const close=(a,b)=>Math.abs(a-b)<=epsilon;
const touches=(t,w)=>t.start<w.toAt && (t.end??Infinity)>w.fromAt;
const covered=(t,w)=>t.start>=w.fromAt && t.end!=null && t.end<=w.toAt;
const keysOf=items=>new Set(items.map(t=>t.key));
const sum=(items,fn)=>items.reduce((a,t)=>a+fn(t),0);

// A single family of Token evidence. K measures the same activity as the
// shared 1% allocation. Use their envelope, never multiply their likelihoods.
// These margins are conservative decision rules, not confidence intervals.
function expected(members,shares,calibration) {
  let low=0, high=0;
  for(const t of members) {
    const s=shares.get(t.key), k=calibration?.get(t.key);
    if(!s && t.interrupted && !t.tokenHistory?.size)continue;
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

function subtotal(members,shares) {
  let known=0,incomplete=0,percent=0;
  for(const t of members) {
    const s=shares.get(t.key);
    if(!Number.isFinite(s?.percent))continue;
    known++;percent+=s.percent;
    if(s.partial || s.pending)incomplete++;
  }
  return {percent:known?percent:null,known,incomplete};
}

function observation(p,createdAt) {
  const {oldEdge,newEdge}=rollingEdges(p.asOf);
  return {asOf:p.asOf,percent:p.percent,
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

function collect(usage,source,work,latest,floor) {
  const partial=latest.status==='partial';
  const cycles=partial?usage.rollingCycles(source,work,floor):null;
  const result=[];
  for(const p of usage.readings(source)) {
    const w=observation(p,latest.createdAt);
    if(p.scope!==latest.scope || p.status!==latest.status || p.provisional ||
       p.createdAt!=null && p.createdAt!==latest.createdAt ||
       !(partial?cycles.has(p):sameCycle(p,latest)) || p.asOf>latest.asOf ||
       p.asOf<=usage.revisions.get(source) || w.fromAt<floor || w.fromAt>=w.toAt ||
       !usage.complete.has(source) && (latest.coveredFrom==null || latest.coveredFrom>w.fromAt) ||
       p.asOf<=result.at(-1)?.asOf) {
      result.length=0;
      continue;
    }
    result.push(w);
  }
  const last=result.at(-1);
  return last?.asOf===latest.asOf && last.percent===latest.percent ? result : [];
}

function install(members,groups,shares,w,actual,partial) {
  const anchorId=members.at(-1).key, direction='updated';
  for(const t of members)groups.set(t.key,{anchorId,direction});
  groups.set(anchorId,{anchorId,direction,count:members.length,actual,
    fromAt:members[0].start,toAt:Math.max(...members.map(t=>t.end)),
    lastAt:w.asOf,partial,estimate:subtotal(members,shares)});
}

function summaries(summary,groups) {
  const anchors=[...groups.values()].filter(g=>g.count);
  const exact=anchors.filter(g=>!g.direction && Number.isFinite(g.estimate.percent) && !g.estimate.pending);
  summary.comparison=exact.length?{count:exact.length,actual:sum(exact,g=>g.actual),
    estimate:sum(exact,g=>g.estimate.percent)}:null;
  const r=summary.rolling;
  if(r) {
    r.forward=anchors.filter(g=>g.direction==='forward').length;
    r.reverse=anchors.filter(g=>g.direction==='reverse').length;
    if(!anchors.some(g=>g.direction==='initial'))delete r.initial;
    if(!r.initial && !r.forward && !r.reverse)delete summary.rolling;
  }
}

// Work only with complete observations. Keep clipped intermediate readings
// in the equations without turning them into artificial per-turn boundaries.
function replay(windows,work,groups,shares,calibration,latest,summary) {
  const partial=latest.status==='partial';
  let previous, waiting, changed=false, passes=0;
  for(const [index,w] of windows.entries()) {
    const items=work.filter(t=>touches(t,w));
    if(items.some(t=>!covered(t,w)))continue;
    const keys=keysOf(items), prior=previous;
    previous={...w,keys,items};
    if(!prior || !items.length || !prior.items.length || w.percent<prior.percent) {
      waiting=null;
      continue;
    }
    const left=prior.items.some(t=>!keys.has(t.key));
    if(left){waiting=null;continue;}
    const additions=items.filter(t=>!prior.keys.has(t.key));
    const delta=w.percent-prior.percent;
    if(!delta) {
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
    if(items.some(t=>t.unlinked || !['completed','terminated'].includes(t.status)))continue;
    // Work can be missing before the first retained cutoff. A nonzero
    // observation with no possible work must not be explained away.
    // Never let a later unfinished task erase an earlier correction.
    // Over budget, retain the observed total without narrowing its owner.
    const narrow=passes++<12 && index<64;
    const prefix=narrow?windows.slice(0,index+1):[prior,w];
    const bounds=narrow?models(prefix,work,latest.createdAt,partial):
      {current:buildUsageBounds(prefix,work),allows:()=>false};
    if(!bounds?.current)continue;
    const range=bounds.current.range(keys);
    if(!range || !close(range.min,w.percent) || !close(range.max,w.percent))continue;

    let pick;
    if(idle && !delayed)pick=target(items,groups,prior.percent,delta,shares,calibration,bounds);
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
    summary.intervals=summary.intervals.filter(i=>i.fromAt<w.fromAt || i.toAt>w.toAt);
    changed=true;
  }
  if(changed)summaries(summary,groups);
}

// Bound the expensive solve to a single selected chat; snapshots can poll
// multiple times each second. Cache only derived rows, never raw prompts.
const cache=new WeakMap();
export function reconcileUsage(usage,source,turns,shares,calibration,groups,summary,retainedFrom) {
  const latest=usage.active.get(source);
  if(!latest || latest.provisional || !Number.isFinite(latest.createdAt) ||
     !Number.isFinite(latest.asOf) || !latest.cycle ||
     !['partial','available'].includes(latest.status))return;
  const work=turns.filter(t=>t.source===source && !t.internal)
    .sort((a,b)=>a.start-b.start || a.key.localeCompare(b.key));
  if(!work.length || work.length>12000)return;
  const windows=collect(usage,source,work,latest,Math.max(retainedFrom,usage.truncatedAt??0));
  if(windows.length<2)return;
  const signature=JSON.stringify([source,latest.scope,latest.status,windows,
    work.map(t=>[t.key,t.start,t.end,t.status,t.unlinked,!!t.interrupted,!!t.tokenHistory?.size,
      shares.get(t.key),calibration?.get(t.key)]),[...groups],summary.intervals,summary.rolling]);
  const old=cache.get(usage);
  if(signature===old?.signature) {
    groups.clear();
    for(const [id,g] of old.groups)groups.set(id,{...g, ...(g.estimate?{estimate:{...g.estimate}}:{})});
    summary.intervals=old.intervals.map(i=>({...i}));
    summary.comparison=old.comparison?{...old.comparison}:null;
    if(old.rolling)summary.rolling={...old.rolling};
    else delete summary.rolling;
    return;
  }
  replay(windows,work,groups,shares,calibration,latest,summary);
  cache.set(usage,{signature,groups:structuredClone(groups),intervals:structuredClone(summary.intervals),
    comparison:summary.comparison && {...summary.comparison},rolling:summary.rolling && {...summary.rolling}});
}
