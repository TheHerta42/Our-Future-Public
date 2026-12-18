// Private loopback telemetry. Peers exchange totals and observed model labels only.
// This protocol has no dispatch, authentication, grant or filesystem operation.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, writeFile, rename, lstat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createConnectionPool, emptyCounts, safeModelLabel } from './core.mjs';
import { publicUsage } from './meter.mjs';

export const linkRoute = '/_station/v1/exchange';
const linkFile = 'station-link.json';
const mac = (key, scope, value) => createHmac('sha256',key).update(scope + '\n' + JSON.stringify(value)).digest('base64url');
const equal = (a,b) => typeof a === 'string' && /^[\w-]{43}$/.test(a) && timingSafeEqual(Buffer.from(a),Buffer.from(b));
const integer = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9 ? n : 0;
const allowed = /^(?:codex|antigravity|deepseek|gemini|gemini-(?:a|b|edge|chrome|[a-z0-9-]{1,45})|workbuddy(?:-intl|-cn|-ai)?|chatgpt-web|openai-api|anthropic-api)$/;
export function publicReport(report) {
  const ids = new Set(), providers = [];
  for (const row of Array.isArray(report?.providers) ? report.providers.slice(0,90) : []) {
    if (typeof row?.id !== 'string' || !allowed.test(row.id) || ids.has(row.id)) continue;
    ids.add(row.id);
    const counts = emptyCounts();
    for (const k of Object.keys(counts)) counts[k] = integer(row.counts?.[k]);
    const recent = Number.isFinite(Date.parse(row.lastAt)) ? new Date(row.lastAt).toISOString() : null;
    const probe = /^(?:workbuddy|workbuddy-intl)$/.test(row.id) && integer(row.paired)>0 && row.probe;
    const selected=probe && safeModelLabel(probe.current);
    const seen=probe && Date.parse(probe.at);
    providers.push({id:row.id, counts, model:safeModelLabel(row.model), lastAt:recent,
      ...(publicUsage(row.usage) && {usage:publicUsage(row.usage)}),
      ...(selected && Number.isFinite(seen) && integer(probe.count)>0 && probe.count<=200 &&
        {probe:{at:new Date(seen).toISOString(),count:probe.count,current:selected}}),
      paired:integer(row.paired), installed:row.installed === true, running:row.running === true});
  }
  return {providers};
}
export function createStationLink({dataDir, snapshot, now = Date.now, key = randomBytes(32).toString('base64url')}) {
  let peer = null;
  const nonces = new Map();
  const file = join(dataDir, linkFile);
  const view = () => peer && now() - peer.received <= 23_000 ? {online:true, ...peer} : {online:false};
  async function publish(port) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw Error('无效端口');
    const temp = file + '.' + randomBytes(8).toString('hex');
    await writeFile(temp,JSON.stringify({port, key, v:1}),{flag:'wx',mode:0o600});
    try { await rename(temp, file); } catch (e) { await unlink(temp).catch(()=>{}); throw e; }
  }
  function answer(body) {
    if (!body || !Number.isSafeInteger(body.at) || Math.abs(now()-body.at)>12_000 ||
      typeof body.nonce !== 'string' || !/^[\w-]{24}$/.test(body.nonce) ||
      !equal(body.proof,mac(key,'workbench',[body.at,body.nonce,body.report]))) return;
    for (const [id,t] of nonces) if (t < now()-25_000) nonces.delete(id);
    if (nonces.has(body.nonce) || nonces.size >= 1024) return;
    nonces.set(body.nonce, now());
    peer = {received:now(), ...publicReport(body.report)};
    const report=publicReport(snapshot());
    return {report, proof:mac(key,'relay',[body.nonce,report])};
  }
  return {publish, answer, view};
}

export function createStationPeer({dataDir, snapshot, request=fetch, now=Date.now, port, ttl=4_000}) {
  const cache=createConnectionPool({ttl,clock:now});
  const offline={online:false, reason:'offline'};
  async function read() {
    const file=resolve(dataDir,linkFile);
    let link;
    try {
      const stat=await lstat(file);
      if (!stat.isFile() || stat.size>1024 || (await realpath(file)).toLowerCase()!==file.toLowerCase()) return {online:false, reason:'untrusted'};
      link=JSON.parse(await readFile(file,'utf8'));
    } catch (err) { return err?.code==='ENOENT' ? offline : {online:false, reason:'untrusted'}; }
    if (link.v!==1 || !Number.isInteger(link.port) || link.port<1 || link.port>65535 || (port && link.port!==port) ||
        typeof link.key!=='string' || !/^[\w-]{43}$/.test(link.key)) return {online:false, reason:'untrusted'};
    const at=now(), nonce=randomBytes(18).toString('base64url'), report=publicReport(snapshot());
    const proof=mac(link.key,'workbench',[at,nonce,report]);
    try {
      const response=await request('http://127.0.0.1:'+link.port+linkRoute,{method:'POST',redirect:'error',
        signal:AbortSignal.timeout(1700), headers:{'Content-Type':'application/json'},body:JSON.stringify({at,nonce,report,proof})});
      if (!response.ok) { await response.body?.cancel();return {online:false, reason:'mismatch'}; }
      let size=0;const parts=[];
      for await (const part of response.body) {
        size+=part.length;
        if (size>96*1024) throw Error('数据过长');
        parts.push(part);
      }
      const value=JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!equal(value.proof,mac(link.key,'relay',[nonce,value.report]))) return {online:false,reason:'mismatch'};
      return {online:true,received:now(),port:link.port,...publicReport(value.report)};
    } catch { return offline; }
  }
  return {read:({refresh=false}={})=>cache.read('peer',read,{refresh}),invalidate:cache.invalidate};
}
