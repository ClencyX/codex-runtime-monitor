import fs from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {compressedLog,readCompressed} from './compressed-log.mjs';
import {inheritedStart,taskTransition} from './monitor-core.mjs';
import {QuotaReader} from './quota-reader.mjs';
import {boundaryAge, earlyWeeklyResets, endGrace, measureTurn, turnSeries} from './quota-turns.mjs';
import {reportedEstimate,turnIntervals,weeklyAccounting} from './quota-estimate.mjs';
import {QuotaJournal,quotaRetention,boundaryRetention} from './quota-journal.mjs';
import {DisplayGroups,quietPageGroup} from './quota-display.mjs';
import {QuietInferences,independentWindow,priorPartialWindow,lifetimeSubtotal} from './quota-conditional.mjs';
import {independentGroup,reconcileUsage,finalizeUsage,crossCycleGroup,historicalGroups,unallocatedWindow} from './quota-reconcile.mjs';
import {ActualUsage,turnTotals} from './quota-actual.mjs';
import {inheritedBalance,quietSettlement,postingBlock,quietTime} from './quota-quiet.mjs';
import {ThreadUsageReader,threadUsageEnabled} from './thread-usage.mjs';

const finite=n=>typeof n==='number'&&Number.isFinite(n),stamp=s=>{const n=Date.parse(s);return finite(n)?n:null;};
const identifier=s=>typeof s==='string'&&/^[\w.:-]{1,200}$/.test(s)?s:null;
const kinds={fiveHour:300,weekly:10080},freshMs=boundaryAge;
const pointKey=p=>[p.at,p.origin,p.used,p.resetAt].join('|');

const tokenFields = ['input', 'output', 'cached'];
function tokenCounts(usage) {
 const values = {input:usage?.input_tokens, output:usage?.output_tokens, cached:usage?.cached_input_tokens};
 return validCounts(values) ? values : null;
}
function validCounts(values) {
 return values && tokenFields.every(k => Number.isSafeInteger(values[k]) && values[k] >= 0) && values.cached <= values.input;
}
function sameCounts(a,b) {
 return !!a && !!b && tokenFields.every(k => a[k] === b[k]);
}

// Legacy counters span the thread. Only subtract a baseline from the same log traversal.
class LegacyTokens {
 constructor(partial=false){this.previous=partial?null:undefined;}
 start(turn) {
  if (turn === this.turn) return;
  this.turn = turn;
  this.baseline = this.previous;
 }
 update(info) {
  const total = tokenCounts(info?.total_token_usage);
  if (!total) return;
  const reset = this.previous && tokenFields.some(k => total[k] < this.previous[k]);
  this.previous = total;
  if (!this.turn) return;
  if (reset) this.baseline = null;
  if (this.baseline === undefined) {
   this.baseline = sameCounts(total, tokenCounts(info?.last_token_usage))
    ? {input:0, output:0, cached:0} : null;
  }
  if (!this.baseline) return reset ? null : undefined;
  const counts = {input:total.input-this.baseline.input, output:total.output-this.baseline.output, cached:total.cached-this.baseline.cached};
  return validCounts(counts) ? counts : null;
 }
}

// A display total may include partial shares or be unavailable while a turn
// is pending. Preserve the settled subset for posting notices across pages.
function addSettledEstimates(groups,estimates){
 for(const [key,{anchorId}] of groups){
  const group=groups.get(anchorId);
  if(!(group?.count>1)||group.direction==='reverse')continue;
  const e=group.estimate;
  if(!group.direction&&finite(e.percent)&&!e.incomplete&&!e.pending&&!e.partial)continue;
  const share=estimates.get(key);
  if(!finite(share?.percent)||share.percent<0||share.pending||share.partial)continue;
  const settled=group.settledEstimate??={count:0,percent:0};
  settled.count++;
  settled.percent+=share.percent;
  if(settled.count===group.count)delete group.settledEstimate;
 }
}

// Display only, after attribution and totals but before paging. Compare a
// single current cycle with the latest full reading, never a historical sum.
function markPossibleCrossPostings(ordered,groups,estimates,official,latest,now){
 if(!official.table)return;
 const {count,settled,known,incomplete,estimate,actual,toAt,excluded}=official.table;
 if(!count||official.status!=='available'||official.provisional||official.revised||official.priorAt||
    official.sessionReading||official.historical||!finite(official.percent)||
    !(latest?.cycle>now)||!(latest.createdAt>=latest.cycle-kinds.weekly*60000)||
    toAt!==official.asOf||excluded||settled!==count||Math.abs(official.percent-actual)>1e-9||
    incomplete||known<count*.9||!(estimate>0)||Math.abs(actual-estimate)>estimate*.05+1e-9)return;

 // Ignore only work starting at or after the cutoff. Missing or clipped
 // earlier turns must still veto the hint. Do not narrow the session header.
 const covered=ordered.filter(task=>task.start<toAt);
 if(covered.length!==count)return;
 const newest=groups.get(covered[0].key);
 const pending=count-known;
 if(!newest?.count||pending>newest.count)return;
 const owners=[];
 for(const [i,task] of covered.entries()){
  const g=groups.get(task.key),share=reportedEstimate(task,estimates.get(task.key));
  if(!g||!share||share.partial)return;
  if(i<pending){
   if(!share.pending||g.anchorId!==newest.anchorId)return;
  }else if(share.pending||!finite(share.percent))return;
  if(!g.count)continue;
  if((g.direction && g.direction!=='updated')||g.historical||g.partial||g.unconfirmed)return;
  if(owners.length && g.toAt>owners.at(-1).group.fromAt)return;
  // No surplus from pending groups or groups made entirely of display
  // zeros. For a mixed group use only its existing settled subtotal.
  if((pending && g===newest)||(share.stoppedZero && !g.settledEstimate))continue;
  const amount=g.settledEstimate?.percent??g.estimate?.percent;
  if(!finite(amount))return;
  owners.push({group:g,gap:amount-g.actual});
 }
 // Net later differences, including other shortfalls. A surplus must
 // explain at least half this gap. The UI still applies its usual warning gate.
 let later=0;
 for(const {group:g,gap} of owners){
  if(g.count>1 && gap>0 && later+1e-9>=gap/2){
   groups.set(g.anchorId,{...g,possibleCrossPosting:true});
  }
  later-=gap;
 }
}

