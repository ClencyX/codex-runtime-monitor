(function(root){
 'use strict';
 const get=id=>document.getElementById(id);
 const dialog=get('settings-dialog'),consent=get('usage-consent');
 const keys=['account','session','traffic'];
 const t=s=>root.CodexMonitorI18n.translate(s);
 let current=null,pending=false,message='',connected=false,onPage=false;

 function render(){
  for(const key of keys){
   const control=get('pref-'+key),locked=!!current?.locked?.[key];
   control.checked=current?.[key]===true;
   control.disabled=!connected||!current||pending||locked;
   get('lock-'+key).hidden=!locked;
  }
  get('pref-session-limits').hidden=!(current?.session&&!current.account);
  get('quota-settings-link').hidden=!current||current.session;
  const status=get('pref-message');
  const note=message || (connected?'':'监控服务未连接，暂时无法更改采集设置。');
  status.hidden=!note;status.textContent=t(note);
  renderBackup();
 }
 function update(settings,online){
  if(pending)return;
  connected=online&&!!settings;
  if(settings)current=settings;
  if(dialog.open)render();
  else{
   get('quota-settings-link').hidden=!current||current.session;
   renderBackup();
  }
 }
 function open(session=false){
  onPage=false;get('order-finish').hidden=true;
  message='';render();dialog.showModal();
  manage('status');
  dialog.querySelector('.prefs-body').scrollTop=0;
  if(session&&!get('pref-session').disabled)get('pref-session').focus({preventScroll:true});
 }
 function finishOrder(){
  root.codexMonitorPanelOrder?.setEditing(false);
  onPage=false;get('order-finish').hidden=true;
 }
 get('settings-open').addEventListener('click',()=>open());
 get('quota-settings-link').addEventListener('click',()=>open(true));
 get('settings-close').addEventListener('click',()=>dialog.close());
 dialog.addEventListener('close',()=>{if(!onPage)finishOrder();});
 get('panel-order-toggle').addEventListener('click',()=>requestAnimationFrame(()=>{
  if(!get('panel-order-settings').hidden)get('panel-order-settings').scrollIntoView({block:'nearest'});
 }));
 get('order-on-page').addEventListener('click',()=>{
  onPage=true;dialog.close();get('order-finish').hidden=false;
  get('order-finish').focus();
 });
 get('order-finish').addEventListener('click',()=>{finishOrder();get('settings-open').focus();});
 async function save(key,enabled){
  if(pending||!connected||!current||current.locked?.[key])return;
  pending=true;message='';render();
  try{
   const result=await fetch('/api/settings',{
    method:'POST',headers:{'Content-Type':'application/json','X-Monitor-Action':'change-settings'},
    body:JSON.stringify({key,enabled,confirmed:key==='session'&&enabled}),signal:AbortSignal.timeout(5000)
   });
   if(!result.ok)throw Error();
   const next=await result.json();
   if(next[key]!==enabled)throw Error();
   current=next;
   root.dispatchEvent(new Event('monitor-settings-saved'));
  }catch{message='未能保存设置，请检查监控连接和本机缓存目录权限。';}
  finally{
   pending=false;render();
   if(dialog.open&&document.activeElement===document.body)get('pref-'+key).focus({preventScroll:true});
  }
 }
 for(const key of keys)get('pref-'+key).addEventListener('change',event=>{
  const enabled=event.target.checked;
  if(key==='session'&&enabled){
   event.target.checked=false;
   consent.returnValue='cancel';consent.showModal();
  }else save(key,enabled);
 });
 consent.addEventListener('close',()=>{if(consent.returnValue==='enable')save('session',true);});
 let backup=null,working=false,result='',request=0;
 const problems={
  picker:'无法打开文件夹选择器。',settings:'未能保存备份设置。',
  save:'备份未完成，请检查目录权限和可用空间。',empty:'暂无可用额度记录。',
  directory:'备份目录不可用，请重新选择。',busy:'正在备份，请稍后再试。',
  offline:'无法连接备份服务。'
 };
 function backupSettingsInactive(){
  return !connected||current?.session!==true;
 }
 function renderBackup(){
  const inactive=backupSettingsInactive();
  get('backup-settings').setAttribute('aria-disabled',String(inactive));
  get('quota-save').disabled=!connected||working;
  for(const id of ['backup-browse','backup-default','backup-auto','backup-history'])get(id).disabled=inactive||pending||working||!backup;
  if(backup){
   get('backup-folder').textContent=backup.folder;
   get('backup-default').hidden=!backup.custom;
   get('backup-auto').checked=backup.auto;
   get('backup-history').checked=backup.history;
   get('backup-summary').textContent=t('{n} 份备份 · {size} · 上次备份 {time}')
    .replace('{n}',backup.count).replace('{size}',(backup.bytes/1048576).toFixed(2)+' MiB')
    .replace('{time}',backup.last?new Date(backup.last).toLocaleString(root.CodexMonitorI18n.locale()):'—');
  }
  const msg=t(result||problems[backup?.issue]||'');
  for(const id of ['backup-message','quota-save-message']){
   const box=get(id);box.textContent=msg;box.hidden=!msg||(id==='quota-save-message'&&dialog.open);
   box.classList.toggle('backup-error',Object.values(problems).includes(result)||!!backup?.issue);
  }
 }
 async function manage(action,value){
  if(working||!connected)return;
  if(action!=='status'&&action!=='save'&&(backupSettingsInactive()||pending||!backup))return;
  const id=++request;
  working=action!=='status';
  result=action==='save'||action==='choose'?'请选择文件夹…':'';
  renderBackup();
  try{
   const res=await fetch('/api/quota/backup',{method:'POST',headers:{'Content-Type':'application/json','X-Monitor-Action':'quota-backup'},
    body:JSON.stringify({action,value}),signal:AbortSignal.timeout(315000)});
   const data=await res.json();
   if(id!==request)return;
   if(data.info)backup=data.info;
   if(!res.ok)result=problems[data.error]||problems.save;
   else if(data.cancelled)result='';
   else if(action!=='status'){
    result=data.saved?'已保存额度记录，并设为备份读取位置。':'';
    root.dispatchEvent(new Event('monitor-settings-saved'));
   }
  }catch{if(id===request)result=problems.offline;}
  finally{if(id===request){working=false;renderBackup();}}
 }
 get('quota-save').addEventListener('click',()=>manage('save'));
 get('backup-browse').addEventListener('click',()=>manage('choose'));
 get('backup-default').addEventListener('click',()=>manage('default'));
 for(const key of ['auto','history'])get('backup-'+key).addEventListener('change',e=>manage(key,e.target.checked));
 root.addEventListener('codex-monitor-language-change',render);
 root.CodexMonitorSettings={update};
})(globalThis);
