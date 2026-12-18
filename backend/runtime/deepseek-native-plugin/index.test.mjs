import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createNativeLinkServer, readNativeLinkConfiguration } from './index.js';

const sessionId = '11111111-1111-4111-8111-111111111111';
const outsideSession = '22222222-2222-4222-8222-222222222222';
const token = 'synthetic-test-native-workspace-token-00000';

async function scratch(t) {
  const parent = resolve(tmpdir());
  const path = await mkdtemp(join(parent, 'our-future-native-link-'));
  t.after(() => {
    assert.equal(dirname(resolve(path)), parent);
    return rm(path, { recursive: true, force: true });
  });
  return realpath(path);
}

test('local activation requires an explicit enable flag and a scoped validated configuration', async (t) => {
  const directory = await scratch(t);
  const path = join(directory, 'config.json');
  assert.equal(await readNativeLinkConfiguration(path), null);
  const options = { port: 19389, token, directories: [directory] };
  await writeFile(path, JSON.stringify(options));
  assert.equal(await readNativeLinkConfiguration(path), null);
  await writeFile(path, `\uFEFF${JSON.stringify({ ...options, enabled: true })}`);
  assert.deepEqual(await readNativeLinkConfiguration(path), options);
  await writeFile(path, JSON.stringify({ ...options, enabled: true, directories: [] }));
  assert.equal(await readNativeLinkConfiguration(path), null);
  await writeFile(path, JSON.stringify({ ...options, enabled: true, directories: [], allowDirectoryGrants: true }));
  assert.deepEqual(await readNativeLinkConfiguration(path), { ...options, directories: [], allowDirectoryGrants: true });
});

