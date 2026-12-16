import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {threadUsageEnabled} from './thread-usage.mjs';

const flags = {account:'account-quota.enabled', session:'thread-usage.enabled', traffic:'traffic.enabled'};

function readFlag(file) {
  try { return fs.readFileSync(file,'utf8').trim()==='1'; }
  catch (e) { return e.code==='ENOENT'; }
}

// No credentials in preferences. A single-file atomic replacement also keeps
// the original thread-usage.enabled opt-in usable across upgrades.
export class MonitorSettings {
  constructor(home,env=process.env) {
    this.dir=path.join(home,'cache','codex-runtime-monitor');
    // Preserve explicit legacy offline policies. Never set these environment
    // variables from UI choices: all three UI switches are independent.
    const offline=env.CODEX_MONITOR_NETWORK_DISABLED==='1';
    const noQuota=offline || env.CODEX_MONITOR_QUOTA_DISABLED==='1';
    this.locked={account:noQuota,session:noQuota || env.CODEX_MONITOR_THREAD_USAGE!==undefined,traffic:offline};
    this.values={
      account:!noQuota && readFlag(path.join(this.dir,flags.account)),
      session:threadUsageEnabled(home,env),
      traffic:!offline && readFlag(path.join(this.dir,flags.traffic))
    };
  }
  snapshot() { return {...this.values,locked:{...this.locked}}; }
  change(input) {
    const {key,enabled,confirmed}=input??{};
    if(typeof key!=='string'||!Object.hasOwn(flags,key)||typeof enabled!=='boolean'||
       Object.keys(input).some(k=>!['key','enabled','confirmed'].includes(k)))return 400;
    if(this.locked[key] || (key==='session' && enabled && confirmed!==true))return 403;
    if(this.values[key]===enabled)return 200;
    const target=path.join(this.dir,flags[key]),tmp=target+'.'+randomUUID()+'.tmp';
    try {
      fs.mkdirSync(this.dir,{recursive:true});
      fs.writeFileSync(tmp,enabled?'1':'0',{flag:'wx',mode:0o600});
      fs.renameSync(tmp,target);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return 500;
    }
    this.values[key]=enabled;
    return 200;
  }
}

// Local dashboard only. Neither a cross-site form nor a GET may opt in.
export async function changeSettings(req,origin,settings,apply) {
  if(req.headers.origin!==origin || req.headers['x-monitor-action']!=='change-settings')return 403;
  if(req.headers['content-type']?.split(';')[0]!=='application/json')return 415;
  let raw='',input;
  try {
    for await(const chunk of req){raw+=chunk;if(raw.length>512)return 413;}
    input=JSON.parse(raw);
  } catch { return 400; }
  const before=settings.snapshot();
  const status=settings.change(input);
  if(status===200 && before[input.key]!==input.enabled)apply(input.key,input.enabled);
  return status;
}
