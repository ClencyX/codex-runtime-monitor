import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
const app=fs.readFileSync(new URL('./app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('function checkStateFreshness(){'),app.indexOf('\nfunction render(){'));
function fixture(){
 let clock=0,nextId=0,mode='success',calls=0;const timers=new Map(),nodes=new Map();
 const ctx=vm.createContext({stopped:false,busy:false,generation:0,selected:'s',requestedSession:'',current:null,online:false,offset:0,lastOptions:'',stateController:null,lastStateReceivedAt:null,
  performance:{now:()=>clock},AbortController,Date,JSON,
  setTimeout:(fn,ms)=>{timers.set(++nextId,{fn,ms});return nextId;},clearTimeout:id=>timers.delete(id),
  stateUrl:()=>'/api/state',$:id=>{if(!nodes.has(id))nodes.set(id,{checked:false,hidden:true,value:'',replaceChildren(){},classList:{add(){},remove(){}}});return nodes.get(id);},text(){},safeOption(){},render(){},showOffline(){},
  fetch:async(url,options)=>{calls++;if(mode==='hang')return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));if(mode==='ignore-abort')return new Promise(()=>{});return {ok:true,status:200,json:async()=>({sessions:[],state:{id:'s'},serverNow:Date.now()})};}
 });
 vm.runInContext(app.match(/const stateRequestTimeoutMs=[^\n]+/)[0]+'\n'+source,ctx);
 return {ctx,timers,get calls(){return calls;},mode:value=>mode=value,advance:ms=>clock+=ms,expire:()=>{for(const {fn} of [...timers.values()])fn();}};
}
test('pending state fetch aborts on timeout, releases polling and recovers',async()=>{
 const f=fixture();await f.ctx.poll();assert.equal(f.ctx.online,true);f.mode('hang');const pending=f.ctx.poll();assert.equal(f.ctx.busy,true);
 f.expire();await pending;assert.equal(f.ctx.busy,false);assert.equal(f.ctx.online,false);assert.equal(f.timers.size,0);
 f.mode('success');await f.ctx.poll();assert.equal(f.ctx.online,true);assert.equal(f.calls,3);
});
test('freshness watchdog marks stale data offline independently of a pending fetch',async()=>{
 const f=fixture();await f.ctx.poll();f.mode('ignore-abort');f.ctx.poll();f.advance(10000);f.ctx.checkStateFreshness();assert.equal(f.ctx.online,false);assert.equal(f.ctx.busy,true);
});
test('cancelling a superseded request cannot overwrite the new selection with an offline error',async()=>{
 const f=fixture();await f.ctx.poll();f.mode('hang');const pending=f.ctx.poll();f.ctx.generation++;f.ctx.stateController.abort();await pending;
 assert.equal(f.ctx.online,true);assert.equal(f.ctx.busy,false);f.mode('success');await f.ctx.poll();assert.equal(f.ctx.online,true);
});

test('follow and 404 fallback commit the name, details and quota in one generation',async()=>{
 for(const route of ['follow','fallback'])for(const result of ['ok','error','cancel','timeout']){
  const f=fixture(),c=f.ctx;
  c.selected='a';c.current={state:{id:'a'},quota:{for:'a'}};c.online=true;
  c.$('follow').checked=route==='follow';
  const seen=[],second=Promise.withResolvers(),started=Promise.withResolvers();
  const response=id=>({status:200,ok:true,json:async()=>({state:{id},sessions:[],latestSessionId:'b',quota:{for:id},serverNow:Date.now()})});
  c.stateUrl=(id=c.selected)=>id;
  c.fetch=async id=>{
   seen.push(id);
   if(seen.length===1)return route==='follow'?response('a'):{status:404,ok:false};
   started.resolve();return second.promise;
  };
  const request=c.poll();await started.promise;
  const snapshot=()=>[c.selected,c.current.state.id,c.current.quota.for];
  assert.deepEqual(seen,['a',route==='follow'?'b':'']);
  assert.deepEqual(snapshot(),['a','a','a']);
  if(result==='cancel')c.generation++;
  if(result==='timeout')f.expire();
  second.resolve(result==='error'?{status:503,ok:false}:response('b'));
  await request;
  assert.deepEqual(snapshot(),result==='ok'?['b','b','b']:['a','a','a']);
 }
});

test('a manual switch keeps the previous snapshot until the requested session is ready',async()=>{
 const f=fixture(),c=f.ctx;
 await c.poll();
 c.requestedSession='manual';
 c.stateUrl=(id=c.selected)=>id;
 const pending=Promise.withResolvers();let target;
 c.fetch=id=>{target=id;return pending.promise;};
 const request=c.poll();
 assert.equal(target,'manual');
 assert.equal(c.selected,'s');assert.equal(c.current.state.id,'s');
 pending.resolve({ok:true,json:async()=>({sessions:[],state:{id:'manual'},serverNow:Date.now()})});
 await request;
 assert.equal(c.selected,'manual');assert.equal(c.current.state.id,'manual');assert.equal(c.requestedSession,'');
});

test('filtering out a worker accepts its parent and stale responses cannot substitute another visible id',async()=>{
 const f=fixture(),c=f.ctx;
 await c.poll();
 const reply=sessions=>async()=>({ok:true,json:async()=>({sessions,state:{id:'root'},serverNow:Date.now()})});
 c.fetch=reply([{id:'root'},{id:'s'}]);await c.poll();
 assert.equal(c.selected,'s');assert.equal(c.current.state.id,'s');
 c.fetch=reply([{id:'root'}]);await c.poll();
 assert.equal(c.selected,'root');assert.equal(c.current.state.id,'root');assert.equal(c.online,true);
});
