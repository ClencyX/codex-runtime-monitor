import {createHash} from 'node:crypto';
import {quotaRetention} from './quota-journal.mjs';
import {resetDrift} from './quota-turns.mjs';
import {closedForUsage,reportedEstimate} from './quota-estimate.mjs';

const day = 86_400_000;
// Provisional alignment for partial totals. Both offsets start at the raw
// batch cutoff. Changing them replays the same unmodified journal readings.
export const rollingPolicy = Object.freeze({lookbackMinutes:168*60+45, delayMinutes:45});
export function rollingEdges(asOf) {
  return {
    oldEdge:asOf-rollingPolicy.lookbackMinutes*60000,
    newEdge:asOf-rollingPolicy.delayMinutes*60000
  };
}
const valid = n => Number.isFinite(n) && n >= 0;
export const threadId = s => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const blank = reason => ({status:reason === 'pending' ? 'pending' : 'unknown', percent:null, reason});

const rank = p => ({available:2,partial:1,unavailable:0})[p.status];
const betterCoverage = (a,b) => a==null ? b : b==null ? a : Math.min(a,b);
export const sameCycle = (a,b) => valid(a.cycle) && valid(b.cycle) && Math.abs(a.cycle-b.cycle)<=2000 &&
  Math.max(a.asOf,b.asOf)<Math.min(a.cycle,b.cycle) && Math.min(a.asOf,b.asOf)>=Math.max(a.cycle,b.cycle)-7*day;
export const usageScope = (account,plan,created) => digest([account,plan,created,[]]);

// A journal alone cannot identify the signed-in user. Bind the verified
// plan-specific scopes to this local login and thread without saving either
// the account ID or the plan. The adjacent scopes keep the one-second fix
// usable on a cold start when even the rate-limits request fails.
const neighbors=new WeakMap();
export const usageProof=point=>neighbors.get(point);
function cacheStamp(account,p,earlier,later) {
  return digest(['usage-v1',account,p.source,p.createdAt,p.scope,earlier,later]);
}

function scopeProof(account,plan,p) {
  const {source,createdAt:at,scope}=p;
  if(!account || !valid(at) || at<=0 || at%1000!==0)return null;
  const expected=time=>usageScope(account,plan,new Date(time).toISOString());
  let earlier,later;
  if(plan) {
    if(scope!==expected(at))return null;
    earlier=expected(at-1000);later=expected(at+1000);
  } else {
    const saved=p.cacheProof;
    if(!saved || ![saved.earlier,saved.later].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)))return null;
    ({earlier,later}=saved);
    if(saved.stamp!==cacheStamp(account,p,earlier,later))return null;
  }
  return {source,at,scope,scopes:new Map([[at-1000,earlier],[at+1000,later]])};
}

// Called only after reading the current login and its eligible threads.
// A known plan always takes precedence over a historical binding.
export function cacheScopes(threads,account,plan) {
  return new Map(threads.map(({thread_id:source,created_at})=>{
    const created=Date.parse(created_at);
    return [source,p=>{
      if(p.source!==source || !valid(created) || created%1000!==0 || !valid(p.createdAt) || Math.abs(created-p.createdAt)>1000)return null;
      if(created!==p.createdAt && (!p.cycle || (created<p.cycle-7*day)!==(p.createdAt<p.cycle-7*day)))return null;
      const proof=scopeProof(account,plan,p);
      // Don't turn two successive one-second corrections into a two-second join.
      if(proof && created!==p.createdAt)proof.scopes.delete(2*p.createdAt-created);
      return proof;
    }];
  }));
}

function appendReading(list,point) {
  const last = list.at(-1);
  if (last && last.asOf === point.asOf && last.scope === point.scope &&
      (last.cycle === point.cycle || sameCycle(last,point))) {
    const bothNumeric = valid(last.percent) && valid(point.percent);
    // At one cutoff, improving the coverage/status is safe. Changed numbers
    // are revisions, even if the new status looks better.
    if (!bothNumeric || last.percent === point.percent) {
      const best = rank(point) > rank(last) ? point : last;
      const coveredFrom = betterCoverage(last.coveredFrom,point.coveredFrom);
      // Upgrade an older, identical sample once. Repeated polls must not
      // add new readings or shift the official cutoff.
      const upgrade=!best.cacheProof && point.cacheProof && best.createdAt===point.createdAt;
      if (best === last && coveredFrom === last.coveredFrom && !upgrade) return last;
      point = {...best,coveredFrom,...(upgrade?{cacheProof:point.cacheProof}:{})};
      list.pop();
    }
  }
  list.push(point);
  return point;
}

// A balance refresh can cross a reset while the session endpoint is
// still serving the exact same batch. Its missing cycle is not a new
// equation. Never bridge two known cycles, a gap, or a changed total.
function repeatedBatch(previous,p) {
  return p.cycle===null && !p.provisional && previous?.cycle>0 &&
    p.source===previous.source && p.scope===previous.scope &&
    valid(p.createdAt) && p.createdAt===previous.createdAt &&
    p.at>=previous.at && p.asOf===previous.asOf &&
    p.status===previous.status && p.percent===previous.percent &&
    p.grouped===previous.grouped;
}

