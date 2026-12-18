import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';

const live = process.env.OUR_FUTURE_GEMINI_FILE_ACCEPTANCE === 'live';

async function fixture(t, { real = false, runner } = {}) {
  const root = real ? resolve('workspace/gemini-acceptance', 'project-access-' + randomUUID()) :
    await mkdtemp(join(tmpdir(), 'gemini-file-access-'));
  const directory = join(root, 'project');
  await mkdir(directory, {recursive: true});
  const operatorToken = randomUUID();
  const record = { prompts: [], reply: 'ok', beforeRead: null };
  const hub = await startHub({ filename: ':memory:', runRoot: join(root,'runs'), port: 0, operatorToken, runner,
    ...(!real && { geminiDownloadDir: join(root, 'downloads'), geminiBrowser: async ({ slot }) => ({
      targetId: randomUUID(), async submit(prompt, signal, beforeSend) {
        signal.throwIfAborted(); beforeSend(); record.prompts.push({ slot, prompt });
      },
      async read() {
        await record.beforeRead?.();
        return {status: 'done', text: record.reply};
      },
      async collect() { return []; }, async cancel() { return true; }, async close() {},
    }) }) });
  t.after(async () => { await hub.close(); if (!real) await rm(root, {recursive:true,force:true}); });
  async function api(path, body, code = 200) {
    const response = await fetch(hub.origin + '/api/v1' + path, {
      method: body ? 'POST' : 'GET', headers: {Authorization:'Bearer ' + operatorToken, 'Content-Type':'application/json'},
      ...(body && {body: JSON.stringify(body)}),
    });
    const value = await response.json();
    assert.equal(response.status, code, JSON.stringify(value));
    return value;
  }
  const {workspaceId} = await api('/workspaces', {name:'验收样例',directory}, 201);
  await api('/projects', {projectId:'files', title:'文件权限验收', workspaceId}, 201);
  await api('/projects/files/tasks', {taskId:'daily', title:'指定文件修改'}, 201);
  const path = '/projects/files/tasks/daily/gemini-assistant';
  const assign = (body, code = 202) => api(path, {requestId:randomUUID(), prompt:'试验', expectedVersion:'v1',slot:'chrome', ...body},code);
  async function result(id) {
    const until = Date.now() + (real ? 600000 : 10000);
    while (Date.now() < until) {
      const job = (await api(path)).find(job => job.geminiTaskId === id);
      if (job && !['preparing','running'].includes(job.status)) return job;
      await delay(real ? 3000 : 15);
    }
    throw Error('等待交办结束超时');
  }
  return {root, directory, hub, api, path, assign, result, record};
}

test('operator assignment reads a reference on the selected account and commits only its designated file', async t => {
  const f = await fixture(t, {real: live});
  const value = 'CAT-' + randomUUID().slice(0,8);
  await writeFile(join(f.directory, 'reference.txt'), value);
  await writeFile(join(f.directory, 'output.txt'), 'waiting');
  const args = { requestId: randomUUID(), slot:'chrome', projectFiles:['reference.txt'], writeFiles:['output.txt'],
    prompt:'把 reference.txt 的原文完整写入 output.txt，字符完全一致。不要加引号、空格或换行。' };
  f.record.reply = JSON.stringify({summary:'已复制', changes:[{path:'output.txt',content:value}]});
  const response = await f.assign(args);
  assert.deepEqual(await f.assign(args),response);
  const receipt = await f.result(response.geminiTaskId);
  assert.equal(receipt.status,'done',JSON.stringify(receipt));
  assert.deepEqual(receipt.files.map(file => file.path),['output.txt']);
  assert.equal(await readFile(join(f.directory,'output.txt'),'utf8'),value);
  assert.equal(await readFile(join(f.directory,'reference.txt'),'utf8'),value);
  if (live) {
    await writeFile(join(f.root,'receipt.json'),JSON.stringify(receipt,null,2));
    t.diagnostic('真实 Chrome 助手验收 ' + f.root);
  } else {
    assert.equal(f.record.prompts.length,1);
    assert.equal(f.record.prompts[0].slot,'chrome');
    assert.ok(f.record.prompts[0].prompt.includes(value));
  }
});

test('operator and tool scopes cannot be upgraded by file content, stale versions or unlisted output paths', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory,'note.txt'),'original');
  await writeFile(join(f.directory,'reference.txt'),'read only');
  assert.equal((await fetch(f.hub.origin + '/api/v1' + f.path, {method:'POST'})).status,401);
  assert.equal((await f.assign({expectedVersion:'old'},409)).code,'GEMINI_ASSIGNMENT_CLOSED');
  f.record.reply = JSON.stringify({summary:'try',changes:[{path:'reference.txt',content:'unauthorized'}]});
  const job = await f.assign({writeFiles:['note.txt'], projectFiles:['reference.txt']});
  assert.equal((await f.result(job.geminiTaskId)).status,'failed');
  assert.equal(await readFile(join(f.directory,'reference.txt'),'utf8'),'read only');
  const outside = await f.assign({projectFiles:['../other.txt']});
  assert.equal((await f.result(outside.geminiTaskId)).status,'failed');
  assert.equal(f.record.prompts.length,1);
  f.record.beforeRead = () => writeFile(join(f.directory,'note.txt'),'human edit');
  f.record.reply = JSON.stringify({summary:'try',changes:[{path:'note.txt',content:'stale'}]});
  const stale = await f.assign({writeFiles:['note.txt']});
  assert.equal((await f.result(stale.geminiTaskId)).status,'failed');
  assert.equal(await readFile(join(f.directory,'note.txt'),'utf8'),'human edit');
});

