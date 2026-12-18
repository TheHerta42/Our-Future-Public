import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHub } from './server.mjs';

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'of-connection-')));
  const directory = join(root, '临时项目');
  await mkdir(directory);
  const grants = [];
  const native = async () => ({state:'manual', detail:'no sidecar'});
  native.canConnectDirect = path => path === directory;
  native.connectDirect = async () => ({state:'session_ready', detail:'ACP'});
  const models = async () => ({probed:true,authStatus:'ready',defaultModel:'example',candidates:['example','other'],switchSupported:true,
    reasoning:[{model:'example',levels:['medium','high','max','unverified'],current:'medium'},
      {model:'not-offered',levels:['high'],current:'high'}]});
  const adapters = {codex:async () => ({state:'linked',nativeProjectId:'original'}),antigravity:native,
    deepseek:async () => grants.some(g=>g.member==='deepseek') ?
      ({state:'linked',nativeProjectId:'fish'}) : ({state:'authorization_required'})};
  const directoryGrants = Object.fromEntries(Object.keys(adapters).map(member=>[member,async params=>{
    grants.push({member,directory:params.workspaceDir});return {state:'granted',directory:params.workspaceDir};
  }]));
  const operatorToken = randomUUID();
  const hub = await startHub({filename:':memory:',operatorToken,runRoot:join(root,'runs'),autoDispatch:false,port:0,
    integrations:{adapters, directoryGrants, nativeRequiredMembers:['codex','antigravity'],
      runners:{codex:{probe:models},deepseek:{probe:models},antigravity:{directRunner:{probe:models}}}}});
  t.after(async () => {await hub.close();await rm(root,{recursive:true,force:true});});
  async function call(path,body,status=200,method=body?'POST':'GET') {
    const response = await fetch(hub.origin+'/api/v1/projects'+path,{method,
      headers:{Authorization:'Bearer '+operatorToken,'Content-Type':'application/json'},
      ...(body && {body:JSON.stringify(body)})});
    const result=await response.json();
    assert.equal(response.status,status,JSON.stringify(result));
    return result;
  }
  return {call, hub, grants, directory, project:{projectId:'p',title:'新项目',projectDirectory:directory}};
}

test('folder-first creation remembers one directory and authorizes only once. A plain task creates no outbox rows',async t=>{
  const {call, hub, directory, grants, project}=await setup(t);
  const request={...project,connectDirectory:directory};
  const created=await call('',request,201);
  assert.ok(created.workspaceId);
  assert.deepEqual(grants.map(g=>g.member).sort(),['antigravity','codex','deepseek']);
  assert.ok(grants.every(entry=>entry.directory===directory));
  await call('',request,201);
  assert.equal(grants.length,3);
  const view = await call('/p/connections');
  assert.equal(view.apps.find(a=>a.member==='antigravity').state,'session_ready');
  assert.equal(view.apps.filter(a=>a.runnable).length,3);
  await call('/p/tasks',{taskId:'t',title:'新事项',currentOwner:'antigravity'},201);
  assert.equal(hub.store.db.prepare('SELECT count(*) n FROM outbox').get().n,0);
  await call('/p/connections',{directory,connect:true,expectedDirectory:null},409);
  assert.equal(grants.length,3);
});

test('多人点名只接受项目内的文本，拒绝敏感、目录变化、未知档位和过长附件，原编号重试不会多派',async t=>{
  const {call,hub,project,directory}=await setup(t);
  await call('',{...project,connectDirectory:directory},201);
  const task=await call('/p/tasks',{taskId:'p1',title:'对比'},201);
  const request={kind:'parallel_dispatch',requestId:randomUUID(),expectedVersion:'v1',expectedRevision:task.revision,
    text:'@Antigravity @DeepSeek 各写一段',members:['antigravity','deepseek'],reviewer:'codex',directory,projectFiles:['note.md']};
  const send=(updates,status)=>call('/p/tasks/p1/messages',{...request,...updates},status);
  await writeFile(join(directory,'note.md'),'password=fixture-only');
  await send({},403);
  await send({projectFiles:['../note.md']},403);
  await send({directory:directory+'x'},409);
  await send({efforts:{antigravity:'ultra'}},400);
  await send({efforts:{codex:'persistent'}},409);
  await send({members:['antigravity','deepseek','workbuddy']},403);
  await send({writeFiles:['note.md']},400);
  await writeFile(join(directory,'note.md'),'a'.repeat(16000));
  await send({},413);
  assert.equal(hub.store.db.prepare('select count(*) n from handoffs').get().n,0);
  await writeFile(join(directory,'note.md'),'同一份验收文件');
  const options={efforts:{codex:'max',antigravity:'high'}};
  const accepted=await send(options,200);
  assert.equal(accepted.handoffIds.length,2);
  await writeFile(join(directory,'note.md'),'password=fixture-only');
  assert.equal((await send(options,200)).batchId,accepted.batchId);
  await send({...options,text:'不同的要求'},409);
  assert.equal(hub.store.db.prepare('select count(*) n from handoffs').get().n,2);
  assert.equal(hub.execution.reserveDispatch({members:['antigravity']}).reasoningEffort,'high');
});