function alignedReadings(raw,latest,proof=neighbors.get(latest)) {
  if(!proof || proof.source!==latest.source || proof.at!==latest.createdAt || proof.scope!==latest.scope)return null;
  const start=latest.cycle-7*day;
  let neighbor=null;
  for(const p of raw) {
    if(p.scope===latest.scope)continue;
    // Do not bridge identities, resets, missing metadata or transitive
    // drift (A -> B -> C with A and C two seconds apart).
    if(p.source!==latest.source || proof.scopes.get(p.createdAt)!==p.scope ||
       !sameCycle(p,latest) || (p.createdAt<start)!==(latest.createdAt<start) ||
       neighbor!==null && neighbor!==p.createdAt)return null;
    neighbor=p.createdAt;
  }
  if(neighbor===null)return null;
  const view=[];
  for(const p of raw) {
    // Re-apply normal deduplication and revision handling at equal cutoffs.
    appendReading(view,p.scope===latest.scope?p:{...p,scope:latest.scope,createdAt:latest.createdAt});
  }
  return view;
}

// Receipt order matters. A later correction can invalidate already displayed
// intervals. Re-establish a clean pair after the correction before resuming.
function revisionCutoff(list,scope) {
  let previous, lastNumber, cutoff=-1;
  for(const p of list) {
    if(p.scope!==scope)continue;
    if(previous && p.asOf<=previous.asOf)cutoff=Math.max(cutoff,previous.asOf);
    if(p.status==='available'){
      if(lastNumber && sameCycle(lastNumber,p) && p.percent<lastNumber.percent)
        cutoff=Math.max(cutoff,p.asOf);
      lastNumber=p;
    }
    previous=p;
  }
  return cutoff;
}

// Server timestamps are cutoffs, not local fetch times. A cumulative percentage can exceed 100.
export function usagePoints(response, threads, account, limits, now, coverage) {
  const asOf = response?.data_as_of == null ? null : Date.parse(response.data_as_of);
  if (!Array.isArray(response?.threads) || asOf!==null && (!valid(asOf) || asOf > now + 5000) || !account) throw Error('invalid response');
  const rows = new Map();
  for (const row of response.threads) {
    if (!threadId(row?.thread_id) || rows.has(row.thread_id)) throw Error('invalid response');
    rows.set(row.thread_id, row);
  }
  const reset = [limits?.primary,limits?.secondary].find(w => w?.windowDurationMins === 10080)?.resetsAt * 1000;
  const plan = limits?.planType;
  // Never label a cutoff before this quota window with the current window's reset.
  const cycle = typeof plan === 'string' && plan && Number.isSafeInteger(reset) &&
    reset > now && valid(asOf) && asOf >= reset - 7*day && response.comparison_plan == null ? reset : null;
  return threads.map(({thread_id:source, created_at, descendant_thread_ids:children}) => {
    const row = rows.get(source);
    const usable = ['available','partial'].includes(row?.data_status) &&
      row.usage_source === 'included_plan' && valid(row.weekly_limit_percent);
    const point={type:'thread-usage', source, at:now, asOf, cycle, grouped:children.length > 0,
      // Compare totals per root. The empty list keeps the old child-free baseline valid.
      scope:usageScope(account,plan,created_at), createdAt:Date.parse(created_at), coveredFrom:coverage(source),
      provisional:!plan || !Number.isSafeInteger(reset) || reset<=now || response.comparison_plan!=null,
      status:usable ? row.data_status : 'unavailable', percent:usable ? row.weekly_limit_percent : null};
    // The local thread database can revise its whole-second creation time
    // on reopen. Verify both adjacent values with this login and plan.
    const at=point.createdAt;
    if(!point.provisional && at>0 && at%1000===0 && at<=now+5000) {
      const proof=scopeProof(account,plan,point);
      if(!proof)return point;
      const earlier=proof.scopes.get(at-1000),later=proof.scopes.get(at+1000);
      point.cacheProof={earlier,later,stamp:cacheStamp(account,point,earlier,later)};
      neighbors.set(point,proof);
    }
    return point;
  });
}

function usableRecord(p,now,retention=quotaRetention) {
  return threadId(p.source) && /^[a-f0-9]{64}$/.test(p.scope) && typeof p.grouped === 'boolean' &&
    valid(p.at) && p.at <= now+5000 && valid(p.asOf) && p.asOf <= p.at+5000 && p.asOf >= now-retention &&
    (p.cycle === null || valid(p.cycle) && p.cycle > p.at && p.asOf >= p.cycle-7*day) &&
    (p.coveredFrom === null || valid(p.coveredFrom)) &&
    (['available','partial'].includes(p.status) && valid(p.percent) || p.status === 'unavailable' && p.percent === null);
}

