import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';
import { STAGES } from './workflow.mjs';

const projectId = 'card-game';
const taskId = 'festival';
const roles = Object.fromEntries(STAGES.map(step => [step, 'codex']));
const checks = ['choice-can-be-reversed'];

// The real Hub handles HTTP controls, dispatch, persistence and all receipt gates.
// Only the Codex process is substituted. It starts a new ID unless told to resume.
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-sessions-'));
  const operatorToken = randomUUID();
  const received = [];
  const errors = [];
  let hub, action;
  const runner = {
    taskSessionProvider: 'codex-app-server', members: ['codex'], usesProjectDirectory: true,
    async probe() {
      return { probed: true, switchSupported: true, defaultModel: 'base', candidates: ['base', 'planner'] };
    },
    async run(job, hooks) {
      const externalRunId = job.resumeSessionId ?? randomUUID();
      const metadata = { provider: this.taskSessionProvider, externalRunId, cwd: directory, effectiveModel: job.requestedModel ?? 'base' };
      const turn = { step: job.step, resumeSessionId: job.resumeSessionId, sessionScope: job.sessionScope,
        sessionId: externalRunId, model: job.requestedModel, effort: job.reasoningEffort, reset: job.resetToClientDefault };
      received.push(turn);
      hooks.onSession(metadata);
      if (action === 'blocked') return { state: 'blocked', reason: 'provider_rate_limited' };
      hooks.onStarted(metadata);
      if (action === 'warm' || action === 'full') {
        hooks.onEvent({ type: 'context_usage', pressureTokens: action === 'warm' ? 849 : 850, contextWindow: 1000 });
      }
      const { execution, store } = hub;
      const claim = execution.claimNext(projectId, 'codex', {
        runId: job.runId, handoffId: job.handoffId, requestId: randomUUID(),
      });
      turn.context = execution.readContext(projectId, 'codex', claim);
      const { draftVersion, planVersion, artifactVersion } = turn.context.workflow ?? {};
      const fields = {
        draft: { requiredChecks: checks },
        review: { draftVersion },
        finalize: { draftVersion },
        execute: { planVersion },
        supervise: { planVersion, artifactVersion, ...(action === 'return'
          ? { outcome: 'return', returnTo: 'execute' } : { passedChecks: checks }) },
        approve: { planVersion, artifactVersion },
      }[job.step];
      const evidenceIds = [];
      if (job.purpose === 'workflow') {
        turn.evidenceId = randomUUID();
        store.publishEvidence({ projectId, taskId, inputVersion: job.inputVersion,
          id: turn.evidenceId, name: job.step + '.md', mediaType: 'text/markdown', bytes: '社区文化节 ' + job.step });
        evidenceIds.push(turn.evidenceId);
      }
      turn.receipt = execution.finish(projectId, 'codex', {
        ...claim, ...fields, requestId: randomUUID(), evidenceIds,
        result: { body: action === 'return' ? '请补充挽回选择的分支。' : '本轮已核对。' },
      });
      return { state: 'finished', ...metadata };
    },
  };
  async function reopen() {
    await hub?.close();
    hub = await startHub({ filename: join(directory, 'test.sqlite'), runRoot: join(directory, 'runs'),
      port: 0, operatorToken, autoDispatch: false, runner, reportError: error => errors.push(error) });
  }
  t.after(async () => {
    await hub?.close();
    await rm(directory, { recursive: true, force: true });
  });
  await reopen();
  hub.store.registerProject({ projectId, title: '西幻卡牌游戏', workspaceLabel: directory });
  hub.store.createTask({ projectId, taskId, title: '社区文化节', goal: '故事分支应当允许挽回。' });

  async function api(route, body, expectedStatus = 200) {
    const response = await fetch(hub.origin + '/api/v1/projects/' + projectId + '/tasks/' + taskId + '/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return data;
  }
  function control(action, options = {}, expectedStatus = 200) {
    const task = hub.store.getTask(projectId, taskId);
    return api('control', { action, requestId: randomUUID(), expectedVersion: task.currentVersion,
      expectedRevision: task.revision, ...options }, expectedStatus);
  }
  async function dispatch(step, outcome = 'complete') {
    action = outcome;
    const previous = received.length;
    hub.dispatch();
    const run = hub.execution.runsFor(projectId, taskId).at(-1);
    assert.ok(run && run.state === 'starting', 'No reservation for ' + step + ': ' + JSON.stringify(run));
    const until = Date.now() + 5000;
    while (!hub.execution.getRun(run.runId).ended_at && !errors.length && Date.now() < until) await delay(5);
    if (errors.length) throw errors[0];
    const ended = hub.execution.getRun(run.runId);
    assert.equal(ended.state, outcome === 'blocked' ? 'failed' : 'ended', ended.end_detail ?? step);
    assert.equal(received.length, previous + 1);
    const turn = received.at(-1);
    assert.equal(turn.step, step);
    if (outcome !== 'blocked') assert.equal(turn.receipt.accepted, true);
    return turn;
  }
  async function daily() {
    const task = hub.store.getTask(projectId, taskId);
    hub.store.send(projectId, taskId, 'user', { requestId: randomUUID(), kind: 'quick_dispatch',
      recipient: 'codex', text: '讨论一下社区文化节。', expectedVersion: task.currentVersion, expectedRevision: task.revision });
    return dispatch(null);
  }
  const start = (sessionPolicy, options) => control('start_workflow', { roles, sessionPolicy, ...options });
  return { daily, dispatch, start, control, reopen, sessions: () => api('sessions'), directory, get hub() { return hub; } };
}

