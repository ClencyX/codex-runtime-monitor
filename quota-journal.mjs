import fs from 'node:fs';
import path from 'node:path';

export const quotaRetention = 8 * 86_400_000;
export const boundaryRetention = 16 * 86_400_000;
const dateName = at => new Date(at).toISOString().slice(0, 10);

// A retained official cutoff can still refer to work a week before it.
// Keep only the fields needed to reconstruct membership, including the
// native/fork distinction. Never move balances or token counts to this tier.
function boundaryRecord(r) {
  const {type,source,turn}=r;
  if(type==='task')return {type,source,turn,start:r.start,end:r.end,status:r.status,internal:r.internal};
  if(type==='parent')return {type,id:r.id,parentId:r.parentId,createdAt:r.createdAt,forked:r.forked};
  if(type==='turn-link')return {type,source,turn,rootTurn:r.rootTurn,replayed:r.replayed};
  if(type==='turn-native'||(type==='turn-tokens'&&r.origin==='native'))return {type:'turn-native',source,turn};
}

// This cache contains quota observations and turn boundaries, never prompts or tool output.
export class QuotaJournal {
  constructor(home, now, backup=null) {
    this.backup=backup;
    this.dir = path.join(home, 'cache', 'codex-runtime-monitor', 'quota-v2');
    this.since = now;
    this.error = false;
    this.day = '';
    try {
      fs.mkdirSync(this.dir, {recursive:true});
      const marker = path.join(this.dir, 'enabled-at');
      try { fs.writeFileSync(marker, String(now), {flag:'wx'}); }
      catch (error) { if (error.code !== 'EEXIST') { this.error = true; return; } }
      const saved = Number.parseInt(fs.readFileSync(marker, 'utf8'), 10);
      if (!Number.isSafeInteger(saved) || saved <= 0) { this.error = true; return; }
      this.since = saved;
      // On upgrade the old journal may already have deleted earlier days.
      // Do not interpret those missing days as proof that no work left.
      const start=path.join(this.dir,'boundaries-from');
      const floor=Math.max(saved,now-quotaRetention);
      try { fs.writeFileSync(start,String(floor),{flag:'wx'}); }
      catch(error) { if(error.code!=='EEXIST')throw error; }
      const prior=Number(fs.readFileSync(start,'utf8'));
      if(!Number.isSafeInteger(prior)||prior<saved||prior>now)throw Error('invalid history start');
      this.boundarySince=prior;
    } catch { this.error = true; }
  }

  files(now) {
    this.backup?.beforeCleanup(now);
    const earliest=dateName(now-quotaRetention), oldest=dateName(now-boundaryRetention);
    const keep=[];
    for(const name of fs.readdirSync(this.dir).sort()) {
      if(!/^\d{4}-\d\d-\d\d(?:\.bounds)?\.jsonl$/.test(name))continue;
      const day=name.slice(0,10), file=path.join(this.dir,name);
      if(day<oldest){fs.unlinkSync(file);continue;}
      if(day>=earliest || name.endsWith('.bounds.jsonl')){keep.push(name);continue;}
      // Compact an expired mixed file before removing it. This also migrates
      // existing 8-day journals without copying newer observations twice.
      const bounds=[],native=new Set();
      for(const line of fs.readFileSync(file,'utf8').split('\n')){
        if(!line)continue;
        let item;
        try{item=boundaryRecord(JSON.parse(line));}catch{this.error=true;continue;}
        if(!item)continue;
        if(item.type==='turn-native'){
          const key=item.source+':'+item.turn;
          if(native.has(key))continue;
          native.add(key);
        }
        bounds.push(JSON.stringify(item));
      }
      if(bounds.length){
        const target=day+'.bounds.jsonl';
        fs.appendFileSync(path.join(this.dir,target),'\n'+bounds.join('\n')+'\n');
        keep.push(target);
      }
      fs.unlinkSync(file);
    }
    this.day = dateName(now);
    return [...new Set(keep)].sort();
  }

  restore(now, consume) {
    try {
      for (const name of this.files(now)) {
        for (const line of fs.readFileSync(path.join(this.dir, name), 'utf8').split('\n')) {
          if (!line) continue;
          try { consume(JSON.parse(line)); } catch { this.error = true; }
        }
      }
    } catch { this.error = true; }
  }

  // Display-only data is not a stream of observations. Replace its bounded
  // set atomically, without appending copies to the accounting journal.
  readDisplay() { return this.readGroups('display-groups.json'); }
  writeDisplay(groups) { this.displayError=!this.writeGroups('display-groups.json',groups); }
  readQuiet() { return this.readGroups('quiet-proofs.json'); }
  writeQuiet(groups) { this.quietError=!this.writeGroups('quiet-proofs.json',groups); }
  readTerms() { return this.readGroups('confirmed-terms.json'); }
  writeTerms(terms) { this.termsError=!this.writeGroups('confirmed-terms.json',terms); }

  readGroups(name) {
    try {
      const file=path.join(this.dir,name);
      if(fs.statSync(file).size>16*1024*1024)return [];
      const groups=JSON.parse(fs.readFileSync(file,'utf8'));
      return Array.isArray(groups)?groups:[];
    } catch { return []; }
  }

  writeGroups(name,groups) {
    const file=path.join(this.dir,name);
    try {
      fs.writeFileSync(file+'.tmp',JSON.stringify(groups));
      fs.renameSync(file+'.tmp',file);
      return true;
    } catch {
      // An unavailable presentation cache must not cancel verified charges.
      return false;
    }
  }

  append(at, record, now) {
    if (at < this.since || at < now-boundaryRetention) return;
    if(at<now-quotaRetention){
      record=boundaryRecord(record);
      if(!record)return;
    }
    try {
      if (dateName(now) !== this.day) this.files(now);
      // A leading newline also isolates a truncated last record following an unclean exit.
      const day=dateName(at), suffix=day<dateName(now-quotaRetention)?'.bounds.jsonl':'.jsonl';
      fs.appendFileSync(path.join(this.dir,day+suffix), '\n' + JSON.stringify(record));
      this.backup?.appended(record,suffix==='.bounds.jsonl');
    } catch { this.error = true; }
  }
}