// Display-only zeros contribute to the known subtotal, never to the
// independent comparison. This also covers a missing interruption sample.
function intervalEstimate(turns, estimates) {
  let percent = 0, pending = false, missing = false, stoppedGap = false;
  for (const task of turns) {
    const share = estimates.get(task.key);
    if (!share || share.partial || (!share.pending && !valid(share.percent))) {
      missing = true;
      if (task.status === 'terminated') stoppedGap = true;
      continue;
    }
    if (share.pending) pending = true;
    else percent += share.percent;
  }
  if (missing) {
    // A stopped turn may have a zero token sample but no settled share.
    // Keep the display subtotal separate from the complete comparison.
    if (stoppedGap && turns.length > 1) {
      const {known,incomplete,estimate} = estimateTotals(turns,estimates);
      if (known) return {percent:null,pending:false,subtotal:estimate,known,incomplete};
    }
    return {percent:null,pending:false};
  }
  return {percent:pending ? null : percent, pending};
}

export function estimateTotals(turns, estimates) {
  let estimate=0, known=0, incomplete=0;
  for(const task of turns) {
    const share=reportedEstimate(task,estimates.get(task.key));
    if(!valid(share?.percent))continue;
    estimate+=share.percent;
    known++;
    if(share.partial || share.pending)incomplete++;
  }
  return {known,incomplete,estimate:known?estimate:null};
}

// Assigned readings include single turns and multi-turn groups. Unassigned
// cumulative references and partial time intervals are not additional charges.
function settledTotals(keys, groups) {
  const included=new Map();
  for(const key of keys) {
    const id=groups.get(key)?.anchorId;
    if(id)included.set(id,(included.get(id)??0)+1);
  }
  let settled=0,actual=0;
  for(const [id,n] of included) {
    const group=groups.get(id);
    if(group?.count!==n || !valid(group.actual))continue;
    settled+=n;
    actual+=group.actual;
  }
  return {settled,actual:settled?actual:null};
}

// The table header covers the full selected history, even when the official
// window is delayed, unavailable or narrower than the retained history.
export function turnTotals(tasks, estimates, groups, reference, waiting=0) {
  const keys=tasks.map(t=>t.key);
  const settled=reference?.assigned && reference.kind==='historical' && reference.count===keys.length-waiting && !groups.size
    ? {settled:reference.count,actual:reference.actual} : settledTotals(keys,groups);
  return {count:keys.length,...estimateTotals(tasks,estimates),...settled};
}

export class ActualUsage {
  constructor(enabled, journal, retention=quotaRetention) {
    this.retention=retention;
    this.enabled = enabled;
    this.journal = journal;
    this.history = new Map();
    this.aligned = new Map();
    this.complete = new Set();
    this.revisions = new Map();
    this.active = new Map();
    this.oldest=Infinity;
    this.status = enabled ? 'loading' : 'disabled';
  }

  setEnabled(enabled) {
    // History remains available for the next login-verified refresh.
    this.enabled=enabled;
    this.active.clear();this.revisions.clear();this.aligned.clear();
    this.status=enabled?'loading':'disabled';
  }

  add(point, now, persist) {
    if ((!this.enabled && persist) || !usableRecord(point,now,this.retention) || point.provisional) return;
    const list = this.history.get(point.source) ?? [];
    const last=list.at(-1);
    const stored=appendReading(list,point);
    this.oldest=Math.min(this.oldest,point.asOf);
    this.history.set(point.source,list);
    if (persist && stored!==last) this.journal?.append(stored.at,stored,now);
    return stored;
  }

  // A login-verified query can finish before the local log scan. Upgrade
  // coverage on that exact batch, using the same merge as a repeated poll.
  confirmLocalCoverage(point,now) {
    if(!this.enabled || point !== this.active.get(point.source) || point.coveredFrom!==null ||
       this.truncatedAt || point.stale || point.provisional || point.sessionReading ||
       !valid(point.percent) || this.revisions.get(point.source)>=0)return;
    const last=this.history.get(point.source)?.at(-1);
    if(!last || ['asOf','scope','createdAt','cycle','status','percent','grouped'].some(k=>last[k]!==point[k]))return;
    const verified={...point,coveredFrom:0};
    if(this.add(verified,now,true))this.activate(verified,neighbors.get(point));
  }

  // Only this verified view may join adjacent creation timestamps. Keep
  // original timestamps and scopes on disk and in the raw history.
  readings(source) {
    return this.aligned.get(source) ?? this.history.get(source) ?? [];
  }

  activate(p,proof=neighbors.get(p)) {
    this.oldest=Math.min(this.oldest,p.asOf??p.at);
    const raw=this.history.get(p.source)??[];
    // Rebuild from the untouched journal on both live and cached reads.
    // Keep the real query time but use the original batch for settlement.
    let list=raw;
    if(raw.some(r=>r.cycle===null)) {
      list=[];
      for(const r of raw)if(!repeatedBatch(list.at(-1),r))list.push(r);
      const last=list.at(-1);
      if(repeatedBatch(last,p))p={...p,cycle:last.cycle,priorCycle:true};
    }
    if(proof)neighbors.set(p,proof);
    this.active.set(p.source,p);
    const view=alignedReadings(list,p,proof)??list;
    if(view!==raw)this.aligned.set(p.source,view);
    else this.aligned.delete(p.source);
    this.revisions.set(p.source,revisionCutoff(view,p.scope));
  }

