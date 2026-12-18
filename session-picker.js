(function(root){
 'use strict';
 // The server already orders each category by recent activity. Reorder only
 // on open so a completion cannot move another session under the pointer.
 function ordered(sessions){
  const running=[],rest=[];
  for(const s of sessions)(s.status==='running'?running:rest).push(s);
  return running.concat(rest);
 }
 function setText(el,value){if(el.textContent!==value)el.textContent=value;}
 class SessionPicker{
  constructor(get,i18n,choose){
   const box=get('session-picker'),button=get('sessions'),list=get('session-list');
   this.button=button;this.list=list;this.get=get;this.i18n=i18n;this.choose=choose;
   this.items=new Map();this.rows=new Map();this.active=null;
   button.addEventListener('click',()=>list.hidden?this.open():this.close());
   button.addEventListener('keydown',e=>this.key(e));
   button.addEventListener('blur',()=>this.close());
   list.addEventListener('mousedown',e=>e.preventDefault());
   list.addEventListener('click',e=>{
    const row=e.target.closest('[role="option"]');
    if(row)this.select(row.dataset.id);
   });
   root.document.addEventListener('pointerdown',e=>{if(!list.hidden&&!box.contains(e.target))this.close();});
   root.addEventListener('resize',()=>this.fit());
   root.addEventListener('scroll',()=>this.fit(),{passive:true});
  }
  title(s){
   const t=this.i18n.translate;
   return s.isGuardianReview?t('内部审查')+' · '+s.title+' ('+s.id.slice(0,8)+')':t(s.title);
  }
  status(node,s){
   const status=!s?'none':this.online?s.status:'offline';
   node.dataset.status=status||'unknown';
   const label=status==='running'?'运行中':!status||status==='unknown'?'状态未知':'';
   setText(node,this.i18n.translate(label));node.hidden=!label;
  }
  summary(){
   const s=this.items.get(this.selected),t=this.i18n.translate;
   const name=s?this.title(s):t(this.loaded?'暂无会话':'正在查找会话…');
   setText(this.get('session-name'),name);this.button.title=name;
   this.status(this.get('session-state'),s);
   this.button.disabled=!this.items.size||!this.online;
   const n=this.get('session-running-count');
   const count=[...this.items.values()].filter(x=>x.status==='running').length;
   n.dataset.running=String(this.online&&count>0);
   n.title=t('当前列表中正在运行的会话');
   setText(n,this.online?t('{n} 个运行中').replace('{n}',count):this.loaded?t('监控离线'):'');
  }
  update(sessions,selected,online){
   // Retain the last choices while a manual selection is in flight.
   if(sessions)this.loaded=true;
   if(this.sessions===sessions&&this.selected===selected&&this.online===online&&this.language===this.i18n.language)return;
   this.language=this.i18n.language;this.sessions=sessions;
   this.online=online;this.selected=selected;
   if(sessions)this.items=new Map(sessions.map(s=>[s.id,s]));
   this.summary();
   if(!this.items.size||!online)this.close();
   else if(!this.list.hidden)this.refresh();
  }
  refresh(){
   const entries=this.rows.size?this.items.values():ordered(this.items.values());
   for(const s of entries){
    if(this.rows.has(s.id))continue;
    const row=root.document.createElement('div');
    row.setAttribute('role','option');row.dataset.id=s.id;row.id='session-option-'+this.rows.size;
    const name=root.document.createElement('span'),status=root.document.createElement('span');
    name.className='session-name';name.dir='auto';status.className='session-state';
    row.append(name,status);this.list.appendChild(row);this.rows.set(s.id,row);
   }
   // Keep removed slots disabled until the popup closes.
   for(const [id,row] of this.rows){
    const s=this.items.get(id);
    row.setAttribute('aria-disabled',String(!s));
    row.setAttribute('aria-selected',String(id===this.selected));
    row.title=s?this.title(s):this.i18n.translate('会话已不可用');
    setText(row.firstElementChild,row.title);this.status(row.lastElementChild,s);
   }
   if(this.active&&!this.items.has(this.active))this.highlight(null);
  }
  fit(){
   if(this.list.hidden)return;
   const rect=this.button.getBoundingClientRect(),below=root.innerHeight-rect.bottom,above=rect.top;
   const up=below<Math.min(this.list.scrollHeight+16,250)&&above>below;
   this.list.classList.toggle('above',up);
   this.list.style.maxHeight=Math.max(60,Math.min(352,(up?above:below)-14))+'px';
  }
  open(){
   if(!this.items.size||!this.online)return;
   this.button.focus({preventScroll:true});
   this.refresh();this.list.hidden=false;this.button.setAttribute('aria-expanded','true');
   this.fit();this.list.scrollTop=0;this.highlight(this.selected,false);
  }
  close(){
   if(this.list.hidden)return;
   clearTimeout(this.searchTimer);this.search='';
   this.highlight(null);this.list.hidden=true;this.button.setAttribute('aria-expanded','false');
   this.rows.clear();this.list.replaceChildren();
  }
  highlight(id,scroll=true){
   this.rows.get(this.active)?.classList.remove('highlight');
   const row=this.rows.get(id);
   this.active=row?id:null;
   if(!row){this.button.removeAttribute('aria-activedescendant');return;}
   row.classList.add('highlight');this.button.setAttribute('aria-activedescendant',row.id);
   if(scroll)row.scrollIntoView({block:'nearest'});
  }
  select(id){
   if(!this.items.has(id)||!this.online)return;
   this.close();
   // Only update() commits the selection, together with its details.
   this.choose(id);
  }
  key(e){
   if(e.key==='Escape'||e.key==='Tab'){
    if(!this.list.hidden&&e.key==='Escape')e.preventDefault();
    this.close();return;
   }
   if(!this.online||!this.items.size||e.ctrlKey||e.metaKey)return;
   if(e.key==='Enter'||e.key===' '){
    e.preventDefault();
    if(!e.repeat)this.list.hidden?this.open():this.select(this.active);
    return;
   }
   const arrows=['ArrowDown','ArrowUp','Home','End','PageDown','PageUp'];
   const typing=e.key.length===1&&!e.altKey;
   if(!arrows.includes(e.key)&&!typing)return;
   e.preventDefault();
   if(this.list.hidden){this.open();if(e.altKey)return;}
   const ids=[...this.rows.keys()].filter(id=>this.items.has(id)),i=ids.indexOf(this.active);
   if(typing){
    clearTimeout(this.searchTimer);this.search=(this.search||'')+e.key.toLowerCase();
    this.searchTimer=setTimeout(()=>{this.search='';},700);
    const id=ids.find(k=>this.title(this.items.get(k)).toLowerCase().startsWith(this.search));
    if(id)this.highlight(id);
    return;
   }
   const page=Math.max(1,Math.floor(this.list.clientHeight/34)-1);
   const next={ArrowDown:i+1,ArrowUp:i-1,Home:0,End:ids.length-1,PageDown:i+page,PageUp:i-page};
   this.highlight(ids[Math.max(0,Math.min(ids.length-1,next[e.key]))]);
  }
 }
 root.CodexMonitorSessionPicker=SessionPicker;
})(globalThis);