test('native usage rolls over a full group only at a confirmed handoff and keeps the approved evidence', async t => {
  const flow = await setup(t);
  await flow.start('custom', { sessionGroups: { review: 'draft', finalize: 'draft', execute: 'draft' } });
  const draft = await flow.dispatch('draft', 'warm');
  const review = await flow.dispatch('review', 'full');
  assert.equal(review.resumeSessionId, draft.sessionId);
  await flow.reopen();
  const next = await flow.dispatch('finalize');
  assert.equal(next.resumeSessionId, undefined);
  assert.notEqual(next.sessionId, draft.sessionId);
  assert.equal(next.context.sessionHandoff.previousStep, 'review');
  assert.equal(next.context.sessionHandoff.receiptId, review.receipt.receiptId);
  assert.ok(next.context.evidence.some(evidence => evidence.id === draft.evidenceId));
  assert.ok(next.context.evidence.some(evidence => evidence.id === review.evidenceId));
  const execute = await flow.dispatch('execute');
  assert.equal(execute.resumeSessionId, next.sessionId);
  assert.equal(execute.context.sessionHandoff, undefined);
  const rows = await flow.sessions();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.sessionId === draft.sessionId).contextPercent, 85);
  assert.equal(rows.find(row => row.sessionId === next.sessionId).generation, 2);
});

test('an unfinished assignment in a full group cannot borrow an older receipt to trigger rollover', async t => {
  const flow = await setup(t);
  const { workflowId } = await flow.start('custom', { sessionGroups: { review: 'draft' } });
  const draft = await flow.dispatch('draft');
  const blocked = await flow.dispatch('review', 'blocked');
  assert.equal(blocked.resumeSessionId, draft.sessionId);
  flow.hub.execution.recordContextUsage({ projectId, taskId, recipient: 'codex', sessionScope: blocked.sessionScope },
    { pressureTokens: 900, contextWindow: 1000 });
  const handoffId = draft.receipt.nextHandoffId;
  await flow.control('retarget_workflow', { handoffId, workflowId, recipient: 'codex', requestedModel: 'planner' });
  const resumed = await flow.dispatch('review');
  assert.equal(resumed.resumeSessionId, draft.sessionId);
  assert.equal(resumed.context.sessionHandoff, undefined);
});

test('one Codex plays six distinct roles, resumes rework after restart and keeps daily and later rounds separate', async t => {
  const flow = await setup(t);
  const daily = await flow.daily();
  const first = await flow.start('stage');
  const turns = {};
  for (const step of STAGES.slice(0, 5)) {
    turns[step] = await flow.dispatch(step, step === 'supervise' ? 'return' : 'complete');
    assert.equal(turns[step].resumeSessionId, undefined);
  }
  assert.equal(turns.execute.context.workflow.planVersion, turns.finalize.evidenceId);
  assert.equal(turns.supervise.context.workflow.artifactVersion, turns.execute.evidenceId);

  // Simulate a lost binding. A different role's newer accepted receipt must not
  // take precedence over the original execution session during recovery.
  flow.hub.store.db.prepare('DELETE FROM execution_task_sessions WHERE external_id=?').run(turns.execute.sessionId);
  await flow.reopen();
  const fixed = await flow.dispatch('execute');
  assert.equal(fixed.resumeSessionId, turns.execute.sessionId);
  assert.equal(fixed.sessionScope, turns.execute.sessionScope);
  assert.ok(fixed.context.evidence.some(item => item.id === turns.supervise.evidenceId));
  const recheck = await flow.dispatch('supervise');
  assert.equal(recheck.resumeSessionId, turns.supervise.sessionId);
  turns.approve = await flow.dispatch('approve');
  assert.equal(turns.approve.context.workflow.artifactVersion, fixed.evidenceId);
  assert.equal(flow.hub.store.getTask(projectId, taskId).status, 'completed');
  const original = [daily, ...Object.values(turns)];
  assert.equal(new Set(original.map(turn => turn.sessionScope)).size, 7);
  assert.equal(new Set(original.map(turn => turn.sessionId)).size, 7);
  assert.equal((await flow.daily()).resumeSessionId, daily.sessionId);
  const second = await flow.start('stage');
  assert.notEqual(second.workflowId, first.workflowId);
  const next = await flow.dispatch('draft');
  assert.equal(next.resumeSessionId, undefined);
  assert.notEqual(next.sessionScope, turns.draft.sessionScope);
  const records = await flow.sessions();
  assert.equal(records.length, 8);
  assert.deepEqual(new Set(records.map(row => row.sessionId)), new Set([...original, next].map(turn => turn.sessionId)));
  assert.deepEqual(records.filter(row => row.currentRound).map(row => row.stages), [['draft']]);
  assert.deepEqual(records.find(row => row.sessionId === turns.execute.sessionId).stages, ['execute']);
});

