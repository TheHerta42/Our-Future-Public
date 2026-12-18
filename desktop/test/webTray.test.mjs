import {existsSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFile, mkdtemp, mkdir, writeFile, rm, cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import helpers from '../mainInstance.cjs';
import web from '../rolesWeb.cjs';
import api from '../webTray.cjs';
import managers from '../hubManager.cjs';

const root = resolve(import.meta.dirname,'../..');
const {WebTray, waitClosed} = api;
const {HubManager} = managers;
const {inspectInstance, origin, pages} = helpers;
async function fixture(t) {
  const base=join(root,'tmp');
  await mkdir(base,{recursive:true});
  const dir=await mkdtemp(join(base,'tray-test-'));
  t.after(async()=> {
    if (resolve(dir).startsWith(resolve(base,'tray-test-'))) await rm(dir,{recursive:true,force:true,maxRetries:4});
  });
  return dir;
}

test('resume requires an exact match of local library, listening process, and health', async()=>{
  const probes={available:async()=>false,listener:async()=>123,lease:()=>123,check:async()=>true};
  for (const [change,expected] of [
    [{},'main'], [{available:async()=>true},'free'], [{listener:async()=>987},'other'],
    [{listener:async()=>null,lease:()=>null},'other'], [{lease:()=>undefined},'other'],
    [{listener:async()=>{throw Error('unavailable');}},'other'], [{check:async()=>false},'waiting'],
    [{check:async()=>{throw Error('timeout');}},'waiting'],
  ]) assert.equal((await inspectInstance(root,{...probes,...change})).kind,expected);
  let count=0;
  assert.equal((await inspectInstance(root,{...probes,lease:()=>++count===1 ? 123:456})).kind,'waiting');
});

test('the old web command reopens only this library and never terminates an existing owner',async()=>{
  const urls=[];
  const args={root, open:async url=>urls.push(url), inspect:async()=>({kind:'main',pid:24})};
  await web.serve(args);
  await web.serve({...args,chat:true});
  await assert.rejects(web.serve({...args,inspect:async()=>({kind:'other',pid:72})}),/4318.*72/);
  assert.deepEqual(urls,[origin+pages.home, origin+pages.chat]);
});

test('tray can adopt a running library without inspecting any login links or restarting the service',async()=>{
  const opened=[],log=[];
  let present=true;
  const tray=new WebTray({root,emit:r=>log.push(r),open:async url=>opened.push(url),
    inspect:async()=>({kind:'main',pid:77}), stillAttached:async pid=>pid===77 && present,
    prepare:async()=>assert.fail('must not migrate'),makeManager:()=>assert.fail('no second listener')});
  await tray.handle('dock');
  assert.equal(tray.mode,'attached');
  assert.equal(opened.length,0);
  await tray.handle('home');
  await tray.handle('service');
  await tray.handle('chat');
  assert.deepEqual(opened,[origin+pages.home,origin+pages.service,origin+pages.chat]);
  await tray.handle('stop');
  assert.equal(log.at(-1).type,'notice');
  assert.equal(tray.mode,'attached');
  present=false;
  await tray.handle('refresh');
  assert.equal(tray.mode,'offline');
  await tray.handle('hide');
  assert.equal(log.at(-1).type,'exit');
});

test('a foreign instance and a cancelled initial import leave the existing data untouched',async()=>{
  let started=0;
  for (const kind of ['other','waiting','free']) {
    const events=[];
    const tray=new WebTray({root,emit:r=>events.push(r),open:async()=>{started++;},
      inspect:async()=>({kind,pid:85}),makeManager:()=>{started++;},
      ask:async()=>false,prepare:async(_,box)=>(await box.showMessageBox({})).response===0});
    await tray.handle('home');
    assert.equal(tray.mode,'offline');
    if(kind!=='free') assert.equal(events.at(-1).type,'notice');
  }
  assert.equal(started,0);
});

test('busy, interrupted and racing shutdowns preserve the live owner and never escalate to a kill',async()=>{
  for(const issue of ['busy','race','unreachable']) {
    const events=[];
    let stops=0;
    const manager=Object.assign(new EventEmitter(),{
      operatorUrl:origin+'/open?token=UNEXPOSED',origin,status:'running',
      child:{pid:57},childClosed:Promise.resolve(),start:async()=>{},
      stop:async()=>assert.fail('forced stop not allowed'),
    });
    const tray=new WebTray({root,emit:r=>events.push(r),open:async()=>{},
      inspect:async()=>({kind:'free'}),prepare:async()=>true,makeManager:()=>manager,
      request:async(_,stop)=>{
        if(issue==='unreachable') throw Error('http://local.invalid/?token=UNEXPOSED');
        if(stop){stops++; return false;}
        return issue==='busy'?1:0;
      }});
    await tray.handle('home');
    await tray.handle('restart');
    assert.equal(stops,issue==='race'?1:0);
    assert.equal(tray.mode,'managed');
    assert.equal(tray.manager,manager);
    assert.equal(events.at(-1).type,'notice');
    assert.doesNotMatch(JSON.stringify(events),/UNEXPOSED/);
  }
  assert.equal(await waitClosed(new Promise(()=>{}),20),false);
});

test('real isolated Hub supports console, chat and service from one process, idle restart and clean exit',
 {timeout:40000},async t=>{
  const dir=await fixture(t);
  const dbPath=join(dir,'hub.sqlite');
  const instances=[],events=[],locations=[];
  t.after(async()=>{for(const proc of instances) if(proc.child)await proc.stop();});
  const tray=new WebTray({root,emit:r=>events.push(r),inspect:async()=>({kind:'free'}),
    prepare:async()=>true,makeManager:()=>{
      const m=new HubManager({repoRoot:root,demo:true,dbPath,port:0,logDir:dir});
      instances.push(m); return m;
    },open:async address=>{
      const r=await fetch(address,{redirect:'manual'});
      assert.equal(r.status,303);
      const loc=r.headers.get('location');
      const cookie=r.headers.get('set-cookie').split(';')[0];
      const page=await fetch(new URL(loc,address),{headers:{cookie}});
      assert.equal(page.status,200);
      const json=await fetch(new URL('/api/v1/system/workbench',address),{headers:{cookie}});
      assert.equal(json.status,200);
      assert.equal((await json.json()).active,0);
      await page.body.cancel();
      locations.push(loc);
    }});
  await Promise.all(['home','service','chat'].map(action=>tray.handle(action)));
  assert.deepEqual(locations,[pages.home,pages.service,pages.chat]);
  assert.equal(instances.length,1);
  assert.equal(tray.active,0);
  const old=tray.manager.origin;
  await tray.handle('restart');
  assert.equal(instances.length,2);
  assert.equal(instances[0].child,null);
  assert.equal(instances[1].status,'running');
  assert.equal(locations.at(-1),pages.home);
  await tray.handle('stop');
  assert.equal(instances[1].child,null);
  await assert.rejects(fetch(old+'/health'));
  assert.equal(events.at(-1).type,'exit');
  assert.doesNotMatch(JSON.stringify(events),/token=|\/open|Bearer/);
  assert.doesNotMatch(await readFile(join(dir,'hub.log'),'utf8'),/token=[a-z0-9_-]{16,}/i);
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try { assert.equal(db.prepare('select count(*) n from hub_lease').get().n,0); }
  finally { db.close(); }
});

test('the installed Windows tray accepts a second launch, coalesces double clicks and routes three pages',
 {skip:process.platform!=='win32' || !existsSync(join(root,'desktop','tray-runtime','OurFutureTray.exe')),timeout:27000},async t=>{
  const dir=await fixture(t);
  const install=join(dir,'Example workspace');
  const app=install;
  const runtime=join(app,'desktop','tray-runtime');
  await cp(join(root,'desktop','tray-runtime'),runtime,{recursive:true});
  const wrappers=['Start-Our-Future.cmd','Start-Our-Future-Chat.cmd'];
  for(const wrapper of wrappers) await cp(join(root,wrapper),join(install,wrapper));
  await writeFile(join(app,'desktop','prepare.cjs'),'// No dependency installation in tests.');
  const log=join(app,'requests.log');
  const exe=join(runtime,'OurFutureTray.exe');
  // A fake child for the copied tray only. It records navigation names, never
  // opens a browser, and exits through the app's ordinary lifecycle.
  await writeFile(join(app,'desktop','webTray.cjs'),[
    "const send=data=>console.log(JSON.stringify(data));",
    "const finish=()=>{send({type:'exit'});}; setTimeout(finish,14000).unref();",
    "require('node:readline').createInterface({input:process.stdin}).on('line',name=>{",
    "require('node:fs').appendFileSync('requests.log',process.pid+' '+name+'\\n');",
    "if(name==='service')finish();else send({type:'state',mode:'managed',active:0,pid:process.pid});",
    "});"
  ].join('\n'));
  const run=arg=>spawn(exe,[arg],{cwd:dir,stdio:'ignore',windowsHide:true,
    env:{...process.env,OUR_FUTURE_NODE:process.execPath}});
  const launch=wrapper=>spawn(process.env.ComSpec, ['/d','/c',wrapper],{
    cwd:install,stdio:'ignore',windowsHide:true,env:{...process.env,OUR_FUTURE_NODE:process.execPath}});
  const first=run('--dock');
  const exit=once(first,'exit');
  const record=()=>readFile(log,'utf8').catch(()=>'');
  const seen=async name=>{
    for(let i=0;i<65;i++){ if((await record()).includes(' '+name+'\n'))return; await pause(100); }
    assert.fail('tray did not handle '+name);
  };
  await seen('dock');
  assert.equal((await once(run('--status'),'exit'))[0],0);
  await Promise.all([once(run('--home'),'exit'),once(run('--home'),'exit')]);
  await seen('home');
  assert.equal((await once(launch(wrappers[1]),'exit'))[0],0);
  await seen('chat');
  // Each .cmd runs the same in-memory tray. Separated requests are not lost.
  for(const entry of [wrappers[0], wrappers[0], wrappers[0]]) {
    const n=(await record()).trim().split('\n').length;
    assert.equal((await once(launch(entry),'exit'))[0],0);
    for(let i=0;i<20 && (await record()).trim().split('\n').length===n;i++)await pause(80);
    assert.equal((await record()).trim().split('\n')[n]?.split(' ')[1],'home');
    assert.equal((await once(launch(wrappers[1]),'exit'))[0],0);
    for(let i=0;i<20 && (await record()).trim().split('\n').length===n+1;i++)await pause(80);
    assert.equal((await record()).trim().split('\n')[n+1]?.split(' ')[1],'chat');
  }
  await once(run('--service'),'exit');
  assert.equal((await exit)[0],0);
  const rows=(await record()).trim().split('\n').map(row=>row.split(' '));
  assert.deepEqual(rows.map(row=>row[1]),['dock','home','chat','home','chat','home','chat','home','chat','service']);
  assert.equal(new Set(rows.map(row=>row[0])).size,1);
  assert.equal((await once(run('--status'),'exit'))[0],1);
});
