import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubExecution } from './execution.mjs';
import { startHub } from './server.mjs';
import { HubStore } from './store.mjs';
import { ProjectConnections } from './workbench.mjs';

const operatorToken = randomUUID();
const assistantToken = randomUUID();

test('imports existing directories once and reuses a workspace without changing its directory or project scopes', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'of-workspaces-'));
  const root = await realpath(temp);
  let hub;
  t.after(async () => {
    await hub?.close();
    await rm(temp, { recursive: true, force: true });
  });
  const filename = join(root, 'hub.sqlite');
  const directory = join(root, '现有工作区');
  const other = join(root, '另一个工作区');
  await mkdir(directory);
  await mkdir(other);
  const marker = join(directory, 'unchanged.txt');
  await writeFile(marker, 'contents');

  const legacy = new HubStore(filename);
  new HubExecution(legacy);
  const oldConnections = new ProjectConnections(legacy);
  legacy.registerProject({ projectId: 'original', title: '现有项目', workspaceLabel: '旧显示标签' });
  await oldConnections.associate('original', directory);
  legacy.registerProject({ projectId: 'duplicate', title: '同目录的别名', workspaceLabel: directory });
  legacy.registerProject({ projectId: 'virtual', title: '日常群聊' });
  legacy.registerProject({ projectId: 'missing', title: '已移动目录', workspaceLabel: join(root, '不存在') });
  legacy.close();

  const links = [];
  const options = { filename, port: 0, operatorToken, assistantTokens: { codex: assistantToken }, autoDispatch: false,
    integrations: { runners: {}, adapters: { codex: async request => {
      links.push({ projectId: request.projectId, directory: request.workspaceDir });
      return { state: 'linked', nativeProjectId: 'native-folder' };
    } } } };
  hub = await startHub(options);

  const call = async (path, method = 'GET', body, status = 200, token = operatorToken) => {
    const response = await fetch(hub.origin + '/api/v1' + path, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const output = await response.json();
    assert.equal(response.status, status, JSON.stringify(output));
    return output;
  };

  await call('/workspaces', 'GET', undefined, 401, assistantToken);
  const [saved, extra] = await call('/workspaces');
  assert.equal(extra, undefined);
  assert.equal(saved.directory, directory);
  assert.equal(saved.available, true);
  assert.equal((await call('/projects/original')).workspaceId, saved.workspaceId);
  assert.equal((await call('/projects/duplicate')).workspaceId, saved.workspaceId);
  assert.equal((await call('/projects/virtual')).workspaceId, undefined);
  assert.equal((await call('/projects/original/connections')).directory, directory);
  assert.deepEqual(links, []);

  const address = `/workspaces/${saved.workspaceId}`;
  await call(address, 'PATCH', { name: '越界请求', directory: other }, 400);
  const alias = await call(address, 'PATCH', { name: '  主要研究工作区  ' });
  assert.deepEqual(alias, { ...saved, name: '主要研究工作区' });
  assert.equal(await readFile(marker, 'utf8'), 'contents');
  assert.deepEqual(links, []);
  const reused = await call('/workspaces', 'POST', { name: '别的名字', directory: directory + '/.' }, 201);
  assert.deepEqual(reused, alias);

  const project = { projectId: 'new-project', title: '无须再选目录', workspaceId: saved.workspaceId };
  await call('/projects', 'POST', { ...project, workspaceLabel: other }, 409);
  await call('/projects/new-project', 'GET', undefined, 404);
  const created = await call('/projects', 'POST', project, 201);
  assert.equal(created.workspaceId, saved.workspaceId);
  assert.equal(created.workspaceLabel, directory);
  assert.equal((await call('/projects/new-project/connections')).directory, directory);
  assert.deepEqual(links, [{ projectId: 'new-project', directory }]);
  assert.deepEqual(await call('/projects', 'POST', project, 201), created);
  assert.equal(links.length, 1);

  const second = await call('/workspaces', 'POST', { name: '现有的另一个目录', directory: other }, 201);
  await call('/projects/new-project/connections', 'POST', { directory: other });
  assert.equal((await call('/projects/new-project')).workspaceId, second.workspaceId);
  assert.equal((await call('/projects/original')).workspaceId, saved.workspaceId);

  await hub.close();
  hub = await startHub(options);
  assert.deepEqual((await call('/workspaces')).find(item => item.workspaceId === saved.workspaceId), alias);
  assert.equal((await call('/projects/new-project/connections')).directory, other);

  await rename(directory, join(root, '已移动的源目录'));
  await symlink(other, directory, 'junction');
  const unavailable = (await call('/workspaces')).find(item => item.workspaceId === saved.workspaceId);
  assert.deepEqual(unavailable, { ...alias, available: false });
  await call('/projects', 'POST', { ...project, projectId: 'retargeted' }, 409);
  await call('/projects/original/connections', 'POST', {}, 409);
  assert.equal((await call('/projects/original/connections')).directory, directory);
});