// Quota snapshots are account-wide observations, never per-turn billing data.
export class QuotaLedger{
 constructor({now=Date.now,since=now(),journal=null,actualEnabled=false,quietMs=quietTime,archive=false}={}){
  this.archive=archive;
  this.quietMs=quietMs;
  this.actual=new ActualUsage(actualEnabled,journal,archive?Infinity:quotaRetention);
  // A verified full scan can still cover task boundaries after turn details expire.
  this.boundaryComplete=new Set();
  this.now=now;this.since=since;this.journal=journal;this.samples={fiveHour:[],weekly:[]};
  this.parents=new Map();this.index=new Map();
  this.tasks=new Map();this.sources=new Map();this.legacyTokens=new Map();this.gaps=[];this.sequence=0;this.lastBoundary=-Infinity;
  this.keys={fiveHour:new Set(),weekly:new Set()};this.timelines=null;
  this.display=new DisplayGroups(journal,now());
  this.inferences=new QuietInferences(journal,now());
  journal?.restore(now(),record=>this.restore(record));
 }
 register(entry,persist=true){
  const {id:source,parentId:parent,createdAt}=entry;
  if(!identifier(source)||!identifier(parent)||parent===source||entry.isGuardianReview)return;
  const forked=entry.forked===true,previous=this.parents.get(source);
  if(previous?.parent===parent&&previous.forked===forked&&previous.createdAt===createdAt)return;
  this.parents.set(source,{parent,forked,createdAt});this.estimates=null;
  if(persist)this.journal?.append(this.now(),{type:'parent',id:source,parentId:parent,forked,createdAt},this.now());
 }
 link(task,rootTurn,replayed=false,persist=true){
  if(!task||!identifier(rootTurn)||(persist&&!this.parents.has(task.source)))return;
  if(task.rootTurn===rootTurn && (!replayed||task.replayed))return;
  task.rootTurn=rootTurn;
  if(replayed)task.replayed=true;
  this.estimates=null;
  if(persist)this.journal?.append(task.start,{type:'turn-link',source:task.source,turn:task.turn,rootTurn,replayed:!!task.replayed},this.now());
 }
 restore(record){
  if(record.type==='scan'){
   if(identifier(record.source)&&finite(record.size)&&finite(record.mtime)&&record.at>=this.now()-quotaRetention)this.index.set(record.source,record);
  }else if(record.type==='parent'){
   this.register(record,false);
  }else if(record.type==='turn-link'){
   this.link(this.tasks.get(record.source+':'+record.turn),record.rootTurn,record.replayed,false);
  }else if(record.type==='turn-native'){
   const task=this.tasks.get(record.source+':'+record.turn);
   if(task){task.native=true;this.estimates=null;}
  }else if(record.type==='thread-usage'){
   this.actual.add(record,this.now(),false);
  }else if(record.type==='point'){
   const {kind,at,used,resetAt,origin,requestedAt}=record;
   if(!Object.hasOwn(kinds,kind)||!finite(at)||at<this.since||at>this.now()+5000||!['log','official'].includes(origin))return;
   if(used!==null&&(!finite(used)||used<0||used>100||!finite(resetAt)))return;
   this.addPoint(kind,{at,used,resetAt,origin,requestedAt,available:used!==null},false);
  }else if(record.type==='turn-model'){
   if(identifier(record.model))this.saveModel(this.tasks.get(record.source+':'+record.turn),record.model,false);
  }else if(record.type==='turn-tokens'){
   const {source,turn,at,counts,origin}=record;
   if(identifier(source)&&identifier(turn)&&finite(at)&&at<=this.now()+5000&&['native','legacy'].includes(origin)&&
      (validCounts(counts)||(origin==='legacy'&&counts===null))){
    this.saveTokens(this.tasks.get(source+':'+turn),counts,origin,at,false);
   }
  }else if(record.type==='task'){
   const {source,turn,start,end,status,internal}=record;
   if(!identifier(source)||!identifier(turn)||!finite(start)||start<this.since||start>this.now()+5000)return;
   if(!['running','completed','terminated','unknown'].includes(status)||!(end===null||finite(end)&&end>=start))return;
   const key=source+':'+turn,existing=this.tasks.get(key);
   if(existing&&finite(existing.end)&&end===null || existing?.status==='terminated'&&status==='completed')return;
   const task={...existing,key,source,turn,start,end,status,interrupted:record.interrupted===true,internal:!!internal,title:''};
   this.tasks.set(key,task);
   if(start>=(this.sources.get(source)?.start??-Infinity))this.sources.set(source,task);
  }
 }
 recordTask(task){
  this.estimates=null;
  if(task.start<this.since)return;
  const {source,turn,start,end,status,internal}=task,at=end??start;
  this.journal?.append(at,{type:'task',source,turn,start,end,status,internal,...(task.interrupted?{interrupted:true}:{})},this.now());
  if(!internal)this.lastBoundary=Math.max(this.lastBoundary,at);
 }
 addPoint(kind,point,save=true){
  const key=pointKey(point);
  if(this.keys[kind].has(key))return;
  this.keys[kind].add(key);
  this.samples[kind].push({...point,order:++this.sequence});
  this.timelines=null;
  if(save&&point.at>=this.since)this.journal?.append(point.at,{type:'point',kind,...point},this.now());
 }
 gap(from,to){if(finite(from)&&finite(to)&&to>from)this.gaps.push([from,to]);}
 saveModel(task,model,persist=true){
  if(!task||!identifier(model)||task.model===model)return;
  task.model=model;this.estimates=null;
  if(persist)this.journal?.append(task.start,{type:'turn-model',source:task.source,turn:task.turn,model},this.now());
 }
 saveTokens(task,counts,origin,at,persist=true){
  if(!task || at<task.start)return;
  const old=task.tokenSample;
  if(old?.origin==='native' && origin==='legacy')return;
  if(old?.origin===origin && old.at<=at && sameCounts(old.counts,counts))return;
  task.tokenHistory??=new Map();
  const key=origin+':'+at;
  const prior=task.tokenHistory.get(key);
  if(prior && (sameCounts(prior.counts,counts)||prior.counts===counts))return;
  const sample={at,origin,counts};
  task.tokenHistory.set(key,sample);
  this.estimates=null;
  if(persist && task.start>=this.since)this.journal?.append(at,{type:'turn-tokens',source:task.source,turn:task.turn,at,origin,counts},this.now());
  if(old?.origin===origin && old.at>at)return;
  task.tokenSample=sample;
 }
 observeTokens(source,r,at,legacy){
  const p=r.payload||{};
  if(r.type==='token_usage_record'){
   if(p.thread_id!==source || !identifier(p.turn_id))return;
   this.link(this.tasks.get(source+':'+p.turn_id),p.root_turn_id);
   const counts=tokenCounts(p.turn_token_usage);
   if(counts)this.saveTokens(this.tasks.get(source+':'+p.turn_id),counts,'native',at);
  }else if(r.type==='event_msg'){
   const turn=identifier(p.turn_id??p.turnId);
   if(p.type==='task_started' && turn)legacy.start(turn);
   else if(['task_complete','task_completed','turn_aborted','turn_failed'].includes(p.type)){
    if(!turn || turn===legacy.turn)legacy.turn=null;
   }else if(p.type==='token_count'){
    const counts=legacy.update(p.info);
    if(counts===undefined || !legacy.turn || turn && turn!==legacy.turn)return;
    const task=this.tasks.get(source+':'+legacy.turn);
    if(task && (!finite(task.end) || at<=task.end))this.saveTokens(task,counts,'legacy',at);
   }
  }
 }
 observe(source,r,internal=false){
  const at=stamp(r.timestamp),p=r.payload||{};if(at===null||at>this.now()+5000)return;
  let legacy=this.legacyTokens.get(source);
  if(!legacy){legacy=new LegacyTokens();this.legacyTokens.set(source,legacy);}
  if(r.type==='turn_context')this.saveModel(this.tasks.get(source+':'+p.turn_id),p.model);
  this.observeTokens(source,r,at,legacy);
  if(r.type==='event_msg'&&p.type==='token_count'&&p.rate_limits)this.quota(p.rate_limits,at);
  if(r.type==='event_msg'&&p.type==='task_started'){
   const turn=identifier(p.turn_id??p.turnId);if(!turn)return;const key=source+':'+turn;
   const parent=this.parents.get(source);
   const replayed=parent?.forked && p.root_turn_id===turn && finite(p.started_at) &&
    finite(parent.createdAt) && (p.started_at+1)*1000<parent.createdAt;
   if(this.tasks.has(key)){
    const task=this.tasks.get(key);this.sources.set(source,task);
    this.link(task,p.root_turn_id,replayed);return;
   }
   const previous=this.sources.get(source);if(previous&&previous.start<at&&!finite(previous.end)){previous.end=at;previous.status='unknown';this.recordTask(previous);}
   const task={key,source,turn,start:at,end:null,status:'running',title:'',internal};this.tasks.set(key,task);this.sources.set(source,task);this.recordTask(task);this.link(task,p.root_turn_id,replayed);return;
  }
  if(r.type==='event_msg'&&['task_complete','task_completed','turn_aborted','turn_failed'].includes(p.type)){
   const turn=identifier(p.turn_id??p.turnId),task=turn?this.tasks.get(source+':'+turn):this.sources.get(source);
   if(!task || at<task.start)return;
   const change=taskTransition({turnId:task.turn,startedAt:task.start,status:task.status},p,at);
   if(!change)return;
   const {status}=change;
   const interrupted=!!task.interrupted || p.type==='turn_aborted' && p.reason==='interrupted';
   if(task.end!==at||task.status!==status||!!task.interrupted!==interrupted){
    task.end=at;task.status=status;task.interrupted=interrupted;this.recordTask(task);
   }
   return;
  }
  const task=this.sources.get(source);if(!task||task.title||at<task.start||(finite(task.end)&&at>task.end))return;
  const content=r.type==='response_item'&&p.type==='message'&&p.role==='user'?p.content:r.type==='event_msg'&&p.type==='user_message'?p.message:null;
  let text='';
  if(typeof content==='string')text=content;
  else if(Array.isArray(content))text=content.map(part=>part?.text||'').join('\n');
  if(text.trim()&&!/^\s*(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<turn_aborted>|<INSTRUCTIONS>)/.test(text))task.title=text.trim().replace(/\s+/g,' ').slice(0,240);
 }
 quota(limits,at=this.now(),origin='log',requestedAt=null){
  if(!limits||!finite(at)||at>this.now()+5000)return;
  const bucket=limits.limit_id??limits.limitId??'codex';if(bucket!=='codex')return;
  const complete=Object.hasOwn(limits,'primary')&&Object.hasOwn(limits,'secondary'),windows=[limits.primary,limits.secondary].filter(Boolean);
  for(const [kind,minutes] of Object.entries(kinds)){
   const w=windows.find(w=>(w.window_minutes??w.windowDurationMins)===minutes);if(!w&&!complete)continue;
   let point={at,origin,requestedAt,available:false,used:null,resetAt:null};
   if(w){const used=w.used_percent??w.usedPercent,reset=w.resets_at??w.resetsAt;if(!finite(used)||used<0||used>100||!finite(reset)||reset<=0)continue;point={...point,available:true,used,resetAt:reset*1000};}
   this.addPoint(kind,point);
  }
 }
 series(kind){
  const out=[];let current=null,officialAt=-Infinity;
  for(const point of [...this.samples[kind]].sort((a,b)=>a.at-b.at||a.order-b.order)){
   // A fresh account query supersedes cached snapshots from other conversations.
   if(point.origin==='log'&&point.at<officialAt+60000)continue;
   if(point.origin==='official')officialAt=point.at;
   if(point.origin==='log'&&current!==null&&current.available&&point.available){
    if(point.resetAt<current.resetAt-2000)continue;
    if(Math.abs(point.resetAt-current.resetAt)<=2000&&point.used<current.used)continue;
   }
   current=point;out.push(point);
  }return out;
 }
 boundaryFloor(now){
  if(this.archive)return this.since;
  const cutoff=now-quotaRetention;
  if(this.journal?.error)return cutoff;
  return Math.max(now-boundaryRetention,Math.min(cutoff,this.journal?.boundarySince??this.since));
 }
 snapshot(now=this.now(),selected=null,page=null,allowWindow=true,readable=true){
  this.display.expire(now);
  this.inferences.expire(now);
  this.actual.expire(now);
  const cutoff=this.archive?this.since:now-quotaRetention;
  let floor=this.boundaryFloor(now);
  if(!this.timelines||this.timelines.oldest<cutoff){
   const balances={},turns={};let oldest=Infinity;
   for(const kind of Object.keys(kinds)){
    this.samples[kind]=this.samples[kind].filter(p=>{
     if(p.at>=cutoff)return true;
     this.keys[kind].delete(pointKey(p));return false;
    }).sort((a,b)=>a.at-b.at||a.order-b.order);
    balances[kind]=this.series(kind);
    turns[kind]=turnSeries(this.samples[kind]);
    oldest=Math.min(oldest,this.samples[kind][0]?.at??Infinity);
   }
   this.timelines={balances,turns,oldest,resets:earlyWeeklyResets(this.samples.weekly)};this.estimates=null;
  }
  this.gaps=this.gaps.filter(([,b])=>b>=cutoff).slice(-2000);
  let archived=0;
  for(const [key,task] of this.tasks){
   if(finite(task.end)&&task.end<floor){
    this.tasks.delete(key);this.estimates=null;
    if(this.sources.get(task.source)===task)this.sources.delete(task.source);
    continue;
   }
   if(finite(task.end)&&task.end<cutoff){
    archived++;
    if(!task.boundaryOnly||task.tokenHistory||task.model){
     task.boundaryOnly=true;
     if(task.tokenSample?.origin==='native')task.native=true;
     delete task.tokenSample;delete task.tokenHistory;delete task.model;
     this.estimates=null;
    }
   }else{
    if(task.boundaryOnly){delete task.boundaryOnly;this.estimates=null;}
    // A turn can straddle the retention boundary. Its missing prefix is
    // unknown even on a cold start with only a native/fork marker left.
    if(task.start<cutoff){
     if(!task.historyClipped){task.historyClipped=true;this.estimates=null;}
     for(const [id,sample] of task.tokenHistory??[]){
      if(sample.at>=cutoff)continue;
      if(sample.origin==='native')task.native=true;
      task.tokenHistory.delete(id);this.estimates=null;
      if(task.tokenSample===sample)delete task.tokenSample;
     }
    }
   }
  }
  // Extra history cannot consume the safety budget of the visible table.
  if(archived>12000){
   const older=[...this.tasks.values()].filter(t=>t.boundaryOnly).sort((a,b)=>b.end-a.end);
   for(const t of older.slice(10000))this.tasks.delete(t.key);
   // This loss concerns older partial windows only, not lifetime baselines.
   this.boundaryTruncatedAt=older[10000].end+1;
   archived=10000;this.estimates=null;
  }
  floor=Math.max(floor,this.boundaryTruncatedAt??0);
  if(this.archive)floor=Math.max(floor,this.journal?.boundarySince??this.since);
  if(!this.archive&&this.tasks.size-archived>12000){
   const keep=[...this.tasks.values()].filter(t=>!t.boundaryOnly).sort((a,b)=>b.start-a.start).slice(0,10000);
   this.tasks=new Map(keep.map(t=>[t.key,t]));archived=0;
   this.actual.truncatedAt=now;this.estimates=null;
  }
  const {balances:series,turns:turnPoints}=this.timelines;
  const windows=Object.fromEntries(Object.keys(kinds).map(k=>{const p=series[k].at(-1);return [k,p?{available:p.available,usedPercent:p.used,remainingPercent:p.available?100-p.used:null,updatedAt:p.at,resetAt:p.resetAt,source:p.origin,status:!p.available?'unavailable':now>=p.resetAt?'reset-pending':now-p.at>freshMs?'stale':'ready'}:null];}));
  if(!this.estimates){
   const recent=archived?new Map([...this.tasks].filter(([,t])=>!t.boundaryOnly)):this.tasks;
   this.accounting=weeklyAccounting(turnPoints.weekly,recent,this.parents);
   if(archived){
    const {intervals,links}=turnIntervals(this.tasks,this.parents);
    this.accounting.evidence=intervals;
    // An expired worker still rules out a known zero or a complete
    // estimate. Only its link survives, never last week's token counts.
    for(const [key,children] of links){
     if(!recent.has(key)||!children.some(t=>t.boundaryOnly))continue;
     const s=this.accounting.shares.get(key);
     this.accounting.shares.set(key,{percent:null,pending:false,...s,partial:true,workers:children.length});
     this.accounting.calibration.byTurn.delete(key);
    }
   }
   this.estimates=this.accounting.shares;
  }
  const {visible:tasks,roots,intervals}=this.accounting;
  const activity=tasks.concat([...this.tasks.values()].filter(t=>t.internal&&!t.boundaryOnly));
  const ordered=tasks.filter(t=>!t.internal&&(!selected||t.source===selected)).sort((a,b)=>b.start-a.start||a.key.localeCompare(b.key));
  const selectedTurns=selected?intervals.filter(t=>t.source===selected):intervals;
  // Missing family data must not turn a missing worker into a zero. Keep
  // this temporary qualification local to the selected session's snapshot.
  const estimates=readable?this.estimates:new Map(this.estimates);
  if(!readable)for(const t of ordered){
   const s=estimates.get(t.key);
   if(s || reportedEstimate(t,s)?.stoppedZero)estimates.set(t.key,{percent:null,pending:false,...s,partial:true});
  }
  const ready=allowWindow && readable && !this.journal?.error;
  const periods=this.actual.periods(selected,this.timelines.resets);
  const family=this.accounting.evidence?.filter(t=>!selected||t.source===selected)??selectedTurns;
  const active=this.actual.active.get(selected),retained=[];
  if(ready&&active&&!active.provisional&&!active.stale&&finite(active.percent)&&
     this.journal?.readDisplay&&ordered.length&&family.some(t=>t.boundaryOnly)&&!this.display.checked.has(selected)){
   this.display.checked.add(selected);
   this.recoverDisplay(now,selected);
  }
  const settle=(period,index,series,rows=ordered,intervals=selectedTurns)=>{
   const {usage:raw,from,through,historical}=period;
   const {usage,quiet,held,stable}=quietSettlement(raw,selected,family,this.quietMs);
   const within=t=>t.start>=from && (t.end??Infinity)<=through;
   // A crossing worker can veto an entire group, even on a different page.
   // Keep it in the evidence, but never allocate the group across the gap.
   // Later turns cannot make an earlier verified session-wide reference
   // incomplete. Keep them in the live table and out of this replay.
   const at=ready?quiet?.settledAsOf:null;
   const throughCutoff=t=>at==null || t.start<=at;
   const covered=at==null?rows:rows.filter(throughCutoff);
   const visible=from||through<Infinity?covered.filter(t=>within(roots.get(t.key)??t)):covered;
   const allWork=from||through<Infinity?intervals.filter(t=>t.start<through && (t.end??Infinity)>from):intervals;
   const work=at==null?allWork:allWork.filter(throughCutoff);
   const groups=usage.comparisons(work,estimates);
   const summary=usage.summary(selected,work,groups);
   const partial=usage.active.get(selected)?.status==='partial';
   const evidence=partial?(at==null?family:family.filter(throughCutoff)):work;
   const candidate=usage.reference(selected,work,estimates,groups,summary);
   const eligible=candidate?.value.fromAt>=from?candidate:null;
   if(readable)usage.rollingComparisons(selected,evidence,estimates,groups,summary,floor);
   const pending=readable?reconcileUsage(usage,selected,evidence,estimates,this.accounting.calibration.byTurn,
    groups,summary,partial?floor:cutoff,ready && partial?eligible:null,from,
    ready && from?inheritedBalance(series[index-1],raw,selected,from,family):undefined):null;
   const checked=ready?this.display.verified({source:selected,active,from,through,usage,summary,family,tasks:this.tasks,now}):null;
   if(checked && series===periods)retained.push(...checked.retained);
   const result=finalizeUsage({usage,source:selected,groups,summary,turns:evidence,visible,readable,ready:ready&&visible.length===covered.length,
    candidate:eligible,pending,retainedFrom:cutoff,missing:checked?.missing});
   // The displayed batch and its clock always describe the actual query.
   // Only the group amounts and complete comparisons use quiet endpoints.
   if(held)Object.assign(summary,raw.readingSummary(selected,allWork));
   if(quiet)summary.quiet=quiet;
   const table=raw.tableSummary(selected,allWork,estimates,groups,held?null:result.reference,Math.max(cutoff,from));
   if(table)summary.table=table;
   if(historical){summary.historical=true;summary.comparison=null;}
   Object.assign(period,{usage,quiet,stable,receipts:raw.readings(selected),
    within,work,groups,summary,pending,...result});
  };
  periods.forEach(settle);
  // Only the all-turn header includes historical groups. Keep the latest
  // official window, independent comparison and hints scoped to its period.
  const current=periods.at(-1);
  const {summary:official}=current;
  let comparisons=current.groups;
  let {reference,anchorId}=current;
  for(const prior of periods.slice(0,-1)){
   for(const [id,g] of prior.groups)comparisons.set(id,g);
   // A verified historical reference still has to own the entire table.
   if(prior.summary.reference?.assigned && prior.reference.members.size===ordered.length && !current.work.length){
    official.reference=prior.summary.reference;
    official.historical=true;
    reference=prior.reference;
    anchorId=prior.anchorId;
   }
  }
  const posting=ready?postingBlock({periods,ordered,turns:family,groups:comparisons,reference,raw:this.actual,source:selected,delay:this.quietMs}):null;
  const extra=ready && crossCycleGroup({periods,source:selected,raw:this.actual,ordered,turns:family,groups:comparisons,posting,estimates});
  if(extra)comparisons=new Map([...comparisons,...extra]);
  const windowInput={raw:this.actual,source:selected,active,family,periods,posting,floor,delay:this.quietMs};
  const window=ready && independentWindow(windowInput);
  const priorWindow=ready && !window && comparisons.size<ordered.length?priorPartialWindow(windowInput):null;
  const replay=ready?historicalGroups({priorWindow,floor,raw:this.actual,source:selected,periods,ordered,turns:family,
   archived:active?this.display.history(selected,this.actual,family,this.tasks,now):[],
   groups:comparisons,posting,estimates,settle,independentWindow,delay:this.quietMs,resets:this.timelines.resets,retained,
   coverage:this.actual.complete.has(selected) || this.boundaryComplete.has(selected) &&
    active?.createdAt>=floor && active?.createdAt<cutoff}):null;
  const restored=replay?.extra;
  if(restored){
   if(replay.replaceWindow)comparisons=new Map(restored);
   else comparisons=new Map([...comparisons,...restored]);
   if(replay.narrowed.size)for(const [key,g] of comparisons){
    if(replay.narrowed.has(g.anchorId))comparisons.delete(key);
   }
   const owners=[...restored.values()].filter(g=>g.count);
   official.intervals=official.intervals.filter(i=>!owners.some(g=>g.fromAt<=i.fromAt && g.toAt>=i.toAt));
   if(anchorId && [...reference.members].some(key=>restored.has(key))){
    official.windowSummary=reference.value;
    delete official.reference;
    anchorId=null;
   }
  }
  if(window && !retained.some(g=>(!anchorId || reference.value.actual===g.proof.actual) &&
     g.rows.some(r=>window.keys.has(selected+':'+r.turnId)))){
   const enclosing=periods.find(p=>family.every(t=>!window.keys.has(t.key) || p.within(t)));
   const extra=independentGroup(window,ordered,comparisons,estimates,reference,enclosing?.summary);
   if(extra){
    comparisons=new Map([...comparisons,...extra]);
    if(anchorId){
     official.windowSummary=reference.value;
     delete official.reference;
     anchorId=null;
    }
   }
  }
  const lifetime=ready && !retained.length && !anchorId &&
   lifetimeSubtotal({...windowInput,ordered,groups:comparisons});
  if(lifetime && comparisons.size)comparisons=new Map();
  const waiting=posting?.members.size??0;
  let unresolved,inferred;
  if(official.reference?.assigned && official.reference.count+waiting!==ordered.length)delete official.reference.assigned;
  const totals=turnTotals(ordered,estimates,comparisons,official.reference,waiting);
  addSettledEstimates(comparisons,estimates);
  if(ready && this.actual.complete.has(selected)){
   markPossibleCrossPostings(ordered,comparisons,estimates,official,this.actual.active.get(selected),now);
  }
  const describe=task=>{
   const end=task.end??now,overlap=activity.some(t=>t.key!==task.key&&t.start<end&&(t.end??now)>task.start);
   const postEndLimit=task.end===null?-Infinity:tasks.reduce((limit,other)=>{
    if(other.key===task.key||(other.end??Infinity)<=task.end)return limit;
    return Math.min(limit,other.start);
   },Infinity);
   const delta=kind=>{
    if(task.start>=this.since)return measureTurn(turnPoints[kind],task,now,postEndLimit,kinds[kind]*60000);
    // Pre-upgrade turns keep their original accounting policy.
    const list=series[kind],before=at=>{let lo=0,hi=list.length;while(lo<hi){const m=(lo+hi)>>1;if(list[m].at<=at)lo=m+1;else hi=m;}return lo?list[lo-1]:null;};
    const first=before(task.start),last=before(end);let reason=null;
    if(!first||!last)reason='missing';else if(!first.available||!last.available)reason='unavailable';else if(last.at<task.start)reason='missing';
    else if(task.start-first.at>freshMs||end-last.at>freshMs)reason='stale';
    else if(Math.abs(first.resetAt-last.resetAt)>2000||first.resetAt<=end||last.used<first.used||list.some(p=>p.at>task.start&&p.at<=end&&(!p.available||Math.abs(p.resetAt-first.resetAt)>2000||p.used<first.used)))reason='reset';
    else if(this.gaps.some(([a,b])=>a<end&&b>first.at)||task.status==='unknown')reason='incomplete';
    if(!reason){let previous=first;for(const point of list){if(point.at<=task.start||point.at>end)continue;if(!point.available||point.used<previous.used){reason='reset';break;}previous=point;}}
    return {percent:reason?null:last.used-first.used,reason,fromAt:first?.at??null,toAt:last?.at??null};
   };
   const bounds=roots.get(task.key)??task;
   const period=periods.find(p=>p.within(bounds));
   const comparison=comparisons.get(task.key);
   const weeklyActual=unresolved?.missing.has(task.key) || inferred?.has(task.key)?{status:'unknown',reason:'unallocated',percent:null}:
    posting?.members.has(task.key)?posting.block:
    restored?.has(task.key) && comparison.count===1 && !comparison.direction?
     {status:'available',reason:'available',percent:comparison.actual}:
    readable && !period && bounds.start>=current.waitingFrom?{status:'pending',reason:'pending',percent:null}:
    !period?{status:'unknown',reason:'cycle',percent:null}:
    period.withheld.has(task.key)?{status:'unknown',reason:'incomplete',percent:null}:
    period.pending?.has(task.key)?{status:'pending',reason:'pending',percent:null}:period.usage.measure(bounds,period.work);
   if(comparison?.direction){
    weeklyActual.reason=comparison.direction;
    if(comparison.direction==='updated'||comparison.direction==='crossCycle'){weeklyActual.status='unknown';weeklyActual.percent=null;}
   }
   if(!unresolved?.missing.has(task.key)&&weeklyActual.reason!=='posting' && weeklyActual.percent==null && !comparisons.has(task.key)){
    const range=period?.summary.intervals.find(p=>bounds.start<p.toAt && (bounds.end??Infinity)>p.fromAt);
    if(range){weeklyActual.reason='interval';weeklyActual.toAt=range.toAt;}
   }
   return {id:task.key,sessionId:task.source,turnId:task.turn,title:task.title,startAt:task.start,endAt:task.end,status:task.status,overlap,
    ...(ready && bounds.status==='ended'?{endInferred:true}:{}),
    weeklyEstimate:reportedEstimate(task,estimates.get(task.key))??null,weeklyActual,
    ...(anchorId && reference.members.has(task.key)?{referenceAnchor:anchorId}:{}),
    ...(comparisons.has(task.key)?{weeklyComparison:comparisons.get(task.key)}:{}),
    tokens:task.tokenSample?.counts??null,fiveHour:delta('fiveHour'),weekly:delta('weekly')};
  };
  const display=ready&&this.display.project({now,source:selected,active,family,witnesses:replay?.witnesses,
   ordered,tasks:this.tasks,estimates,totals,comparisons,reference,periods,describe,retained,restored});
  // A retained subtotal can explain part of the visible window, but is
  // never an input to the solver or the independent weekly comparison.
  if(display?.extra){
   const owners=[...display.extra.values()].filter(g=>g.count);
   official.intervals=official.intervals.filter(i=>!owners.some(g=>g.fromAt<=i.fromAt&&g.toAt>=i.toAt));
   if(anchorId&&[...reference.members].some(key=>display.extra.has(key))){
    official.windowSummary=reference.value;
    delete official.reference;
    anchorId=null;
   }
  }
  const shown=display?.shown??ordered, render=display?.render??describe;
  if(ready){
   const visible=display?.extra?new Map([...comparisons,...display.extra]):comparisons;
   unresolved=unallocatedWindow(this.actual,selected,family,visible,periods,posting,floor,this.quietMs);
   if(unresolved?.amount>0)official.unallocated=unresolved.amount;
   // Resolve conditional amounts over the full view before pagination.
   // All accounting inputs and settled totals are final here.
   const conditional=lifetime||this.inferences.project({now,raw:this.actual,source:selected,active,family,
    groups:visible,periods,posting,floor,delay:this.quietMs,resets:this.timelines.resets,
    gap:unresolved,shown,render,window:window||priorWindow,
   complete:this.actual.complete.has(selected)||this.boundaryComplete.has(selected)});
   if(conditional){
    official.conditional=conditional;
    if(lifetime || active.status==='unavailable')inferred=new Set(conditional.ids);
   }
  }
  const limit=Number.isSafeInteger(page?.limit)?Math.max(1,Math.min(100,page.limit)):100;
  const offset=Number.isSafeInteger(page?.offset)?Math.max(0,Math.min(page.offset,shown.length-1)):0;
  const rounds=shown.slice(offset,offset+limit).map(render);
  // The owner can be on a discarded page. Carry its totals once, separately
  // from the per-turn readings, without fetching or retaining the older rows.
  const leading=rounds[0]?.weeklyComparison?.anchorId;
  const roundPage={offset,limit,total:shown.length};
  if(page && official.conditional){
   const quiet=quietPageGroup(shown,display?.shares??estimates,official.conditional,offset,rounds.length);
   if(quiet)roundPage.quietGroup=quiet;
  }
  if(page&&offset>0&&leading&&leading!==rounds[0].id){
   const owner=comparisons.get(leading)??display?.extra?.get(leading);
   if(owner?.count>1)roundPage.continuation=owner;
  }
  const summary=task=>task?(rounds.find(row=>row.id===task.key)??render(task)):null;
  return {scope:'account-quota-observed-turns',computedAt:now,windows,rounds,turnTotals:display?.header??totals,official,previousRound:rounds.find(r=>r.status!=='running')??null,
   ...(page?{roundPage,currentRound:summary(shown[0]),priorRound:summary(shown.find((task,index)=>index>0&&task.status!=='running'))}:{})};

 }

