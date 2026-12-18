import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubExecution } from './execution.mjs';
import { mcpResponse } from './rpc.mjs';
import { createGeminiDriver } from './runtime/gemini-web-driver.mjs';
import { GEMINI_TASK_TOOLS } from './runtime/deepseek-native-plugin/hub-tool-names.js';
import { HubStore } from './store.mjs';
import { startHub } from './server.mjs';
import { createWorkbenchApprovals } from './workbench.mjs';
import { TaskPermissions } from './task-permissions.mjs';

async function fixture(t, timeoutMs = 5000, sharedDownloads) {
  const root = await mkdtemp(join(tmpdir(), 'hub-gemini-'));
  const store = new HubStore(':memory:');
  const execution = new HubExecution(store);
  const approvals = createWorkbenchApprovals({ timeoutMs });
  const record = { sends: 0, stops: 0, status: 'running' };
  const permissions = new TaskPermissions({ store, execution, approvals, protectedPaths: [],
    connections: { binding: () => ({directory: root}) } });
  const driver = createGeminiDriver({ store, execution, approvals, permissions, filename: ':memory:',
    runRoot: root, downloadDir: sharedDownloads ?? join(root,'downloads'),
    async browser({ downloadDir }) {
      const guid = randomUUID();
      return {
        targetId: 'fixture',
        async submit(prompt, signal, beforeSend) { signal.throwIfAborted(); beforeSend(); record.sends++; record.prompt = prompt; },
        async read() { return { status: record.status, text: record.reply ?? '42', progressHint: 'fixture' }; },
        async collect() {
          await mkdir(downloadDir, { recursive: true });
          await writeFile(join(downloadDir, guid), 'owned attachment');
          return [{ name: 'answer.txt', guid }];
        },
        async cancel() { record.stops++; return true; },
        async close() {},
      };
    },
  });
  t.after(async () => { await driver.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const projectId = 'gemini-project', taskId = 'gemini-task';
  store.registerProject({ projectId, title: 'Gemini test' });
  store.createTask({ projectId, taskId, title: 'Gemini', goal: 'Check draft tool permissions' });
  const control = action => execution.control(projectId, taskId, 'user', { action, expectedVersion: 'v1', requestId: randomUUID() });
  const { handoffId } = control('start_workflow');
  const run = execution.reserveDispatch({ handoffId });
  const identity = { member: run.recipient, run };
  const { claimId } = execution.claimNext(projectId, run.recipient, { handoffId, runId: run.runId, requestId: randomUUID() });
  const rpc = (method,params,id = identity) => mcpResponse({ jsonrpc:'2.0', id:1, method, params }, id, store, execution, null, null, driver);
  const list = async id => (await rpc('tools/list',{},id)).result.tools.filter(t => GEMINI_TASK_TOOLS.includes(t.name));
  async function call(name, fields = {}, id = identity) {
    const { result } = await rpc('tools/call',{ name:'gemini_task_' + name, arguments:{ projectId, handoffId, claimId, requestId:randomUUID(), ...fields } },id);
    const payload = JSON.parse(result.content[0].text);
    if (result.isError) throw Object.assign(Error(payload.message), payload);
    assert.deepEqual(payload,result.structuredContent);
    return payload;
  }
  return { store, run, execution, approvals, driver, record, identity, control, list, call, root };
}

test('list and call share the bound workflow draft gate for all six stages, including stale clients', async t => {
  const f = await fixture(t);
  const specs = await f.list();
  assert.deepEqual(specs.map(s => s.name),GEMINI_TASK_TOOLS);
  assert.ok(specs.every(s => s.inputSchema.additionalProperties === false));
  for (const identity of [{ member:'codex' }, { ...f.identity, run:{...f.run,purpose:'daily'} }]) {
    assert.deepEqual(await f.list(identity),[]);
    await assert.rejects(f.call('submit',{ prompt:'a' },identity),{code:'TOOL_FORBIDDEN'});
  }
  await assert.rejects(f.call('submit',{prompt:'a',claimId:'foreign'}),{code:'claim_required'});
  await assert.rejects(f.call('submit',{prompt:'a',extra:true}),{code:'INVALID_INPUT'});
  for (const waitSec of [-1,26,'20']) await assert.rejects(f.call('status',{geminiTaskId:'x',waitSec}),{code:'INVALID_INPUT'});
  f.store.db.prepare("UPDATE handoffs SET step='review' WHERE handoff_id=?").run(f.run.handoffId);
  assert.deepEqual(await f.list(),[]);
  f.store.db.prepare("UPDATE handoffs SET step='draft' WHERE handoff_id=?").run(f.run.handoffId);
  for (const step of ['review','finalize','execute','supervise','approve']) {
    f.store.db.prepare('UPDATE execution_workflows SET step=?').run(step);
    assert.deepEqual(await f.list(),[]);
    for (const name of ['submit','status','fetch']) await assert.rejects(f.call(name),{code:'TOOL_FORBIDDEN'});
    f.store.db.prepare('UPDATE handoffs SET step=? WHERE handoff_id=?').run(step,f.run.handoffId);
    assert.deepEqual(await f.list({...f.identity,run:{...f.run,step}}),[]);
  }
});

test('sensitive dispatch holds global lock pending top-bar approval; rejection and timeout send nothing', async t => {
  const f = await fixture(t,100);
  for (const decision of ['deny','timeout']) {
    const pending = f.call('submit',{prompt:'check sk-test-sensitive'});
    const error = assert.rejects(pending,{code:'APPROVAL_DENIED'});
    const [approval] = f.approvals.list();
    assert.equal(approval.runId,f.run.runId);
    assert.ok(!JSON.stringify(approval).includes('sk-test-sensitive'));
    await assert.rejects(f.call('submit',{prompt:'parallel'}),{code:'BUSY'});
    assert.throws(() => f.driver.switchSlot('chrome'),{code:'BUSY'});
    if (decision === 'deny') await f.approvals.decide(approval.id,'deny');
    else await new Promise(resolve => setTimeout(resolve,120));
    await error;
  }
  assert.equal(f.record.sends,0);
  assert.equal(f.driver.switchSlot('chrome').activeSlot,'chrome');
});

test('draft attaches only project snapshots, scans the content before sending and never applies returned edits', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'note.txt');
  await writeFile(path, 'sk-test-example');
  const denied = assert.rejects(f.call('submit', {prompt:'read this',projectFiles:['note.txt']}), {code:'APPROVAL_DENIED'});
  const [approval] = f.approvals.list();
  assert.ok(approval);
  await f.approvals.decide(approval.id,'deny');
  await denied;
  assert.equal(f.record.sends,0);
  await assert.rejects(f.call('submit',{prompt:'write',writeFiles:['note.txt']}),{code:'INVALID_INPUT'});
  await assert.rejects(f.call('submit',{prompt:'read',projectFiles:['../secret.txt']}),{code:'PROJECT_PATH_DENIED'});
  await writeFile(path, 'readonly marker');
  f.record.status = 'done';
  f.record.reply = JSON.stringify({summary:'edit',changes:[{path:'note.txt',content:'rewritten'}]});
  const {geminiTaskId} = await f.call('submit',{prompt:'analyze',projectFiles:['note.txt']});
  assert.ok(f.record.prompt.includes('readonly marker'));
  assert.equal((await f.call('status',{geminiTaskId})).status,'done');
  assert.equal((await f.call('fetch',{geminiTaskId})).text,f.record.reply);
  assert.equal(await readFile(path,'utf8'),'readonly marker');
});

