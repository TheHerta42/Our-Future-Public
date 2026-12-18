import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createConnectionPool } from '../relay-kit/core.mjs';
import { createStationPeer } from '../relay-kit/link.mjs';

const desktop = join(dirname(fileURLToPath(import.meta.url)),'..','desktop');
const localFile = join(desktop,'station-settings','relay.local.json');
const manifestFile = join(desktop,'relay.release.local.json');
const same = (a,b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
async function localJson(file) {
  const meta=await lstat(file);
  if (!meta.isFile() || meta.size>50000 || !same(file,await realpath(file))) throw Error('invalid file');
  return JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,''));
}
export async function localStationConfig(file=localFile,release=manifestFile) {
  try {
    const files=await localJson(release);
    if (!files || typeof files !== 'object' || Array.isArray(files) || !files['server.mjs'] ||
        !files['open-console.mjs'] || !files['src/app.mjs'] || !files['src/station/link.mjs'] ||
        Object.keys(files).length>100 || Object.values(files).some(h=>typeof h!=='string'||!/^[0-9a-f]{64}$/.test(h))) return null;
    // Per-install settings may point at a location, never replace the pinned release hashes.
    const value=await localJson(file);
    const { root,profile }=value;
    if (typeof root !== 'string' || !isAbsolute(root) || /^[\\/]{2}/.test(root) ||
        !same(root,await realpath(root)) || !(await lstat(root)).isDirectory()) return null;
    return { root, files, port:4398, dataDir:join(root,'.local','data'),
      profile:profile==='secondary'?'独立工作台':profile==='primary'?'主工作台':'本地工作台' };
  } catch { return null; }
}

export async function verifiedService({root,files}) {
  try {
    for (const [file,sha] of Object.entries(files)) {
      if (!/^(?:(?:src\/(?:station\/)?|ui\/)?[\w-]+\.(?:mjs|js|html|css)|package\.json)$/.test(file)) return false;
      const name=join(root,file);
      const meta = await lstat(name);
      if (!meta.isFile() || meta.size>4_000_000 || !same(name,await realpath(name)) ||
          createHash('sha256').update(await readFile(name)).digest('hex') !== sha) return false;
    }
    // Locally customized service settings are usable through an existing
    // peer. Keep startup under the operator's control for such installs.
    for (const path of ['relay.config.json','.local','.local/data','.local/data/relay.sqlite']) {
      const file=join(root,path);
      const meta=await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
      if (meta && (path==='relay.config.json' || meta.isSymbolicLink() || !same(file,await realpath(file)))) return false;
    }
    return true;
  } catch { return false; }
}

function launch(config,open) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:OUR_FUTURE|LOCAL_RELAY|RELAY|ELECTRON|NODE_|NPM_|CODEX_)|token|secret|password|(?:api|private)[_-]?key/i.test(name)));
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE='1';
  return new Promise((resolve,reject)=>{
    const child = spawn(process.execPath,[join(config.root,open?'open-console.mjs':'server.mjs'),
      ...(open ? ['--connected'] : ['--station'])],{cwd:config.root,env,shell:false,detached:!open,stdio:'ignore',windowsHide:true});
    child.on('error',reject);
    if (open) child.once('close',code=> code===0 ? resolve() : reject(Error('open')));
    else child.once('spawn',()=>{child.unref();resolve();});
  });
}

export function connectStationService(config,snapshot,{signal}={}) {
  if (!config) return { read:async()=>({configured:false,online:false,reason:'not_linked'}), close(){} };
  const peer = createStationPeer({...config,snapshot});
  const ops = createConnectionPool({ttl:0});
  let failure=null, pulse=null, closing=false;
  const stopped=()=>closing || signal?.aborted;
  const read=async (refresh=false)=>{
    if (stopped()) return {configured:true,online:false,reason:'closed'};
    const state=await peer.read({refresh});
    if (state.online) failure=null;
    return {configured:true,...state,...(!state.online && failure && {reason:failure})};
  };
  const start=()=>ops.read('start',async()=>{
    if ((await read(true)).online || stopped()) return;
    try {
      failure=null;
      if (!await verifiedService(config)) { failure='changed';return; }
      // Do not run an alternate service on a port that already responds.
      const res=await fetch('http://127.0.0.1:'+config.port+'/health',{redirect:'error',signal:AbortSignal.timeout(900)})
        .catch(()=>null);
      if (res) {await res.body?.cancel(); if (!(await read(true)).online) failure='occupied';return;}
      if (stopped()) return;
      await launch(config,false);
      for (const ms of [250,400,600,950,1400,2000,2500]) {
        await wait(ms,undefined,{signal});
        if (stopped() || (await read(true)).online) return;
      }
      failure='start_failed';
    } catch { failure='start_failed'; }
  });
  const open=()=>ops.read('open',async()=>{
    await start();
    if (!(await read(true)).online || stopped()) return false;
    if (!await verifiedService(config)) { failure='changed';return false; }
    await launch(config,true);
    return true;
  });
  function begin() {
    if (pulse || stopped()) return;
    void start().catch(()=>{failure='start_failed';});
    pulse=setInterval(()=>{void read(true).catch(()=>{});},9000);
    pulse.unref();
  }
  return {read,begin,start,open,close(){closing=true;clearInterval(pulse);}};
}
