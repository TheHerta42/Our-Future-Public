import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { HubExecution } from './execution.mjs';
import { startHub } from './server.mjs';
import { HubStore } from './store.mjs';

const projectId = 'studio';
const taskId = 'design';
const modelMap = { codex: 'codex-A', antigravity: 'gemini-B', deepseek: '["gateway-test","vendor/model:free"]' };

test('model choices survive migration and restart, daily followups and individual overrides stay task scoped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-models-'));
  const filename = join(dir, 'hub.sqlite');
  let store = new HubStore(filename);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.registerProject({ projectId, title: 'Studio' });
  store.createTask({ projectId, taskId: 'legacy', title: 'Legacy' });
  store.close();
  const old = new DatabaseSync(filename);
  old.exec('ALTER TABLE tasks DROP COLUMN member_models');
  old.close();
  store = new HubStore(filename);
  assert.deepEqual(store.getTask(projectId, 'legacy').memberModels, {});
  const form = { projectId, taskId, title: 'Design', memberModels: modelMap, launchMembers: ['codex'] };
  assert.deepEqual(store.createTask(form).memberModels, modelMap);
  store.close();
  store = new HubStore(filename);
  assert.deepEqual(store.createTask(form).memberModels, modelMap);
  assert.throws(() => store.createTask({ ...form, memberModels: { codex: 'different' } }), { code: 'TASK_CONFLICT' });
  assert.equal(store.inbox(projectId, 'codex', 'user', { taskId }).length, 1);
  assert.equal(store.inbox(projectId, 'codex', 'user', { taskId })[0].requestedModel, modelMap.codex);
  function send(recipient, override = {}) {
    const task = store.getTask(projectId, taskId);
    const result = store.send(projectId, taskId, 'user', { requestId: randomUUID(), kind: 'quick_dispatch', text: '下一步',
      recipient, expectedVersion: task.currentVersion, expectedRevision: task.revision, ...override });
    return store.handoff(projectId, recipient, result.handoffId);
  }
  assert.equal(send('antigravity').requestedModel, modelMap.antigravity);
  assert.equal(send('antigravity', { requestedModel: null }).requestedModel, null);
  assert.equal(send('antigravity', { requestedModel: 'alt' }).requestedModel, 'alt');
  assert.equal(send('antigravity').requestedModel, modelMap.antigravity);
  const daily = store.send(projectId, 'legacy', 'user', { requestId: randomUUID(), kind: 'assignment', recipient: 'codex', body: 'hello' });
  assert.equal(store.handoff(projectId, 'codex', daily.handoffId).requestedModel, null);
});

test('workflow handoffs, owner replacement and return use the actual recipient’s task model', t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  store.registerProject({ projectId, title: 'Studio' });
  store.createTask({ projectId, taskId, title: 'Formal', memberModels: modelMap, workflow: {} },
    { startWorkflow: (task, opts, now) => execution.startWorkflow(task, opts, now) });
  const first = store.inbox(projectId, 'codex')[0];
  function claim(handoffId, member) {
    assert.equal(store.handoff(projectId, member, handoffId).requestedModel, modelMap[member]);
    return execution.claimNext(projectId, member, { requestId: randomUUID(), reportedModel: modelMap[member], handoffId });
  }
  assert.throws(() => execution.claimNext(projectId, 'codex', { requestId: randomUUID(), reportedModel: 'wrong', handoffId: first.handoffId }), { code: 'model_unconfirmed' });
  const { claimId } = claim(first.handoffId, 'codex');
  store.publishEvidence({ projectId, taskId, inputVersion: 'v1', id: 'draft', name: 'draft.md', mediaType: 'text/plain', bytes: 'draft' });
  const review = execution.finish(projectId, 'codex', { claimId, handoffId: first.handoffId, requestId: randomUUID(),
    inputVersion: 'v1', result: { body: 'draft' }, evidenceIds: ['draft'] });
  assert.equal(store.handoff(projectId, 'antigravity', review.nextHandoffId).requestedModel, modelMap.antigravity);
  const task = store.getTask(projectId, taskId);
  const reassigned = execution.control(projectId, taskId, 'user', { action: 'reassign', recipient: 'deepseek',
    handoffId: review.nextHandoffId, requestId: randomUUID(), expectedVersion: task.currentVersion, expectedRevision: task.revision });
  const second = claim(reassigned.handoffId, 'deepseek');
  const returned = execution.finish(projectId, 'deepseek', { claimId: second.claimId, handoffId: second.handoffId,
    requestId: randomUUID(), inputVersion: 'v1', result: { body: 'return' }, draftVersion: 'draft', outcome: 'return', returnTo: 'draft' });
  claim(returned.nextHandoffId, 'codex');
});