  // A card can end a week days before its scheduled expiry. Replay each
  // confirmed period independently, including its own delayed postings.
  // No observation, opening zero or difference is invented at the reset.
  periods(source,resets) {
    const active=this.active.get(source);
    const single=[{usage:this,from:0,through:Infinity,historical:!!active?.priorCycle}];
    if(!resets.length || !active || active.provisional || !valid(active.asOf) ||
       !valid(active.createdAt))return single;
    let rows=this.readings(source);
    const matches=p=>p.scope===active.scope && p.createdAt===active.createdAt;
    // An empty row can still identify the current period. Keep it in the
    // series as a gap. Only independently closed periods may settle here.
    let gapAfter;
    if(!valid(active.percent)){
      if(active.status!=='unavailable' || active.stale || active.sessionReading ||
         !this.enabled || this.revisions.get(source)>=0)return single;
      const i=rows.findLastIndex(p=>valid(p.percent)), prior=rows[i];
      if(!prior || prior.asOf>=active.asOf || prior.at>active.at || !sameCycle(active,active) ||
         rows.slice(i).some(p=>!matches(p) || p.grouped!==active.grouped || p.provisional) ||
         rows.slice(i+1).some(p=>!sameCycle(p,active)))return single;
      // The very first batch after a verified reset may itself be empty.
      if(!sameCycle(prior,active)&&!resets.some(r=>prior.at<r.from&&prior.asOf<=r.through&&
         Math.abs(prior.cycle-r.oldCycle)<=2000&&Math.abs(active.cycle-r.cycle)<=resetDrift))return single;
      gapAfter=prior.asOf;
    }
    const parts=[];
    let from=0;
    const add=(list,p,reset)=>{
      const usage=new ActualUsage(this.enabled);
      usage.complete=this.complete;
      usage.truncatedAt=this.truncatedAt;
      // Keep one replay cache entry per boundary, not per journal record.
      usage.replayKey=reset??this;
      usage.history.set(source,list);
      usage.activate(p,neighbors.get(active)??null);
      parts.push({usage,from,through:reset?.through??Infinity,historical:!!reset||!!p.priorCycle});
    };
    for(const reset of resets) {
      const i=rows.findIndex(p=>p.at>=reset.from);
      const old=i<0?rows.at(-1):rows[i-1];
      if(!old?.cycle || !matches(old) || Math.abs(old.cycle-reset.oldCycle)>2000 ||
         old.asOf>reset.through || !valid(old.percent))continue;
      if(i<0) {
        if(!parts.length)return [{...single[0],historical:true,through:reset.through,waitingFrom:reset.from}];
        add(rows,active,reset);
        parts.at(-1).waitingFrom=reset.from;
        return parts;
      }
      // Never bypass a real revision or out-of-order cutoff at the join.
      const next=rows.slice(i);
      if(next.some(p=>!matches(p) || p.asOf<=old.asOf || p.at<reset.from))continue;
      const split=next.findIndex(p=>p.asOf>reset.through || p.cycle!==null);
      // A later batch may still close before the last old balance query.
      // Its time is unambiguous, so normal old-cycle revision rules apply.
      const prior=rows.slice(0,i).concat(next.slice(0,split<0?next.length:split)
        .map(p=>({...p,cycle:old.cycle})));
      if(split<0) {
        add(prior,{...active,cycle:old.cycle},reset);
        parts.at(-1).waitingFrom=reset.from;
        return parts;
      }
      const fresh=next.slice(split);
      const known=fresh.find(p=>p.cycle!==null);
      if((known && Math.abs(known.cycle-reset.cycle)>resetDrift) ||
         fresh.some(p=>p.asOf<=reset.through))continue;
      add(prior,prior.at(-1),reset);
      from=reset.from;
      // A cutoff inside the query gap cannot serve as a new opening.
      rows=fresh.map(p=>p.asOf<from?{...p,cycle:null}:p);
    }
    if(!parts.length)return single;
    add(rows,active);
    if(gapAfter!=null)parts.at(-1).gapAfter=gapAfter;
    return parts;
  }

  // Task boundaries have a longer horizon. A quiet or disconnected client
  // must not reuse expired readings just because no refresh has arrived.
  expire(now) {
    const cutoff=now-this.retention;
    if(this.oldest>=cutoff)return;
    this.oldest=Infinity;
    for(const [source,list] of this.history){
      const keep=list.filter(p=>p.asOf>=cutoff);
      for(const p of keep)this.oldest=Math.min(this.oldest,p.asOf);
      if(keep.length===list.length)continue;
      if(keep.length)this.history.set(source,keep);
      else this.history.delete(source);
      const view=this.aligned.get(source);
      if(view)this.aligned.set(source,view.filter(p=>p.asOf>=cutoff));
      const point=this.active.get(source);
      if(point)this.revisions.set(source,revisionCutoff(this.readings(source),point.scope));
    }
    for(const [source,p] of this.active){
      const at=p.asOf??p.at;
      if(at>=cutoff){this.oldest=Math.min(this.oldest,at);continue;}
      this.active.delete(source);this.aligned.delete(source);this.revisions.delete(source);
    }
  }

