import {createHash} from 'node:crypto';
import {quotaRetention,boundaryRetention} from './quota-journal.mjs';
import {estimateTotals} from './quota-actual.mjs';

// A contiguous, unassigned tail below an attributed block can span the
// eight-day cutoff. It is a display group only, never an attribution group.
// Store final per-row values, not prompts, raw samples or official readings.
const limit=10000;
const valid=n=>Number.isFinite(n)&&n>=0;

// Only a contiguous block can share a cell. For a page cut through it,
// carry the full estimate but clip the row span to the loaded fragment.
export function quietPageGroup(shown,shares,conditional,offset,length){
 if(!length || !(conditional?.ids.length>1) || conditional.values?.length)return;
 const ids=new Set(conditional.ids),count=ids.size;
 if(count!==conditional.ids.length)return;
 const start=shown.findIndex(t=>ids.has(t.key));
 if(start<0 || start+count>shown.length)return;
 const first=Math.max(start-offset,0),span=Math.min(start+count-offset,length)-first;
 if(span<=0 || span===count)return;
 const members=shown.slice(start,start+count);
 if(!members.every(t=>ids.delete(t.key)))return;
 const {estimate:percent,known,incomplete}=estimateTotals(members,shares);
 const estimate=known && (known<count || incomplete)?
  {subtotal:percent,known,incomplete}:{percent,pending:!known && members.some(t=>shares.get(t.key)?.pending)};
 return {first,span,estimate};
}

const name=s=>typeof s==='string'&&/^[\w.:-]{1,200}$/.test(s);
const code=s=>typeof s==='string'&&/^[a-z-]{1,32}$/.test(s);
function delta(d){
 if(!d || !(d.percent===null || valid(d.percent)))return null;
 return {percent:d.percent,reason:code(d.reason)?d.reason:null,
  fromAt:valid(d.fromAt)?d.fromAt:null,toAt:valid(d.toAt)?d.toAt:null,
  notes:Array.isArray(d.notes)?d.notes.filter(code).slice(0,10):[]};
}

function details(row){
 const {turnId,startAt,endAt,status,tokens,weeklyEstimate:e}=row;
 if(!name(turnId)||!valid(startAt)||!valid(endAt)||startAt>endAt||
    !['completed','terminated'].includes(status)&&!(status==='unknown'&&row.endInferred===true))return null;
 if(tokens && (![tokens.input,tokens.output,tokens.cached].every(n=>Number.isSafeInteger(n)&&n>=0)||
    tokens.cached>tokens.input))return null;
 if(e && e.percent!==null && !valid(e.percent))return null;
 const weekly=delta(row.weekly),fiveHour=delta(row.fiveHour);
 if(!weekly||!fiveHour)return null;
 return {turnId,startAt,endAt,status,...(status==='unknown'?{endInferred:true}:{}),overlap:!!row.overlap,weekly,fiveHour,
  tokens:tokens?{input:tokens.input,output:tokens.output,cached:tokens.cached}:null,
  weeklyEstimate:e?{percent:e.percent,pending:!!e.pending,partial:!!e.partial,
    ...(e.stoppedZero?{stoppedZero:true}:{}),...(Number.isSafeInteger(e.workers)?{workers:e.workers}:{})}:null};
}

function group(source,scope,rows,single=false){
 if(!name(source)||typeof scope!=='string'||!/^[a-f0-9]{64}$/.test(scope)||
    !Array.isArray(rows)||rows.length<(single?1:2)||rows.length>limit)return;
 const members=[],seen=new Set();
 let first=Infinity,last=0;
 for(const row of rows){
  const r=row&&details(row);
  if(!r||seen.has(r.turnId))return;
  seen.add(r.turnId);
  first=Math.min(first,r.startAt);last=Math.max(last,r.endAt);
  members.push(r);
 }
 if(last-first>quotaRetention)return;
 return {source,scope,rows:members,freeze:first+quotaRetention,until:Math.min(last+quotaRetention,first+boundaryRetention)};
}