test('a disconnected lead cannot be assigned, saving without an owner is possible before connecting',async t=>{
  const {call,directory,grants,project}=await setup(t);
  await call('',project,201);
  assert.equal(grants.length,0);
  const task={taskId:'t',title:'新事项',currentOwner:'antigravity'};
  await call('/p/tasks',task,409);
  await call('/p/tasks',{...task,currentOwner:'user'},201);
  const updated=await call('/p/connections',{directory,connect:true,expectedDirectory:directory});
  assert.equal(updated.apps.find(a=>a.member==='antigravity').runnable,true);
  await call('/p/tasks',{...task,taskId:'now-ready'},201);
});

test('按岗选择强度跟随当前助手和实际模型，设置错误时不创建第一笔交办',async t=>{
  const {call,hub,project,directory}=await setup(t);
  await call('',{...project,connectDirectory:directory},201);
  const task = await call('/p/tasks',{taskId:'flow',title:'流程',goal:'只做本地测试',currentOwner:'deepseek',
    memberEfforts:{deepseek:'high'}},201);
  const roles = Object.fromEntries(['draft','review','finalize','execute','supervise','approve'].map(s=>[s,'deepseek']));
  const command={action:'start_workflow',expectedVersion:'v1',expectedRevision:task.revision,
    requestId:randomUUID(),roles,stageEfforts:{draft:'max'}};
  await call('/p/tasks/flow/control',{...command,stageEfforts:{draft:'medium'}},400);
  await call('/p/tasks/flow/control',{...command,stageModels:{draft:'other'}},409);
  assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);
  await call('/p/tasks/flow/control',command);
  const job=hub.execution.reserveDispatch({members:['deepseek']});
  assert.equal(job.reasoningEffort,'max');
  assert.equal(hub.store.getTask('p','flow').memberEfforts.deepseek,'high');
});

test('settings are capability-driven, scoped and idempotent, a one-message effort overrides precisely one handoff',async t=>{
  const {call,hub,project,directory}=await setup(t);
  await call('',{...project,connectDirectory:directory},201);
  const caps=await call('/p/models?member=antigravity');
  assert.deepEqual(caps.reasoning,[{model:'example',levels:['medium','high'],current:'medium'}]);
  const task={taskId:'t',title:'新事项',currentOwner:'antigravity',memberEfforts:{antigravity:'high'}};
  await call('/p/tasks',{...task,memberEfforts:{antigravity:'low'}},409);
  await call('/p/tasks',{...task,memberEfforts:{gemini:'high'}},400);
  const created=await call('/p/tasks',task,201);
  const msg={kind:'quick_dispatch',recipient:'antigravity',expectedVersion:'v1',expectedRevision:created.revision,text:'@Antigravity 核对',requestId:randomUUID()};
  await call('/p/tasks/t/messages',{...msg,requestedEffort:'low'},409);
  const one=await call('/p/tasks/t/messages',{...msg,requestedEffort:'medium'});
  const job=hub.execution.reserveDispatch({members:['antigravity']});
  assert.equal(job.handoffId,one.handoffId);
  assert.equal(job.reasoningEffort,'medium');
  hub.execution.markDispatchFailed(job.runId,'no connection');
  const fresh=hub.store.getTask('p','t');
  assert.equal(fresh.memberEfforts.antigravity,'high');
  const patch={member:'antigravity',model:'other',expectedRevision:fresh.revision,requestId:randomUUID()};
  const changed=await call('/p/tasks/t/models',patch,200,'PATCH');
  assert.equal(changed.memberEfforts,undefined);
  assert.deepEqual((await call('/p/tasks',task,201)).memberModels,{antigravity:'other'});
  const setEffort={...patch,model:null,effort:'high',requestId:randomUUID(),expectedRevision:changed.revision};
  const updated=await call('/p/tasks/t/models',setEffort,200,'PATCH');
  assert.deepEqual(updated.memberEfforts,{antigravity:'high'});
  assert.deepEqual((await call('/p/tasks/t/models',setEffort,200,'PATCH')).revision,updated.revision);
});