 // On upgrade the daily journal may still hold a previous complete view.
 // Replay only a matching run of verified readings, before daily compaction.
 // Nothing from this temporary ledger is used as an official observation.
 recoverDisplay(now,source){
  const active=this.actual.active.get(source), list=this.actual.history.get(source);
  if(!list?.length||active.stale)return;
  const day=86400000, start=Math.floor(now/day)*day;
  let point;
  for(let i=list.length-1;i>=0;i--){
   const p=list[i];
   if(p.at<start||p.scope!==active.scope||p.status!==active.status||p.createdAt!==active.createdAt||
      p.grouped!==active.grouped||p.percent!==active.percent||p.asOf>active.asOf)break;
   if(p.coveredFrom===0)point=p;
  }
  if(!point||point.at>=now||![...this.tasks.values()].some(t=>t.source===source&&t.boundaryOnly&&
     t.start>=point.at-quotaRetention))return;
  const at=point.at, replay=new QuotaLedger({now:()=>at,since:this.since,actualEnabled:true,quietMs:this.quietMs});
  replay.journal={boundarySince:this.journal.boundarySince};
  this.journal.restore(now,r=>{
   if((r.at??r.end??r.start??r.createdAt??0)<=at)replay.restore(r);
  });
  if(this.journal.error)return;
  replay.actual.activate(point);
  if(this.actual.complete.has(source))replay.actual.complete.add(source);
  replay.snapshot(at,source,{limit:1});
  const saved=replay.display.saved.get(source);
  if(saved&&saved.freeze<now&&now<=saved.until&&!this.display.saved.has(source)&&
     saved.rows.every(r=>r.tokens||r.weeklyEstimate?.stoppedZero))this.display.remember(saved);
  for(const [key,g] of replay.display.settled){
   if(g.freeze<now&&now<=g.until&&!this.display.settled.has(key))this.display.remember(g);
  }
 }
}

