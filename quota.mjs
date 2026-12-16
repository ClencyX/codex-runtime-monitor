import fs from 'node:fs';
import {StringDecoder} from 'node:string_decoder';
import {QuotaReader} from './quota-reader.mjs';
import {boundaryAge, endGrace, measureTurn, turnSeries} from './quota-turns.mjs';
import {weeklyAccounting} from './quota-estimate.mjs';
import {QuotaJournal} from './quota-journal.mjs';
import {reconcileUsage} from './quota-reconcile.mjs';
import {ActualUsage,turnTotals} from './quota-actual.mjs';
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

// Quota snapshots are account-wide observations, never per-turn billing data.
export class QuotaLedger{
 constructor({now=Date.now,since=now(),journal=null,actualEnabled=false}={}){
  this.actual=new ActualUsage(actualEnabled,journal);
  this.now=now;this.since=since;this.journal=journal;this.samples={fiveHour:[],weekly:[]};
  this.parents=new Map();this.index=new Map();
  this.tasks=new Map();this.sources=new Map();this.legacyTokens=new Map();this.gaps=[];this.sequence=0;this.lastBoundary=-Infinity;
  this.keys={fiveHour:new Set(),weekly:new Set()};this.timelines=null;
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
   if(identifier(record.source)&&finite(record.size)&&finite(record.mtime)&&record.at>=this.now()-8*86400000)this.index.set(record.source,record);
  }else if(record.type==='parent'){
   this.register(record,false);
  }else if(record.type==='turn-link'){
   this.link(this.tasks.get(record.source+':'+record.turn),record.rootTurn,record.replayed,false);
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
   if(existing&&finite(existing.end)&&end===null)return;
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
   const status=['task_complete','task_completed'].includes(p.type)?'completed':'terminated';
   const interrupted=p.type==='turn_aborted' && p.reason==='interrupted';
   if(task&&at>=task.start&&(task.end!==at||task.status!==status||!!task.interrupted!==interrupted)){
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
 snapshot(now=this.now(),selected=null,page=null){
  const cutoff=now-8*86400000;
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
   this.timelines={balances,turns,oldest};this.estimates=null;
  }
  this.gaps=this.gaps.filter(([,b])=>b>=cutoff).slice(-2000);
  for(const [key,task] of this.tasks)if(finite(task.end)&&task.end<cutoff){this.tasks.delete(key);this.estimates=null;}
  if(this.tasks.size>12000){
   const keep=[...this.tasks.values()].sort((a,b)=>b.start-a.start).slice(0,10000);
   this.tasks=new Map(keep.map(t=>[t.key,t]));
   this.actual.truncatedAt=now;this.estimates=null;
  }
  const {balances:series,turns:turnPoints}=this.timelines;
  const windows=Object.fromEntries(Object.keys(kinds).map(k=>{const p=series[k].at(-1);return [k,p?{available:p.available,usedPercent:p.used,remainingPercent:p.available?100-p.used:null,updatedAt:p.at,resetAt:p.resetAt,source:p.origin,status:!p.available?'unavailable':now>=p.resetAt?'reset-pending':now-p.at>freshMs?'stale':'ready'}:null];}));
  if(!this.estimates){
   this.accounting=weeklyAccounting(turnPoints.weekly,this.tasks,this.parents);
   this.estimates=this.accounting.shares;
  }
  const {visible:tasks,roots,intervals}=this.accounting;
  const activity=tasks.concat([...this.tasks.values()].filter(t=>t.internal));
  const ordered=tasks.filter(t=>!t.internal&&(!selected||t.source===selected)).sort((a,b)=>b.start-a.start||a.key.localeCompare(b.key));
  const selectedTurns=selected?intervals.filter(t=>t.source===selected):intervals;
  const comparisons=this.actual.comparisons(selectedTurns,this.estimates);
  const official=this.actual.summary(selected,selectedTurns,comparisons);
  // Pick the newest qualifying row before paging, using the table's order.
  const reference=this.actual.reference(selected,selectedTurns,this.estimates,comparisons,official);
  this.actual.rollingComparisons(selected,selectedTurns,this.estimates,comparisons,official,cutoff);
  reconcileUsage(this.actual,selected,selectedTurns,this.estimates,this.accounting.calibration.byTurn,comparisons,official,cutoff);
  // A forward inference can cover the newest rows. Keep the window totals
  // above the table rather than repeating them over the same turns.
  const overlaps=reference && ordered.some(t=>reference.members.has(t.key) && comparisons.has(t.key));
  const anchorId=reference && !overlaps && ordered.find(t=>reference.members.has(t.key))?.key;
  if(overlaps)official.windowSummary=reference.value;
  if(anchorId)official.reference={...reference.value,anchorId};
  const table=this.actual.tableSummary(selected,selectedTurns,this.estimates,comparisons,reference,cutoff);
  if(table)official.table=table;
  const totals=turnTotals(ordered,this.estimates,comparisons);
  const limit=Number.isSafeInteger(page?.limit)?Math.max(1,Math.min(100,page.limit)):100;
  const offset=Number.isSafeInteger(page?.offset)?Math.max(0,Math.min(page.offset,ordered.length-1)):0;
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
   const weeklyActual=this.actual.measure(bounds,selectedTurns);
   const comparison=comparisons.get(task.key);
   if(comparison?.direction){
    weeklyActual.reason=comparison.direction;
    if(comparison.direction==='updated'){weeklyActual.status='unknown';weeklyActual.percent=null;}
   }
   if(weeklyActual.percent==null && !comparisons.has(task.key)){
    const range=official.intervals.find(p=>bounds.start<p.toAt && (bounds.end??Infinity)>p.fromAt);
    if(range){weeklyActual.reason='interval';weeklyActual.toAt=range.toAt;}
   }
   return {id:task.key,sessionId:task.source,turnId:task.turn,title:task.title,startAt:task.start,endAt:task.end,status:task.status,overlap,
    weeklyEstimate:this.estimates.get(task.key)??null,weeklyActual,
    ...(anchorId && reference.members.has(task.key)?{referenceAnchor:anchorId}:{}),
    ...(comparisons.has(task.key)?{weeklyComparison:comparisons.get(task.key)}:{}),
    tokens:task.tokenSample?.counts??null,fiveHour:delta('fiveHour'),weekly:delta('weekly')};
  };
  const rounds=ordered.slice(offset,offset+limit).map(describe);
  // The owner can be on a discarded page. Carry its totals once, separately
  // from the per-turn readings, without fetching or retaining the older rows.
  const leading=rounds[0]?.weeklyComparison?.anchorId;
  const roundPage={offset,limit,total:ordered.length};
  if(page&&offset>0&&leading&&leading!==rounds[0].id){
   const owner=comparisons.get(leading);
   if(owner?.count>1)roundPage.continuation=owner;
  }
  const summary=task=>task?(rounds.find(row=>row.id===task.key)??describe(task)):null;
  return {scope:'account-quota-observed-turns',computedAt:now,windows,rounds,turnTotals:totals,official,previousRound:rounds.find(r=>r.status!=='running')??null,
   ...(page?{roundPage,currentRound:summary(ordered[0]),priorRound:summary(ordered.find((task,index)=>index>0&&task.status!=='running'))}:{})};

 }
}

