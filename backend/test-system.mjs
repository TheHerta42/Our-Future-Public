import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { startHub } from './server.mjs';

const operatorToken = 'operator-system-test-token';
const assistantToken = 'assistant-system-test-token';

function post(hub, action, body, headers, signal) {
  return fetch(`${hub.origin}/api/v1/system/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
}

async function sessionCookie(hub) {
  const response = await fetch(hub.operatorUrl, { redirect: 'manual' });
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie').split(';', 1)[0];
}

test('operator directory requests preserve the selected path, cancellation and single native dialog', { timeout: 5_000 }, async t => {
  const firstPrompt = Promise.withResolvers();
  const selection = Promise.withResolvers();
  const interruptedPrompt = Promise.withResolvers();
  const interruptedSelection = Promise.withResolvers();
  const startingPaths = [];
  const hub = await startHub({
    filename: ':memory:', port: 0, operatorToken, assistantTokens: { codex: assistantToken },
    async pickDirectory(initialPath, { signal }) {
      startingPaths.push(initialPath);
      if (startingPaths.length === 1) {
        signal.addEventListener('abort', () => selection.resolve(null), { once: true });
        firstPrompt.resolve();
        return selection.promise;
      }
      if (startingPaths.length === 3) {
        signal.addEventListener('abort', () => interruptedSelection.resolve(null), { once: true });
        interruptedPrompt.resolve();
        return interruptedSelection.promise;
      }
      return null;
    },
  });
  t.after(() => hub.close());
  const operator = { Authorization: `Bearer ${operatorToken}` };

  assert.equal((await post(hub, 'pick-directory', {}, {})).status, 401);
  assert.equal((await post(hub, 'pick-directory', {}, { Authorization: `Bearer ${assistantToken}` })).status, 401);
  const Cookie = await sessionCookie(hub);
  assert.equal((await post(hub, 'pick-directory', {}, { Cookie, Origin: 'http://127.0.0.1:9999' })).status, 403);
  const invalid = await post(hub, 'pick-directory', { initialPath: ['C:\\'] }, operator);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'INVALID_DIRECTORY_PATH');
  assert.deepEqual(startingPaths, []);

  const chosenPath = 'D:\\项目 files\\我的目录';
  const pick = post(hub, 'pick-directory', { initialPath: 'D:/项目 files' }, { Cookie });
  await firstPrompt.promise;
  const busy = await post(hub, 'pick-directory', {}, operator);
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).code, 'DIRECTORY_PICKER_BUSY');
  selection.resolve(chosenPath);
  const response = await pick;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { cancelled: false, path: chosenPath });

  const cancelled = await post(hub, 'pick-directory', { initialPath: '项目别名' }, operator);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { cancelled: true });
  assert.deepEqual(startingPaths, ['D:\\项目 files', undefined]);

  const controller = new AbortController();
  const disconnected = assert.rejects(post(hub, 'pick-directory', {}, operator, controller.signal), { name: 'AbortError' });
  await interruptedPrompt.promise;
  controller.abort();
  await Promise.all([disconnected, interruptedSelection.promise]);
  const reopened = await post(hub, 'pick-directory', {}, operator);
  assert.equal(reopened.status, 200);
  assert.deepEqual(await reopened.json(), { cancelled: true });
});

test('authenticated shutdown drains timeline streams and releases the lease', { timeout: 5_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-system-'));
  const filename = join(directory, 'test.sqlite');
  const options = { filename, port: 0, operatorToken, assistantTokens: { codex: assistantToken } };
  let hub;
  t.after(async () => {
    try { await hub?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  hub = await startHub(options);
  hub.store.registerProject({ projectId: 'persisted', title: '验收项目' });
  await assert.rejects(startHub({ ...options, demo: true }), { code: 'HUB_ALREADY_RUNNING' });
  assert.deepEqual(hub.store.listProjects('user').map(project => project.projectId), ['persisted']);
  hub.store.createTask({ projectId: 'persisted', taskId: 'stream', title: '关闭事件流', goal: '验证停机时释放连接' });
  const operator = { Authorization: `Bearer ${operatorToken}` };
  const stream = await fetch(`${hub.origin}/api/v1/projects/persisted/tasks/stream/events`,
    { headers: operator });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream\b/);
  const reader = stream.body.getReader();

  assert.equal((await post(hub, 'shutdown', {}, {})).status, 401);
  assert.equal((await post(hub, 'shutdown', {}, { Authorization: `Bearer ${assistantToken}` })).status, 401);
  const response = await post(hub, 'shutdown', {}, operator);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { status: 'shutting_down' });
  assert.equal((await reader.read()).done, true);
  const close = hub.close();
  assert.equal(hub.close(), close);
  await close;

  const inspection = new DatabaseSync(filename, { readOnly: true });
  try { assert.equal(inspection.prepare('SELECT COUNT(*) AS total FROM hub_lease').get().total, 0); }
  finally { inspection.close(); }
  hub = await startHub(options);
  assert.equal(hub.store.getProject('persisted', 'user').title, '验收项目');
  const cookieResponse = await fetch(`${hub.origin}/api/v1/system/shutdown`, {
    method: 'POST', headers: { Cookie: await sessionCookie(hub) },
  });
  assert.equal(cookieResponse.status, 202);
  assert.deepEqual(await cookieResponse.json(), { status: 'shutting_down' });
});