test('custom groups share only selected roles and retain the same session on a failed launch retry', async t => {
  const flow = await setup(t);
  const sessionGroups = { draft: 'draft', finalize: 'draft', review: 'review', supervise: 'review',
    execute: 'execute', approve: 'approve' };
  const first = await flow.start('custom', { sessionGroups,
    stageModels: { draft: 'planner', finalize: 'default' }, stageEfforts: { draft: 'high', finalize: 'low' } });
  const blocked = await flow.dispatch('draft', 'blocked');
  await flow.control('retry_dispatch', { handoffId: first.handoffId });
  const turns = {};
  for (const step of STAGES) turns[step] = await flow.dispatch(step);
  assert.equal(turns.draft.resumeSessionId, blocked.sessionId);
  assert.equal(turns.finalize.resumeSessionId, turns.draft.sessionId);
  assert.equal(turns.supervise.resumeSessionId, turns.review.sessionId);
  assert.equal(turns.draft.model, 'planner');
  assert.equal(turns.draft.effort, 'high');
  assert.equal(turns.finalize.model, null);
  assert.equal(turns.finalize.reset, true);
  assert.equal(turns.finalize.effort, 'low');
  assert.equal(turns.execute.effort, undefined);
  for (const step of ['review', 'execute', 'approve']) assert.equal(turns[step].resumeSessionId, undefined);
  const records = await flow.sessions();
  assert.equal(records.length, 4);
  assert.deepEqual(records.find(row => row.sessionId === turns.draft.sessionId).stages, ['draft', 'finalize']);
  assert.deepEqual(records.find(row => row.sessionId === turns.review.sessionId).stages, ['review', 'supervise']);
  const revision = await flow.control('revise_completed_workflow', { workflowId: first.workflowId,
    artifactVersion: turns.execute.evidenceId, note: '增加一个可挽回的支线。' });
  assert.notEqual(revision.workflowId, first.workflowId);
  const draft = await flow.dispatch('draft');
  assert.equal(draft.resumeSessionId, undefined);
  assert.equal(draft.model, 'planner');
  assert.equal(draft.effort, 'high');
  assert.ok(draft.context.evidence.some(item => item.id === turns.execute.evidenceId));
  await flow.dispatch('review');
  assert.equal((await flow.dispatch('finalize')).resumeSessionId, draft.sessionId);
});

test('shared mode keeps a single existing daily thread through all six stages and a restart', async t => {
  const flow = await setup(t);
  const daily = await flow.daily();
  await flow.start('shared');
  for (const step of STAGES) {
    if (step === 'execute') await flow.reopen();
    const turn = await flow.dispatch(step);
    assert.equal(turn.sessionScope, 'shared');
    assert.equal(turn.resumeSessionId, daily.sessionId);
  }
  assert.deepEqual((await flow.sessions()).map(row => row.sessionId), [daily.sessionId]);
});

test('an existing in-progress workflow and its pre-upgrade thread survive migration and a second restart', async t => {
  const flow = await setup(t);
  const daily = await flow.daily();
  await flow.start('shared');
  const draft = await flow.dispatch('draft');
  assert.equal(draft.resumeSessionId, daily.sessionId);

  // Recreate the former session table and workflow metadata in this fixture only.
  const db = flow.hub.store.db;
  db.exec(`
    ALTER TABLE execution_task_sessions RENAME TO saved_sessions;
    CREATE TABLE execution_task_sessions (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, member TEXT NOT NULL,
      provider TEXT NOT NULL, external_id TEXT NOT NULL, workspace_dir TEXT NOT NULL, native_project_id TEXT,
      created_at TEXT NOT NULL, model_override_active INTEGER,
      PRIMARY KEY (project_id, task_id, member), UNIQUE (provider, external_id),
      FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
    ) STRICT;
    INSERT INTO execution_task_sessions
      SELECT project_id, task_id, member, provider, external_id, workspace_dir, native_project_id, created_at, model_override_active
      FROM saved_sessions;
    DROP TABLE saved_sessions;
    ALTER TABLE handoffs DROP COLUMN session_scope;
    UPDATE execution_workflows SET metadata=json_remove(metadata, '$.sessionPolicy', '$.sessionGroups');
  `);
  await flow.reopen();
  assert.equal((await flow.dispatch('review')).resumeSessionId, daily.sessionId);
  await flow.reopen();
  assert.equal((await flow.dispatch('finalize')).resumeSessionId, daily.sessionId);
  assert.deepEqual((await flow.sessions()).map(row => row.sessionId), [daily.sessionId]);
});