test('project models can be probed before any task and the API replays accepted forms without new probes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-model-http-'));
  const operatorToken = randomUUID();
  const calls = [];
  const runner = {
    members: Object.keys(modelMap),
    async probe({ member, projectId: probedProject }) {
      calls.push(member);
      assert.equal(probedProject, projectId);
      await new Promise(resolve => setTimeout(resolve, 20));
      return { probed: true, switchSupported: true, candidates: [modelMap[member]] };
    },
  };
  const hub = await startHub({ filename: ':memory:', runRoot: dir, port: 0, operatorToken, autoDispatch: false, runner });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  hub.store.registerProject({ projectId, title: 'Studio' });
  const call = (route, body, method = body ? 'POST' : 'GET') => fetch(`${hub.origin}/api/v1/projects/${projectId}${route}`, {
    method, headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  await Promise.all([...Object.keys(modelMap), 'codex'].map(async member => {
    const response = await call('/models?member=' + member);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).candidates, [modelMap[member]]);
  }));
  assert.equal((await call('/models?member=user')).status, 400);
  const form = { taskId, title: 'Models', memberModels: modelMap };
  assert.equal((await call('/tasks', { ...form, memberModels: { codex: modelMap.antigravity } })).status, 409);
  assert.equal((await call('/tasks', { ...form, memberModels: { other: 'other' } })).status, 400);
  assert.equal((await call('/tasks', { ...form, memberModels: { deepseek: 'invalid id' } })).status, 400);
  assert.equal((await call('/tasks', form)).status, 201);
  assert.deepEqual((await (await call('/tasks')).json())[0].memberModels, modelMap);
  assert.deepEqual((await (await call('/tasks/' + taskId + '/models')).json()).candidates, [modelMap.antigravity]);
  assert.deepEqual(calls.sort(), Object.keys(modelMap).sort());
  const edit = { member: 'codex', model: null, expectedRevision: hub.store.getTask(projectId, taskId).revision, requestId: randomUUID() };
  const change = fields => call('/tasks/' + taskId + '/models', fields, 'PATCH');
  assert.equal((await change({ ...edit, model: modelMap.antigravity })).status, 409);
  assert.equal((await change(edit)).status, 200);
  const revised = hub.store.getTask(projectId, taskId);
  assert.equal(revised.revision, edit.expectedRevision + 1);
  assert.equal(revised.memberModels.codex, undefined);
  assert.equal((await change({ ...edit, requestId: randomUUID(), model: modelMap.codex })).status, 409);
  assert.equal((await change({ ...edit, model: modelMap.codex })).status, 409);
  const select = { ...edit, expectedRevision: revised.revision, requestId: randomUUID(), model: modelMap.codex };
  assert.equal((await change(select)).status, 200);
  delete runner.probe;
  assert.equal((await change(select)).status, 200);
  assert.equal((await call('/tasks', form)).status, 201);
  assert.equal((await call('/tasks', { ...form, memberModels: {} })).status, 409);
  assert.equal((await call('/tasks', { ...form, taskId: 'unavailable' })).status, 409);
  assert.equal((await call('/tasks', { taskId: 'default', title: 'Default' })).status, 201);
});