// Only inspect the outer envelope. Compactions and image results may contain
// copies of other events or several MiB of image data, never quota samples.
const recordHeader=/^\s*\{\s*(?:"timestamp"\s*:\s*"[^"\\]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(compacted|event_msg)"\s*,/;
const imageResult=/^\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"item_completed"\s*,(?:\s*"(?:thread_id|turn_id)"\s*:\s*"[^"\\]*"\s*,){0,2}\s*"item"\s*:\s*\{\s*"type"\s*:\s*"Extension"\s*,\s*"kind"\s*:\s*"image_gen\.generation"/;
function skipQuotaBody(head){
 const match=recordHeader.exec(head);
 return match && (match[1]==='compacted'||imageResult.test(head.slice(match[0].length)));
}

function quotaMetadata(line){
 const head=line.slice(0,512);
 return /"type"\s*:\s*"(?:token_usage_record|turn_context|task_started|task_complete|task_completed|turn_aborted|turn_failed|token_count)"/.test(head);
}

export class QuotaMonitor{
 constructor(home,{now=Date.now,reader=null,live=false,persist=false,backup=null,usageReader=null,usageEnabled=live&&threadUsageEnabled(home)}={}){
  this.home=home;this.now=now;this.journal=persist?new QuotaJournal(home,now(),backup):null;
  this.usageReader=usageReader??(usageEnabled?new ThreadUsageReader(home,{now}):null);
  this.pendingHistory=new Set();this.failedFiles=new Map();this.live=live;this.usageAt=-Infinity;this.usagePending=null;
  this.displayQueue=new Set();
  this.scanningAtQuery=new WeakSet();
  this.ledger=new QuotaLedger({now,since:this.journal?.since??now(),journal:this.journal,actualEnabled:!!this.usageReader});this.files=new Map();this.busy=false;this.closed=false;this.lastPoll=this.now();this.lastCompletedAt=null;this.errors=0;this.limited=false;
  this.reader=reader??new QuotaReader(home,{enabled:live});this.refreshing=null;this.lastAttempt=0;this.refreshError=null;this.refreshAt=null;
 }
 setAccountEnabled(enabled){
  if(this.closed || this.live===enabled)return;
  const previous=this.reader;
  this.live=enabled;
  this.reader=new QuotaReader(this.home,{enabled});
  this.refreshing=null;this.lastAttempt=0;this.refreshError=null;this.refreshAt=null;this.lastLimits=null;
  previous.stop();
  if(enabled)this.refresh(false).catch(()=>{});
  else if(this.usageReader)this.refreshUsage(null,false);
 }
 setUsageEnabled(enabled){
  if(this.closed || !!this.usageReader===enabled)return;
  const previous=this.usageReader;
  this.usageReader=enabled?new ThreadUsageReader(this.home,{now:this.now}):null;
  this.usagePending=null;this.usageAt=-Infinity;
  previous?.stop();
  this.ledger.actual.setEnabled(enabled);
  this.displayQueue.clear();
  if(enabled&&!this.refreshing)this.refreshUsage(this.live&&!this.refreshError?this.lastLimits:null,false);
 }
 cursor(offset,entry){
  return {offset,buffer:'',decoder:new StringDecoder('utf8'),dropping:offset>0,coveredFrom:offset?null:0,complete:false,
   forkCreatedAt:entry?.forked?entry.createdAt:null,inherited:false,latest:null};
 }
 sessionStatus(id){
  const file=this.files.get(id);
  return file?.complete&&!file.damaged?file.latest?.status??'unknown':'unknown';
 }
 sessionBoundary(id){
  const file=this.files.get(id);
  if(file?.complete&&file.scanned&&!file.damaged&&file.latest)return {offset:file.offset,task:file.latest};
 }
 damagedChunk(cursor){
  cursor.damaged=true;
  cursor.latest=null;
  cursor.coveredFrom=null;
  if(!cursor.archiveStamp){
   this.errors++;
   this.ledger.gap(this.lastPoll,this.now());
  }
 }
 consumeChunk(cursor,chunk,consume,metadataOnly){
  cursor.offset+=chunk.length;
  cursor.buffer+=cursor.decoder.write(chunk);
  let newline;
  while((newline=cursor.buffer.indexOf('\n'))>=0){
   const line=cursor.buffer.slice(0,newline);
   cursor.buffer=cursor.buffer.slice(newline+1);
   if(cursor.dropping){cursor.dropping=false;continue;}
   if(metadataOnly&&!quotaMetadata(line))continue;
   if(!/"(?:event_msg|response_item|token_usage_record|turn_context)"/.test(line))continue;
   try{
    const record=JSON.parse(line);
    if(record.type==='event_msg'&&record.payload){
     const p=record.payload;
     if(p.type==='task_started')cursor.inherited=inheritedStart(p,cursor.forkCreatedAt);
     if(!cursor.inherited)cursor.latest=taskTransition(cursor.latest,p,stamp(record.timestamp))??cursor.latest;
    }
    consume(record);
    // When the head was skipped, a terminal record closes any turn missing its start.
    if(cursor.coveredFrom===null && record.type==='event_msg' && ['task_complete','task_completed','turn_aborted','turn_failed'].includes(record.payload?.type)){
     cursor.coveredFrom=stamp(record.timestamp);
    }
   }catch{this.damagedChunk(cursor);}
  }
  if(cursor.buffer.length>2048 && (cursor.dropping || skipQuotaBody(cursor.buffer.slice(0,1024)) ||
     metadataOnly&&!quotaMetadata(cursor.buffer) ||
     /"type"\s*:\s*"response_item"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:custom_tool_call_output|function_call_output|image_generation_call)"/.test(cursor.buffer.slice(0,1024)))){
   cursor.buffer='';cursor.dropping=true;
  }
  if(cursor.buffer.length>2097152){
   const toolOutput=/"type"\s*:\s*"response_item"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:custom_tool_call_output|function_call_output)"/.test(cursor.buffer.slice(0,1024));
   if(!cursor.dropping&&!toolOutput)this.damagedChunk(cursor);
   cursor.buffer='';cursor.dropping=true;
  }
 }
 async readRange(handle,cursor,end,consume,metadataOnly=false){
  while(cursor.offset<end&&!this.closed){
   const bytes=Buffer.alloc(Math.min(131072,end-cursor.offset));
   const {bytesRead}=await handle.read(bytes,0,bytes.length,cursor.offset);
   if(!bytesRead)break;
   this.consumeChunk(cursor,bytes.subarray(0,bytesRead),consume,metadataOnly);
   await new Promise(resolve=>setImmediate(resolve));
  }
 }
 // Historical metadata is replayed in a separate ledger. Never rewind a live
 // counter or re-import old account balances when looking for missing turns.
 async recover(entries,selected) {
  const available=e=>{
   const file=this.files.get(e.id);
   return this.pendingHistory.has(e.id) && file?.complete && !(file.retryAt>this.now());
  };
  const wanted=entries.find(e=>e.id===selected && available(e)) ?? entries.find(available);
  if(!wanted)return;
  const {id,file}=wanted, live=this.files.get(id);
  if(!live?.complete)return;
  const scan=live.history??={cursor:this.cursor(0,wanted),ledger:new QuotaLedger({now:this.now})};
  scan.ledger.register(wanted,false);
  let handle;
  try{
   handle=await fs.promises.open(file,'r');
   const end=live.offset;
   const cursor=scan.cursor;
   await this.readRange(handle,cursor,Math.min(end,cursor.offset+16*1048576),record=>{
    if(record.type==='event_msg'&&record.payload?.type==='token_count')record.payload.rate_limits=null;
    scan.ledger.observe(id,record,wanted.isGuardianReview);
   },true);
   if(cursor.offset<end || this.closed)return;
   this.mergeHistory(id,scan.ledger);
   this.pendingHistory.delete(id);
   live.history=null;
   if(cursor.damaged)live.damaged=true;
   if(!cursor.damaged && cursor.coveredFrom===0 && !cursor.buffer && !cursor.dropping){
    live.damaged=false;
    live.coveredFrom=0;live.scanned=true;
    // A long-running turn may have started before the initial tail.
    // Adopt the replay only once it catches up with the live reader.
    live.latest=cursor.latest;live.inherited=cursor.inherited;
    const stat=await handle.stat();
    // The index is just a hint for unchanged files. The journal still owns
    // turn metadata, and a changed file always gets another bounded pass.
    if(this.journal && stat.size===end && !this.journal.error && scan.ledger.tasks.size &&
       [...scan.ledger.tasks.values()].every(t=>t.start>=this.ledger.since)){
     const index={type:'scan',source:id,size:end,mtime:stat.mtimeMs,at:this.now()};
     this.journal.append(index.at,index,index.at);
    }
   }
  }catch{
   this.errors++;live.history=null;live.damaged=true;live.retryAt=this.now()+5000;
   // A transient failure must be retried, not recorded as a completed scan.
   this.pendingHistory.add(id);
  }finally{await handle?.close();}
 }
 mergeHistory(id,history){
  const cutoff=this.ledger.boundaryFloor(this.now());
  for(const recovered of history.tasks.values()){
   if(recovered.end!==null && recovered.end<cutoff)continue;
   let task=this.ledger.tasks.get(recovered.key);
   if(!task){
    task={...recovered,tokenSample:null,tokenHistory:null,model:null,rootTurn:null,replayed:false};
    const latest=this.ledger.sources.get(id);
    if(!latest || latest.start<=task.start)this.ledger.sources.set(id,task);
    else if(task.end===null){task.end=latest.start;task.status='unknown';}
    this.ledger.tasks.set(task.key,task);
    this.ledger.recordTask({...task,end:null,status:'running'});
    if(task.end!==null)this.ledger.recordTask(task);
   }else if((task.end===null||task.status==='unknown')&&recovered.end!==null ||
            recovered.interrupted&&task.end===recovered.end&&!task.interrupted){
    Object.assign(task,{end:recovered.end,status:recovered.status,interrupted:recovered.interrupted});
    this.ledger.recordTask(task);
   }
   this.ledger.link(task,recovered.rootTurn,recovered.replayed);
   if(!task.model)this.ledger.saveModel(task,recovered.model);
   for(const p of recovered.tokenHistory?.values()??[])this.ledger.saveTokens(task,p.counts,p.origin,p.at);
  }
 }
 // Sequential decoding runs outside the poll loop. Publish only a complete
 // metadata pass, and never replay old account balances into the live feed.
 async scanArchive(entry,cursor){
  const history=new QuotaLedger({now:this.now});
  history.register(entry,false);
  try{
   await readCompressed(entry.file,chunk=>{
    if(this.closed || this.files.get(entry.id)!==cursor)throw new Error('Scan superseded');
    this.consumeChunk(cursor,chunk,r=>{
     if(r.type==='event_msg'&&r.payload?.type==='token_count')r.payload.rate_limits=null;
     history.observe(entry.id,r,entry.isGuardianReview);
    },true);
   });
   if(this.closed||this.files.get(entry.id)!==cursor)return;
   if(cursor.damaged||cursor.buffer||cursor.dropping||cursor.decoder.lastNeed)throw new Error('Incomplete archive');
   this.mergeHistory(entry.id,history);
   cursor.complete=cursor.scanned=true;
   this.failedFiles.delete(entry.id);
  }catch{
   cursor.damaged=true;
   cursor.retryAt=this.now()+30000;
  }
 }
 readArchive(entry,stat,selected){
  const stamp=stat.size+':'+stat.mtimeMs;
  let cursor=this.files.get(entry.id);
  if(!cursor&&!selected&&(entry.isGuardianReview||entry.mtime<this.ledger.boundaryFloor(this.now())))return;
  if(cursor?.archiveStamp!==stamp||cursor.retryAt<=this.now()){
   this.pendingHistory.delete(entry.id);
   this.ledger.index.delete(entry.id);
   cursor={...this.cursor(0,entry),archiveStamp:stamp,mtime:stat.mtimeMs};
   this.files.set(entry.id,cursor);
  }
  if(cursor.complete||cursor.loading||cursor.damaged)return;
  if(!selected&&this.archiveScans>=2)return;
  this.archiveScans=(this.archiveScans??0)+1;
  cursor.loading=this.scanArchive(entry,cursor).finally(()=>{this.archiveScans--;cursor.loading=null;});
 }
 async read(entry,selected=false){
  // A failed first stat has no cursor. Record lineage before I/O so that
  // the missing worker blocks only its own family, including nested workers.
  this.ledger.register(entry);
  let handle;try{
   const stat=await fs.promises.stat(entry.file);let cursor=this.files.get(entry.id);
   if(compressedLog(entry.file))return this.readArchive(entry,stat,selected);
   if(cursor?.archiveStamp){
    this.files.delete(entry.id);
    this.ledger.index.delete(entry.id);
    cursor=null;
   }
   const retry=cursor?.damaged && cursor.offset===stat.size && cursor.mtime!==stat.mtimeMs;
   const fresh=!cursor || retry, truncated=cursor&&stat.size<cursor.offset;
   if(fresh || truncated){
    if(truncated){
     this.ledger.gap(this.lastPoll,this.now());
     const task=this.ledger.sources.get(entry.id);
     if(task&&!finite(task.end)){task.end=this.now();task.status='unknown';this.ledger.recordTask(task);}
     this.ledger.sources.delete(entry.id);
     this.pendingHistory.delete(entry.id);
     this.ledger.index.delete(entry.id);
    }
    cursor={...this.cursor(Math.max(0,stat.size-1048576),entry),expanded:false};
    this.files.set(entry.id,cursor);
    this.ledger.legacyTokens.set(entry.id,new LegacyTokens(cursor.offset>0));
   }
   const expand=selected&&!cursor.expanded;
   if(expand){
    this.ledger.sources.delete(entry.id);
    const before=cursor.coveredFrom;
    const previous=this.sessionBoundary(entry.id);
    Object.assign(cursor,this.cursor(Math.max(0,stat.size-8*1048576),entry),{expanded:true});
    if(previous&&cursor.offset>0)cursor.latest=previous.task;
    if(before===0 && cursor.scanned)cursor.coveredFrom=0;
    this.ledger.legacyTokens.set(entry.id,new LegacyTokens(cursor.offset>0));
   }
   if(fresh||expand||truncated){
    const index=this.ledger.index.get(entry.id);
    if(!cursor.offset){
     cursor.scanned=true;
     this.pendingHistory.delete(entry.id);cursor.history=null;
    }else if(index?.size===stat.size&&index.mtime===stat.mtimeMs&&this.ledger.sources.has(entry.id)){
     cursor.coveredFrom=0;cursor.scanned=true;
     const task=this.ledger.sources.get(entry.id);
     if(!entry.forked)cursor.latest={turnId:task.turn,status:task.status,startedAt:task.start,endedAt:task.end};
    }else if(!cursor.scanned&&!entry.isGuardianReview&&(selected||entry.mtime>=this.ledger.boundaryFloor(this.now()))){
     this.pendingHistory.add(entry.id);
    }
   }
   if(stat.size>cursor.offset){
    cursor.complete=false;
    handle=await fs.promises.open(entry.file,'r');
    await this.readRange(handle,cursor,Math.min(stat.size,cursor.offset+(cursor.expanded?12:4)*1048576),
     r=>this.ledger.observe(entry.id,r,entry.isGuardianReview));
    if(cursor.offset<stat.size){this.errors++;this.ledger.gap(this.lastPoll,this.now());}
   }
   cursor.complete=cursor.offset===stat.size && !cursor.buffer && !cursor.dropping;
   cursor.mtime=stat.mtimeMs;
   this.failedFiles.delete(entry.id);
  }catch{
   if(!entry.isGuardianReview)this.failedFiles.set(entry.id,entry.mtime);
   const cursor=this.files.get(entry.id);
   if(cursor)cursor.complete=false;
   this.errors++;this.ledger.gap(this.lastPoll,this.now());
  }finally{await handle?.close();}
 }
 async poll(entries,selected=null){
  if(this.busy||this.closed)return;this.busy=true;const at=this.now();this.errors=0;
  // Discovery caps each category independently, newest first. Hitting
  // a cap outside the retained history cannot displace recent evidence.
  const floor=this.ledger.boundaryFloor(at),counts=[0,0,0];
  for(const e of entries)if(!finite(e.mtime)||e.mtime>=floor)
   counts[e.isGuardianReview?2:e.isWorkAgent?1:0]++;
  this.limited=counts.some(n=>n>=500);
  if(at-this.lastPoll>10000||at<this.lastPoll)this.ledger.gap(Math.min(at,this.lastPoll),Math.max(at,this.lastPoll));
  if(this.live&&!this.lastCompletedAt&&!this.lastAttempt)this.refresh(false).catch(()=>{});
  try{for(let i=0;i<entries.length&&!this.closed;i+=4)await Promise.allSettled(entries.slice(i,i+4).map(e=>this.read(e,e.id===selected)));if(this.pendingHistory.size&&!this.closed)await this.recover(entries,selected);
   this.ledger.actual.complete.clear();
   this.ledger.boundaryComplete.clear();
   const {incomplete}=this.familyIssues();
   for(const entry of entries){
    const file=this.files.get(entry.id);
    if(entry.originalId!==entry.id || !file?.complete || !file.scanned || file.coveredFrom!==0 ||
       this.journal?.error || incomplete.has(entry.id))continue;
    const point=this.ledger.actual.active.get(entry.id);
    if(this.scanningAtQuery.delete(point))this.ledger.actual.confirmLocalCoverage(point,this.now());
    if(entry.createdAt>=this.ledger.since){
     if(entry.createdAt>=at-quotaRetention)this.ledger.actual.complete.add(entry.id);
     else if(entry.createdAt>=floor)this.ledger.boundaryComplete.add(entry.id);
    }
   }
   this.lastCompletedAt=this.now();
   this.ledger.display.expire(this.lastCompletedAt);
   this.ledger.inferences.expire(this.lastCompletedAt);
   // At most one other session per poll. Use the same verified view as a
   // foreground request without selecting a session or querying the provider.
   for(const source of this.displayQueue){
    if(incomplete.has(source))continue;
    this.displayQueue.delete(source);
    this.ledger.snapshot(this.lastCompletedAt,source,{limit:1});
    break;
   }
  }finally{this.lastPoll=at;this.busy=false;}
  const now=this.now(),boundary=this.ledger.lastBoundary;
  const boundaryDue=boundary>this.lastAttempt&&now-boundary<=endGrace&&now-this.lastAttempt>=3000;
  this.entries=entries;this.selected=selected;
  const reset=this.ledger.samples.weekly.at(-1)?.resetAt;
  const renewalDue=finite(reset)&&now>=reset&&this.lastAttempt<reset;
  // A session-only configuration must never trigger an account request.
  if(this.usageReader&&!this.live&&this.reader.enabled===false)this.refreshUsage(null,false);
  else if(this.live&&(this.refreshAt||this.refreshError)&&this.usageAt===-Infinity&&!this.refreshing)this.refreshUsage(this.refreshError?null:this.lastLimits,false);
  if(!this.closed&&this.reader.enabled!==false&&(boundaryDue||renewalDue||now-this.lastAttempt>=60000))this.refresh(false).catch(()=>{});
 }
 refreshUsage(limits,manual){
  if(!this.usageReader||this.closed||!this.entries?.length||this.usagePending||this.now()-this.usageAt<(manual?30000:300000))return;
  this.usageAt=this.now();
  const actual=this.ledger.actual,reader=this.usageReader;
  const current=()=>!this.closed&&this.usageReader===reader;
  const {incomplete,failed}=this.familyIssues(),scanning=new Set();
  const coverage=source=>{
   const cursor=this.files.get(source);
   if(cursor&&incomplete.has(source)&&!failed.has(source))scanning.add(source);
   return !incomplete.has(source) && cursor?.complete && cursor.coveredFrom!==null ? Math.max(cursor.coveredFrom,actual.truncatedAt??0) : null;
  };
  // The ranking request must never delay the account refresh or the JSONL polling loop.
  let scopes;
  this.usagePending=reader.read(this.entries,this.selected,limits,coverage,verified=>{scopes=verified;},this.lastLimits?.planType)
   .then(points=>{
    if(!current())return;
    const now=this.now();
    actual.update(points,now,limits?.planType?null:scopes,this.reader.enabled===false);
    for(const p of points)if(scanning.has(p.source)&&p.coveredFrom===null&&actual.active.get(p.source)===p)
     this.scanningAtQuery.add(p);
    if(!this.journal)return;
    this.displayQueue.clear();
    for(const t of this.ledger.tasks.values()){
     if(t.internal||!finite(t.end)||t.end<now-quotaRetention)continue;
     const p=actual.active.get(t.source);
     if(!p||p.provisional||p.stale||!finite(p.percent))continue;
     // A rolling or unknown-cycle reading can need an earlier witness
     // even if the first task itself is not approaching expiry yet.
     if(p.status==='partial'||p.cycle===null||t.start<=now-quotaRetention+86400000)
      this.displayQueue.add(t.source);
    }
   })
   .catch(()=>{if(current())actual.failed(scopes,this.now());})
   .finally(()=>{if(current())this.usagePending=null;});
 }
 refresh(manual=true){
  if(this.refreshing)return this.refreshing;if(this.closed)return Promise.resolve(false);
  if(this.reader.enabled===false){
   if(!this.usageReader)return Promise.resolve(false);
   this.lastAttempt=this.now();this.refreshUsage(null,manual);return Promise.resolve(true);
  }
  const reader=this.reader;
  this.lastAttempt=this.now();
  this.refreshing=(async()=>{
   let current=null;
   try{
    const result=await reader.read();if(this.closed||reader!==this.reader)return false;
    const limits=result?.rateLimitsByLimitId?.codex??result?.rateLimits;
    if(!limits||!['primary','secondary'].some(k=>Object.hasOwn(limits,k))){this.refreshError='unavailable';return false;}
    this.ledger.quota(limits,this.now(),'official',this.lastAttempt);current=limits;this.lastLimits=limits;this.refreshError=null;this.refreshAt=this.now();return true;
   }catch(error){if(reader!==this.reader||this.closed)return false;this.refreshError=['not-found','disabled','timeout','unavailable'].includes(error.message)?error.message:'unavailable';return false;}
   finally{if(reader===this.reader){this.refreshing=null;this.refreshUsage(current,manual);}}
  })();
  return this.refreshing;
 }
 // Reuse already-read local task metadata; following needs no extra file scans or quota request.
 sessionStarts(){
  const starts=new Map(),cutoff=this.now()-quotaRetention;
  for(const task of this.ledger.tasks.values()){
   if(task.internal || (finite(task.end)&&task.end<cutoff))continue;
   if(finite(task.start)&&task.start>(starts.get(task.source)??-Infinity))starts.set(task.source,task.start);
  }
  return starts;
 }
 // A cached parent reading alone cannot prove that all workers have been read.
 familyIssues(){
  const incomplete=new Set(),failed=new Set();
  const block=(id,set)=>{
   for(let source=id;source&&!set.has(source);source=this.ledger.parents.get(source)?.parent)set.add(source);
  };
  const floor=this.ledger.boundaryFloor(this.now());
  for(const [id,mtime] of this.failedFiles)if(!finite(mtime)||mtime>=floor)block(id,failed);
  for(const [id,file] of this.files){
   if(finite(file.mtime)&&file.mtime<floor&&!this.failedFiles.has(id))continue;
   if(file.damaged)block(id,failed);
   if(!file.complete||this.pendingHistory.has(id))block(id,incomplete);
  }
  for(const id of failed)incomplete.add(id);
  return {incomplete,failed};
 }
 windowReady(selected,issues=this.familyIssues()){
  return !(this.busy&&!this.lastCompletedAt) && !issues.incomplete.has(selected);
 }
 snapshot(selected=null,page=null){
  const issues=this.familyIssues();
  const ready=this.windowReady(selected,issues);
  return {...this.ledger.snapshot(this.now(),selected,page,ready,ready),
   historyPending:this.pendingHistory.size+(this.archiveScans??0),journalError:!!this.journal?.error,collecting:this.busy&&!this.lastCompletedAt,
   lastCompletedAt:this.lastCompletedAt,readErrors:this.errors||(issues.failed.has(selected)?1:0),limited:this.limited,observedSessions:this.files.size,
   refreshing:!!this.refreshing,accountEnabled:this.reader.enabled!==false,refreshAvailable:this.reader.enabled!==false||!!this.usageReader,
   refreshError:this.refreshError,refreshAt:this.refreshAt};
 }
 stop(){this.closed=true;this.reader.stop();this.usageReader?.stop();}
}