// A settled group stores a display subtotal, never a new observation. Bind it
// to the verified receipt and exact members so it can be checked after restart.
function stamp(p,g){
 const {fromAt,toAt,actual}=g.proof;
 return createHash('sha256').update(JSON.stringify([p.source,p.scope,p.createdAt,p.grouped,
  p.cycle,p.asOf,p.status,p.percent,fromAt,toAt,actual,
  g.rows.map(r=>[r.turnId,r.startAt,r.endAt,r.status]),
  ...(g.proof.history?[g.proof.history,g.proof.first]:[])])).digest('hex');
}
// Include the effective interval after linked worker activity. A recovered
// child or changed end must invalidate an earlier display proof.
function shape(g,family){
 const {fromAt,toAt}=g.proof;
 const items=family.filter(t=>t.start<toAt&&(t.end??Infinity)>fromAt);
 if(items.length!==g.rows.length||items.some(t=>t.unlinked||t.start<fromAt||t.end==null||
    t.end>toAt||!['completed','terminated','ended'].includes(t.status)))return;
 const keys=new Set(items.map(t=>t.key));
 if(g.rows.some(r=>!keys.has(g.source+':'+r.turnId)))return;
 return createHash('sha256').update(JSON.stringify(items.map(t=>[t.key,t.start,t.end,t.status]).sort())).digest('hex');
}
function restoreProof(g,proof){
 const {asOf,fromAt,toAt,actual,stamp:hash}=proof??{};
 if(![asOf,fromAt,toAt,actual].every(valid)||fromAt>=toAt||!actual||
    !/^[a-f0-9]{64}$/.test(hash)||g.rows.some((r,i)=>r.startAt<fromAt||r.endAt>toAt||
      i>0&&r.startAt>g.rows[i-1].startAt))return false;
 g.proof={asOf,fromAt,toAt,actual,stamp:hash};
 if(proof.history){
  if(!/^[a-f0-9]{64}$/.test(proof.history)||!valid(proof.first)||proof.first>asOf)return false;
  Object.assign(g.proof,{history:proof.history,first:proof.first});
 }
 return true;
}
const ownerKey=g=>g.source+':'+g.rows[0].turnId;
const matches=(t,r)=>t&&!t.internal&&t.start===r.startAt&&t.end===r.endAt&&t.status===r.status;

export class DisplayGroups {
 constructor(journal,now){
  this.journal=journal;
  this.saved=new Map();
  this.settled=new Map();
  this.checked=new Set();
  this.nextExpiry=Infinity;
  const raw=journal?.readDisplay?.()??[];
  let count=0;
  for(const entry of raw){
   const g=entry&&group(entry.source,entry.scope,entry.rows,!!entry.proof?.history);
   if(!g||g.until<now||g.rows.some(r=>r.endAt>now)||count+g.rows.length>limit)continue;
   if('proof' in entry){
    if(!restoreProof(g,entry.proof))continue;
    this.settled.set(ownerKey(g),g);
   }else this.saved.set(g.source,g);
   count+=g.rows.length;
   this.nextExpiry=Math.min(this.nextExpiry,g.until);
  }
  if(raw.length!==this.saved.size+this.settled.size)this.save();
 }
 save(){
  this.journal?.writeDisplay?.([...this.saved.values(),...this.settled.values()]);
 }
 expire(now){
  if(now<=this.nextExpiry)return;
  this.nextExpiry=Infinity;
  for(const map of [this.saved,this.settled])for(const [id,g] of map){
   if(g.until<now)map.delete(id);
   else this.nextExpiry=Math.min(this.nextExpiry,g.until);
  }
  this.save();
 }
 remember(g,save=true){
  if(!g)return false;
  const map=g.proof?this.settled:this.saved,key=g.proof?ownerKey(g):g.source;
  let count=g.rows.length;
  for(const groups of [this.saved,this.settled])for(const [id,other] of groups)
   if(groups!==map||id!==key)count+=other.rows.length;
  if(count>limit)return false;
  map.set(key,g);
  this.nextExpiry=Math.min(this.nextExpiry,g.until);
  if(save)this.save();
  return true;
 }

