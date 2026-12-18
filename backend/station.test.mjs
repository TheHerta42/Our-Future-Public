import test from 'node:test';
import assert from 'node:assert/strict';
import { startHub } from './server.mjs';
import { dispatchState } from './station-jobs.mjs';
import { createStation } from './station.mjs';
import { createConnectionPool } from '../relay-kit/core.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { localStationConfig, verifiedService } from './station-service.mjs';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

async function fixture(t) {
  const operatorToken='owner-of-station-acceptance';
  const hub=await startHub({filename:':memory:',port:0,operatorToken,
    assistantTokens:{codex:'assistant-of-station-acceptance'},autoDispatch:false});
  t.after(()=>hub.close());
  const api=(path='',body,token=operatorToken)=>fetch(hub.origin+'/api/v1/system/station'+path,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(body && {body:JSON.stringify(body)})});
  return {...hub,api};
}

test('operator sees the correct project and one job per handoff, without prompt, grant or stderr',async t=>{
  const {api,store,execution}=await fixture(t);
  for (const projectId of ['first','second']) {
    store.registerProject({projectId,title:projectId});
    store.createTask({projectId,taskId:'task',title:'Review'});
    const {handoffId}=store.send(projectId,'task','user',{kind:'assignment',recipient:'antigravity',
      requestId:projectId,summary:'private_summary',body:'private_message'});
    const {runId}=execution.reserveDispatch({handoffId});
    execution.markStarted(runId,{provider:'private_provider',model:'v1-test',modelSource:'client_reported'});
    if (projectId==='second') store.db.prepare('INSERT INTO station_meter VALUES(?,?,?,?)')
      .run('run',runId,'direct',JSON.stringify({totalTokens:125,source:'acp.prompt'}));
    if (projectId==='second') execution.markDispatchEnded(runId,{state:'interrupted',reason:'private_reason'});
  }
  const current=await (await api('?projectId=first')).json();
  assert.equal(current.providers.length,6);
  const a=current.providers.find(x=>x.id==='antigravity');
  assert.equal(a.jobs.length,1);
  assert.equal(a.jobs[0].state,'running');
  assert.equal(a.jobs[0].effectiveModel,'v1-test');
  assert.equal(a.jobs[0].requestedModel,null);
  const all=await (await api('?projectId=first&scope=all')).json();
  const b=all.providers.find(x=>x.id==='antigravity');
  assert.equal(b.counts.review,1);
  assert.equal(b.counts.running,1);
  assert.equal(b.usage.totalTokens,125);
  assert.equal(a.usage.totalTokens,null);
  assert.equal(b.usageByModel[0].model,'v1-test');
  assert.equal(b.usageByModel[0].day.measured,1);
  assert.doesNotMatch(JSON.stringify(all),/private_|certificate|fingerprint|operatorToken/i);
  assert.equal((await api('?projectId=missing')).status,404);
  assert.ok([401,403,404].includes((await api('',null,'assistant-of-station-acceptance')).status));
  assert.equal((await api('',{action:'launch',member:'workbuddy',file:'foreign.exe'})).status,400);
  assert.equal((await api('',{action:'auto',member:'codex',enabled:true})).status,400);
});

test('auto enrollment is per edition, persists across station restart and never undoes manual revocation',async t=>{
  const {store}=await fixture(t);
  const calls=[];
  const paired=new Set();
  const installed=new Set(['workbuddy']);
  for (const projectId of ['existing','new','other']) store.registerProject({projectId,title:projectId});
  const opts={store,autoConnect:true,requireInstalled:true,memberStatus:{invalidate(){}},
    bridge:{view:(p,id)=>({state:paired.has(id+p)?'paired':'disabled'})},
    launcher:{hasClient:async id=>installed.has(id),trusted:async()=>true},
    local:{connect:async(p,id)=>{calls.push([p,id]);paired.add(id+p);}}};
  const s=createStation(opts);
  s.begin();
  await s.onNewProject('new');
  assert.deepEqual(calls,[['new','workbuddy']]);
  s.record('new','workbuddy','revoked');
  paired.clear();
  installed.add('workbuddy-intl');
  await s.action({action:'auto',member:'workbuddy',enabled:false});
  await s.close();
  const restored=createStation(opts);
  restored.begin();
  await restored.onNewProject('other');
  await restored.close();
  assert.deepEqual(calls,[['new','workbuddy'],['new','workbuddy-intl'],['other','workbuddy-intl']]);
});

