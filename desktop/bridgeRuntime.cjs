'use strict';
// Only the explicit local build command creates a fingerprint. Normal startup only verifies it.
const {createHash} = require('node:crypto');
const {realpath, readFile, lstat, readdir, writeFile} = require('node:fs/promises');
const {join, relative, resolve} = require('node:path');
const outputs = ['workbuddy-bridge.deps.json','workbuddy-bridge.dll','workbuddy-bridge.exe',
  'workbuddy-bridge.runtimeconfig.json','WorkBuddy.Windows.UIAutomation.dll'];
const invalid = () => Object.assign(new Error('内置 WorkBuddy 桌面桥文件不完整或校验失败。'),{code:'BRIDGE_INTEGRITY'});

async function regularFile(path,limit) {
  const info=await lstat(path);
  if(!info.isFile() || info.size===0 || info.size>limit || relative(await realpath(path),path)!=='') throw invalid();
  return readFile(path);
}
async function fingerprint(root) {
  const dir=join(await realpath(root),'desktop','workbuddy-runtime');
  const names=await readdir(dir);
  if(names.length!==outputs.length || !outputs.every(n=>names.includes(n))) throw invalid();
  const hashes={};
  for(const n of outputs) hashes[n]=createHash('sha256').update(await regularFile(join(dir,n),4_000_000)).digest('hex');
  return {dir,hashes};
}
const manifest = root => join(root,'desktop','bridge.local.json');

async function packagedBridge(root) {
  const pinned=JSON.parse((await regularFile(manifest(root),4096)).toString('utf8'));
  let actual;
  try { actual=await fingerprint(root); } catch { throw invalid(); }
  if(!pinned || typeof pinned!=='object' || Object.keys(pinned).length!==outputs.length ||
    outputs.some(n=>pinned[n]!==actual.hashes[n])) throw invalid();
  return join(actual.dir,'workbuddy-bridge.exe');
}
if(require.main===module) {
  (async()=>{
    if(process.argv.length!==3 || process.argv[2]!=='--pin-local-build') throw invalid();
    const root=resolve(__dirname,'..');
    const {hashes}=await fingerprint(root);
    const old=await lstat(manifest(root)).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(old && (!old.isFile() || old.nlink!==1)) throw invalid();
    await writeFile(manifest(root),JSON.stringify(hashes),{mode:0o600});
    await packagedBridge(root);
  })().catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={packagedBridge};