 // Only include an older snapshot while the same account, receipt, task
 // boundaries and worker coverage can still be verified independently.
 verified({source,active,from,through,usage,summary,family,tasks,now}){
  const retained=[],missing=new Set();
  if(!active||active.provisional||active.stale||!this.settled.size)return {retained,missing};
  for(const g of this.settled.values()){
   if(g.proof.history||g.source!==source||g.scope!==active.scope||now>g.until)continue;
   if(now<=g.freeze&&g.rows.every(r=>tasks.has(source+':'+r.turnId)))continue;
   const {fromAt,toAt,asOf}=g.proof;
   if(fromAt<from||toAt>through)continue;
   const latest=usage.active.get(source);
   if(!latest||latest.provisional||summary.revised||latest.asOf<asOf||
      latest.grouped!==active.grouped||latest.createdAt!==active.createdAt)continue;
   const point=usage.readings(source).findLast(p=>p.asOf===asOf);
   if(!point||point.status!==latest.status||point.cycle!==latest.cycle||stamp(point,g)!==g.proof.stamp)continue;
   const keys=new Set(g.rows.map(r=>source+':'+r.turnId));
   if(g.rows.some(r=>!matches(tasks.get(source+':'+r.turnId),r))){
    // A new calculation must not charge the same observation to a
    // smaller set just because a member went missing from the log.
    if(latest.asOf===asOf&&[...keys].some(k=>!tasks.has(k)))for(const k of keys)missing.add(k);
    continue;
   }
   if(now<=g.freeze||!g.rows.some(r=>{
    const task=tasks.get(source+':'+r.turnId);
    return task.boundaryOnly || task.historyClipped && active.status==='partial' && latest.status==='available';
   }))continue;
   const members=family.filter(t=>t.start<toAt&&(t.end??Infinity)>fromAt);
   if(members.length!==keys.size||members.some(t=>!keys.has(t.key)||t.unlinked||
      t.start<fromAt||t.end==null||t.end>toAt||!['completed','terminated','ended'].includes(t.status)))continue;
   if(latest.percent!==point.percent||!usage.complete.has(source)&&
      (latest.coveredFrom==null||latest.coveredFrom>fromAt)||usage.truncatedAt>fromAt)continue;
   retained.push(g);
  }
  return {retained,missing};
 }

 // Capture only accepted, contiguous totals before pagination. A later
 // task cannot extend a frozen group or turn a reference into a charge.
 capture({now,source,active,periods,ordered,comparisons,reference,describe,estimates,restored,witnesses,family}){
  if(!active||active.provisional||active.stale)return;
  const ref=periods.at(-1).summary.reference;
  let dirty=false;
  for(let i=0;i<ordered.length;i++){
   const t=ordered[i],key=t.key,cmp=comparisons.get(key);
   const owner=cmp??(ref?.assigned&&ref.anchorId===key?ref:null);
   // Never use the current reading as proof for a replayed total. Bind the
   // result to the original verified cutoff while it can still be replayed.
   const witness=witnesses?.get(key);
   if(witness && owner?.count && owner.actual>0 && this.journal?.writeDisplay){
    const {point,first}=witness;
    const saved=this.settled.get(key);
    if(saved?.scope===active.scope&&now>saved.freeze)continue;
    const members=ordered.slice(i,i+owner.count);
    if(members.length!==owner.count||members.some(m=>m.start<now-quotaRetention||
       comparisons.get(m.key)?.anchorId!==key))continue;
    const {fromAt,toAt,actual}=owner;
    const g=group(source,active.scope,members.map(describe),true);
    if(!g||toAt>point.asOf||point.scope!==active.scope)continue;
    g.proof={asOf:point.asOf,fromAt,toAt,actual,first:saved?.proof.history?
     Math.min(first,saved.proof.first):first};
    g.proof.history=shape(g,family);
    if(!g.proof.history)continue;
    g.proof.stamp=stamp(point,g);
    if(saved?.proof.stamp!==g.proof.stamp&&this.remember(g,false))dirty=true;
    continue;
   }
   if(restored?.has(key)||!(owner?.count>1)||!(owner.actual>0)||owner.unconfirmed||owner.direction==='crossCycle')continue;
   const saved=this.settled.get(key);
   if(saved&&saved.scope===active.scope&&now>saved.freeze)continue;
   const members=ordered.slice(i,i+owner.count);
   if(members.length!==owner.count||members.some(m=>m.start<now-quotaRetention||
     !(cmp?comparisons.get(m.key)?.anchorId===key:reference?.members.has(m.key))))continue;
   const part=periods.find(p=>p.within(t));
   const point=part?.usage.active.get(source);
   if(!point||point.scope!==active.scope||point.provisional||point.stale||
      !valid(point.percent)||!point.cycle||part.summary.revised)continue;
   const {fromAt,toAt,actual}=owner;
   if(saved&&saved.scope===active.scope&&saved.proof.asOf===point.asOf&&
      saved.proof.fromAt===fromAt&&saved.proof.toAt===toAt&&saved.proof.actual===actual&&
      saved.rows.length===members.length&&members.every((m,j)=>{
       const r=saved.rows[j],s=estimates.get(m.key);
       return m.turn===r.turnId&&matches(m,r)&&
        (!m.tokenSample?.counts||['input','cached','output'].every(k=>r.tokens?.[k]===m.tokenSample.counts[k]))&&
        (!s||s.percent===r.weeklyEstimate?.percent&&!!s.pending===r.weeklyEstimate?.pending&&!!s.partial===r.weeklyEstimate?.partial);
      }))continue;
   const g=group(source,active.scope,members.map(describe));
   if(!g||g.rows.some(r=>r.startAt<fromAt||r.endAt>toAt))continue;
   g.proof={asOf:point.asOf,fromAt,toAt,actual};
   g.proof.stamp=stamp(point,g);
   if(this.remember(g,false))dirty=true;
  }
  if(dirty)this.save();
 }