test('invalid session policies or group keys are rejected before creating any assignment', async t => {
  const flow = await setup(t);
  for (const options of [
    { sessionPolicy: 'surprise' },
    { sessionPolicy: 'custom', sessionGroups: { unknown: 'draft' } },
    { sessionPolicy: 'custom', sessionGroups: { draft: 'shared' } },
    { sessionPolicy: 'custom', sessionGroups: [] },
    { sessionPolicy: 'stage', sessionGroups: { draft: 'review' } },
  ]) {
    await flow.control('start_workflow', { roles, ...options }, 400);
    assert.equal(flow.hub.execution.workflow(projectId, taskId), undefined);
    assert.equal(flow.hub.store.inbox(projectId, 'codex').length, 0);
  }
  await flow.control('start_workflow', { roles, stageModels: { supervise: 'unavailable' } }, 409);
  await flow.control('start_workflow', { roles, stageEfforts: { review: 'impossible' } }, 400);
  assert.equal(flow.hub.execution.workflow(projectId, taskId), undefined);
});

test('the default policy isolates roles and rejects a client returning another role’s thread ID', async t => {
  const flow = await setup(t);
  await flow.start();
  const draft = await flow.dispatch('draft');
  assert.equal(draft.context.workflow.sessionPolicy, 'stage');
  const { execution } = flow.hub;
  const review = execution.reserveDispatch({ members: ['codex'] });
  assert.equal(review.step, 'review');
  assert.notEqual(review.sessionScope, draft.sessionScope);
  const provider = 'codex-app-server';
  assert.throws(() => execution.recordTaskSession(review, provider, flow.directory, {
    provider, externalRunId: draft.sessionId, cwd: flow.directory,
  }), { code: 'provider_task_session_conflict' });
  assert.equal(execution.resumeTaskSession(review, provider, flow.directory), null);
  assert.deepEqual((await flow.sessions()).map(row => row.sessionId), [draft.sessionId]);
});

test('retargeting a role away and back restores only that member’s own session', async t => {
  const flow = await setup(t);
  const { handoffId, workflowId } = await flow.start('stage');
  const blocked = await flow.dispatch('draft', 'blocked');
  const changed = await flow.control('retarget_workflow', { handoffId, workflowId, recipient: 'deepseek' });
  const { execution } = flow.hub;
  const job = execution.reserveDispatch({ handoffId: changed.nextHandoffId, members: ['deepseek'] });
  assert.equal(job.recipient, 'deepseek');
  const provider = 'deepseek-harness-acp';
  assert.equal(execution.resumeTaskSession(job, provider, flow.directory), null);
  const externalRunId = randomUUID();
  execution.recordTaskSession(job, provider, flow.directory, { provider, externalRunId, cwd: flow.directory });
  execution.markDispatchFailed(job.runId, 'provider_rate_limited');
  await flow.control('retarget_workflow', { handoffId: job.handoffId, workflowId, recipient: 'codex' });
  const restored = await flow.dispatch('draft');
  assert.equal(restored.resumeSessionId, blocked.sessionId);
  assert.deepEqual(new Set((await flow.sessions()).map(row => row.sessionId)), new Set([blocked.sessionId, externalRunId]));
});


test('input replacement starts a fresh round with the same custom grouping and stage preferences', async t => {
  const flow = await setup(t);
  await flow.start('custom', { sessionGroups: { finalize: 'draft' },
    stageModels: { draft: 'planner' }, stageEfforts: { draft: 'high' } });
  const first = await flow.dispatch('draft');
  flow.hub.store.publishEvidence({ projectId, taskId, inputVersion: 'v2', id: 'next-input',
    name: 'input.txt', mediaType: 'text/plain', bytes: '将开局改为社区文化节前夜。' });
  await flow.control('replace_version', { inputVersion: 'v2', evidenceIds: ['next-input'] });
  const next = await flow.dispatch('draft');
  assert.equal(next.resumeSessionId, undefined);
  assert.notEqual(next.sessionScope, first.sessionScope);
  assert.equal(next.context.inputVersion, 'v2');
  assert.equal(next.model, 'planner');
  assert.equal(next.effort, 'high');
  assert.equal((await flow.dispatch('review')).resumeSessionId, undefined);
  assert.equal((await flow.dispatch('finalize')).resumeSessionId, next.sessionId);
});