test('changing a member model preserves running and finished attempts, queued overrides and explicit retry scope', t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  store.registerProject({ projectId, title: 'Studio' });
  store.createTask({ projectId, taskId, title: 'Switch', memberModels: modelMap });
  const send = (recipient, extra = {}) => store.send(projectId, taskId, 'user', {
    requestId: randomUUID(), kind: 'assignment', body: 'hello', recipient, ...extra,
  }).handoffId;
  const get = id => store.handoff(projectId, 'codex', id).requestedModel;
  const change = model => store.setTaskMemberModel(projectId, taskId, { member: 'codex', model, requestId: randomUUID(),
    expectedRevision: store.getTask(projectId, taskId).revision });
  const retry = (handoffId, extra = {}) => execution.control(projectId, taskId, 'user', {
    action: 'retry_dispatch', handoffId, requestId: randomUUID(), ...extra,
  });
  const failed = send('codex', { requestedModel: 'once' });
  const queued = send('codex');
  const pinned = send('codex', { requestedModel: null });
  const deepseekHandoffId = send('deepseek');
  const first = execution.reserveDispatch({ handoffId: failed });
  assert.equal(first.requestedModel, 'once');
  change('new');
  assert.equal(get(failed), 'once');
  assert.equal(get(queued), 'new');
  assert.equal(get(pinned), null);
  assert.equal(store.handoff(projectId, 'deepseek', deepseekHandoffId).requestedModel, modelMap.deepseek);
  execution.markDispatchFailed(first.runId, 'provider_quota_exhausted');
  assert.equal(store.getTask(projectId, taskId).dispatch.detail, 'provider_quota_exhausted');
  assert.equal(execution.reserveDispatch({ handoffId: failed }), null);
  assert.equal(execution.claimNext(projectId, 'codex', { requestId: randomUUID(), handoffId: failed, reportedModel: 'once' }), null);
  retry(failed, { useTaskModel: true });
  const second = execution.reserveDispatch({ handoffId: failed });
  assert.equal(second.requestedModel, 'new');
  execution.markDispatchFailed(second.runId, 'provider_rate_limited');
  change('newer');
  retry(failed);
  const third = execution.reserveDispatch({ handoffId: failed });
  assert.equal(third.requestedModel, 'newer');
  assert.deepEqual(execution.runsFor(projectId, taskId).map(run => run.requestedModel), ['once', 'new', 'newer']);
  assert.equal(get(pinned), null);
  execution.markStarted(third.runId, { effectiveModel: 'newer' });
  execution.claimNext(projectId, 'codex', { ...third, requestId: randomUUID() });
  execution.markDispatchFailed(third.runId, 'provider_quota_exhausted', { uncertain: true });
  change(null);
  assert.equal(get(failed), 'newer');
  const recovery = { action: 'recover', handoffId: failed, requestId: randomUUID(), useTaskModel: true };
  assert.throws(() => execution.control(projectId, taskId, 'user', recovery), { code: 'evidence_pending' });
  execution.control(projectId, taskId, 'user', { ...recovery, discardRunningClaim: true });
  assert.equal(execution.reserveDispatch({ handoffId: failed }).requestedModel, null);
  const history = execution.runsFor(projectId, taskId);
  assert.equal(history[2].effectiveModel, 'newer');
  assert.equal(history[2].requestedModel, 'newer');
});

test('a resumed conversation restores client defaults once, including after an unconfirmed switch and restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-model-resume-'));
  const filename = join(dir, 'hub.sqlite');
  const provider = 'codex-app-server';
  const externalRunId = randomUUID();
  const received = [];
  let hub;
  const runner = {
    taskSessionProvider: provider, members: ['codex'], usesProjectDirectory: true,
    async run(job, hooks) {
      received.push(job);
      const metadata = { externalRunId, provider, effectiveModel: 'client-default', cwd: dir };
      hooks.onSession(metadata);
      hooks.onStarted(metadata);
      const { claimId } = hub.execution.claimNext(projectId, 'codex', { ...job, requestId: randomUUID() });
      hub.execution.finish(projectId, 'codex', { ...job, claimId, requestId: randomUUID(), result: { body: 'ok' } });
      return { state: 'finished', ...metadata };
    },
  };
  const reopen = async () => {
    await hub?.close();
    hub = await startHub({ filename, runRoot: join(dir, 'runs'), port: 0, runner, autoDispatch: false });
  };
  t.after(async () => { await hub?.close(); await rm(dir, { recursive: true, force: true }); });
  await reopen();
  hub.store.registerProject({ projectId, title: 'Studio', workspaceLabel: dir });
  hub.store.createTask({ projectId, taskId, title: 'Daily' });

  async function dispatchDefault() {
    const { handoffId } = hub.store.send(projectId, taskId, 'user', { requestId: randomUUID(), kind: 'assignment',
      recipient: 'codex', body: 'hello' });
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      hub.dispatch();
      const run = hub.execution.runsFor(projectId, taskId).find(item => item.handoffId === handoffId);
      if (run?.state === 'ended') return received.at(-1);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('The default-model handoff did not finish');
  }

  assert.equal((await dispatchDefault()).resetToClientDefault, undefined);
  assert.equal((await dispatchDefault()).resetToClientDefault, undefined);
  // The runner attempted a manual switch on this existing thread, then crashed before onSession/onStarted.
  hub.execution.resumeTaskSession({ projectId, taskId, recipient: 'codex', requestedModel: 'temporary', runId: randomUUID() }, provider, dir);
  await reopen();
  const restored = await dispatchDefault();
  assert.equal(restored.resumeSessionId, externalRunId);
  assert.equal(restored.resetToClientDefault, true);
  assert.equal((await dispatchDefault()).resetToClientDefault, undefined);
});
