// Shares are local estimates in weekly percentage points. An unchanged reading
// leaves the current allocation interval open, even after a turn completes.
function settlementWindows(points) {
 const windows = [];
 let anchor, cycleStart = 0, baselineAt;
 for (const point of points) {
  if (point.edge === 'correction' && anchor) {
   // Withdraw disputed increases, including just the top of a multi-point jump.
   for (let i = windows.length - 1; i >= cycleStart; i--) {
    const w = windows[i];
    if (w.base >= point.used) windows.pop();
    else { w.amount = Math.min(w.amount, point.used - w.base); break; }
   }
  }
  if (!anchor || point.edge !== 'same' || !point.available) {
   anchor = point.available ? point : null;
   baselineAt = point.at;
   if (point.edge !== 'correction') cycleStart = windows.length;
   continue;
  }
  if (point.used <= anchor.used) continue;
  windows.push({baselineAt, start:anchor.at, end:point.at, base:anchor.used,
   amount:point.used-anchor.used, weights:new Map(), total:0});
  anchor = point;
 }
 return {windows, open:anchor};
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

export function weeklyEstimates(points, tasks) {
 const {windows,open} = settlementWindows(points);
 const rows = new Map();
 for (const task of tasks) {
  const history = task.tokenHistory;
  // An explicit interruption before any usage was logged contributes no weight.
  if (task.status === 'terminated' && task.interrupted && !history?.size) continue;
  if (!history?.size || !task.tokenSample?.counts) {
   // A known turn without counts leaves the interval denominator unknown.
   for (let i=firstEndingAtOrAfter(windows,task.start); i<windows.length; i++) {
    const w=windows[i];
    if (w.start >= (task.end ?? Infinity)) break;
    if (w.end > task.start) w.incomplete=true;
   }
   continue;
  }
  const row = {percent:null, pending:false, partial:false};
  rows.set(task.key,row);
  let previous = {input:0,cached:0,output:0}, previousAt = task.start;
  // Cumulative counters from different origins must never be subtracted.
  const samples = [...history.values()].filter(s=>s.origin===task.tokenSample.origin).sort((a,b)=>a.at-b.at);
  const scale = task.model === 'gpt-6.2-astra' ? 4 : 1;
  for (const {counts,at} of samples) {
   const w = windows[firstEndingAtOrAfter(windows,at)];
   if (counts && previous) {
    const input = counts.input-previous.input, cached = counts.cached-previous.cached, output = counts.output-previous.output;
    if (input >= cached && cached >= 0 && output >= 0) {
     const weight = scale * (input-cached + cached*0.05 + output*5);
     if (weight && w && at > w.start && previousAt >= w.baselineAt) {
      w.weights.set(task.key,(w.weights.get(task.key) ?? 0)+weight);
      w.total += weight;
     } else if (weight && w && at > w.start) w.incomplete = true;
     else if (weight && open && at > open.at) row.pending = true;
    } else if (w && at > w.start) w.incomplete = true;
   } else if (w && at > w.start) w.incomplete = true;
   previous = counts;
   previousAt = at;
  }
 }
 for (const w of windows) {
  for (const [key,weight] of w.weights) {
   const row = rows.get(key);
   if (w.incomplete) { row.partial=true; continue; }
   row.percent = (row.percent ?? 0) + w.amount * weight / w.total;
  }
 }
 return rows;
}
