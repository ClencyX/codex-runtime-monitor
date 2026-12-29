(function(root){
 'use strict';
 const actualReason={
  unavailable:'该会话暂无官方读数',error:'官方会话用量查询失败',interval:'本轮仅有时段差值，见上方时段明细',
  disabled:'未启用官方会话用量查询',coverage:'本机会话记录不完整',baseline:'缺少本轮开始前的官方会话读数',
  cycle:'周额度周期或统计口径不一致',ambiguous:'两次读数之间包含多轮任务',
  incomplete:'官方会话用量数据不完整',correction:'官方会话读数发生变化，无法确认本轮用量',
  pending:'等待官方数据覆盖本轮',available:'本轮前后两次官方会话读数之差'
 };
 function officialSummary(official,t,format,date){
  if(!official?.enabled)return t(actualReason.disabled);
  const status={loading:'正在查询官方会话用量',error:'官方会话用量查询失败',unavailable:'该会话暂无官方读数',partial:'数据不完整'};
  const parts=[];
  const state=official.stale?official.cachedStatus:official.status;
  if(official.sessionReading){
    const latest=official.sessionReading;
    if(Number.isFinite(latest.percent))parts.push(t('官方会话累计')+' '+format(latest.percent));
    if(latest.asOf)parts.push(t('统计截至')+' '+date(latest.asOf));
    parts.push(t('账户查询已关闭，分组使用已核实的缓存'));
    return parts.join(' · ');
   }
   if(official.stale)parts.push(t('刷新失败，显示本地缓存'));
  if(['available','partial'].includes(state)&&Number.isFinite(official.percent))parts.push(t('官方会话累计')+' '+format(official.percent));
  if(status[state])parts.push(t(status[state]));
  if(!parts.length)parts.push(t(status.unavailable));
  if(official.grouped)parts.push(t('按主从会话查询'));
  if(state==='unavailable'||state==='partial'){
   if(Number.isFinite(official.lastPercent))parts.push(t('上次有效累计')+' '+format(official.lastPercent));
  }
  if(official.historical&&Number.isFinite(official.percent))parts.push(t('历史累计，未计入本周新增'));
  if(official.provisional)parts.push(t('暂缺周额度周期，未参与结算'));
  if(official.asOf)parts.push(t('本批统计截至')+' '+date(official.asOf));
  const quiet=official.quiet;
  if(quiet?.tier===0)parts.push(t('本批尚未静置满 6 小时，不参与精确结算'));
  if(quiet?.tier===1)parts.push(t('本批已静置满 6 小时，仍可能补录'));
  if(quiet?.tier===2)parts.push(t('本批已静置满 8 小时或经后续同范围读数确认'));
  if(quiet?.settledAsOf && quiet.settledAsOf!==official.asOf)
   parts.push(t('结算依据截至')+' '+date(quiet.settledAsOf));
  if(official.validAt && (official.validAt!==official.asOf || state!=='available'))parts.push(t('最近有效截至')+' '+date(official.validAt));
  if(official.fetchedAt)parts.push(t(official.stale?'刷新失败时间':'本次查询')+' '+date(official.fetchedAt));
  return parts.join(' · ');
 }
 function rollingLabel(policy,t){
  const minutes=policy.lookbackMinutes;
  return t('暂按回看 {h} 小时 {m} 分钟、入账延迟 {d} 分钟推算')
   .replace('{h}',Math.floor(minutes/60)).replace('{m}',minutes%60).replace('{d}',policy.delayMinutes);
 }
 function estimateCoverage(known,count,incomplete,t){
  const text=t('已有预估 {k}/{n} 轮').replace('{k}',known).replace('{n}',count);
  return incomplete?text+' · '+t('其中 {n} 轮为部分预估').replace('{n}',incomplete):text;
 }
 function referenceNote(ref,t,date){
  const label=ref.kind==='partial'?rollingLabel(ref,t):t('历史累计');
  const parts=[label+' '+date(ref.fromAt)+' – '+date(ref.toAt),
   estimateCoverage(ref.known,ref.count,ref.incomplete,t)];
  if(ref.kind==='historical')parts.push(ref.assigned?
   t('已计入会话合计，未计入本周新增'):t('仅供对照，未计入会话合计'));
  if(ref.excluded)parts.push(t('另有 {n} 轮跨界或未确认').replace('{n}',ref.excluded));
  return parts.join(' · ');
 }
 const groupKey=row=>row?.weeklyComparison?.anchorId??row?.referenceAnchor??row?.weeklyActual?.anchorId;
 // Row spans cover only the rendered portion of a group, never a different session.
 function visibleSpan(records,i){
  const key=groupKey(records[i]);
  if(!key || records[i].weeklyComparison?.count===1)return 1;
  if(records[i].id!==key && groupKey(records[i-1])===key)return 0;
  let j=i+1;
  while(groupKey(records[j])===key && records[j].id!==key)j++;
  return j-i;
 }
 // A clipped block needs the full-view estimate and continuity check from
 // this page's snapshot. Never substitute a sum of just the visible shares.
 function quietGroup(records,ids,actual,part){
  const first=records.findIndex(row=>ids.has(row.id)),count=ids.size;
  const span=part?.span??count;
  if(first<0 || first+span>records.length || (part && (part.first!==first || span<1 || span>=count)))return;
  const remaining=new Set(ids);
  let amount=0,known=0,incomplete=0,pending=false;
  for(let i=first;i<first+span;i++){
   const row=records[i],reason=row.weeklyActual?.reason,share=row.weeklyEstimate;
   if(!remaining.delete(row.id)||groupKey(row)||(reason!=='unallocated'&&reason!=='incomplete'))return;
   if(part)continue;
   if(share?.pending)pending=true;
   if(!Number.isFinite(share?.percent)||share.percent<0)continue;
   amount+=share.percent;
   known++;
   if(share.partial||share.pending)incomplete++;
  }
  if(part)return {first,span,count,actual,estimate:part.estimate};
  // Use the same unrounded row shares as the header, including recorded zeros.
  const estimate=known && (known<count||incomplete)?
   {subtotal:amount,known,incomplete}:{percent:known?amount:null,pending};
  return {first,span,count,actual,estimate};
 }
 function addTotal(cell,text,t,label='合计'){
  const line=root.document.createElement('strong');
  line.className='quota-total';
  line.textContent=label?t(label)+' '+text:text;
  cell.appendChild(line);
 }
 function addKnownTotal(cell,text,t){
  const label=root.document.createElement('small');
  label.className='quota-ref-label';
  label.textContent=t('已知合计');
  cell.appendChild(label);
  addTotal(cell,text,t,null);
 }
 function bindQuotaHelp(get){
  const host=get('quota-help'),button=get('quota-help-button'),popup=get('quota-help-popup');
  if(!button?.addEventListener)return;
  function place(){
   const r=button.getBoundingClientRect();
   const above=r.top,below=root.innerHeight-r.bottom;
   const down=above<350&&below>above;
   popup.classList.toggle('below',down);
   popup.style.setProperty('--help-space',Math.max(64,(down?below:above)-20)+'px');
  }
  function show(){
   if(!popup.hidden)return;
   popup.hidden=false;button.setAttribute('aria-expanded','true');
   place();popup.firstElementChild.scrollTop=0;
   root.addEventListener('resize',place);
   root.addEventListener('scroll',place);
  }
  function close(){
   if(popup.hidden)return;
   popup.hidden=true;button.setAttribute('aria-expanded','false');
   root.removeEventListener('resize',place);
   root.removeEventListener('scroll',place);
  }
  button.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch')show();});
  host.addEventListener('pointerleave',e=>{if(e.pointerType!=='touch')close();});
  button.addEventListener('focus',()=>{if(button.matches(':focus-visible'))show();});
  button.addEventListener('click',e=>{if(e.pointerType==='touch'&&!popup.hidden)close();else show();});
  host.addEventListener('focusout',e=>{if(!host.contains(e.relatedTarget))close();});
  root.document.addEventListener('pointerdown',e=>{if(!host.contains(e.target))close();});
  root.document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!popup.hidden)close();});
 }
 function comparisonEstimate(group,format,t){
  const total=group.estimate;
  const amount=total?.subtotal??total?.percent;
  const valid=Number.isFinite(amount)&&amount>=0&&!total.pending;
  const knownOnly=total?.subtotal!=null||group.retained||group.direction==='initial'||group.direction==='updated'||
    group.direction==='crossCycle'&&(total?.known<group.count||total?.incomplete>0);
  const coverage=knownOnly?estimateCoverage(total.known,group.count,total.incomplete,t):'';
  return {valid,amount,knownOnly,coverage,estimated:valid?'*'+format(amount):total?.pending?t('待结算'):'—'};
 }
 // A settled subset alone can establish a shortfall. Never promote the
 // subtotal to a full comparison or infer missing shares from visible rows.
 function postingNotice(group,format,t){
  const {estimate:e,actual,settledEstimate:settled}=group;
  if(!(group.count>1)||group.retained||group.direction==='reverse'||!Number.isFinite(actual)||actual<0)return null;
  if(!settled&&(!e||e.pending||e.partial||e.incomplete))return null;
  const amount=settled?settled.percent:e.subtotal??e.percent;
  const count=settled?settled.count:e.known??group.count;
  if(!(count>0&&count<=group.count)||!Number.isFinite(amount)||
     amount<=Math.max(2*actual,actual+0.02)+1e-9)return null;
  const basis=count<group.count?t('仅统计已结算的 {k}/{n} 轮，预估合计 {value}。')
   .replace('{k}',count).replace('{n}',group.count).replace('{value}','*'+format(amount))+'\n':'';
  if(group.possibleCrossPosting)return {label:t('可能存在跨组补录'),tip:basis+
   t('本组实际周耗偏低，后续分组偏高，会话实际合计与已知预估接近。部分用量可能记在后续分组，也可能是预估误差。尚不能确认已全部入账。')};
  const tip=t('实际周耗不足预估值的一半，且相差超过 0.02 个百分点。可能有用量尚未入账，也可能是预估偏高。');
  return {label:t('等待延迟入账'),tip:basis+tip};
 }
 function appendNotice(cell,notice){
  if(!notice)return;
  const hint=root.document.createElement('strong');
  hint.className='quota-delay';
  hint.textContent=notice.label;
  cell.appendChild(hint);
 }
 // Keep the turn count in the header's normal type and emphasize only the sum.
 function setQuotaSummary(element,count,total,notice){
  if(element.textContent===count+total+(notice?.label??''))return;
  if(!total){element.replaceChildren();return;}
  const amount=root.document.createElement('strong');
  amount.textContent=total;
  element.replaceChildren(count,amount);
  appendNotice(element,notice);
 }
 // Use the actual column's row span as the lifetime of both totals. The
 // headers own the floating labels so column resizing and horizontal scrolling
 // stay aligned without changing row heights or the paging scroll position.
 function bindPinnedTotals(get){
  const view=get('quota-table-scroll'),table=get('quota-round-table'),head=table?.tHead;
  if(!head)return null;
  const pins=['estimate','actual'].map(kind=>{
   const pin=root.document.createElement('span');
   pin.className='quota-pin';pin.hidden=true;pin.setAttribute('aria-hidden','true');
   const line=root.document.createElement('span');
   pin.appendChild(line);
   get('quota-'+kind+'-heading').appendChild(pin);
   return pin;
  });
  let groups=[],active=null;
  function refresh(){
   if(!groups.length&&!active)return;
   let match=null,room=0;
   const edge=head.getBoundingClientRect().bottom;
   for(const group of groups){
    if(group.start.getBoundingClientRect().top>edge+0.5)break;
    const bottom=group.cell.getBoundingClientRect().bottom;
    if(bottom>edge+0.5){match=group;room=bottom-edge;break;}
   }
   if(active!==match){
    active?.row.classList.remove('quota-pinned-source');
    active=match;
    active?.row.classList.add('quota-pinned-source');
    head.classList.toggle('has-quota-pin',!!active);
    head.classList.toggle('has-quota-delay',!!active?.notice);
    pins.forEach((pin,i)=>{
     pin.hidden=!active;
     pin.classList.toggle('quota-reference',i===1 && !!active?.referenceOnly);
     setQuotaSummary(pin.firstElementChild,i===1&&active?active.count:'',active?.labels[i]??'',i===1?active?.notice:null);
     pin.title=active?.tips[i]??'';
    });
   }
   // Let the group's bottom edge push the pair back under the header.
   const space=active&&room<48?room+'px':'';
   if(head.style.getPropertyValue('--quota-room')!==space)head.style.setProperty('--quota-room',space);
  }
  view.addEventListener('scroll',refresh,{passive:true});
  const observer=new root.ResizeObserver(refresh);
  observer.observe(head);observer.observe(table);
  return (rows,records,continuation,reference,format,t,quiet)=>{
   groups=[];
   rows.forEach((row,i)=>{
    const r=records[i],ref=reference&&r.referenceAnchor===reference.anchorId?reference:null;
    const continued=i===0&&continuation&&continuation.anchorId===r.weeklyComparison?.anchorId;
    const isQuiet=i===quiet?.first;
    const group=isQuiet?quiet:continued?continuation:r.weeklyComparison;
    const data=ref||group;
    if(!(data?.count>1)||!Number.isFinite(data.actual))return;
    const cell=row.querySelector('.quota-merged');
    if(!cell)return;
    const count=ref?'':t('共 {n} 轮').replace('{n}',data.count)+' ';
    const summary=ref?null:comparisonEstimate(group,format,t);
    const known=ref||summary.knownOnly;
    const estimated=ref?(Number.isFinite(ref.estimate)?'*'+format(ref.estimate):'—'):summary.estimated;
    const label=isQuiet?t('静置推算'):ref?t(ref.kind==='partial'?'部分累计':'历史累计'):
     group.direction==='crossCycle'?t('跨周期合计推算'):
     t(group.retained?'历史累计':group.historical?'历史窗口累计推算':group.basis==='window'?'窗口累计推算':'合计');
    const labels=[t(known?'已知合计':'合计')+' '+estimated,label+' '+format(data.actual)];
    const start=cell.querySelector('.quota-total')||cell;
    const tips=start===cell?[labels[0],count+labels[1]]:[row.querySelector('.quota-sum-owner')?.title||labels[0],cell.title];
    if(start===cell&&summary?.coverage)tips[0]+='\n'+summary.coverage;
    const notice=ref||isQuiet?null:postingNotice(group,format,t);
    if(notice&&start===cell)tips[1]+='\n'+notice.tip;
    groups.push({row,cell,start,count,labels,tips,notice,referenceOnly:ref && !ref.assigned});
   });
   refresh();
  };
 }
 class QuotaView{
  constructor(get,i18n){this.get=get;this.i18n=i18n;this.historyKey='';this.rowCache=new Map();this.pageOffset=0;bindQuotaHelp(get);this.pinTotals=bindPinnedTotals(get);}
  render(q,online=true,now=Date.now(),showHistory=true){
   const get=this.get,t=this.i18n.translate,set=(key,value)=>{get(key).textContent=value;},n=v=>Number(v.toFixed(2)).toLocaleString(this.i18n.locale()),percent=v=>Number.isFinite(v)?n(v)+'%':'—';
   const date=v=>v?new Date(v).toLocaleString(this.i18n.locale(),{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'—';
   const noteText={start:'缺少开始读数',end:'末次读数早于结束或结束未确认','reset-gap':'已分段统计，恢复前可能有未采到的消耗',correction:'额度读数曾被官方校正',interrupted:'部分时段没有可用额度','after-end':'采用紧随任务结束的官方读数'};
   const usage=v=>v?.reason==='pending'?t('待采样'):percent(v?.percent)+(v?.notes?.length?'*':'');
   const explain=v=>{
    if(v?.notes?.length)return t('仅含已观测时段')+' · '+v.notes.map(k=>t(noteText[k]||'起止快照不完整')).join(' · ')+(v.toAt?' · '+t('更新于')+' '+date(v.toAt):'');
    const reason=v?.reason;
    return t(reason==='pending'?'待采样':reason==='reset'?'跨额度恢复或校正，无法直接计算':reason==='unavailable'?'未提供此额度':reason||!v?'起止快照不完整':'账户额度快照差值');
   };
   const five=q?.windows?.fiveHour,week=q?.windows?.weekly,hideFive=five?.available===false;
   for(const key of ['quota-five','quota-mini-five','quota-five-column'])get(key).hidden=hideFive;
   for(const [key,w] of [['five',five],['week',week]]){
    const value=w?.remainingPercent;set('quota-'+key+'-value',percent(value));set('quota-mini-'+key+'-value',percent(value));
    get('quota-'+key+'-progress').value=value??0;get('quota-ring-'+key).style.setProperty('--quota-fill',Math.max(0,Math.min(100,value??0))+'%');
    const low=w?.available===true&&Number.isFinite(value)&&value>=0&&value<10;
    get('quota-'+key+'-progress').dataset.low=String(low);get('quota-ring-'+key).dataset.low=String(low);
    const reset=w?.resetAt;set('quota-'+key+'-countdown',!w||!w.available?t('等待额度数据'):reset<=now?t('已到恢复时间，等待官方更新'):t('距恢复')+' '+this.countdown(reset-now));
    const expired=reset&&reset<=now,stale=w&&now-w.updatedAt>180000;set('quota-'+key+'-updated',t('更新于')+' '+date(w?.updatedAt)+(expired?' · '+t('待更新'):stale?' · '+t('快照较旧'):''));
    get('quota-mini-'+key+'-value').dataset.stale=String(!!(stale||expired||!online));
    get('quota-mini-'+key+'-value').title=(stale||expired||!online?t('快照较旧')+' · ':'')+t('更新于')+' '+date(w?.updatedAt);
   }
   const estimateText=(share,folded=false)=>{
    if(Number.isFinite(share?.percent))return '*'+share.percent.toLocaleString(this.i18n.locale(),{minimumFractionDigits:2,maximumFractionDigits:2})+'%';
    if(share?.pending)return folded?'0%':t('待结算');
    return '—';
   };
   const estimateTitle=share=>{
    if(share?.stoppedZero)return t('任务终止，未记录输入或输出用量。按 0% 计入预估，仅供本地统计。');
    let title=(share?.partial?t('仅含已观测时段')+' · ':'')+t('按本机记录分摊周额度变动。未缓存输入、缓存、输出权重为 1、0.05、5；GPT-6.2 Astra 乘 4，其余模型按基准估算。')+(share?.pending?' · '+t('待结算'):'');
    if(share?.workers)title+=' · '+t('含工作子任务')+' ('+share.workers+')';
    return title;
   };
   const current=q?.currentRound??q?.rounds?.[0];
   const previous=q?.roundPage?q.priorRound:current?(q.rounds?.find(row=>row.id!==current.id&&row.status!=='running')??null):q?.previousRound;
   set('quota-current-label',t(hideFive?'本轮预估周耗':'本轮5h消耗'));
   set('quota-previous-label',t(hideFive?'上一轮预估周耗':'上一轮5h消耗'));
   for(const [key,row] of [['current',current],['previous',previous]]){
    const value=get('quota-'+key+'-value');
    value.textContent=hideFive?estimateText(row?.weeklyEstimate,true):usage(row?.fiveHour);
    if(!row){value.title=t(key==='previous'?'尚无上一轮记录':'起止快照不完整');continue;}
    const description=hideFive?estimateTitle(row.weeklyEstimate):explain(row.fiveHour);
    value.title=(row.title||date(row.startAt))+(row.overlap?' · '+t('含并行使用'):'')+' · '+description;
   }
   const source=q?.accountEnabled===false?'账户查询已关闭，保留日志及历史快照':[five,week].filter(w=>w?.available).some(w=>w.source==='official')?'官方额度查询':'本机日志快照';
   set('quota-status',t(!online?'监控离线':q?.refreshing?'正在刷新额度':q?.collecting?'额度采集中':source));get('quota-refresh').disabled=!!q?.refreshing;get('quota-refresh').hidden=q?.refreshAvailable===false;
   get('quota-refresh').title=t(q?.accountEnabled===false?'仅刷新已启用的会话用量查询':'刷新已启用的官方查询，不调用模型');
   const notices=[];if(q?.refreshError&&q.refreshError!=='disabled')notices.push(t('官方额度刷新暂不可用，当前保留日志或上次查询快照。'));
   if(q?.historyPending)notices.push(t('正在补齐历史轮次')+' ('+q.historyPending+')');
   if(q?.official?.revised)notices.push(t('官方累计曾下修或时间回退，受影响的区间暂不结算。'));
   if(q?.journalError)notices.push(t('额度记录缓存读写异常，重启后可能缺少部分记录。'));
   if(q?.readErrors||q?.limited)notices.push(t('部分日志未能完整采集，相关轮次的消耗可能未知。'));
   const archived=!!q?.archive;
   const label=get('quota-actual-label');
   if(label)label.textContent=t(archived?'历史实际周耗合计':'实际周耗');
   const archiveNote={loading:'正在读取历史备份，暂时显示近期记录。',partial:'部分备份无效，已跳过。',directory:'备份目录不可用，请重新选择。',
    invalid:'未找到可用备份，显示近期记录。',empty:'未找到可用备份，显示近期记录。',unavailable:'历史计算暂不可用，显示近期记录。'}[q?.archiveState];
   if(archiveNote)notices.push(t(archiveNote));
   if(q?.backupIssue)notices.push(t('自动备份未完成，请检查备份设置。'));
   set('quota-notice',notices.join('\n'));get('quota-notice').hidden=!notices.length;
   const enabled=!!q?.official?.enabled,locale=this.i18n.locale();
   const officialPercent=v=>!Number.isFinite(v)?'—':v>0&&v<0.01?'<0.01%':v.toLocaleString(locale,{minimumFractionDigits:2,maximumFractionDigits:2})+'%';
   const reference=enabled?q.official.reference:null;
   const noteForReference=reference?referenceNote(reference,t,date):'';
   const o=q?.official,windowTotals=enabled?o.table:null,totals=q?.turnTotals;
   const candidate=enabled&&!o.stale&&!o.provisional&&!o.sessionReading?o.conditional:null;
   const inferred=new Set(candidate?.ids);
   const conditional=inferred.size && Number.isFinite(candidate.amount) && candidate.amount>0 &&
    totals?.settled+inferred.size<=totals?.count?candidate:null;
   const individual=new Map(conditional?.values?.map(v=>[v.id,v.amount]));
   const info=officialSummary(o,t,officialPercent,date);
   const rolling=enabled?o.rolling:null;
   const directions=rolling?((rolling.initial?t('首笔 1 组')+' · ':'')+(rolling.window?t('窗口累计 1 组')+' · ':'')+
    t('正向 {f} 组 · 反向 {r} 组').replace('{f}',rolling.forward).replace('{r}',rolling.reverse)):'';
   const timing=[];
   if(windowTotals)timing.push(t('官方窗口:')+' '+date(windowTotals.fromAt)+' – '+date(windowTotals.toAt));
   const clocks=[];
   if(o?.asOf)clocks.push(t('统计截至')+' '+date(o.asOf));
   if(o?.fetchedAt)clocks.push(t(o.stale?'刷新失败时间':'本次查询')+' '+date(o.fetchedAt));
   if(clocks.length)timing.push(clocks.join(' · '));
    if(o?.priorAt)timing.push(t('读数中断后累计有变化，表头暂保留截至 {time} 的合计').replace('{time}',date(o.priorAt)));
   if(rolling?.historyAt && o.windowSummary){
    timing.push(t('最新部分累计 {value}（含跨界用量，仅供参考）').replace('{value}',officialPercent(o.windowSummary.actual)));
    timing.push(t('表头含历史窗口推算，截至 {time}').replace('{time}',date(rolling.historyAt)));
   }
   if(conditional){
    if(o.status==='unavailable' && conditional.historical)timing.splice(0,timing.length,info);
    const label=conditional.historical?t('历史静置推算'):t('静置推算');
    const count=inferred.size===1?t('单轮'):t('共 {n} 轮').replace('{n}',inferred.size);
    timing.push(t('窗口累计 {total}，{label} {count}合计 {amount}，已计入表头，尚待确认')
     .replace('{total}',officialPercent(o.percent)).replace('{label}',label)
     .replace('{count}',count).replace('{amount}',officialPercent(conditional.amount)));
    if(conditional.historical)timing.push(t('推算依据截至 {time}').replace('{time}',date(conditional.asOf)));
   }else if(o?.unallocated>0)timing.push(t('窗口累计 {total}，其中 {amount} 归属待确认，未计入合计')
    .replace('{total}',officialPercent(o.percent)).replace('{amount}',officialPercent(o.unallocated)));
   if(o?.stale)timing.push(t('刷新失败，显示本地缓存'));
   // Keep failures and missing data visible even without a usable window.
   const showStatus=!enabled || !!o?.sessionReading || !['partial','available'].includes(o?.stale?o.cachedStatus:o?.status) || o?.provisional;
   set('quota-official',showStatus&&!conditional?.historical||!timing.length?info:timing.join('\n'));
   if(archived)get('quota-official').textContent+='\n'+t('表头合计涵盖全部可用历史，账户剩余额度仍按当前周期显示。');
   const total=(id,covered,value,estimated=false)=>{
    if(!totals?.count){setQuotaSummary(get(id),'','');return;}
    const count=t('{k}/{n}轮').replace('{k}',covered).replace('{n}',totals.count);
    const amount=Number.isFinite(value)?(estimated?'*':'')+officialPercent(value):'—';
    setQuotaSummary(get(id),count,t('合计{value}').replace('{value}',amount));
   };
   set('quota-turn-count',totals?t('共 {n} 轮').replace('{n}',totals.count):'');
   total('quota-estimate-sum',totals?.known,totals?.estimate,true);
   // The estimate covers unassigned turns across all pages. Its per-turn values only explain the subtotal.
   if(conditional)total('quota-actual-sum',totals.settled+inferred.size,(totals.actual??0)+conditional.amount);
   else total('quota-actual-sum',totals?.settled,totals?.actual);
   get('quota-task-heading').title=totals?[t('本会话共记录 {n} 轮').replace('{n}',totals.count),
    windowTotals?t('窗口内共 {n} 轮').replace('{n}',windowTotals.count):''].filter(Boolean).join(' · '):'';
   get('quota-estimate-heading').title=totals?estimateCoverage(totals.known,totals.count,totals.incomplete,t):'';
   get('quota-actual-heading').title=[info,directions].filter(Boolean).join('\n');
   const sample=o?.comparison;
   get('quota-official').title=!enabled?t('在设置中开启官方会话用量查询'):[info,sample?
    t('完整对照区间')+' '+sample.count+' · '+t('预估合计')+' *'+officialPercent(sample.estimate)+' · '+
    t('实际合计')+' '+officialPercent(sample.actual):''].filter(Boolean).join('\n');
   const ranges=enabled?q.official?.intervals??[]:[];
   const rangeKey=JSON.stringify([ranges,this.i18n.language]);
   if(rangeKey!==this.rangeKey){
    const details=get('quota-intervals'),list=get('quota-interval-list');
    details.hidden=!ranges.length;
    if(!ranges.length)details.open=false;
    const span=r=>date(r.fromAt)+' – '+date(r.toAt);
    set('quota-interval-label',ranges.length?t('时段明细')+' ('+ranges.length+') · '+span(ranges[0])+' · '+officialPercent(ranges[0].percent):'');
    list.replaceChildren(...ranges.map(r=>{
     const item=root.document.createElement('div'),time=root.document.createElement('span'),value=root.document.createElement('strong');
     item.dataset.cutoff=String(r.toAt);item.tabIndex=-1;
     time.textContent=span(r);
     value.textContent=officialPercent(r.percent);
     value.title=r.percent.toLocaleString(locale,{maximumSignificantDigits:12})+'%';
     item.appendChild(time);item.appendChild(value);return item;
    }));
    this.rangeKey=rangeKey;
   }
   const records=showHistory?(q?.rounds??[]):[];
   const offset=q?.roundPage?.offset??0;
   const stale=!!q?.official?.stale;
   const continuation=enabled&&records.length?q?.roundPage?.continuation:null;
   const quietPart=conditional?q.roundPage?.quietGroup:null;
   const historyKey=JSON.stringify([records,hideFive,enabled,this.i18n.language,offset,stale,reference,continuation,conditional,quietPart]);
   if(historyKey===this.historyKey)return;
   this.historyKey=historyKey;
   const view=get('quota-table-scroll'), next=new Map();
   // Keep a shared visible row stationary when discarding or prepending a page.
   let anchor,anchorTop;
   if(this.rowCache.size && records.length && (view.scrollTop>0 || this.pageOffset!==offset)){
    const incoming=new Set(records.map(row=>row.id));
    const top=view.getBoundingClientRect().top;
    for(const [id,entry] of this.rowCache){
     if(!incoming.has(id))continue;
     const r=entry.element.getBoundingClientRect();
     if(r.bottom>=top){anchor=id;anchorTop=r.top;break;}
    }
   }
   this.pageOffset=offset;
   const exact=n=>n.toLocaleString(locale,{maximumSignificantDigits:12})+'%';
   function showEstimateTotal(cell,group,range){
    const {valid,amount,knownOnly,coverage,estimated}=comparisonEstimate(group,officialPercent,t);
    cell.className='quota-sum-owner';
    if(group.count!==1){
     if(knownOnly && valid)addKnownTotal(cell,estimated,t);
     else addTotal(cell,estimated,t);
    }
    cell.title=range+'\n'+t(knownOnly?'已知合计':'预估合计')+' '+(valid?'*'+exact(amount):group.estimate?.pending?t('待结算'):t('数据不完整'))+'\n'+cell.title;
    if(coverage)cell.title=coverage+'\n'+cell.title;
    return coverage;
   }
   const quiet=conditional && inferred.size>1 && !individual.size?quietGroup(records,inferred,conditional.amount,quietPart):null;
   const rows=records.map((row,i)=>{
    const merged=quiet && i>=quiet.first && i<quiet.first+quiet.span;
    const span=merged?(i===quiet.first?quiet.span:0):enabled?visibleSpan(records,i):1;
    const ref=reference && row.referenceAnchor===reference.anchorId?reference:null;
    const inferredRow=!!conditional&&inferred.has(row.id),inferredAmount=individual.get(row.id);
    const signature=JSON.stringify([row,hideFive,enabled,this.i18n.language,span,stale,ref,inferredRow,i===quiet?.first?quiet:inferredAmount]);
    const cached=this.rowCache.get(row.id);
    if(cached?.signature===signature){next.set(row.id,cached);return cached.element;}
    const tr=root.document.createElement('tr'),title=root.document.createElement('td'),label=root.document.createElement('span'),time=root.document.createElement('small');
    label.textContent=row.title||t('任务');label.className='quota-task-title';title.title=row.title||'';time.textContent=date(row.startAt);title.appendChild(label);title.appendChild(time);tr.appendChild(title);
    for(const [kind,hidden] of [['fiveHour',hideFive],['weekly',false]]){const td=root.document.createElement('td');td.hidden=hidden;td.textContent=usage(row[kind]);td.title=explain(row[kind]);tr.appendChild(td);}
    const estimate=root.document.createElement('td'),share=row.weeklyEstimate;
    estimate.textContent=estimateText(share);
    estimate.title=estimateTitle(share);
    if(Number.isFinite(share?.percent)&&(share.partial||share.pending)){
     const badge=root.document.createElement('small');
     badge.className='quota-partial';
     badge.textContent=t('部分');
     badge.title=t(share.partial?'仅含已观测时段':'部分预估尚未结算');
     estimate.appendChild(badge);
    }
    tr.appendChild(estimate);
    if(span){
     const actual=root.document.createElement('td'),reading=enabled?row.weeklyActual:null;
     const group=enabled?row.weeklyComparison:null;
     if(group?.anchorId && (group.count!==1 || group.direction)){
      actual.rowSpan=span;
      actual.className='quota-merged';
      if(row.id===group.anchorId){
       const count=group.count===1?t('单轮'):t('共 {n} 轮').replace('{n}',group.count);
       const range=count+' · '+date(group.fromAt)+' – '+date(group.toAt);
       const coverage=showEstimateTotal(estimate,group,range);
       actual.textContent=count;
       const initial=group.direction==='initial', updated=group.direction==='updated', windowTotal=group.basis==='window';
       addTotal(actual,officialPercent(group.actual),t,group.count===1?null:'合计');
       const notice=postingNotice(group,officialPercent,t);
       appendNotice(actual,notice);
       actual.title=range+'\n'+t('实际合计')+' '+exact(group.actual);
       if(group.retained){
        const badge=root.document.createElement('small');
        badge.textContent=t('历史累计');
        actual.appendChild(badge);
        actual.title+='\n'+badge.textContent;
       }else if(group.direction==='crossCycle'){
        const badge=root.document.createElement('small');
        badge.textContent=t('跨周期合计推算');
        actual.appendChild(badge);
        actual.title=badge.textContent+' · '+range+'\n'+exact(group.after)+' − '+exact(group.before)+' = '+exact(group.actual)+
         '\n'+t('已计入会话合计，未计入本周新增');
       }else if(updated && !windowTotal){
        const badge=root.document.createElement('small');
        badge.textContent=t('合并推算');
        actual.appendChild(badge);
        actual.title+='\n'+t('本批统计截至')+' '+date(group.lastAt)+'\n'+
         t('按更新后的累计读数推算，单轮归属可能变化')+'\n'+coverage;
       }else if(group.direction){
        const reverse=group.direction==='reverse';
        const label=t(initial?'首笔累计推算':group.historical?'历史窗口累计推算':windowTotal?'窗口累计推算':reverse?'反向推算':'正向推算');
        const badge=root.document.createElement('small');
        badge.textContent=label;
        actual.appendChild(badge);
        actual.title=label+' · '+rollingLabel(group,t)+'\n'+range;
        if(initial || windowTotal){
         actual.title+='\n'+t('本批统计截至')+' '+date(windowTotal?group.lastAt:group.firstAt)+'  '+exact(group.actual)+
          '\n'+t(windowTotal?'按窗口内已入账的累计推算，后续可能补录':'采用首笔部分累计，可能仍有用量未入账')+'\n'+coverage;
        }else{
         const rule=t(reverse?'仅移出历史用量，前值减后值':'仅有新增用量，后值减前值');
         actual.title+='\n'+date(group.firstAt)+'  '+exact(group.before)+' → '+date(group.lastAt)+'  '+exact(group.after)+
          '\n'+rule+' · '+exact(group.actual);
        }
       }
       if(notice)actual.title+='\n'+notice.tip;
      }else{
       actual.textContent=t('见合计');
       actual.title=t('合计见该区间最后一轮');
      }
     }else if(inferredRow && !group && !ref && (reading?.reason==='unallocated'||reading?.reason==='incomplete')){
      if(merged || Number.isFinite(inferredAmount)&&inferredAmount>0){
       actual.rowSpan=span;
       actual.className='quota-merged';
       actual.textContent=merged?t('共 {n} 轮').replace('{n}',quiet.count):t('单轮');
       if(merged)showEstimateTotal(estimate,quiet,actual.textContent+' · '+t('静置推算'));
       addTotal(actual,officialPercent(merged?conditional.amount:inferredAmount),t,merged?'合计':null);
       const badge=root.document.createElement('small');
       badge.textContent=t('静置推算');
       actual.appendChild(badge);
       actual.title=merged?t('整组金额已计入表头，无法确定各轮用量。旧任务如有补录，推算结果可能变化。'):
        t('本轮按已核验的历史金额推算，假定旧任务没有继续补录。已计入表头，合计按未舍入数值计算。');
      }else{
       actual.textContent=t('静置推算');
       actual.title=t('标记的轮次共用上方合计。推算假定旧任务没有继续补录，后续读数可能改变结果。');
      }
     }else if(reading?.reason==='unallocated'){
      actual.textContent=t('归属待确认');
      actual.title=t('窗口差额可能包含其他轮次的补录，暂不能确定本轮实际周耗。');
     }else if(reading?.reason==='posting'){
      actual.rowSpan=span;
      actual.className='quota-merged quota-reference';
      // A lower bound must never round up or become a per-turn amount.
      const floor=Math.floor(reading.lowerBound*100)/100;
      actual.textContent=floor>0?t('入账中（≥{value}）').replace('{value}',officialPercent(floor)):t('入账中');
      actual.title=t('共 {n} 轮').replace('{n}',reading.count)+' · '+
       t('等待官方统计截至时间超过本组最后一轮结束时间至少 6 小时，暂不计入实际合计。');
      if(floor>0)actual.title+='\n'+t('下界仅表示本组已观测到的合计，后续仍可能补录。');
     }else if(ref){
      actual.rowSpan=span;
      actual.className=ref.assigned?'quota-merged':'quota-merged quota-reference';
      const label=t(ref.kind==='partial'?'部分累计':'历史累计');
      actual.title=label+' '+ref.actual.toLocaleString(locale,{maximumSignificantDigits:12})+'%\n'+noteForReference;
      if(row.id===ref.anchorId){
       actual.textContent=label;
       const count=root.document.createElement('small');
       count.className='quota-ref-label';
       count.textContent=t('共 {n} 轮').replace('{n}',ref.count);
       actual.appendChild(count);
       addTotal(actual,officialPercent(ref.actual),t,null);
       if(ref.count>1)estimate.className='quota-sum-owner';
       if(ref.count>1 && Number.isFinite(ref.estimate)){
        addKnownTotal(estimate,'*'+officialPercent(ref.estimate),t);
        estimate.title+='\n'+t('已知合计')+' *'+ref.estimate.toLocaleString(locale,{maximumSignificantDigits:12})+'%\n'+noteForReference;
       }
      }else actual.textContent=t('见累计');
     }else{
      const valid=reading?.status==='available'&&Number.isFinite(reading.percent)&&reading.percent>=0;
      const interval=reading?.reason==='interval';
      if(interval){
       const link=root.document.createElement('button');
       link.type='button';link.className='quota-range';link.textContent=t('见时段');
       link.onclick=()=>{
        const panel=get('quota-intervals');
        panel.open=true;
        const entry=Array.from(get('quota-interval-list').children).find(n=>n.dataset.cutoff===String(reading.toAt));
        if(entry){entry.focus({preventScroll:true});entry.scrollIntoView({block:'nearest'});}
       };
       actual.appendChild(link);
      }else actual.textContent=valid?officialPercent(reading.percent):reading?.status==='pending'?t('待结算'):'—';
      actual.title=valid?t(actualReason.available)+' · '+reading.percent.toLocaleString(locale,{maximumSignificantDigits:12})+'%':t(enabled?actualReason[reading?.reason]??actualReason.incomplete:actualReason.disabled);
     }
     if(stale)actual.title=t('本地缓存')+' · '+actual.title;
     tr.appendChild(actual);
    }
    for(const key of ['input','output','cached']){
     const td=root.document.createElement('td'),value=row.tokens?.[key];
     td.className='quota-token';
     td.textContent=Number.isSafeInteger(value)?value.toLocaleString(this.i18n.locale()):'—';
     if(!Number.isSafeInteger(value))td.title=t('本轮缺少 Token 记录');
     tr.appendChild(td);
    }
    const note=root.document.createElement('td'),notes=[];
    if(row.boundaryOnly)notes.push(t('仅读到任务边界'));
    if(row.status==='running')notes.push(t('进行中'));
    if(row.status==='unknown')notes.push(t(row.endInferred?'已结束（时间推定）':'结束未确认'));
    if(row.status==='terminated')notes.push(t('任务终止'));
    if(row.overlap)notes.push(t('含并行使用'));
    if([row.fiveHour,row.weekly].some(v=>v?.notes?.length))notes.push('* '+t('仅含已观测时段'));
    if([row.fiveHour,row.weekly].some(v=>v?.reason&&!['unavailable','pending'].includes(v.reason)))notes.push(t('部分数据未知'));
    note.textContent=notes.join(' · ')||t('已观测');tr.appendChild(note);next.set(row.id,{signature,element:tr});return tr;
   });get('quota-history').replaceChildren(...rows);
   this.rowCache=next;
   if(anchor)view.scrollTop+=next.get(anchor).element.getBoundingClientRect().top-anchorTop;
   get('quota-history-empty').hidden=rows.length>0;
   this.pinTotals?.(rows,records,continuation,reference,officialPercent,t,quiet);
  }
  countdown(ms){let seconds=Math.max(0,Math.ceil(ms/1000));const days=Math.floor(seconds/86400);seconds%=86400;const hours=Math.floor(seconds/3600);seconds%=3600;const minutes=Math.floor(seconds/60);seconds%=60;const en=this.i18n.language==='en';return [days?days+(en?'d':' 天'):null,hours||days?hours+(en?'h':' 小时'):null,minutes||hours||days?minutes+(en?'m':' 分'):null,seconds+(en?'s':' 秒')].filter(Boolean).join(' ');}
 }
 root.CodexMonitorQuotaView=QuotaView;
})(globalThis);