 // Consult compact evidence only once the first supporting observation
 // has expired. A missing receipt inside normal retention is still a gap.
 history(source,raw,family,tasks,now){
  const list=raw.readings(source),active=raw.active.get(source),verified=[];
  for(const g of this.settled.values()){
   if(g.source!==source||!g.proof.history||g.scope!==active.scope||g.until<now||
      g.proof.first>=now-quotaRetention)continue;
   const p=list.findLast(r=>r.asOf===g.proof.asOf);
   if(!p||!p.cycle||p.provisional||p.stale||p.scope!==active.scope||
      p.createdAt!==active.createdAt||p.grouped!==active.grouped||
      stamp(p,g)!==g.proof.stamp||shape(g,family)!==g.proof.history||
      !g.rows.every(r=>matches(tasks.get(source+':'+r.turnId),r)))continue;
   verified.push({g,point:p});
  }
  return verified;
 }

 project(input){
  const {source,active,ordered,tasks,totals,comparisons,reference,periods,describe,retained=[]}=input;
  this.capture(input);
  const base=this.tail(input);
  if(!retained.length||!ordered.length||periods.at(-1).summary.reference?.assigned)return base;
  const shown=[...(base?.shown??ordered)],present=new Set(shown.map(t=>t.key));
  const extra=new Map(),saved=new Map(),render=base?.render??describe;
  const header={...(base?.header??totals)};
  for(const g of retained){
   const keys=g.rows.map(r=>source+':'+r.turnId);
   if(g.scope!==active.scope||keys.some(k=>extra.has(k)||comparisons.has(k))||
      !keys.some(k=>present.has(k)))continue;
   const {fromAt,toAt,actual}=g.proof,anchorId=keys[0];
   if(reference&&keys.some(k=>reference.members.has(k))){
    // An unassigned partial reference may cover the same entire block
    // at a later cutoff. It must never overlap a different displayed set.
    const ref=reference.value,members=new Set(keys);
    if(ref.actual!==actual||ref.excluded||[...reference.members].some(k=>!members.has(k))||
       g.rows.some(r=>r.startAt<ref.fromAt||r.endAt>ref.toAt))continue;
   }
   const items=keys.map(k=>tasks.get(k));
   for(const [i,t] of items.entries()){
    if(!present.has(t.key)){shown.push(t);present.add(t.key);}
    if(t.boundaryOnly||t.historyClipped)saved.set(t.key,g.rows[i]);
    extra.set(t.key,{anchorId});
   }
   Object.assign(extra.get(anchorId),{actual,fromAt,toAt,count:keys.length,retained:true,historical:true});
   header.settled+=keys.length;
   header.actual=(header.actual??0)+actual;
  }
  if(!extra.size)return base;
  shown.sort((a,b)=>b.start-a.start||a.key.localeCompare(b.key));
  const shares={get:key=>saved.has(key)?saved.get(key).weeklyEstimate:(base?.shares??input.estimates).get(key)};
  Object.assign(header,{count:shown.length},estimateTotals(shown,shares));
  for(const [i,t] of shown.entries()){
   const owner=extra.get(t.key);
   if(!owner?.count)continue;
   const {estimate:percent,known,incomplete}=estimateTotals(shown.slice(i,i+owner.count),shares);
   owner.estimate={percent,known,incomplete};
  }
  return {shown,header,extra,shares,render:t=>{
   if(!extra.has(t.key))return render(t);
   const row={...render(t),...saved.get(t.key),weeklyComparison:extra.get(t.key),
    weeklyActual:{status:'unknown',reason:'incomplete',percent:null}};
   delete row.referenceAnchor;
   return row;
  }};
 }

