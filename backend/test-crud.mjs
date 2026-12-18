import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startHub } from './server.mjs';

const operator = 'operator-metadata-crud-test';
const assistant = 'assistant-arc-scope-test';

async function fixture(t, options = {}) {
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken: operator,
    assistantTokens: { antigravity: assistant }, autoDispatch: false, ...options });
  t.after(() => hub.close());
  async function call(path, method = 'GET', body, status = 200, token = operator) {
    const response = await fetch(hub.origin + '/api/v1' + path, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const output = await response.json();
    assert.equal(response.status, status, JSON.stringify(output));
    return output;
  }
  return { hub, call };
}

test('metadata migration keeps rows written by older versions and does not archive them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'of-crud-legacy-'));
  const filename = join(dir, 'hub.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE projects (
    project_id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, workspace_label TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE tasks (
    project_id TEXT NOT NULL REFERENCES projects(project_id), task_id TEXT NOT NULL, title TEXT NOT NULL,
    goal TEXT NOT NULL, initiator TEXT NOT NULL, current_owner TEXT NOT NULL, mode TEXT NOT NULL,
    status TEXT NOT NULL, input_version TEXT NOT NULL, revision INTEGER NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id,task_id)
  ) STRICT;
  INSERT INTO projects VALUES ('older','Existing project','Existing details','','2026-11-28','2026-11-28');
  INSERT INTO tasks VALUES ('older','existing','Existing task','Existing goal','user','user','daily','completed','v3',7,'2026-11-28','2026-11-28');`);
  db.close();
  const { hub, call } = await fixture(t, { filename });
  const project = (await call('/projects'))[0];
  const task = (await call('/projects/older/tasks'))[0];
  assert.deepEqual([project.title, project.description, project.revision], ['Existing project','Existing details',1]);
  assert.deepEqual([task.title, task.goal, task.currentVersion, task.revision], ['Existing task','Existing goal','v3',7]);
  assert.deepEqual(await call('/projects?archived=true'), []);
  await hub.close();
});

test('workflow creation rolls back invalid roles and exact replay returns the current task', async t => {
  const { call, hub } = await fixture(t);
  await call('/projects', 'POST', { projectId: 'workflow-create', title: 'Workflow creation', members: ['codex'] }, 201);
  const base = '/projects/workflow-create/tasks';
  const path = `${base}/workflow-task`;
  const task = { taskId: 'workflow-task', title: 'Formal task' };
  const roles = Object.fromEntries(['draft','review','finalize','execute','supervise','approve'].map(step => [step, 'codex']));
  await call(base, 'POST', { ...task, workflow: { roles: { supervise: 'deepseek' } } }, 400);
  await call(base, 'POST', { ...task, workflow: { roles }, launchMembers: [] }, 400);
  assert.deepEqual(await call(base), []);

  const request = { ...task, workflow: { roles, autoFinalize: false } };
  const created = await call(base, 'POST', request, 201);
  assert.equal(created.mode, 'workflow');
  const workflow = await call(`${path}/workflow`);
  assert.equal(workflow.step, 'draft');
  assert.deepEqual(workflow.roles, roles);
  const edited = await call(path, 'PATCH', { title: 'Edited after the first response', expectedRevision: created.revision });
  const replay = await call(base, 'POST', request, 201);
  assert.deepEqual(replay, edited);
  assert.equal((await call(`${path}/workflow`)).workflowId, workflow.workflowId);
  assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM handoffs WHERE project_id = ? AND task_id = ?').get('workflow-create', task.taskId).n, 1);
  await call(base, 'POST', { ...request, workflow: { roles, autoFinalize: true } }, 409);

  await call(path, 'DELETE', { expectedRevision: edited.revision });
  await call(base, 'POST', request, 409);
  await call(base, 'POST', { taskId: 'ordinary-task', title: 'Independent', currentOwner: 'codex' }, 201);
  await call(base, 'POST', { taskId: 'ordinary-task', title: 'Independent', currentOwner: 'codex', workflow: { roles } }, 409);
  assert.equal((await call(`${base}/ordinary-task`)).mode, 'daily');
});

test('project, task and optional goal can be managed with scope and stale-write checks', async t => {
  const { call, hub } = await fixture(t);
  const first = await call('/projects', 'POST', { projectId: 'one', title: 'Alpha' }, 201);
  assert.equal(first.revision, 1);
  await call('/projects', 'POST', { projectId: 'two', title: 'Beta' }, 201);
  await call('/projects/one', 'PATCH', { title: 'No snapshot' }, 428);
  await call('/projects/one', 'PATCH', { title: 'Assistant edit', expectedRevision: 1 }, 401, assistant);
  await call('/projects/one', 'PATCH', { workspaceLabel: 'a different path', expectedRevision: 1 }, 400);
  const project = await call('/projects/one', 'PATCH', { title: 'Alpha revised', description: 'new description', expectedRevision: 1 });
  assert.deepEqual([project.title, project.description, project.revision], ['Alpha revised', 'new description', 2]);
  await call('/projects/one', 'PATCH', { title: 'Stale edit', expectedRevision: 1 }, 409);

  const base = '/projects/one/tasks';
  const path = `${base}/same`;
  const created = await call(base, 'POST', { taskId: 'same', title: 'No initial goal' }, 201);
  await call('/projects/two/tasks', 'POST', { taskId: 'same', title: 'Other project task', goal: 'Unrelated' }, 201);
  assert.deepEqual(await call(`${path}/goal`), { goal: null, revision: created.revision });
  const renamed = await call(path, 'PATCH', { title: 'Intake', expectedRevision: created.revision });
  assert.equal(renamed.title, 'Intake');
  const added = await call(`${path}/goal`, 'PUT', { expectedRevision: renamed.revision, goal: '   Read the brief   ' });
  assert.deepEqual(await call(`${path}/goal`), { goal: 'Read the brief', revision: added.revision });
  await call(`${path}/goal`, 'PUT', { expectedRevision: renamed.revision, goal: 'Stale goal' }, 409);
  const changed = await call(`${path}/goal`, 'PUT', { expectedRevision: added.revision, goal: 'Revise the brief' });
  const cleared = await call(`${path}/goal`, 'DELETE', { expectedRevision: changed.revision });
  assert.equal(cleared.goal, '');
  assert.deepEqual(await call(`${path}/goal`), { goal: null, revision: cleared.revision });

  const removed = await call(path, 'DELETE', { expectedRevision: cleared.revision });
  assert.ok(removed.archivedAt);
  assert.deepEqual(removed.allowedActions, ['refresh', 'open_inbox']);
  assert.deepEqual(await call(base), []);
  assert.deepEqual((await call(`${base}?archived=true`)).map(task => task.taskId), ['same']);
  await call(`${path}/messages`, 'POST', { requestId: 'archived-send', kind: 'group', text: 'blocked' }, 409);
  assert.equal((await call('/projects/two/tasks/same/goal')).goal, 'Unrelated');
  const recoveredTask = await call(`${path}/restore`, 'POST', { expectedRevision: removed.revision });
  assert.equal(recoveredTask.archivedAt, undefined);

  const removedProject = await call('/projects/one', 'DELETE', { expectedRevision: project.revision });
  assert.ok(removedProject.archivedAt);
  assert.deepEqual((await call('/projects')).map(item => item.projectId), ['two']);
  assert.deepEqual((await call('/projects?archived=true')).map(item => item.projectId), ['one']);
  assert.deepEqual((await call(base))[0].allowedActions, ['refresh', 'open_inbox']);
  await call('/projects/one/connections', 'POST', { directory: 'other' }, 409);
  await call(base, 'POST', { taskId: 'late', title: 'New task' }, 409);
  assert.throws(() => hub.store.requireTask('one', 'same', 'antigravity'), { code: 'PROJECT_ARCHIVED' });
  await call('/projects/one/restore', 'POST', { expectedRevision: removedProject.revision });
  assert.equal((await call(path)).goal, '');
  assert.equal((await call(path)).archivedAt, undefined);
});

test('archive preserves receipts and native sessions, blocks in-flight work, and does not dispatch a restored queue', async t => {
  const { call, hub } = await fixture(t);
  await call('/projects', 'POST', { projectId: 'project', title: 'Verification' }, 201);
  const path = '/projects/project/tasks/task';
  const task = hub.store.createTask({ projectId: 'project', taskId: 'task', title: 'Launch without goal', launchMembers: ['antigravity'] });
  const pending = hub.execution.queue('project', 'antigravity')[0];
  assert.ok(pending.body.includes('暂未填写目标'));
  const updated = await call(`${path}/goal`, 'PUT', { goal: 'Use the revised brief', expectedRevision: task.revision });
  assert.equal(hub.execution.queue('project', 'antigravity')[0].body, 'Use the revised brief');
  const claim = hub.execution.claimNext('project', 'antigravity', { requestId: 'first-claim' });
  assert.ok(claim);
  const active = await call(path);
  const goalAttempt = await call(`${path}/goal`, 'PUT', { goal: 'Attempt to edit a running task', expectedRevision: active.revision }, 409);
  assert.equal(goalAttempt.code, 'WORK_IN_PROGRESS');
  await call(path, 'DELETE', { expectedRevision: active.revision }, 409);
  await call('/projects/project', 'DELETE', { expectedRevision: 1 }, 409);
  const receipt = hub.execution.finish('project', 'antigravity', { requestId: 'first-receipt', handoffId: claim.handoffId,
    claimId: claim.claimId, inputVersion: claim.inputVersion, result: { body: 'stored receipt' } });
  assert.equal(receipt.accepted, true);
  const sessionId = randomUUID();
  hub.execution.saveTaskSession('project', 'task', 'antigravity', { provider: 'antigravity-native', external_id: sessionId,
    workspace_dir: 'isolated-test-workspace', native_project_id: randomUUID(), created_at: '2026-11-29T00:00:00.000Z' });

  const pendingTask = hub.store.createTask({ projectId: 'project', taskId: 'pending', title: 'Queued before archive',
    goal: 'Preserve without spending model resources', launchMembers: ['antigravity'] });
  assert.equal(hub.execution.queue('project', 'antigravity', { automatic: true }).length, 1);
  const changed = await call(path);
  const archivedTask = await call(path, 'DELETE', { expectedRevision: changed.revision });
  assert.deepEqual(await call(`${path}/goal`), { goal: updated.goal, revision: archivedTask.revision });
  assert.equal(hub.execution.confirmedTaskSession('project', 'task', 'antigravity').external_id, sessionId);
  assert.equal((await call('/projects/project/inboxes/antigravity')).every(row => row.taskId !== 'task'), true);
  const historical = await call(`/projects/project/inboxes/antigravity/handoffs/${claim.handoffId}`);
  assert.equal(historical.receipt.body, 'stored receipt');

  const archive = await call('/projects/project', 'DELETE', { expectedRevision: 1 });
  assert.equal(hub.execution.reserveDispatch({ members: ['antigravity'] }), null);
  await call('/projects/project/restore', 'POST', { expectedRevision: archive.revision });
  assert.equal(hub.execution.reserveDispatch({ members: ['antigravity'] }), null);
  assert.equal((await call(`/projects/project/tasks/${pendingTask.taskId}`)).dispatch.detail, 'archived_pending');
  const restored = await call(`${path}/restore`, 'POST', { expectedRevision: archivedTask.revision });
  assert.equal(restored.archivedAt, undefined);
  assert.equal(hub.execution.confirmedTaskSession('project', 'task', 'antigravity').external_id, sessionId);
});

test('project deletion does not race a pending directory association', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'of-crud-pending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { call } = await fixture(t, { integrations: { runners: {}, adapters: { antigravity: async () => {
    entered.resolve();
    await finish.promise;
    return { state: 'manual' };
  } } } });
  await call('/projects', 'POST', { projectId: 'race', title: 'Race' }, 201);
  const pending = call('/projects/race/connections', 'POST', { directory: dir });
  try {
    await entered.promise;
    assert.equal((await call('/projects/race', 'DELETE', { expectedRevision: 1 }, 409)).code, 'PROJECT_LINK_BUSY');
  } finally {
    finish.resolve();
    await pending;
  }
  assert.ok((await call('/projects/race', 'DELETE', { expectedRevision: 1 })).archivedAt);
});