  update(points,now,fallback,sessionOnly=false) {
    this.status = 'unavailable';
    this.active.clear();this.revisions.clear();this.aligned.clear();
    this.expire(now);
    for (const p of points) {
      // A ranking response without account limits is provisional. If the
      // account query failed, don't displace the last comparable series.
      if(p.provisional && fallback && this.useCached(p.source,fallback.get(p.source),now)){
        // The current cumulative value can be shown alongside the verified
        // cached breakdown. Never mix their timestamps or settlement scopes.
        if(sessionOnly)this.active.get(p.source).sessionReading={percent:p.percent,asOf:p.asOf,at:p.at};
        continue;
      }
      const timeless = p.asOf === null && usableRecord({...p,asOf:p.at,cycle:null},now);
      if (!timeless && !usableRecord(p,now)) continue;
      // Missing account limits or a null batch timestamp cannot create a
      // settlement boundary. A valid lifetime total may still be displayed.
      if (!timeless) this.add(p,now,true);
      this.activate(p);
    }
  }

  failed(scopes,now) {
    this.status = 'error';
    this.active.clear();this.revisions.clear();this.aligned.clear();
    // Replay the last verified batch, including corrections and partial
    // windows. A failed request is never a new measurement or boundary.
    for (const [source,verify] of scopes ?? [])this.useCached(source,verify,now);
  }

  useCached(source,verify,now) {
    const history=this.history.get(source);
    const point=history?.at(-1);
    if(!point || !usableRecord(point,now) || point.provisional)return false;
    const proof=typeof verify==='function'?verify(point):null;
    if(!proof && verify!==point.scope)return false;
    this.expire(now);
    this.activate({...point,stale:true,failedAt:now},proof);
    return true;
  }

  // A lifetime zero is only valid when the session was created in the
  // same weekly window, and the local log is verified from its own header.
  series(source) {
    const list = this.readings(source);
    const latest = this.active.get(source), created = latest?.createdAt;
    if (!valid(created) || !this.complete.has(source) || this.truncatedAt) return list;
    // Before the first lifetime total there can be several batches without a
    // reading for this chat. Never bridge a missing point between real totals.
    const index=list.findIndex(p=>p.status==='available');
    const first=list[index];
    if (!first || first.scope!==latest.scope || !first.cycle ||
        created < first.cycle-7*day || created >= first.asOf || first.cycle<=created ||
        list.some(p=>p.scope!==first.scope)) return list;
    return [{...first,asOf:created,percent:0,synthetic:true},...list.slice(index)];
  }

  summary(source,turns=[],totals=new Map()) {
    const p = this.active.get(source);
    const intervals = this.timeRanges(source,turns,totals);
    // Only compare completed, disjoint groups with a fully settled estimate.
    const pairs=[...totals.values()].filter(g=>g.count && !g.unconfirmed && valid(g.estimate.percent) && !g.estimate.pending);
    const comparison=!p || !pairs.length ? null : {
      count:pairs.length,actual:pairs.reduce((s,g)=>s+g.actual,0),
      estimate:pairs.reduce((s,g)=>s+g.estimate.percent,0)
    };
    return {...this.readingSummary(source,turns),intervals,comparison};
  }

  readingSummary(source,turns) {
    const p=this.active.get(source);
    const last=p && this.readings(source).findLast(r=>r.scope===p.scope && r.status==='available');
    const historical=!!p?.cycle && turns.length>0 && turns.every(t=>t.end!=null && t.end < p.cycle-7*day);
    return {enabled:this.enabled, status:p?.stale?'error':p?.status ?? this.status, asOf:p?.asOf ?? null,
      ...(p?.stale?{cachedStatus:p.status}:{}),
      ...(p?.sessionReading?{sessionReading:p.sessionReading}:{}),
      percent:p?.percent ?? null, grouped:p?.grouped ?? false, fetchedAt:p?.failedAt ?? p?.at ?? null,
      validAt:last?.asOf ?? null, lastPercent:last?.percent ?? null, stale:!!p?.stale, provisional:!!p?.provisional,
      historical,revised:!!p && this.revisions.get(source)>=0};
  }