 tail({now,source,active,ordered,tasks,estimates,totals,comparisons,reference,periods,describe}){
  if(!source||!ordered.length||!active?.scope||active.provisional)return;
  const assigned=t=>comparisons.has(t.key)||reference?.members.has(t.key);
  let saved=this.saved.get(source);
  if(saved && saved.scope!==active.scope){
   this.saved.delete(source);this.checked.delete(source);this.save();saved=null;
  }
  // Determine membership on the full table before pagination. Do not join
  // different cycles, a running tail or a table with no known anchor.
  if(!saved||now<=saved.freeze){
   if(active.stale||!valid(active.percent))return;
   let begin=ordered.length;
   const last=ordered.at(-1);
   const period=periods.find(p=>p.within(last));
   if(!period||period.summary.revised)return;
   while(begin){
    const t=ordered[begin-1];
    if(assigned(t)||!period.within(t)||t.end===null||t.status==='unknown'||period.pending?.has(t.key))break;
    begin--;
   }
   if(begin===0||begin===ordered.length||!comparisons.has(ordered[begin-1].key))return;
   const tail=ordered.slice(begin);
   if(!saved||now<=saved.freeze){
    if(tail.length<2||tail.length>limit||tail.some(t=>t.start<now-quotaRetention))return;
    if(saved&&saved.rows.length<=tail.length){
     // Later turns cannot extend an existing block. Refresh missing
     // details while all original samples are still inside eight days.
     const original=tail.slice(-saved.rows.length);
     if(original.every((t,i)=>saved.rows[i].turnId===t.turn)){
      if(original.every((t,i)=>{
       const r=saved.rows[i],share=estimates.get(t.key);
       return r.endAt===t.end&&r.status===t.status&&
        (!t.tokenSample?.counts||['input','cached','output'].every(k=>r.tokens?.[k]===t.tokenSample.counts[k]))&&
        (!share||share.percent===r.weeklyEstimate?.percent&&!!share.pending===r.weeklyEstimate?.pending&&
         !!share.partial===r.weeklyEstimate?.partial);
      }))return;
      tail.splice(0,tail.length-original.length);
     }
    }
    const rows=tail.map(describe);
    if(rows.some(r=>r.weeklyActual.status!=='unknown'))return;
    this.remember(group(source,active.scope,rows));
    return;
   }
  }

  // Use saved values only in the table. Current observations and new
  // attributions still win. The solver, calibration and weekly samples
  // have already run using the normal retention and visibility rules.
  const savedRows=new Map(),extra=[];
  const present=new Set(ordered.map(t=>t.key));
  for(const row of saved.rows){
   const key=source+':'+row.turnId, t=tasks.get(key);
   if(!t||t.internal||t.start!==row.startAt||t.end!==row.endAt||t.status!==row.status)return;
   if(!present.has(key)){
    if(!t.boundaryOnly)return;
    extra.push(t);
   }else if(assigned(t))continue;
   savedRows.set(key,row);
  }
  if(extra.length===saved.rows.length||!savedRows.size)return;
  const shown=ordered.concat(extra).sort((a,b)=>b.start-a.start||a.key.localeCompare(b.key));
  const shares={get:key=>savedRows.has(key)?savedRows.get(key).weeklyEstimate:estimates.get(key)};
  const header={...totals,count:shown.length,...estimateTotals(shown,shares)};
  const render=t=>{
   const row=savedRows.get(t.key);
   if(!row)return describe(t);
   if(!t.boundaryOnly)return {...describe(t),...row};
   return {id:t.key,sessionId:t.source,title:t.title,...row,
    weeklyActual:{status:'unknown',reason:'incomplete',percent:null}};
  };
  return {shown,header,shares,render};
 }
}
