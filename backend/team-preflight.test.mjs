import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { ProjectConnections } from './workbench.mjs';
import { startHub } from './server.mjs';
import { createProjectIntegrations } from './runtime/project-integrations.mjs';

const projectId = 'axis', taskId = 'duel';
const bound = { state: 'linked', nativeProjectId: 'desktop-project' };
async function directory(t) {
  const parent = await realpath(tmpdir());
  const base = await realpath(await mkdtemp(join(parent, 'team-check-')));
  const workspaceDir = join(base, 'project');
  await mkdir(workspaceDir);
  t.after(async () => {
    assert.equal(dirname(base), parent);
    assert.equal(await realpath(base), base);
    await rm(base, { recursive: true, force: true });
  });
  return { base, workspaceDir };
}

async function fixture(t, probe) {
  const { workspaceDir } = await directory(t);
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  store.registerProject({ projectId, title: 'Game project' });
  store.createTask({ projectId, taskId, title: 'First round' });
  const adapter = Object.assign(async () => bound, { preflightTeam: probe });
  const connections = new ProjectConnections(store, { adapters: { codex: adapter },
    nativeRequiredMembers: ['codex'], runnableMembers: ['codex'] });
  await connections.associate(projectId, workspaceDir);
  const app = () => connections.view(projectId).apps.find(item => item.member === 'codex');
  const check = (...scopes) => connections.preflightTeam(projectId, ['codex', 'codex'], {
    taskId, roles: scopes.map(sessionScope => ({ member: 'codex', sessionScope })),
  });
  return { store, connections, execution, workspaceDir, app, check };
}

test('team preflight restores the same project, checks each client once and rejects a changed link during model probing', async t => {
  let probes = 0;
  const { connections, app, check } = await fixture(t, async () => { probes++; return bound; });
  connections.saveApp(projectId, 'codex', { ...bound, state: 'unavailable' });
  const validate = await check('team:one:1', 'team:two:1');
  assert.equal(probes, 1);
  assert.equal(app().runnable, true);
  assert.equal(app().nativeProjectId, bound.nativeProjectId);
  validate();
  connections.saveApp(projectId, 'codex', { state: 'session_ready' });
  assert.throws(validate, { code: 'PROJECT_DIRECTORY_CHANGED' });
});

test('team verification rejects a different desktop identity, downgrade, and mixed session scopes without rewriting links', async t => {
  let result = { ...bound, nativeProjectId: 'new-project' };
  const { execution, workspaceDir, check, app } = await fixture(t, async () => result);
  await assert.rejects(check(), { code: 'TEAM_PROJECT_MISMATCH' });
  result = { state: 'session_ready' };
  await assert.rejects(check(), { code: 'TEAM_PROJECT_UNAVAILABLE' });
  result = bound;
  execution.saveTaskSession(projectId, taskId, 'codex', {
    provider: 'codex-app-server', external_id: randomUUID(), native_project_id: 'old-project',
    workspace_dir: workspaceDir, created_at: new Date().toISOString(),
  }, 'team:old:1');
  await assert.rejects(check('team:new:1', 'team:old:1'), { code: 'TEAM_PROJECT_MISMATCH' });
  (await check('team:new:1'))();
  assert.equal(app().nativeProjectId, bound.nativeProjectId);
});

test('an in-flight project check locks reassociation, and failure never leaks adapter errors', async t => {
  const entered = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { check, connections, app } = await fixture(t, async () => {
    entered.resolve();
    await done.promise;
    throw Error('private-argument');
  });
  const before = app();
  const inflight = check();
  await entered.promise;
  await assert.rejects(connections.confirm(projectId, 'codex'), { code: 'PROJECT_LINK_BUSY' });
  done.resolve();
  await assert.rejects(inflight, error => error.code === 'TEAM_PROJECT_UNAVAILABLE' &&
    !error.message.includes('private-argument') && error.message.includes('助手项目关联'));
  assert.deepEqual(app(), before);
});

