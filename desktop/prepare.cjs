'use strict';
const {existsSync,readFileSync,readdirSync,writeFileSync} = require('node:fs');
const {join,resolve} = require('node:path');
const {createHash} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const root=resolve(__dirname,'..');

function npm(pkg,command) {
  // Arguments are fixed here, not taken from project names or user input.
  const win=process.platform==='win32';
  const args=win ? ['/d','/s','/c','npm.cmd '+command] : command.split(' ');
  const run=spawnSync(win ? process.env.ComSpec || 'cmd.exe' : 'npm',args,
    {cwd:join(root,pkg),stdio:'inherit',windowsHide:true});
  if(run.error || run.status!==0) throw Error('Dependency setup failed in '+pkg+'. See npm output above.');
}
function digest(dir,files) {
  const hash=createHash('sha256');
  for (const name of files.sort()) hash.update(name+'\0').update(readFileSync(join(dir,name))).update('\0');
  return hash.digest('hex');
}
function ensure(pkg,entry,withScripts=false) {
  const dir=join(root,pkg);
  const stamp=join(dir,'node_modules','.our-future-lock');
  const key=digest(dir,['package.json','package-lock.json']);
  if(existsSync(join(dir,'node_modules',entry)) && existsSync(stamp) && readFileSync(stamp,'utf8')===key) return;
  npm(pkg,'ci --no-audit --no-fund'+(withScripts?'':' --ignore-scripts'));
  writeFileSync(stamp,key);
}
function build() {
  const dir=join(root,'frontend');
  const source=['index.html','tsconfig.json','vite.config.ts','package.json','package-lock.json'];
  for(const base of ['src','public']) {
    for(const entry of readdirSync(join(dir,base),{recursive:true, withFileTypes:true})) {
      if(entry.isFile()) source.push(require('node:path').relative(dir,join(entry.parentPath,entry.name)));
    }
  }
  const version=digest(dir,source);
  const stamp=join(dir,'node_modules','.our-future-build');
  if(existsSync(join(dir,'dist','index.html')) && existsSync(stamp) && readFileSync(stamp,'utf8')===version) return;
  npm('frontend','run build');
  writeFileSync(stamp,version);
}
try {
  if(Number(process.versions.node.split('.')[0])<24) throw Error('Use Node.js 24 or newer.');
  ensure('relay-kit','js-tiktoken/index.js');
  ensure('frontend','vite/bin/vite.js');
  build();
  if(process.argv.includes('--electron')) ensure('desktop','electron/dist/electron.exe',true);
} catch(error) {
  console.error(error.message);process.exitCode=1;
}