  // Keep older partial groups only through an observed, unchanged bridge.
  // This never supplies a lifetime baseline or resets the chat to zero.
  rollingCycles(source,work,floor) {
    const list=this.readings(source), latest=this.active.get(source);
    const accepted=new Set(list.filter(p=>sameCycle(p,latest)));
    for(let i=list.length-2;i>=0;i--) {
      const a=list[i], b=list[i+1];
      if(!accepted.has(b) || accepted.has(a) || a.status!=='partial' || b.status!=='partial' ||
          a.scope!==latest.scope || b.scope!==latest.scope || !valid(a.cycle) ||
          a.createdAt!==latest.createdAt || b.createdAt!==latest.createdAt ||
          Math.abs(b.cycle-a.cycle-7*day)>2000 || b.asOf<a.cycle || a.asOf>=a.cycle ||
          a.percent!==b.percent || !(a.percent>0) || a.asOf<=this.revisions.get(source))continue;
      const left=rollingEdges(a.asOf), right=rollingEdges(b.asOf);
      const required=Math.max(left.oldEdge,latest.createdAt);
      if(required<floor || (!this.complete.has(source) && !(valid(b.coveredFrom) && b.coveredFrom<=required)))continue;
      const hits=(t,x,y)=>t.start<y && (t.end??Infinity)>x;
      if(!work.some(t=>hits(t,right.oldEdge,left.newEdge)) ||
         work.some(t=>hits(t,left.oldEdge,right.oldEdge) || hits(t,left.newEdge,right.newEdge) ||
          hits(t,right.oldEdge,left.newEdge) && (t.unlinked || t.status==='unknown')))continue;
      for(const p of list)if(p.asOf<=a.asOf && sameCycle(a,p))accepted.add(p);
    }
    return accepted;
  }

  // Partial readings are observations of a moving window, never exact bills.
  // Its change is incoming usage minus outgoing usage. Only one side may
  // contain work. Run after summary() so these inferences stay out of the
  // accuracy sample, and before paging so an off-page turn can veto a result.
  rollingComparisons(source, turns, estimates, totals, summary, retainedFrom) {
    const latest=this.active.get(source);
    if (!latest || latest.provisional || latest.status!=='partial' ||
        !valid(latest.asOf) || !valid(latest.createdAt) || !valid(latest.cycle)) return;
    const history=this.readings(source);
    const work=turns.filter(t=>t.source===source && !t.internal)
      .sort((a,b)=>a.start-b.start || a.key.localeCompare(b.key));
    if (!work.length) return;
    const floor=Math.max(retainedFrom,this.truncatedAt??0);
    const overlaps=(t,left,right)=>t.start<right && (t.end??Infinity)>left;
    const clipped=at=>work.some(t=>t.start<at && (t.end??Infinity)>at);
    const cycles=this.rollingCycles(source,work,floor);
    const counts={...rollingPolicy,forward:0,reverse:0};
    let opening=null, previous=null, sign=0, conflict=false;
    for (const p of history) {
      const {oldEdge,newEdge}=rollingEdges(p.asOf);
      if (p.scope!==latest.scope || p.status!=='partial' || !valid(p.percent) ||
          !cycles.has(p) || p.asOf>latest.asOf || p.asOf<=this.revisions.get(source) ||
          newEdge<latest.createdAt || newEdge<floor) {
        opening=previous=null;
        continue;
      }
      if (previous && (p.asOf<=previous.asOf || !sameCycle(previous,p))) opening=null;
      if (opening) {
        const step=Math.sign(p.percent-previous.percent);
        if (step && sign && sign!==step) conflict=true;
        if (step) sign=step;
      }
      previous=p;
      // Join adjacent samples only while an edge cuts a turn. A missing
      // reading breaks the chain, even if the next endpoint looks usable.
      if (clipped(oldEdge) || clipped(newEdge)) continue;
      const first=opening;
      opening={oldEdge,newEdge,asOf:p.asOf,percent:p.percent};
      const invalid=conflict;
      sign=0; conflict=false;
      if (!first || invalid || first.percent===p.percent) continue;
      // Old turns may have aged out of the 8-day journal. Their absence
      // cannot prove that nothing left the window.
      const required=Math.max(first.oldEdge,latest.createdAt);
      if (required<floor || (!this.complete.has(source) &&
          (p.coveredFrom==null || p.coveredFrom>required))) continue;
      const reverse=p.percent<first.percent;
      const fromAt=reverse?first.oldEdge:first.newEdge, toAt=reverse?oldEdge:newEdge;
      const oppositeStart=reverse?first.newEdge:first.oldEdge, oppositeEnd=reverse?newEdge:oldEdge;
      if (work.some(t=>overlaps(t,oppositeStart,oppositeEnd))) continue;
      const members=work.filter(t=>overlaps(t,fromAt,toAt));
      if (!members.length || members.some(t=>t.unlinked || totals.has(t.key) ||
          !closedForUsage(t) || t.start<fromAt ||
          t.end==null || t.end>toAt || t.start<latest.createdAt)) continue;
      if (summary.intervals.some(i=>i.fromAt<toAt && i.toAt>fromAt)) continue;
      const direction=reverse?'reverse':'forward';
      const anchorId=members.at(-1).key;
      for (const t of members) totals.set(t.key,{anchorId,direction});
      totals.set(anchorId,{anchorId,direction,count:members.length,fromAt,toAt,
        ...rollingPolicy,firstAt:first.asOf,lastAt:p.asOf,before:first.percent,after:p.percent,
        actual:Math.abs(p.percent-first.percent),estimate:intervalEstimate(members,estimates)});
      counts[direction]++;
    }
    // Only the first numeric reading is eligible, never a later substitute
    // after a gap. Give measured and rolling differences priority over it.
    const initial=history.find(p=>valid(p.percent));
    if (initial?.status==='partial' && initial.scope===latest.scope && cycles.has(initial) &&
        initial.asOf<=latest.asOf && !summary.revised && initial.createdAt===latest.createdAt) {
      const start=Math.max(rollingEdges(initial.asOf).oldEdge,latest.createdAt);
      const covered=this.complete.has(source) || valid(latest.coveredFrom) && latest.coveredFrom<=start;
      // Once old work leaves, keep the newer window and any reverse groups.
      const left=rollingEdges(latest.asOf).oldEdge;
      const movedOut=left>start && work.some(t=>overlaps(t,start,left));
      if (start>=floor && covered && !movedOut) {
        const first=this.reference(source,work,estimates,totals,summary,initial);
        if (first && !first.value.excluded) {
          const {fromAt,toAt,count,actual,estimate,known,incomplete}=first.value;
          const anchorId=[...first.members].at(-1), direction='initial';
          for (const key of first.members) totals.set(key,{anchorId,direction});
          totals.set(anchorId,{anchorId,direction,count,fromAt,toAt,...rollingPolicy,
            firstAt:initial.asOf,actual,estimate:{percent:estimate,known,incomplete}});
          counts.initial=1;
        }
      }
    }
    if (counts.initial || counts.forward || counts.reverse) summary.rolling=counts;
  }

