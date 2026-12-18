// Read only the counters of a workbench-owned thread. No general history
// import, no credentials, no HTTP, and no writes to the clients' stores.
import {readFileSync, readdirSync, realpathSync, lstatSync} from 'node:fs';
import {join,resolve,isAbsolute,relative,sep} from 'node:path';
import * as zlib from 'node:zlib';
import {combine,counters,count,report} from './meter.mjs';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fileCap=48*1024*1024;
function safePath(root,entry,directory=false) {
  try {
    if (typeof root!=='string' || !isAbsolute(root) || /^[\\/]{2}/.test(root)) return false;
    const name=resolve(entry),base=resolve(root);
    const part=relative(base,name);
    if (isAbsolute(part) || part==='..' || part.startsWith('..'+sep) || !part) return false;
    if (relative(base,realpathSync.native(base)) || relative(name,realpathSync.native(name))) return false;
    const stat=lstatSync(name);
    return directory ? stat.isDirectory() : stat.isFile() && stat.size>0 && stat.size<=fileCap;
  } catch { return false; }
}

function codexPath(root,id,runs) {
  const dates=new Set();
  const ms=parseInt(id.replaceAll('-','').slice(0,12),16);
  for(const t of [ms,...runs.slice(0,2).map(r=>r.start)]) {
    if (!Number.isFinite(t) || t<1e12 || t>Date.now()+86400000) continue;
    const d=new Date(t);
    dates.add(d.toISOString().slice(0,10));
    dates.add(new Date(t-d.getTimezoneOffset()*60_000).toISOString().slice(0,10));
  }
  for (const date of dates) {
    const folder=join(root,'sessions',...date.split('-'));
    if (!safePath(root,folder,true)) continue;
    const names=readdirSync(folder).filter(f=>/^rollout-[0-9T:-]+-[\da-f-]+\.jsonl$/i.test(f) && f.endsWith('-'+id+'.jsonl'));
    if (names.length===1) {
      const path=join(folder,names[0]);
      if (safePath(root,path)) return path;
    }
  }
}

function *codexLines(path) {
  const bytes=readFileSync(path);
  let offset=0;
  while (offset<bytes.length) {
    const end=bytes.indexOf(10,offset);
    if (end<0) break;
    const part=bytes.subarray(offset,end);
    offset=end+1;
    const header=part.subarray(0,240).toString('utf8');
    if (!/"type"\s*:\s*"(?:event_msg|session_meta)"/.test(header)) continue;
    if (!/"type"\s*:\s*"(?:token_count|session_meta|turn_aborted|task_started|task_complete)"/.test(header)) continue;
    if (part.length>4*1024*1024) throw Error('oversized event');
    yield JSON.parse(part.toString('utf8'));
  }
}
export function codexTurns(events,id) {
  let valid=false,current=null,previous=0;
  const turns=[];
  for(const e of events) {
    const p=e.payload;
    if (e.type==='session_meta') {
      if (p?.id!==id || valid) return [];
      valid=true; continue;
    }
    if (!valid || e.type!=='event_msg') continue;
    if (p?.type==='task_started') {
      current={start:Date.parse(e.timestamp),turn:p.turn_id,calls:[]}; continue;
    }
    if (p?.type==='token_count') {
      const all=counters(p.info?.total_token_usage),last=counters(p.info?.last_token_usage);
      if (!all || all.totalTokens===previous) continue;
      if (current) {
        if (!last || all.totalTokens!==previous+last.totalTokens) current.invalid=true;
        else current.calls.push(last);
      }
      previous=all.totalTokens;
    }
    if (p?.type==='turn_aborted') current=null;
    if (p?.type==='task_complete' && current) {
      const sum=combine(current.calls);
      if (sum?.totalTokens>0 && !current.invalid && current.turn && p.turn_id===current.turn) {
        turns.push({start:current.start,end:Date.parse(e.timestamp),turn:current.turn,
          usage:report({...sum,calls:current.calls.length},'codex.history')});
      }
      current=null;
    }
  }
  return turns;
}

