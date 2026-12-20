import {boundaryAge} from './quota-turns.mjs';

const noUsage = task => task.status === 'terminated' && task.interrupted &&
 !task.historyClipped && !task.native && !task.tokenHistory?.size;

// Coverage only. Never feed an assumed zero into allocation, calibration or
// charge attribution. A missing sample is eligible only on explicit interruption.
export function reportedEstimate(task, share) {
 if (task.status!=='terminated' || task.end==null || task.boundaryOnly || task.unlinked || task.historyClipped || task.native ||
     share?.percent!=null || share?.pending || share?.partial || share?.workers) return share;
 if (!task.tokenHistory?.size) {
  if (!noUsage(task) || task.tokenSample) return share;
 } else {
  // A zero after a counter reset cannot erase earlier activity or an unknown baseline.
  for (const {counts} of task.tokenHistory.values()) {
   if (counts?.input!==0 || counts.output!==0 || counts.cached!==0) return share;
  }
 }
 return {percent:0,pending:false,partial:false,stoppedZero:true};
}

// Shares are local estimates in weekly percentage points. An unchanged reading
// leaves the current allocation interval open, even after a turn completes.
function settlementWindows(points) {
 const windows = [], epochs = [], unsettled = [];
 let previousAt, sparse = false;
 let anchor, resetAt, cycleStart = 0, baselineAt;
 for (const point of points) {
  if (point.at - previousAt > boundaryAge) sparse = true;
  previousAt = point.at;
  if (point.edge === 'correction' && anchor) {
   // Withdraw disputed increases, including just the top of a multi-point jump.
   for (let i = windows.length - 1; i >= cycleStart; i--) {
    const w = windows[i];
    if (w.base >= point.used) windows.pop();
    else { w.amount = Math.min(w.amount, point.used - w.base); break; }
   }
  }
  if (!anchor || point.edge !== 'same' || !point.available) {
   // The last trustworthy reset can drift even when the amount is flat.
   // A gap cannot settle the unmeasured tail or carry its weights forward.
   if (anchor && (point.edge === 'renewed' || point.edge === 'break')) {
    unsettled.push({start:anchor.at,end:resetAt ?? point.at});
   }
   if (point.available && unsettled.length) {
    const tail=unsettled.at(-1);
    tail.end=Math.min(tail.end,point.at);
   }
   anchor = point.available ? point : null;
   resetAt = anchor?.resetAt;
   baselineAt = point.at;
   epochs.push(point);
   sparse = false;
   if (point.edge !== 'correction') cycleStart = windows.length;
   continue;
  }
  resetAt=point.resetAt ?? resetAt;
  if (point.used <= anchor.used) continue;
  // Only an observed single threshold-to-threshold step can train a scale.
  // A jump later shortened by a correction must not become eligible.
  const unit = anchor.at > baselineAt && Number.isInteger(point.used) && point.used-anchor.used === 1;
  windows.push({baselineAt, start:anchor.at, end:point.at, base:anchor.used, unit, sparse,
   amount:point.used-anchor.used, weights:new Map(), total:0});
  anchor = point;
  sparse = false;
 }
 return {windows, open:anchor, epochs, unsettled};
}

function firstEndingAtOrAfter(windows, at) {
 let low = 0, high = windows.length;
 while (low < high) {
  const mid = (low + high) >>> 1;
  if (windows[mid].end < at) low = mid + 1;
  else high = mid;
 }
 return low;
}

