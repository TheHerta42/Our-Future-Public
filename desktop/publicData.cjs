'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const {join, isAbsolute} = require('node:path');

// All public desktop launchers share the original public Electron profile.
// Never import projects, credentials or settings from an adjacent checkout.
function paths(root, env = process.env) {
  const roaming = env.APPDATA && isAbsolute(env.APPDATA) ? env.APPDATA : join(os.homedir(), 'AppData', 'Roaming');
  const home = join(roaming, 'our-future-public-desktop');
  const folder = join(home, 'data');
  return {home, folder, target: join(folder, 'hub.sqlite'), logs: join(home, 'logs')};
}

async function prepareDesktop(root, _dialog, env = process.env) {
  const {home,folder,target} = paths(root,env);
  for (const path of [home,folder]) {
    await fs.mkdir(path,{recursive:true,mode:0o700});
    const info = await fs.lstat(path);
    if(!info.isDirectory() || info.isSymbolicLink()) throw Error('工作台数据目录异常，已停止启动。');
  }
  for (const suffix of ['', '-wal','-shm','-journal','.integrations.json','.gemini-web.json','.codex.json']) {
    const info=await fs.lstat(target+suffix).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(info && !info.isFile()) throw Error('工作台数据路径异常，已停止启动。');
  }
  return true;
}
module.exports = {paths,prepareDesktop};