function *deepseekLog(file) {
  if (typeof zlib.zstdDecompressSync!=='function') return;
  const data=readFileSync(file);
  let offset=0,expanded=0,frames=0;
  while (offset<data.length && frames++<18000) {
    const {buffer,engine}=zlib.zstdDecompressSync(data.subarray(offset),{info:true,maxOutputLength:8*1024*1024});
    if (!engine.bytesWritten || (expanded+=buffer.length)>96*1024*1024) return;
    offset+=engine.bytesWritten;
    for(const line of buffer.toString('utf8').split('\n')) {
      if (!/^\s*\{\s*"type"\s*:\s*"(?:session|turn\/start|turn\/end|assistant\/message)"/.test(line)) continue;
      yield JSON.parse(line);
    }
  }
}
export function deepseekTurns(events,id) {
  const turns=[];
  let valid=false,active=null;
  for(const e of events) {
    if (e.type==='session') {
      if (e.id!==id || valid || e.version!==4) return [];
      valid=true;continue;
    }
    if (!valid) continue;
    const turn=e.data?.turn;
    if (e.type==='turn/start' && count(turn)!==null) active={turn,start:e.time,calls:[],seen:new Set()};
    if (!active || turn!==active.turn) continue;
    if (e.type==='assistant/message') {
      if (count(e.seq)===null || active.seen.has(e.seq)) { active.invalid=true;continue; }
      active.seen.add(e.seq);
      const u=e.data?.usage;
      if (count(u?.inputTokens)===null || count(u?.outputTokens)===null || count(u?.totalTokens)===null) {
        active.invalid=true;continue;
      }
      const cachedInputTokens=count(u.cacheReadTokens);
      const accounted=u.inputTokens+(cachedInputTokens??0)+(count(u.cacheWriteTokens)??0);
      // In v4 cache hits can be separate from input. Normalize to inclusive
      // input only if the reported total confirms the accounting convention.
      const inputTokens=u.totalTokens===accounted+u.outputTokens ? accounted :
        u.totalTokens===u.inputTokens+u.outputTokens ? u.inputTokens : null;
      const item=counters({...u,inputTokens,cachedInputTokens});
      if (!item || inputTokens===null || cachedInputTokens>inputTokens) active.invalid=true;
      else active.calls.push(item);
    }
    if (e.type==='turn/end') {
      const sum=combine(active.calls);
      if (sum?.totalTokens>0 && !active.invalid) turns.push({start:active.start,end:e.time,turn,
        usage:report({...sum,calls:active.calls.length},'deepseek.history')});
      active=null;
    }
  }
  return turns;
}

export function attribute(runs,turns) {
  const result=new Map();
  const possible=new Map();
  for (const r of runs) {
    if (![r.created,r.start,r.end].every(Number.isFinite) || r.created>r.start || r.start>r.end) continue;
    const candidates=turns.filter(t=>Number.isFinite(t.start) && Number.isFinite(t.end) && t.start<=t.end &&
      t.start>=r.created-1500 && t.start<=r.start+4000 && t.end>=r.start-(r.relay?10000:1500) && t.end<=r.end+9000 &&
      (!r.turn || r.turn===t.turn));
    if (candidates.length!==1) continue;
    const item=candidates[0];
    if (possible.has(item)) possible.set(item,null); else possible.set(item,r.ref);
  }
  for(const [t,key] of possible) if (key && t.usage) result.set(key,t.usage);
  return result;
}

export function readMeters(roots,runs) {
  const groups=new Map(),seen=new Map(),paths=new Map();
  for (const row of runs) {
    if (!['codex','deepseek'].includes(row.provider) || !uuid.test(row.id) || !roots?.[row.provider]) continue;
    const key=row.provider+'/'+row.id;
    if (!groups.has(key))groups.set(key,[]);
    groups.get(key).push(row);
  }
  const deepIds=new Set(runs.filter(r=>r.provider==='deepseek' && uuid.test(r.id)).map(r=>r.id));
  if (deepIds.size && roots?.deepseek) {
    const parent=join(roots.deepseek,'sessions');
    if (safePath(roots.deepseek,parent,true)) {
      for(const dir of readdirSync(parent,{withFileTypes:true}).slice(0,1000)) {
        if (!dir.isDirectory()) continue;
        // Look for exact referenced IDs only. Do not read any other session.
        for(const id of deepIds) {
          const path=join(parent,dir.name,id,'session.v4.jsonl.zstd');
          if (safePath(roots.deepseek,path)) paths.set(id,paths.has(id)?null:path);
        }
      }
    }
  }
  for (const rows of groups.values()) {
    try {
      const {provider,id}=rows[0];
      const path=provider==='codex'?codexPath(roots.codex,id,rows):paths.get(id);
      if (!path) continue;
      const turns=provider==='codex'?codexTurns(codexLines(path),id):deepseekTurns(deepseekLog(path),id);
      for(const [key,value] of attribute(rows,turns))seen.set(key,value);
    } catch { /* Optional local counters. A locked or incomplete file never blocks a handoff. */ }
  }
  return seen;
}