test('native Codex preflight does not redirect a stale desktop link, and observes revoked and renewed standalone grants', async t => {
  const { base, workspaceDir } = await directory(t);
  const filename = join(base, 'isolated.sqlite');
  const codexHome = join(base, 'codex-home');
  await mkdir(codexHome);
  const local = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'));
  try { local.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)'); } finally { local.close(); }
  const { adapters, directoryGrants } = await createProjectIntegrations({
    codex: { executable: process.execPath, desktop: { codexHome, allowStandaloneSessions: true } },
  }, {}, { filename });
  const params = { projectId, workspaceDir, title: 'First round' };
  const probe = adapters.codex.preflightTeam;
  assert.equal((await probe(params)).state, 'authorization_required');
  await directoryGrants.codex(params);
  assert.equal((await adapters.codex(params)).state, 'session_ready');
  assert.equal((await probe({ ...params, nativeProjectId: 'missing' })).state, 'manual');
  const standalone = () => probe({ ...params, standalone: true });
  assert.equal((await standalone()).state, 'session_ready');
  await writeFile(filename + '.codex.directory-grants.json', JSON.stringify({ version: 1, directories: [] }));
  assert.equal((await standalone()).state, 'authorization_required');
  await directoryGrants.codex(params);
  assert.equal((await standalone()).state, 'session_ready');
});

test('a stale native ID blocks the entire team before even a single handoff or API-side task update', async t => {
  const { base, workspaceDir } = await directory(t);
  const operatorToken = randomUUID();
  let seen = 0;
  const adapter = Object.assign(async () => bound, { preflightTeam: async () => {
    seen++; return { state: 'manual', detail: '请在 Codex 侧栏重新核对。' };
  } });
  const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, runRoot: join(base, 'runs'), autoDispatch: false,
    integrations: { adapters: { codex: adapter }, nativeRequiredMembers: ['codex'],
      runners: { codex: { taskSessionProvider: 'codex-app-server', run() { assert.fail('should never dispatch'); } } } } });
  t.after(() => hub.close());
  const post = async (path, body) => fetch(hub.origin + '/api/v1/projects' + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + operatorToken }, body: JSON.stringify(body) });
  assert.equal((await post('', { projectId, title: 'Trial', workspaceLabel: workspaceDir })).status, 201);
  assert.equal((await post('/axis/tasks', { taskId, title: 'First round' })).status, 201);
  const plan = { brief: 'Teaching', parallelism: 2, roles: ['a','b'].map(id => ({ id, name: id, member: 'codex', duty: 'Read' })) };
  const team = action => post('/axis/tasks/duel/team', { action, requestId: randomUUID(), expectedVersion: 'v1', plan });
  assert.equal((await team('save')).status, 200);
  assert.equal(seen, 0);
  const before = hub.store.db.prepare('SELECT revision FROM tasks WHERE task_id=?').get(taskId);
  const response = await team('launch');
  assert.equal(response.status, 409);
  assert.match(await response.text(), /TEAM_PROJECT_UNAVAILABLE.*侧栏/);
  assert.equal(seen, 1);
  const checked = await fetch(hub.origin + '/api/v1/projects/axis/tasks/duel/team-readiness?member=codex', {
    headers: { Authorization: 'Bearer ' + operatorToken },
  }).then(r => r.json());
  assert.equal(checked.directory, workspaceDir);
  assert.equal(checked.checks[0].ready, false);
  assert.equal(checked.checks[0].code, 'TEAM_PROJECT_UNAVAILABLE');
  const wrong = await post('/axis/tasks/duel/team', { action:'launch', requestId:randomUUID(), expectedVersion:'v1',
    expectedDirectory:base, plan });
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).code,'PROJECT_DIRECTORY_CHANGED');
  assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM handoffs').get().n, 0);
  assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM team_batches').get().n, 0);
  assert.deepEqual(hub.store.db.prepare('SELECT revision FROM tasks WHERE task_id=?').get(taskId), before);
});
