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
 }
 function update(settings,online){
  if(pending)return;
  connected=online&&!!settings;
  if(settings)current=settings;
  if(dialog.open)render();
  else get('quota-settings-link').hidden=!current||current.session;
 }
 function open(session=false){
  onPage=false;get('order-finish').hidden=true;
  message='';render();dialog.showModal();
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
 root.addEventListener('codex-monitor-language-change',render);
 root.CodexMonitorSettings={update};
})(globalThis);