test('interrupt wakes long poll, stops remote work and invalidates fetch and list', async t => {
  const f = await fixture(t);
  const { geminiTaskId } = await f.call('submit',{prompt:'test'});
  const wait = f.call('status',{geminiTaskId,waitSec:25});
  f.control('interrupt');
  assert.equal((await wait).status,'cancelled');
  await assert.rejects(f.call('fetch',{geminiTaskId}),{code:'TOOL_FORBIDDEN'});
  await f.driver.close();
  assert.equal(f.record.stops,1);
  assert.deepEqual(await f.list(),[]);
});

test('two Hub databases share a browser lock while one waits for approval and performs a cloud task', async t => {
  const f = await fixture(t);
  const second = await fixture(t,5000, f.driver.slot().downloadDir);
  const pending = f.call('submit',{prompt:'Read ~/.ssh/id_ed25519'});
  await assert.rejects(second.call('submit',{prompt:'another database'}),{code:'BUSY'});
  assert.throws(() => second.driver.switchSlot('chrome'),{code:'BUSY'});
  assert.equal(f.approvals.list().length,1);
  await f.approvals.decide(f.approvals.list()[0].id,'allow_once');
  await pending;
  assert.equal(f.record.sends,1);
  await assert.rejects(second.call('submit',{prompt:'still busy'}),{code:'BUSY'});
  await f.driver.close();
  assert.equal(second.driver.switchSlot('chrome').activeSlot,'chrome');
});