  // A partial total has no documented start. The tentative lookback selects
  // local rows for comparison, without manufacturing an opening balance.
  reference(source, turns, estimates, totals, summary, initial = null) {
    const p = initial ?? this.active.get(source);
    if (!p || p.provisional || summary.revised || !valid(p.asOf) ||
        !valid(p.percent) || !valid(p.createdAt) || p.createdAt >= p.asOf) return null;
    const partial = p.status === 'partial';
    const {oldEdge,newEdge} = rollingEdges(p.asOf);
    // A complete, pre-reset lifetime total can also be shown if the entire
    // session fits. Do not trim a lifetime total down to a rolling amount.
    if (!partial && !(summary.historical && p.status === 'available' && p.createdAt >= oldEdge)) return null;
    const fromAt = Math.max(oldEdge,p.createdAt), toAt = partial ? newEdge : p.asOf;
    if (fromAt >= toAt) return null;
    // A later posting after reset cannot intersect a completed historical
    // turn. Keep its interval visible without adding it to the sum twice.
    if (summary.intervals.some(i => i.fromAt < toAt && i.toAt > fromAt &&
        (partial || i.clipped || i.fromAt < p.cycle-7*day))) return null;
    const window=this.windowTurns(source,turns,estimates,fromAt,toAt,totals,initial,partial && !initial);
    if(!window)return null;
    return {members:window.members,value:{kind:partial?'partial':'historical', ...(partial ? rollingPolicy : {}),
      ...window.value,actual:p.percent}};
  }

  windowTurns(source,turns,estimates,fromAt,toAt,totals,initial,allowClippedOnly=false) {
    const included = new Map();
    let excluded=0;
    for (const t of turns) {
      if (t.source !== source || t.internal || t.start >= toAt || (t.end ?? Infinity) <= fromAt) continue;
      if (t.unlinked) {
        if (initial) return null;
        continue;
      }
      if (totals?.has(t.key)) return null;
      if (t.start < fromAt || t.end == null || t.end > toAt ||
          !closedForUsage(t)) {
        excluded++;
        continue;
      }
      included.set(t.key,t);
    }
    // The last remaining turn can itself straddle the left edge. Keep
    // a reference for reconciliation without assigning this turn a cost.
    if (!included.size && !(allowClippedOnly && excluded)) return null;
    const members=new Set(included.keys());
    return {members,value:{fromAt,toAt,count:members.size,...estimateTotals(included.values(),estimates),excluded}};
  }

  // Retain the official-window comparison independently of the full table.
  tableSummary(source,turns,estimates,groups,reference,retainedFrom) {
    const p=this.active.get(source);
    if(!p || p.provisional || !valid(p.asOf) || !valid(p.createdAt) || !valid(p.percent))return null;
    let window=reference;
    if(!window) {
      const partial=p.status==='partial', {oldEdge,newEdge}=rollingEdges(p.asOf);
      const fromAt=Math.max(p.createdAt,partial?oldEdge:retainedFrom);
      const toAt=partial?newEdge:p.asOf;
      if(fromAt<=0 || fromAt>=toAt)return null;
      window=this.windowTurns(source,turns,estimates,fromAt,toAt);
    }
    if(!window)return null;
    const {fromAt,toAt,count,estimate,known,incomplete,excluded}=window.value;
    return {fromAt,toAt,count,estimate,known,incomplete,excluded,...settledTotals(window.members,groups)};
  }