test('job projection does not count dependencies, approvals, paused or uncertain jobs as runnable',()=>{
  for (const [input,state] of [
    [{status:'queued',blocked:2},'waiting'],[{dispatch:'waiting_approval'},'review'],
    [{status:'reconciling'},'review'],[{status:'paused'},'waiting'],[{dispatch:'failed',status:'queued'},'failed'],
    [{status:'claimed'},'running'],[{status:'completed'},'completed'],[{status:'open',automatic:true},'queued']
  ]) assert.equal(dispatchState(input)[0],state);
});

test('dependency view keeps visible role metadata within the originating project and task',async t=>{
  const {api,store}=await fixture(t);
  for(const projectId of ['first','second']) {
    store.registerProject({projectId,title:projectId});
    store.createTask({projectId,taskId:'task',title:'A task'});
  }
  const make=(projectId,requestId)=>store.send(projectId,'task','user',{kind:'assignment',
    recipient:'antigravity',requestId,summary:'private_summary',body:'private_text'}).handoffId;
  const first=make('first','first');
  const foreign=make('second','second');
  const owner=make('first','third');
  store.db.prepare('UPDATE handoffs SET dependencies=? WHERE handoff_id=?').run(JSON.stringify([first,foreign]),owner);
  const result=await (await api('?projectId=first')).json();
  const item=result.providers.find(x=>x.id==='antigravity').jobs.find(j=>j.id===owner);
  assert.equal(item.state,'waiting');
  assert.equal(item.blockers.length,1);
  assert.equal(item.blockers[0].member,'antigravity');
  assert.doesNotMatch(JSON.stringify(item),/private_/);
});

test('two client menus are serialized, coalesced, refreshable and immune to stale reads',async()=>{
  let calls=0,active=0;
  const pool=createConnectionPool({ttl:3000});
  const read=(id,refresh=false)=>pool.read(id,async()=>{
    assert.equal(++active,1); ++calls; await delay(4); --active; return calls;
  },{lane:'workbuddy-desktop',refresh});
  assert.deepEqual(await Promise.all([read('cn'),read('cn'),read('intl')]),[1,1,2]);
  assert.equal(await read('cn'),1);
  assert.equal(await read('cn',true),3);
  const older=read('cn',true);pool.invalidate('cn');
  assert.equal(await older,4);
  assert.equal(await read('cn'),5);
});

test('relay startup pins the release separately from installation settings and rejects modified services',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'station-service-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cfg=join(root,'settings.json');
  const release=join(root,'manifest.json');
  await mkdir(join(root,'src','station'),{recursive:true});
  const files={};
  for (const file of ['src/station/link.mjs','src/app.mjs','server.mjs','open-console.mjs']) {
    const body='// '+file;
    await writeFile(join(root,file),body);
    files[file]=createHash('sha256').update(body).digest('hex');
  }
  await writeFile(release,JSON.stringify(files));
  await writeFile(cfg,JSON.stringify({root,profile:'secondary',files:{}}));
  const settings=await localStationConfig(cfg,release);
  assert.equal(settings.profile,'独立工作台');
  assert.equal(await verifiedService(settings),true);
  await writeFile(join(root,'server.mjs'),'// different');
  assert.equal(await verifiedService(settings),false);
  await writeFile(release,JSON.stringify({}));
  assert.equal(await localStationConfig(cfg,release),null);
});
