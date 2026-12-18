import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function fixture(){
 const elements=new Map(),picked=[];
 function createElement(){
  const attrs={},children=[],handlers={};
  return {children,hidden:false,dataset:{},style:{},textContent:'',classList:{add(){},remove(){},toggle(){}},
   addEventListener:(name,fn)=>{handlers[name]=fn;},fire:(name,e)=>handlers[name](e),
   setAttribute:(k,v)=>{attrs[k]=v;},getAttribute:k=>attrs[k],removeAttribute:k=>delete attrs[k],
   append:(...nodes)=>children.push(...nodes),appendChild:n=>children.push(n),replaceChildren:()=>{children.length=0;},
   get firstElementChild(){return children[0];},get lastElementChild(){return children.at(-1);},
   getBoundingClientRect:()=>({top:110,bottom:150}),focus(){},scrollIntoView(){},closest(){return this;}};
 }
 function get(id){if(!elements.has(id))elements.set(id,createElement());return elements.get(id);}
 const ctx=vm.createContext({setTimeout,clearTimeout,innerHeight:700,addEventListener(){}});
 const load=name=>vm.runInContext(fs.readFileSync(new URL(name,import.meta.url),'utf8'),ctx);
 load('./i18n.js');
 ctx.document={createElement,addEventListener(){},documentElement:{},querySelectorAll:()=>[],getElementById:get};
 load('./session-picker.js');
 const list=get('session-list'),button=get('sessions');
 list.hidden=true;
 const picker=new ctx.CodexMonitorSessionPicker(get,ctx.CodexMonitorI18n,id=>picked.push(id));
 const ids=()=>list.children.map(el=>el.dataset.id);
 const key=key=>button.fire('keydown',{key,preventDefault(){}});
 return {get,picker,list,button,ids,key,picked,lang:ctx.CodexMonitorI18n.setLanguage};
}
const a={id:'a',title:'<img src=x>',status:'completed'};
const b={id:'b',title:'Research',status:'running'};
const c={id:'c',title:'Report',status:'running'};

test('only running sessions rise on open, independent of the checked session and live changes',()=>{
 const {picker,button,list,get,ids,picked}=fixture();
 picker.update([a,b,c],a.id,true);button.fire('click');
 assert.deepEqual(ids(),['b','c','a']);assert.equal(get('session-running-count').textContent,'2 个运行中');
 assert.equal(get('session-state').hidden,true);
 assert.equal(list.children[2].getAttribute('aria-selected'),'true');
 assert.equal(list.children[2].firstElementChild.textContent,a.title);
 const row=list.children[0];
 picker.update([c,{...b,status:'completed'},a],a.id,true);
 assert.deepEqual(ids(),['b','c','a']);assert.equal(list.children[0],row);
 assert.equal(row.lastElementChild.hidden,true);assert.equal(get('session-running-count').textContent,'1 个运行中');
 button.fire('click');button.fire('click');assert.deepEqual(ids(),['c','b','a']);
 list.fire('click',{target:list.children[0]});
 assert.deepEqual(picked,['c']);assert.equal(list.hidden,true);
 assert.equal(get('session-name').textContent,a.title);
 picker.update([a,b,c],c.id,true);
 assert.equal(get('session-state').textContent,'运行中');
});
test('removed sessions are disabled in place, keyboard selection skips them and Esc cancels',()=>{
 const {picker,list,button,ids,key,picked}=fixture();
 picker.update([a,b,c],a.id,true);key('Enter');key('Home');
 picker.update([a,c],a.id,true);
 assert.deepEqual(ids(),['b','c','a']);
 assert.equal(list.children[0].getAttribute('aria-disabled'),'true');
 list.fire('click',{target:list.children[0]});assert.deepEqual(picked,[]);
 key('Escape');assert.equal(button.getAttribute('aria-expanded'),'false');
 key('Enter');assert.deepEqual(ids(),['c','a']);key('Home');key('Enter');
 assert.deepEqual(picked,['c']);assert.equal(button.getAttribute('aria-activedescendant'),undefined);
});
test('unknown and offline states cannot advertise running tasks, English and reconnect update in place',()=>{
 const {picker,get,button,list,lang}=fixture();
 const rows=[{...a,status:'unknown'},b];
 picker.update(rows,a.id,true);assert.equal(get('session-state').textContent,'状态未知');
 lang('en');picker.update(rows,a.id,true);
 assert.equal(get('session-state').textContent,'Unknown');
 assert.equal(get('session-running-count').textContent,'1 running');
 picker.update(rows,b.id,true);button.fire('click');
 picker.update(rows,b.id,false);assert.ok(list.hidden&&button.disabled);
 assert.equal(get('session-running-count').textContent,'Monitor offline');
 assert.equal(get('session-state').hidden,true);
 picker.update(rows,b.id,true);assert.equal(get('session-state').textContent,'Running');
 picker.update([],'',true);assert.ok(button.disabled);assert.equal(get('session-state').hidden,true);
 assert.equal(get('session-running-count').textContent,'0 running');
});
