// A posted amount is visible from its first posting until the task (or the
// posting itself) expires. Differences turn that run of ones into a flow
// from the posting index to the first index where it has expired. A transfer
// through an intermediate index represents an exit and a new posting there.
const maxWindows=128, maxTurns=12000;

function postedTotal(earliest,balance,epsilon,limit,sign,allowed) {
  const n=balance.length, remaining=balance.slice();
  const capacity=new Float64Array(n*n), cost=new Int8Array(n*n);
  for(let end=1;end<n;end++) {
    for(let start=earliest[end];start<end;start++) {
      if(allowed && !allowed[start*n+end])continue;
      capacity[start*n+end]=Infinity;
      // For a minimum, charge only arcs that cannot be assigned elsewhere.
      // For a maximum, reward every arc that can be assigned to the target.
      const c=sign===1 ? +(start<limit[end]) : sign===-1 ? -(start>=limit[end]) : 0;
      cost[start*n+end]=c;
      cost[end*n+start]=-c;
    }
  }

  // Successive shortest paths. Initial potentials keep reduced costs
  // nonnegative even for the maximization objective. Reverse arcs allow
  // reassigning an earlier posting when a later constraint requires it.
  const potential=Int32Array.from(balance,(_,i)=>sign===-1?-i:0);
  const dist=new Float64Array(n), seen=new Uint8Array(n), prev=new Int32Array(n);
  let budget=8*n;
  for(let source=0;source<n;source++) {
    while(remaining[source]>epsilon) {
      if(--budget<0)return null;
      dist.fill(Infinity);seen.fill(0);dist[source]=0;
      let sink;
      while(true) {
        let u=-1, best=Infinity;
        for(let i=0;i<n;i++)if(!seen[i] && dist[i]<best){u=i;best=dist[i];}
        if(u<0)return null;
        if(remaining[u]<-epsilon){sink=u;break;}
        seen[u]=1;
        for(let v=0;v<n;v++) {
          if(seen[v] || capacity[u*n+v]<=epsilon)continue;
          const d=best+cost[u*n+v]+potential[u]-potential[v];
          if(d<dist[v]){dist[v]=d;prev[v]=u;}
        }
      }
      for(let i=0;i<n;i++)potential[i]+=Math.min(dist[i],dist[sink]);
      let amount=Math.min(remaining[source],-remaining[sink]);
      for(let v=sink;v!==source;v=prev[v])amount=Math.min(amount,capacity[prev[v]*n+v]);
      for(let v=sink;v!==source;v=prev[v]) {
        capacity[prev[v]*n+v]-=amount;
        capacity[v*n+prev[v]]+=amount;
      }
      remaining[source]-=amount;
      remaining[sink]+=amount;
    }
  }
  let total=0;
  for(let end=1;end<n;end++)for(let start=earliest[end];start<end;start++) {
    if(cost[start*n+end])total+=capacity[end*n+start];
  }
  return Number.isFinite(total)?total:null;
}