function accountSteps(points, tasks) {
 const {windows,open,epochs,unsettled} = settlementWindows(points);
 const rows = new Map(), weights = new Map();
 for (const task of tasks) {
  if (task.internal) continue; // Guardian auto-review is not charged to the plan.
  const history = task.tokenHistory;
  // An explicit interruption before any usage was logged contributes no weight.
  if (noUsage(task)) continue;
  if (!history?.size || !task.tokenSample?.counts) {
   // A known turn without counts leaves the interval denominator unknown.
   for (let i=firstEndingAtOrAfter(windows,task.start); i<windows.length; i++) {
    const w=windows[i];
    if (w.start >= (task.end ?? Infinity)) break;
    if (w.end > task.start) w.incomplete=true;
   }
   continue;
  }
  const row = {percent:null, pending:false, partial:!!task.historyClipped};
  rows.set(task.key,row);
  let total = 0, previous = {input:0,cached:0,output:0}, previousAt = task.start;
  // Cumulative counters from different origins must never be subtracted.
  const samples = [...history.values()].filter(s=>s.origin===task.tokenSample.origin).sort((a,b)=>a.at-b.at);
  const scale = task.model === 'gpt-6.2-astra' ? 4 : 1;
  for (const {counts,at} of samples) {
   const w = windows[firstEndingAtOrAfter(windows,at)];
   if (counts && previous) {
    const input = counts.input-previous.input, cached = counts.cached-previous.cached, output = counts.output-previous.output;
    if (input >= cached && cached >= 0 && output >= 0) {
     const weight = scale * (input-cached + cached*0.05 + output*5);
     total += weight;
     if (w && at > w.start && !Number.isFinite(total)) w.uncertain = true;
     if (weight && w && at > w.start && previousAt >= w.baselineAt) {
      w.weights.set(task.key,(w.weights.get(task.key) ?? 0)+weight);
      w.total += weight;
     } else if (weight && w && at > w.start) w.incomplete = true;
     else if (weight && (open && at > open.at || unsettled.some(r=>at>r.start && at<r.end))) row.pending = true;
    } else {
     total = NaN;
     if (w && at > w.start) w.incomplete = true;
    }
   } else {
    total = NaN;
    if (w && at > w.start) w.incomplete = true;
   }
   previous = counts;
   previousAt = at;
  }
  if (total>0 && Number.isFinite(total) && task.model && task.status!=='unknown' && !task.historyClipped) weights.set(task.key,total);
 }
 for (const w of windows) {
  for (const [key,weight] of w.weights) {
   const row = rows.get(key);
   if (w.incomplete) { row.partial=true; continue; }
   row.percent = (row.percent ?? 0) + w.amount * weight / w.total;
  }
 }
 return {rows,windows,epochs,weights};
}

export function weeklyEstimates(points, tasks) {
 return accountSteps(points,tasks).rows;
}

function quartile(sorted,q) {
 const p=q*(sorted.length-1), i=Math.floor(p);
 return sorted[i]+(p-i)*((sorted[i+1]??sorted[i])-sorted[i]);
}

function profile(models,samples) {
 const values=samples.map(s=>s.total).sort((a,b)=>a-b);
 const median=quartile(values,0.5);
 const deviations=values.map(v=>Math.abs(v-median)).sort((a,b)=>a-b);
 return {models,count:values.length,median,q1:quartile(values,0.25),q3:quartile(values,0.75),
  mad:quartile(deviations,0.5),sparse:samples.filter(s=>s.sparse).length};
}

// One shared token signal, two denominators. Historical K is a soft check on
// the allocation and must never be counted as another independent reading.
function calibrate({windows,epochs,weights},tasks,links,roots,parents) {
 const profiles=new Map(), byTurn=new Map(), groups=new Map();
 for (const w of windows) {
  if (!w.unit || w.amount!==1 || w.incomplete || w.uncertain || !(w.total>0) || !Number.isFinite(w.total)) continue;
  const models=new Set();
  for (const key of w.weights.keys()) {
   const task=tasks.get(key);
   if (!task.model || task.status==='unknown') { models.clear(); break; }
   models.add(task.model);
  }
  if (!models.size) continue;
  const names=[...models].sort(), id=names.join('+');
  if (!groups.has(id)) groups.set(id,{names,samples:[],cache:new Map()});
  groups.get(id).samples.push(w);
 }
 for (const [id,g] of groups) profiles.set(id,profile(g.names,g.samples));

 for (const [key,turn] of roots) {
  if (parents.has(turn.source) || !weights.has(key) || turn.end==null || turn.status==='unknown') continue;
  const models=new Set([turn.model]);
  let total=weights.get(key);
  for (const child of links.get(key)??[]) {
   if (noUsage(child)) continue;
   if (!weights.has(child.key)) { total=0; break; }
   models.add(child.model);
   total+=weights.get(child.key);
  }
  const g=groups.get([...models].sort().join('+'));
  if (!total || !g) continue;

  // Never train on a step ending during this turn, even when a worker
  // extends the bounds. Turns with identical prior observations share K.
  const end=firstEndingAtOrAfter(g.samples,turn.start);
  const epoch=epochs.findLastIndex(p=>p.at<=turn.start);
  if (epoch<0 || end<5) continue;
  const cacheKey=epoch+':'+end;
  if (!g.cache.has(cacheKey)) {
   const prior=g.samples.slice(0,end);
   const current=epochs[epoch], previous=current.edge==='renewed' ? epochs[epoch-1]?.at : undefined;
   g.cache.set(cacheKey,baseline(g.names,prior,current.at,previous));
  }
  const k=g.cache.get(cacheKey);
  if (!k) continue;
  // The IQR is descriptive and does not bound official usage.
  byTurn.set(key,{percent:total/k.median,lower:total/k.q3,upper:total/k.q1,
   samples:k.count,models:k.models,weak:k.weak});
 }
 return {profiles,byTurn};
}