  // Intervals cut through turns remain useful even if there is never a gap.
  // Show each difference once and retire it when a whole-turn group covers it.
  timeRanges(source,turns,totals) {
    const latest=this.active.get(source);
    if (!latest || latest.provisional || latest.asOf==null) return [];
    const list=this.series(source), ranges=[];
    const groups=[...totals.values()].filter(v=>v.count);
    for(let i=1;i<list.length;i++){
      const from=list[i-1], to=list[i];
      if(from.scope!==latest.scope || from.scope!==to.scope || from.status!=='available' ||
         to.status!=='available' || !sameCycle(from,to) || to.asOf<=from.asOf ||
         from.percent>to.percent || from.asOf<=this.revisions.get(source)) continue;
      if(groups.some(g=>g.fromAt<=from.asOf && g.toAt>=to.asOf)) continue;
      const clipped=turns.some(t=>t.start<to.asOf && (t.end??Infinity)>from.asOf &&
        (t.start<from.asOf || (t.end??Infinity)>to.asOf));
      if(!clipped && from.percent===to.percent)continue;
      ranges.push({fromAt:from.asOf,toAt:to.asOf,percent:to.percent-from.percent,clipped});
    }
    return ranges.reverse();
  }

  // Build disjoint groups before paging. A cutoff inside a turn cannot close a
  // group: retain the whole turn until the next cutoff in a gap between turns.
  comparisons(tasks, estimates) {
    const totals = new Map();
    if (!this.enabled || !this.active.size) return totals;
    const sessions = new Map();
    for (const task of tasks) {
      if (!this.active.has(task.source)) continue;
      if (!sessions.has(task.source)) sessions.set(task.source,[]);
      sessions.get(task.source).push(task);
    }
    for (const [source,turns] of sessions) {
      const list = this.series(source);
      if (list.length < 2) continue;
      turns.sort((a,b) => a.start-b.start || a.key.localeCompare(b.key));
      let cursor = 0, opening = null, anchor = null, members = [];
      for (const {asOf} of list) {
        while (cursor < turns.length && turns[cursor].start < asOf) {
          const turn = turns[cursor++];
          members.push(turn);
          if (!anchor || (turn.end ?? Infinity) >= (anchor.end ?? Infinity)) anchor = turn;
        }
        if (anchor && (anchor.end ?? Infinity) > asOf) continue;
        if (opening !== null && anchor && members.every(t => !t.internal && closedForUsage(t))) {
          const diff = this.difference(source,members[0].start,anchor.end);
          if (diff.status === 'available' && diff.fromAt === opening && diff.toAt === asOf) {
            // Only the last completed turn owns the totals. The other rows carry a
            // reference so the view can clip a merged cell at either page boundary.
            // A late worker can extend an earlier turn past the next main
            // turn. The owning table row still follows main-turn order.
            const owner=members.at(-1);
            for (const member of members) {
              if (member !== owner) totals.set(member.key,{anchorId:owner.key});
            }
            totals.set(owner.key,{anchorId:owner.key,count:members.length,fromAt:opening,toAt:asOf,
              actual:diff.percent,estimate:intervalEstimate(members,estimates),
              ...(members.some(t=>t.status==='ended')?{unconfirmed:true}:{})});
          }
        }
        opening = asOf;
        anchor = null;
        members = [];
      }
    }
    return totals;
  }

  measure(task, tasks) {
    if (task.status === 'unknown') return blank('incomplete');
    const diff = this.difference(task.source,task.start,task.status === 'running' ? null : task.end);
    if (diff.status !== 'available') return diff;
    if (tasks.some(t => t.source === task.source && t.key !== task.key &&
        t.start < diff.toAt && (t.end ?? Infinity) > diff.fromAt)) return blank('ambiguous');
    return {status:'available', reason:'available', percent:diff.percent};
  }

  difference(source, startAt, endAt) {
    if (!this.enabled) return blank('disabled');
    const latest = this.active.get(source);
    if (!latest) return blank(this.status==='error'?'error':'unavailable');
    if (latest.status==='unavailable') return blank(latest.stale?'error':'unavailable');
    if (latest.status!=='available' || latest.provisional || latest.asOf==null) return blank('incomplete');
    if (endAt == null || latest.asOf < startAt) return blank('pending');
    const list = this.series(source);
    // Keep receipt order to detect revisions and out-of-order cutoffs.
    const start = list.findLastIndex(p => p.asOf <= startAt);
    if (start < 0) return blank('baseline');
    const first = list[start];
    if (first.scope !== latest.scope || first.status !== 'available') return blank('incomplete');
    if (!first.cycle || endAt >= first.cycle) return blank('cycle');
    if (latest.asOf < endAt) return blank('pending');
    const end = list.findIndex((p,i) => i > start && p.asOf >= endAt);
    if (end < 0) return blank('baseline');
    const last = list[end];
    if ((!this.complete.has(source) && (last.coveredFrom == null || last.coveredFrom > first.asOf)) ||
        this.truncatedAt>first.asOf) return blank('coverage');
    for (let i=start;i<=end;i++) {
      const p = list[i];
      if (p.scope !== first.scope || p.status !== 'available') return blank('incomplete');
      if (!sameCycle(p,first)) return blank('cycle');
    }
    if (first.asOf<=this.revisions.get(source)) return blank('correction');
    return {status:'available', percent:last.percent-first.percent, fromAt:first.asOf, toAt:last.asOf};
  }
}