test('interrupt during human approval clears the queue and never reaches the browser', async t => {
  const f = await fixture(t);
  const pending = assert.rejects(f.call('submit',{prompt:'check sk-test-interrupt'}),{code:'APPROVAL_DENIED'});
  assert.equal(f.approvals.list().length,1);
  f.control('interrupt');
  await pending;
  assert.equal(f.approvals.list().length,0);
  assert.equal(f.record.sends,0);
  assert.equal(f.driver.slot().busy,false);
});

test('request replay, readback, archive, completion notice and durable three-submission quota', async t => {
  const f = await fixture(t);
  f.record.status = 'done';
  for (let i=0;i<3;i++) {
    const args = { prompt:'test',requestId:randomUUID() };
    const { geminiTaskId } = await f.call('submit',args);
    assert.equal((await f.call('submit',args)).geminiTaskId,geminiTaskId);
    await assert.rejects(f.call('submit',{...args,prompt:'different'}),{code:'REQUEST_ID_CONFLICT'});
    assert.equal((await f.call('status',{ geminiTaskId,waitSec:20 })).status,'done');
    const result = await f.call('fetch',{geminiTaskId});
    assert.equal(result.artifactDir,join(f.root,f.run.runId,'gemini-artifacts',geminiTaskId));
    assert.equal(await readFile(result.resultMarkdownPath,'utf8'),result.text);
    assert.equal(await readFile(join(result.artifactDir,result.files[0]),'utf8'),'owned attachment');
    assert.deepEqual(await f.call('fetch',{geminiTaskId}),result);
  }
  assert.equal(f.store.operatorNotices(0,20).filter(n => n.summary.includes('Gemini')).length,3);
  assert.equal(f.record.sends,3);
  await assert.rejects(f.call('submit',{prompt:'fourth'}),{code:'QUOTA_LIMIT'});
});

test('the operator can switch idle profiles over HTTP and the selected slot survives a Hub restart', async t => {
  const root = await mkdtemp(join(tmpdir(),'gemini-slot-'));
  const filename = join(root,'hub.sqlite');
  const operatorToken = randomUUID();
  const options = {filename,port:0,operatorToken,geminiDownloadDir:join(root,'downloads')};
  let hub = await startHub(options);
  t.after(async () => { await hub.close(); await rm(root,{recursive:true,force:true}); });
  const endpoint = () => hub.origin + '/api/v1/system/gemini-slot';
  const headers = {Authorization:'Bearer ' + operatorToken,'Content-Type':'application/json'};
  assert.equal((await fetch(endpoint())).status,401);
  assert.equal((await (await fetch(endpoint(),{headers})).json()).activeSlot,'edge');
  const switchTo = body => fetch(endpoint(),{method:'POST',headers,body:JSON.stringify(body)});
  assert.equal((await switchTo({activeSlot:'chrome',extra:true})).status,400);
  assert.equal((await (await switchTo({activeSlot:'chrome'})).json()).activeSlot,'chrome');
  await hub.close();
  hub = await startHub(options);
  const config = await (await fetch(endpoint(),{headers})).json();
  assert.equal(config.activeSlot,'chrome');
  assert.deepEqual(config.slots,{edge:9222,chrome:9223});
  assert.equal(config.maxTasksPerWorkflowTask,3);
  assert.equal(config.pollIntervalMs,3000);
});

test('recovery reconciles a write interrupted before its receipt without repeating it', async t => {
  const f = await fixture(t);
  const files = [{path:'note.txt',sha256:createHash('sha256').update('written').digest('hex')}];
  const insert = f.store.db.prepare(`INSERT INTO gemini_web_tasks
    (id,project,task,handoff,claim,run,request,digest,slot,submitted,state,assistant,response)
    VALUES(?,'gemini-project','daily','assistant:daily','operator','run',?,'digest','chrome','now','applying','{}',?)`);
  for (const [id, contents, status] of [['landed','written','done'], ['interrupted','human change','failed']]) {
    await writeFile(join(f.root,'note.txt'),contents);
    insert.run(id, id, JSON.stringify({directory:f.root,summary:'changed',files}));
    await f.driver.recover();
    const row = f.store.db.prepare('SELECT state,response FROM gemini_web_tasks WHERE id=?').get(id);
    assert.equal(row.state,status);
    assert.equal(await readFile(join(f.root,'note.txt'),'utf8'),contents);
    if (status === 'done') assert.deepEqual(JSON.parse(row.response).files,files);
  }
});