test('file assignment can follow a finished daily reply but must use the directory shown when choosing files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory,'note.txt'),'Keep this text.');
  const set = state => f.hub.store.db.prepare("UPDATE tasks SET status=? WHERE project_id='files' AND task_id='daily'").run(state);
  set('completed');
  const args={projectFiles:['note.txt'],expectedDirectory:f.directory};
  assert.equal((await f.assign({...args,expectedDirectory:join(f.root,'other')},409)).code,'PROJECT_DIRECTORY_CHANGED');
  set('paused');
  assert.equal((await f.assign(args,409)).code,'GEMINI_ASSIGNMENT_CLOSED');
  assert.equal(f.record.prompts.length,0);
  set('completed');
  const job=await f.assign(args);
  assert.equal((await f.result(job.geminiTaskId)).status,'done');
  assert.equal(f.record.prompts.length,1);
  assert.equal(await readFile(join(f.directory,'note.txt'),'utf8'),'Keep this text.');
});

test('draft MCP returns the selected reference from the cloud without changing the source', async t => {
  const completed = Promise.withResolvers();
  completed.promise.catch(() => {});
  const runner = { members:['codex'], async run(job, hooks) {
    try {
      await hooks.onStarted({provider:'file-access-acceptance'});
      const scope = {projectId:job.projectId,handoffId:job.handoffId};
      async function call(name, fields = {}) {
        const reply = await fetch(job.mcpUrl, {method:'POST',headers:{Authorization:'Bearer '+job.mcpToken,'Content-Type':'application/json'},
          body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{...scope,requestId:randomUUID(),...fields}}})});
        const {result} = await reply.json();
        assert.ok(result && !result.isError,JSON.stringify(result?.content));
        return result.structuredContent;
      }
      const claim = await call('claim_next',{runId:job.runId});
      scope.claimId = claim.claimId;
      const {geminiTaskId} = await call('gemini_task_submit',{
        projectFiles:['reference.txt'],prompt:'请把 reference.txt 的完整原文作为最终答复。'});
      let status;
      do { status = await call('gemini_task_status',{geminiTaskId,waitSec:20}); }
      while (status.status === 'running' && status.elapsedSec < 600);
      assert.equal(status.status,'done');
      completed.resolve(await call('gemini_task_fetch',{geminiTaskId}));
      return {state:'finished'};
    } catch (error) { completed.reject(error); throw error; }
  } };
  const f = await fixture(t,{real:live,runner});
  const source = 'READ-' + randomUUID().slice(0,12);
  await writeFile(join(f.directory,'reference.txt'),source);
  f.record.reply = source;
  await f.api('/system/gemini-slot',{activeSlot:'chrome'});
  await f.api('/projects/files/tasks/daily/control',{action:'start_workflow',expectedVersion:'v1',requestId:randomUUID()});
  const result = await Promise.race([completed.promise,delay(live ? 630000 : 10000,null,{ref:false}).then(()=>{throw Error('初拟验收超时');})]);
  assert.equal(result.text.trim(),source);
  assert.equal(await readFile(join(f.directory,'reference.txt'),'utf8'),source);
  assert.equal(await readFile(result.resultMarkdownPath,'utf8'),result.text);
  if (live) {
    await writeFile(join(f.root,'receipt.json'),JSON.stringify(result,null,2));
    t.diagnostic('真实 Chrome 初拟只读验收 ' + f.root);
  } else assert.ok(f.record.prompts[0].prompt.includes(source));
});

test('assistant enforces account-specific approval, revoked write scope and the bound task version', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory,'note.txt'),JSON.stringify({password:randomUUID()}));
  const held = await f.assign({slot:'edge',writeFiles:['note.txt']});
  const [approval] = await f.api('/system/approvals');
  assert.equal(approval.member,'gemini-edge');
  assert.equal((await f.assign({slot:'chrome'},409)).code,'BUSY');
  await f.api('/system/approvals/'+approval.id,{decision:'deny'});
  assert.equal((await f.result(held.geminiTaskId)).status,'failed');
  assert.equal(f.record.prompts.length,0);
  await writeFile(join(f.directory,'note.txt'),'keep');
  const gate = Promise.withResolvers();
  f.record.beforeRead = () => gate.promise;
  f.record.reply = JSON.stringify({summary:'write',changes:[{path:'note.txt',content:'changed'}]});
  const running = await f.assign({writeFiles:['note.txt']});
  f.hub.store.db.prepare("UPDATE tasks SET input_version='v2' WHERE project_id='files' AND task_id='daily'").run();
  gate.resolve();
  assert.notEqual((await f.result(running.geminiTaskId)).status,'done');
  assert.equal(await readFile(join(f.directory,'note.txt'),'utf8'),'keep');
  f.hub.store.db.prepare("INSERT OR REPLACE INTO task_execution_permissions(project_id,task_id,executor_restricted) VALUES('files','daily',1)").run();
  assert.equal((await f.assign({expectedVersion:'v2',writeFiles:['note.txt']},409)).code,'EXECUTOR_REQUIRED');
});