function quotaMetadata(line){
 const head=line.slice(0,512);
 return /"type"\s*:\s*"(?:token_usage_record|turn_context|task_started|task_complete|task_completed|turn_aborted|turn_failed|token_count)"/.test(head);
}

export class QuotaMonitor{
 constructor(home,{now=Date.now,reader=null,live=false,persist=false,usageReader=null,usageEnabled=live&&threadUsageEnabled(home)}={}){
  this.home=home;this.now=now;this.journal=persist?new QuotaJournal(home,now()):null;
  this.usageReader=usageReader??(usageEnabled?new ThreadUsageReader(home,{now}):null);
  this.pendingHistory=new Set();this.live=live;this.usageAt=-Infinity;this.usagePending=null;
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
  if(enabled&&!this.refreshing)this.refreshUsage(this.live&&!this.refreshError?this.lastLimits:null,false);
 }
 cursor(offset){
  return {offset,buffer:'',decoder:new StringDecoder('utf8'),dropping:offset>0,coveredFrom:offset?null:0,complete:false};
 }
 async readRange(handle,cursor,end,consume,metadataOnly=false){
  while(cursor.offset<end&&!this.closed){
   const bytes=Buffer.alloc(Math.min(131072,end-cursor.offset));
   const {bytesRead}=await handle.read(bytes,0,bytes.length,cursor.offset);
   if(!bytesRead)break;
   cursor.offset+=bytesRead;
   cursor.buffer+=cursor.decoder.write(bytes.subarray(0,bytesRead));
   let newline;
   while((newline=cursor.buffer.indexOf('\n'))>=0){
    const line=cursor.buffer.slice(0,newline);
    cursor.buffer=cursor.buffer.slice(newline+1);
    if(cursor.dropping){cursor.dropping=false;continue;}
    if(metadataOnly&&!quotaMetadata(line))continue;
    if(!/"(?:event_msg|response_item|token_usage_record|turn_context)"/.test(line))continue;
    try{
     const record=JSON.parse(line);
     consume(record);
     // When the head was skipped, a terminal record closes any turn missing its start.
     if(cursor.coveredFrom===null && record.type==='event_msg' && ['task_complete','task_completed','turn_aborted','turn_failed'].includes(record.payload?.type)){
      cursor.coveredFrom=stamp(record.timestamp);
     }
    }catch{cursor.coveredFrom=null;this.errors++;this.ledger.gap(this.lastPoll,this.now());}
   }
   if(cursor.buffer.length>2048 && (cursor.dropping || metadataOnly&&!quotaMetadata(cursor.buffer) ||
      /"type"\s*:\s*"response_item"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:custom_tool_call_output|function_call_output|image_generation_call)"/.test(cursor.buffer.slice(0,1024)))){
    cursor.buffer='';cursor.dropping=true;
   }
   if(cursor.buffer.length>2097152){
    const toolOutput=/"type"\s*:\s*"response_item"\s*,\s*"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:custom_tool_call_output|function_call_output)"/.test(cursor.buffer.slice(0,1024));
    if(!cursor.dropping&&!toolOutput){cursor.coveredFrom=null;this.errors++;this.ledger.gap(this.lastPoll,this.now());}
    cursor.buffer='';cursor.dropping=true;
   }
   await new Promise(resolve=>setImmediate(resolve));
  }
 }
 // Historical metadata is replayed in a separate ledger. Never rewind a live
 // counter or re-import old account balances when looking for missing turns.
 async recover(entries,selected) {
  const wanted=entries.find(e=>e.id===selected && this.pendingHistory.has(e.id)&&this.files.get(e.id)?.complete) ??
   entries.find(e=>this.pendingHistory.has(e.id)&&this.files.get(e.id)?.complete);
  if(!wanted)return;
  const {id,file}=wanted, live=this.files.get(id);
  if(!live?.complete)return;
  const scan=live.history??={cursor:this.cursor(0),ledger:new QuotaLedger({now:this.now})};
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
   const cutoff=this.now()-8*86400000;
   for(const recovered of scan.ledger.tasks.values()){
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
   this.pendingHistory.delete(id);
   live.history=null;
   if(cursor.coveredFrom===0 && !cursor.buffer && !cursor.dropping){
    live.coveredFrom=0;live.scanned=true;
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
   this.errors++;live.history=null;
   this.pendingHistory.delete(id);
  }finally{await handle?.close();}
 }
 async read(entry,selected=false){
  let handle;try{
   const stat=await fs.promises.stat(entry.file);let cursor=this.files.get(entry.id);
   const fresh=!cursor, truncated=cursor&&stat.size<cursor.offset;
   if(fresh || truncated){
    if(truncated){
     this.ledger.gap(this.lastPoll,this.now());
     const task=this.ledger.sources.get(entry.id);
     if(task&&!finite(task.end)){task.end=this.now();task.status='unknown';this.ledger.recordTask(task);}
     this.ledger.sources.delete(entry.id);
     this.pendingHistory.delete(entry.id);
     this.ledger.index.delete(entry.id);
    }
    this.ledger.register(entry);
    cursor={...this.cursor(Math.max(0,stat.size-1048576)),expanded:false};
    this.files.set(entry.id,cursor);
    this.ledger.legacyTokens.set(entry.id,new LegacyTokens(cursor.offset>0));
   }
   const expand=selected&&!cursor.expanded;
   if(expand){
    this.ledger.sources.delete(entry.id);
    const before=cursor.coveredFrom;
    Object.assign(cursor,this.cursor(Math.max(0,stat.size-8*1048576)),{expanded:true});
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
    }else if(!cursor.scanned&&!entry.isGuardianReview&&(selected||entry.mtime>=this.now()-8*86400000)){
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
  }catch{
   const cursor=this.files.get(entry.id);
   if(cursor)cursor.complete=false;
   this.errors++;this.ledger.gap(this.lastPoll,this.now());
  }finally{await handle?.close();}
 }
 async poll(entries,selected=null){
  if(this.busy||this.closed)return;this.busy=true;const at=this.now();this.errors=0;this.limited=entries.filter(e=>!e.isGuardianReview).length>=500||entries.filter(e=>e.isGuardianReview).length>=500;
  if(at-this.lastPoll>10000||at<this.lastPoll)this.ledger.gap(Math.min(at,this.lastPoll),Math.max(at,this.lastPoll));
  if(this.live&&!this.lastCompletedAt&&!this.lastAttempt)this.refresh(false).catch(()=>{});
  try{for(let i=0;i<entries.length&&!this.closed;i+=4)await Promise.allSettled(entries.slice(i,i+4).map(e=>this.read(e,e.id===selected)));if(this.pendingHistory.size&&!this.closed)await this.recover(entries,selected);
   this.ledger.actual.complete.clear();
   for(const entry of entries){
    const file=this.files.get(entry.id);
    if(entry.originalId===entry.id && entry.createdAt>=Math.max(this.ledger.since,at-8*86400000) &&
       file?.complete && file.scanned && file.coveredFrom===0 && !this.journal?.error &&
       !entries.some(e=>e.parentId===entry.id && !e.isGuardianReview && this.pendingHistory.has(e.id))){
     this.ledger.actual.complete.add(entry.id);
    }
   }
   this.lastCompletedAt=this.now();}finally{this.lastPoll=at;this.busy=false;}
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
  const coverage=source=>{
   const cursor=this.files.get(source);
   return cursor?.complete && cursor.coveredFrom!==null ? Math.max(cursor.coveredFrom,actual.truncatedAt??0) : null;
  };
  // The ranking request must never delay the account refresh or the JSONL polling loop.
  let scopes;
  this.usagePending=reader.read(this.entries,this.selected,limits,coverage,verified=>{scopes=verified;},this.lastLimits?.planType)
   .then(points=>{if(current())actual.update(points,this.now(),limits?.planType?null:scopes,this.reader.enabled===false);})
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
  const starts=new Map();for(const task of this.ledger.tasks.values())if(!task.internal&&finite(task.start)&&task.start>(starts.get(task.source)??-Infinity))starts.set(task.source,task.start);
  return starts;
 }
 snapshot(selected=null,page=null){return {...this.ledger.snapshot(this.now(),selected,page),historyPending:this.pendingHistory.size,journalError:!!this.journal?.error,collecting:this.busy&&!this.lastCompletedAt,lastCompletedAt:this.lastCompletedAt,readErrors:this.errors,limited:this.limited,observedSessions:this.files.size,refreshing:!!this.refreshing,accountEnabled:this.reader.enabled!==false,refreshAvailable:this.reader.enabled!==false||!!this.usageReader,refreshError:this.refreshError,refreshAt:this.refreshAt};}
 stop(){this.closed=true;this.reader.stop();this.usageReader?.stop();}
}
