import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {usagePoints,cacheScopes,threadId} from './quota-actual.mjs';

const endpoint = 'https://chatgpt.com/backend-api/wham/usage/thread_usage/query_v2';

export function threadUsageEnabled(home, env=process.env) {
  if (env.CODEX_MONITOR_NETWORK_DISABLED === '1' || env.CODEX_MONITOR_QUOTA_DISABLED === '1') return false;
  if (env.CODEX_MONITOR_THREAD_USAGE !== undefined) return env.CODEX_MONITOR_THREAD_USAGE === '1';
  try {
    return fs.readFileSync(path.join(home,'cache','codex-runtime-monitor','thread-usage.enabled'),'utf8').trim() === '1';
  } catch { return false; }
}

// Limit queries to local, non-archived roots in the monitor. Include known descendants
// even when their JSONL files are gone. Never send a title, path, token count or prompt.
export function queryThreads(home, entries, selected, account, now) {
  const name = fs.readdirSync(home).filter(n => /^state_\d+\.sqlite$/.test(n))
    .sort((a,b) => Number(b.match(/\d+/)[0])-Number(a.match(/\d+/)[0]))[0];
  if (!name) throw Error('unavailable');
  const db = new DatabaseSync(path.join(home,name),{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=50; BEGIN');
    const lookup = db.prepare('SELECT created_at,creator_account_id,archived,thread_source FROM threads WHERE id=?');
    const children = db.prepare('SELECT child_thread_id AS id FROM thread_spawn_edges WHERE parent_thread_id=?');
    const parents = db.prepare('SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=? LIMIT 1');
    const liveChildren = new Map();
    for (const e of entries) {
      if (!e.parentId) continue;
      if (!liveChildren.has(e.parentId)) liveChildren.set(e.parentId,[]);
      liveChildren.get(e.parentId).push(e);
    }
    const threads = [], seen = new Set();
    const roots = entries.filter(e => threadId(e.id) && !e.isWorkAgent && !e.parentId && !e.isGuardianReview &&
      (e.id === selected || e.mtime >= now-8*86400000)).sort((a,b) => Number(b.id===selected)-Number(a.id===selected) || b.mtime-a.mtime);
    for (const {id} of roots) {
      if (threads.length >= 100 || seen.size >= 1000) break;
      const root = lookup.get(id);
      if (!root || root.archived || seen.has(id) || parents.get(id) ||
          ['subagent','guardian_review'].includes(root.thread_source) ||
          root.creator_account_id && root.creator_account_id !== account ||
          !Number.isSafeInteger(root.created_at) || root.created_at<=0 || root.created_at*1000>now+5000) continue;
      const group = new Set([id]);
      let invalid = false;
      for (const parent of group) {
        for (const child of [...children.all(parent),...(liveChildren.get(parent)??[])]) {
          if (!threadId(child.id) || seen.has(child.id) || child.id === id) { invalid=true; break; }
          if (group.has(child.id)) continue;
          const owner = lookup.get(child.id)?.creator_account_id;
          if (owner && owner !== account || group.size + seen.size >= 1000) { invalid=true; break; }
          group.add(child.id);
        }
        if (invalid) break;
      }
      if (invalid) continue;
      for (const item of group) seen.add(item);
      group.delete(id);
      threads.push({thread_id:id, created_at:new Date(root.created_at*1000).toISOString(),
        descendant_thread_ids:[...group].sort()});
    }
    return threads;
  } finally { db.close(); }
}

export class ThreadUsageReader {
  constructor(home,{request=globalThis.fetch,now=Date.now}={}) {
    this.home=home;
    this.request=request;
    this.now=now;
  }

  async read(entries,selected,limits,coverage,onScopes,lastPlan) {
    if (this.stopped) throw Error('unavailable');
    const {tokens} = JSON.parse(await fs.promises.readFile(path.join(this.home,'auth.json'),'utf8'));
    if (this.stopped || !tokens?.access_token || !tokens.account_id) throw Error('unavailable');
    const threads = queryThreads(this.home,entries,selected,tokens.account_id,this.now());
    if (!threads.length) return [];
    // The prior plan can verify old records, never qualify a fresh reading.
    if(!this.denied)onScopes?.(cacheScopes(threads,tokens.account_id,limits?.planType || lastPlan));
    this.controller = new AbortController();
    try {
      const response = await this.request(endpoint,{
        method:'POST',redirect:'error',cache:'no-store',
        signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(12000)]),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+tokens.access_token,
          'ChatGPT-Account-Id':tokens.account_id},
        body:JSON.stringify({threads})
      });
      if (!response.ok) {
        if (response.status===401 || response.status===403) {
          this.denied=true;
          onScopes?.(null);
        }
        throw Error('unavailable');
      }
      const points=usagePoints(await response.json(),threads,tokens.account_id,limits,this.now(),coverage);
      this.denied=false;
      return points;
    } finally { this.controller=null; }
  }

  stop() { this.stopped=true; this.controller?.abort(); }
}