function baseline(models,prior,current,previous) {
 const local=prior.filter(w=>w.baselineAt===current);
 // Five samples put the quartiles inside the extremes. Reuse only the
 // preceding cycle after a known reset (never across corrections or gaps).
 const fallback=local.length<5;
 if (fallback && (previous==null || local.length<2)) return null;
 const train=fallback?prior.filter(w=>w.baselineAt===previous):local;
 if (train.length<5) return null;
 const k=profile(models,train);
 if (k.q3-k.q1>k.median/2) return null;
 if (fallback && local.filter(w=>Math.abs(w.total/k.median-1)<=0.2).length<=local.length/2) return null;
 k.weak=fallback || models.length>1 || k.sparse*2>=train.length || k.mad>0.2*k.median;
 return k;
}

const recordedEnd=t=>t.status==='completed'||t.status==='terminated';
export const closedForUsage=t=>recordedEnd(t)||t.status==='ended';

// A missing terminal event leaves the next start as an upper bound. Only a
// recorded end of that successor confirms the handoff. Keep the journal,
// observed balances and Token estimates on the original task and status.
function inferTurnEnds(visible,parents,links,roots) {
 const sources=new Set();
 for(const t of visible)if(t.status==='unknown' && !parents.has(t.source))sources.add(t.source);
 if(!sources.size)return;
 const ordered=visible.filter(t=>sources.has(t.source)).sort((a,b)=>a.start-b.start);
 const nextBySource=new Map();
 for(let i=ordered.length-1;i>=0;i--){
  const t=ordered[i], next=nextBySource.get(t.source);
  nextBySource.set(t.source,t);
  if(t.status!=='unknown' || !next || !recordedEnd(next) || !Number.isFinite(next.end) ||
     next.end<next.start || t.start>=next.start || t.end!==next.start ||
     t.tokenSample?.at>t.end || links.get(t.key)?.some(child=>!recordedEnd(child)||child.end==null))continue;
  roots.set(t.key,{...roots.get(t.key),status:'ended'});
 }
}

// The task log of a fork can replay completed parent turns with new timestamps.
// Require provenance, never infer a copy from a short duration or missing tokens.
export function turnIntervals(tasks, parents) {
 const visible = [], links = new Map(), roots = new Map(), orphans = [];
 for (const task of tasks.values()) {
  if (task.internal) continue;
  const lineage = parents.get(task.source);
  if (lineage) {
   let parent = lineage.parent, owner = null, copy = false;
   const seen = new Set([task.source]);
   while (parent && !seen.has(parent)) {
    seen.add(parent);
    if (tasks.has(parent+':'+task.turn)) copy = true;
    if (task.rootTurn) owner = tasks.get(parent+':'+task.rootTurn) ?? owner;
    if (!parents.has(parent)) break;
    parent = parents.get(parent).parent;
   }
   if (lineage.forked && (copy || task.replayed) && !task.native && task.tokenSample?.origin !== 'native') continue;
   if (owner && !owner.internal && !parents.has(owner.source)) {
    if (!links.has(owner.key)) links.set(owner.key,[]);
    links.get(owner.key).push(task);
   } else if (parent && !parents.has(parent)) {
    // Never assign a worker to a nearby turn merely because the clocks overlap.
    orphans.push({...task,source:parent,status:'unknown',unlinked:true});
   }
  }
  visible.push(task);
 }
 for (const task of visible) {
  const children = links.get(task.key);
  if (!children) { roots.set(task.key,task); continue; }
  const bounds = {...task};
  for (const child of children) {
   bounds.start = Math.min(bounds.start,child.start);
   bounds.end = bounds.end == null || child.end == null ? null : Math.max(bounds.end,child.end);
   if (child.status === 'unknown') bounds.status = 'unknown';
  }
  roots.set(task.key,bounds);
 }
 inferTurnEnds(visible,parents,links,roots);
 return {visible,links,roots,intervals:[...roots.values(),...orphans]};
}

export function weeklyAccounting(points, tasks, parents) {
 const {visible,links,roots,intervals}=turnIntervals(tasks,parents);
 const steps = accountSteps(points,visible), shares=steps.rows;
 // Read raw shares first. Nested workers already identify their root turn.
 for (const task of visible) {
  const children = links.get(task.key);
  if (!children) continue;
  const own = shares.get(task.key);
  const share = {...own,percent:own?.percent ?? null,pending:!!own?.pending,
   partial:!!own?.partial || !own, workers:children.length};
  for (const child of children) {
   const part = shares.get(child.key);
   if (part?.percent != null) share.percent = (share.percent ?? 0) + part.percent;
   if (part?.pending) share.pending = true;
   if (part?.partial || (!part && !noUsage(child)) ||
       (part && part.percent == null && !part.pending)) share.partial = true;
  }
  if (own && own.percent == null && !own.pending) share.partial = true;
  shares.set(task.key,share);
 }
 const calibration=calibrate(steps,tasks,links,roots,parents);
 return {visible,shares,roots,intervals,calibration};
}