// Windows and task times are half-open. A task spanning a boundary may
// contribute in several distinct pieces. No split by elapsed time is assumed.
// Only already posted usage is bounded. The caller checks account, scope,
// coverage and revision history before supplying these observations.
export function buildUsageBounds(windows,turns,options) {
  const posting=options?.expiry==='posting';
  if(!posting && options?.expiry!==undefined && options.expiry!=='task')return null;
  if(!Array.isArray(windows) || !windows.length || windows.length>maxWindows ||
     !Array.isArray(turns) || turns.length>maxTurns)return null;
  const n=windows.length, balance=new Float64Array(n+1), edges=new Set();
  let peak=0;
  for(let i=0;i<n;i++) {
    const w=windows[i], p=windows[i-1];
    if(!w || !Number.isFinite(w.fromAt) || !Number.isFinite(w.toAt) || w.fromAt>=w.toAt ||
       !Number.isFinite(w.percent) || w.percent<0 ||
       p && (p.fromAt>w.fromAt || p.toAt>w.toAt))return null;
    edges.add(w.fromAt);edges.add(w.toAt);
    balance[i]=w.percent-(p?.percent??0);
    peak=Math.max(peak,w.percent);
  }
  balance[n]=-windows[n-1].percent;
  const epsilon=Number.EPSILON*32*peak;
  const dates=[...edges].sort((a,b)=>a-b), cells=[];
  // The sorted window endpoints split time into at most 2n-1 cells. Each
  // cell is covered by consecutive observations [first,end).
  let first=0,end=0;
  for(let i=1;i<dates.length;i++) {
    const lo=dates[i-1],hi=dates[i];
    while(first<n && windows[first].toAt<=lo)first++;
    while(end<n && windows[end].fromAt<hi)end++;
    if(first<end)cells.push({lo,hi,first,end});
  }
  const spans=new Map(), all=new Int32Array(cells.length+1);
  for(const t of turns) {
    if(t?.internal)continue;
    if(!t || !Number.isFinite(t.start))return null;
    if(t.start>=windows[n-1].toAt)continue;
    if(!Number.isFinite(t.end) || t.end<t.start)return null;
    // With posting-time expiry, even work completed before the oldest
    // window may have charges first posted during the observed period.
    if(!posting && (t.start===t.end || t.end<=windows[0].fromAt))continue;
    let a=0;
    while(a<cells.length && cells[a].hi<=t.start)a++;
    let b=posting?cells.length:a;
    while(b<cells.length && cells[b].lo<t.end)b++;
    if(a===b)continue;
    if(t.key==null || spans.has(t.key) || t.unlinked || t.status==='unknown')return null;
    spans.set(t.key,[a,b]);
    all[a]++;all[b]--;
  }
  if(!spans.size)return null;
  // Task-time expiry allows any later first posting up to expiry. Under
  // posting-time expiry the first observation and expiry must instead come
  // from the SAME time cell. In particular, equal right edges cannot
  // introduce a new charge. For a given expiry, any eligible task can also
  // post in all later cells, so earliest still suffices for arc ownership.
  const earliest=new Int32Array(n+1).fill(n);
  const allowed=posting?new Uint8Array((n+1)**2):null;
  for(let i=0;i<cells.length;i++) {
    if(i)all[i]+=all[i-1];
    const c=cells[i];
    if(all[i]===0)continue;
    earliest[c.end]=Math.min(earliest[c.end],c.first);
    if(allowed)allowed[c.first*(n+1)+c.end]=1;
  }
  if(postedTotal(earliest,balance,epsilon,null,0,allowed)===null)return null;

  // Different targets often share a lower bound. If every arc can be
  // assigned to some other task, zero is already feasible for this target.
  const minima=new Map(), maxima=new Map();
  function bound(limit,sign) {
    if(sign===1 && limit.every((v,i)=>v===earliest[i]))return 0;
    const cache=sign===1?minima:maxima, signature=limit.join(',');
    if(!cache.has(signature)) {
      if(cache.size>=256)cache.clear();
      cache.set(signature,postedTotal(earliest,balance,epsilon,limit,sign,allowed));
    }
    return cache.get(signature);
  }
  function range(keys) {
    if(!(keys instanceof Set) || !keys.size || keys.size>maxTurns)return null;
    const counts=new Int32Array(cells.length+1);
    let hit=false;
    for(const key of keys) {
      const span=spans.get(key);
      if(!span)continue;
      hit=true;counts[span[0]]++;counts[span[1]]--;
    }
    if(!hit)return null;
    const target=new Int32Array(n+1).fill(n), other=new Int32Array(n+1).fill(n);
    for(let i=0;i<cells.length;i++) {
      if(i)counts[i]+=counts[i-1];
      const c=cells[i];
      if(counts[i]>0)target[c.end]=Math.min(target[c.end],c.first);
      if(counts[i]<all[i])other[c.end]=Math.min(other[c.end],c.first);
    }
    const min=bound(other,1), max=bound(target,-1);
    if(min===null || max===null || min>max+epsilon*n)return null;
    return {min,max:Math.max(min,max)};
  }
  return {range};
}