test('only scoped real directories and same-directory sessions can be recorded', async (t) => {
  const directory = await scratch(t);
  const workspaces = new Map();
  const registry = {
    list: () => [...workspaces.values()],
    resolveByPath: async (path) => workspaces.get(path),
    async create(path, title) {
      const workspace = {
        id: 'native-project', path, title, sessionIds: [], status: async () => 'ok',
        async attachSession(id) {
          if (id !== sessionId) throw new Error('Session header points outside this workspace');
          if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
        },
      };
      workspaces.set(path, workspace);
      return workspace;
    },
  };
  const announced = [];
  const renamed = [];
  const server = createNativeLinkServer(registry, {
    directories: [directory], token,
    async renameSession(id, title) {
      assert.ok(workspaces.get(directory).sessionIds.includes(id));
      renamed.push([id, title]);
      if (renamed.length > 1) throw new Error('Session title unavailable');
      return title;
    },
    async announceSession(id) {
      announced.push(id);
      if (announced.length > 1) throw new Error('Session list unavailable');
      return true;
    },
  });
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/our-future-dsh`;
  async function call(route, body, headers = {}) {
    return fetch(base + route, { method: body ? 'POST' : 'GET', headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers,
    }, body: body && JSON.stringify(body) });
  }

  for (const [route, body, headers, expected] of [
    ['/capabilities', undefined, { Authorization: 'Bearer invalid' }, 401],
    ['/capabilities', undefined, { Origin: 'http://127.0.0.1' }, 403],
    ['/workspaces/create', { requestId: 'other', path: dirname(directory) }, {}, 403],
    ['/workspaces/create', { requestId: 'workspace', path: directory, title: 'Our Future' }, {}, 200],
    ['/workspaces/attach-session', { requestId: 'invalid', path: directory, sessionId, title: ' ' }, {}, 400],
    ['/workspaces/attach-session', { requestId: 'outside', path: directory, sessionId: outsideSession, title: 'Outside' }, {}, 409],
  ]) {
    const response = await call(route, body, headers);
    assert.equal(response.status, expected);
    await response.body.cancel();
  }
  assert.equal((await (await call('/capabilities')).json()).value.capabilities.workspaces.renameAttachedSession, true);
  assert.deepEqual(renamed, []);
  const payload = { requestId: 'attach', path: directory, sessionId, title: '工作台验收事项' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await call('/workspaces/attach-session', payload);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.value.attached, true);
    assert.equal(result.value.sessionId, sessionId);
    assert.equal(result.value.sessionListNotified, attempt === 0);
    assert.equal(result.value.sessionTitleSynced, attempt === 0);
  }
  assert.deepEqual(workspaces.get(directory).sessionIds, [sessionId]);
  assert.deepEqual(announced, [sessionId, sessionId]);
  assert.deepEqual(renamed, [[sessionId, payload.title], [sessionId, payload.title]]);
});

test('explicit grants remain exact and durable across restart while standalone scopes stay available', async (t) => {
  const scratchDir = await scratch(t);
  const baseline = join(scratchDir, 'baseline');
  const approved = join(scratchDir, 'approved');
  const other = join(scratchDir, 'other');
  const child = join(approved, 'child');
  await Promise.all([mkdir(baseline), mkdir(child, { recursive: true }), mkdir(other)]);
  const grantFile = join(scratchDir, 'grants.json');
  const workspaces = new Map();
  const registry = {
    list: () => [...workspaces.values()],
    resolveByPath: async path => workspaces.get(path),
    async create(path) {
      const workspace = { id: path, path, title: 'Project', status: async () => 'ok' };
      workspaces.set(path, workspace);
      return workspace;
    },
  };
  const stop = server => new Promise(done => { server.close(done); server.closeAllConnections(); });
  async function start(allowDirectoryGrants, signal) {
    const server = createNativeLinkServer(registry, { directories: [baseline], token, grantFile, allowDirectoryGrants, signal });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => stop(server));
    const base = `http://127.0.0.1:${server.address().port}/our-future-dsh`;
    async function call(route, path, headers = {}) {
      const result = await fetch(base + route, {
        method: path ? 'POST' : 'GET', body: path && JSON.stringify({ requestId: 'test', path }),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      });
      return { status: result.status, ...(await result.json()) };
    }
    return { server, call };
  }

  const readonly = await start(false);
  assert.equal((await readonly.call('/capabilities')).value.capabilities.directories.grant, false);
  assert.equal((await readonly.call('/directories/grant', approved)).status, 403);
  await stop(readonly.server);

  const lifecycle = new AbortController();
  const active = await start(true, lifecycle.signal);
  assert.equal((await active.call('/capabilities')).value.capabilities.directories.grant, true);
  assert.equal((await active.call('/workspaces/create', approved)).error.code, 'auth/project-directory-forbidden');
  assert.equal((await active.call('/directories/grant', approved, { Authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await active.call('/directories/grant', approved, { Origin: 'http://127.0.0.1' })).status, 403);
  assert.equal((await active.call('/directories/grant', join(scratchDir, 'missing'))).status, 400);
  const [first, second, replay] = await Promise.all([
    active.call('/directories/grant', approved), active.call('/directories/grant', other), active.call('/directories/grant', approved),
  ]);
  assert.equal(second.value.created, true);
  assert.equal(Number(first.value.created) + Number(replay.value.created), 1);
  assert.equal((await active.call('/workspaces/create', approved)).status, 200);
  assert.equal((await active.call('/workspaces/create', child)).status, 403);
  lifecycle.abort();
  assert.equal((await active.call('/directories/grant', child)).status, 503);
  assert.deepEqual(new Set(JSON.parse(await readFile(grantFile, 'utf8')).directories), new Set([approved, other]));
  await stop(active.server);

  const restarted = await start(true);
  assert.equal((await restarted.call('/workspaces/create', approved)).status, 200);
  assert.equal((await restarted.call('/workspaces/create', child)).status, 403);
  await stop(restarted.server);

  await writeFile(grantFile, '{ invalid JSON');
  const degraded = await start(true);
  assert.equal((await degraded.call('/capabilities')).value.capabilities.directories.grant, false);
  assert.equal((await degraded.call('/directories/grant', approved)).status, 503);
  assert.equal((await degraded.call('/workspaces/create', baseline)).status, 200);
  assert.equal((await degraded.call('/workspaces/create', approved)).status, 403);
});
