import { HUB_RECEIPT_TOOLS } from './deepseek-native-plugin/hub-tool-names.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { antigravityHubTools, createAntigravityProjectLink, resolveAntigravityProject, verifyAntigravityProject } from './antigravity-project.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'of-antigravity-link-'));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  const projectsDir = join(root, 'projects');
  const workspaceDir = join(root, 'folder');
  const other = join(root, 'other');
  await Promise.all([projectsDir, workspaceDir, other].map(path => mkdir(path)));
  const write = async (name, folders, fields = {}) => {
    const id = randomUUID();
    const resources = folders.map(folder => ({ folderUri: pathToFileURL(folder).href }));
    await writeFile(join(projectsDir, `${id}.json`), JSON.stringify({ id, name, projectResources: { resources }, ...fields }));
    return id;
  };
  return { projectsDir, workspaceDir, other, write };
}

test('Antigravity projects must contain only the authorized directory and conflicts require a unique title', async t => {
  const { projectsDir, workspaceDir, other, write } = await fixture(t);
  const params = { projectsDir, workspaceDir, title: 'preferred' };
  const multiRoot = await write('multi-root', [workspaceDir, other]);
  await write('excluded workspace-only', [workspaceDir], { isWorkspaceOnly: true });
  assert.equal((await resolveAntigravityProject(params)).state, 'conflict');
  assert.equal(await verifyAntigravityProject({ ...params, nativeProjectId: multiRoot }), false);
  const preferred = await write('preferred', [workspaceDir]);
  await write('older', [workspaceDir]);
  assert.deepEqual(await resolveAntigravityProject(params), { state: 'found', nativeProjectId: preferred });
  assert.equal(await verifyAntigravityProject({ ...params, nativeProjectId: preferred }), true);
  assert.equal((await resolveAntigravityProject({ ...params, title: 'ambiguous' })).state, 'conflict');
  const child = join(workspaceDir, 'child');
  await mkdir(child);
  assert.equal(await verifyAntigravityProject({ projectsDir, workspaceDir: child, nativeProjectId: preferred }), false);
});

test('Antigravity linking requires both saved directory consent and a ready sidecar', async t => {
  const { projectsDir, workspaceDir, write } = await fixture(t);
  const nativeProjectId = await write('preferred', [workspaceDir]);
  let authorized = false;
  let isReady = false;
  let checked = 0;
  const adapter = createAntigravityProjectLink({ projectsDir, executable: null,
    hasDirectoryGrant: request => authorized && request.projectId === 'test-hub-project' && request.workspaceDir === workspaceDir,
    checkSidecar: request => {
      checked++;
      assert.equal(request.nativeProjectId, nativeProjectId);
      return isReady ? { state: 'ready' } : { state: 'blocked', reason: 'native_sidecar_unavailable' };
    },
  });
  const params = { projectId: 'test-hub-project', workspaceDir, title: 'preferred' };
  assert.equal((await adapter(params)).state, 'authorization_required');
  assert.equal(checked, 0);
  authorized = true;
  assert.equal((await adapter(params)).state, 'manual');
  assert.equal(await adapter.shouldRefresh({ ...params, nativeProjectId }), true);
  isReady = true;
  const linked = await adapter(params);
  assert.equal(linked.state, 'linked');
  assert.equal(linked.nativeProjectId, nativeProjectId);
  assert.equal(await adapter.shouldRefresh({ ...params, nativeProjectId }), false);
});

test('a Windows drive authority URI stays manual while the App folder URI can link', {
  skip: process.platform !== 'win32',
}, async t => {
  const { projectsDir, workspaceDir, write } = await fixture(t);
  const encoded = pathToFileURL(workspaceDir).href.replace(/^file:\/\/\/([a-z]):/i, (_, drive) => `file:///${drive.toLowerCase()}%3A`);
  const raw = pathToFileURL(workspaceDir).href.replace(/^file:\/\/\//i, 'file://');
  const writeUri = (name, folderUri) => write(name, [], { projectResources: { resources: [{ folderUri }] } });
  const invalid = await writeUri('CLI', raw);
  const adapter = createAntigravityProjectLink({ projectsDir, executable: null,
    hasDirectoryGrant: () => true, checkSidecar: () => ({ state: 'ready' }),
  });
  const params = { workspaceDir, projectId: 'strict-hub-project', title: 'CLI' };
  const linked = await adapter(params);
  assert.equal(linked.state, 'manual');
  assert.equal(linked.nativeProjectId, invalid);
  assert.match(linked.detail, /文件夹带警告/);
  assert.equal(await verifyAntigravityProject({ ...params, projectsDir, nativeProjectId: invalid }), false);
  const valid = await writeUri('Desktop', encoded);
  assert.deepEqual(await resolveAntigravityProject({ ...params, projectsDir }), { state: 'found', nativeProjectId: valid });
  assert.equal(await verifyAntigravityProject({ ...params, projectsDir, nativeProjectId: valid }), true);
});

test('strict linking and launch verification require the six exact project-local MCP permissions', async t => {
  const { projectsDir, workspaceDir, write } = await fixture(t);
  const nativeProjectId = await write('target', [workspaceDir]);
  assert.equal(HUB_RECEIPT_TOOLS.length, 6);
  const permissions = HUB_RECEIPT_TOOLS.map(tool => `mcp(our-future-hub/${tool})`);
  const projectPath = join(projectsDir, `${nativeProjectId}.json`);
  const project = JSON.parse(await readFile(projectPath, 'utf8'));
  const setPermissions = allow => writeFile(projectPath, JSON.stringify({ ...project,
    permissionGrants: { permissionGrants: { allow } },
  }));
  const options = { projectsDir, executable: null, requireProjectMcpGrants: true,
    hasDirectoryGrant: () => true, checkSidecar: () => ({ state: 'ready' }),
  };
  const adapter = createAntigravityProjectLink(options);
  const params = { projectId: 'test-hub-project', workspaceDir, nativeProjectId, title: 'target' };
  const verify = () => verifyAntigravityProject({ ...params, projectsDir, requireProjectMcpGrants: true });
  await setPermissions([...permissions.slice(1), 'mcp(our-future-hub/*)', 'mcp(other/claim_next)']);
  const pending = await adapter(params);
  assert.equal(pending.state, 'manual');
  assert.equal(pending.nativeProjectId, nativeProjectId);
  assert.match(pending.detail, /此项目单独允许/);
  assert.equal(await verify(), false);
  await setPermissions(permissions);
  assert.equal((await adapter(params)).state, 'linked');
  assert.equal(await verify(), true);
  assert.equal(await adapter.shouldRefresh(params), false);
  await setPermissions(permissions.slice(1));
  assert.equal(await adapter.shouldRefresh(params), true);
  assert.equal(await verify(), false);
});

test('each Antigravity directory checks permissions for its own MCP server name', async t => {
  const { projectsDir, workspaceDir, other, write } = await fixture(t);
  const firstName = 'our-future-hub-first';
  const secondName = 'our-future-hub-second';
  const permissions = server => ({ permissionGrants: { permissionGrants: {
    allow: antigravityHubTools.map(tool => `mcp(${server}/${tool})`),
  } } });
  const firstId = await write('first', [workspaceDir], permissions(firstName));
  const secondId = await write('second', [other], permissions(firstName));
  const adapter = createAntigravityProjectLink({ projectsDir, executable: null, requireProjectMcpGrants: true,
    mcpServerForDirectory: directory => directory === workspaceDir ? firstName : secondName,
    hasDirectoryGrant: () => true, checkSidecar: () => ({ state: 'ready' }),
  });
  const first = { projectId: 'hub-first', title: 'first', workspaceDir, nativeProjectId: firstId };
  const second = { projectId: 'hub-second', title: 'second', workspaceDir: other, nativeProjectId: secondId };
  assert.equal((await adapter(first)).state, 'linked');
  assert.equal(await adapter.shouldRefresh(first), false);
  assert.equal((await adapter(second)).state, 'manual');
  assert.equal(await adapter.shouldRefresh(second), true);

  const file = join(projectsDir, `${secondId}.json`);
  const project = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...project, ...permissions(secondName) }));
  assert.equal((await adapter(second)).state, 'linked');
  assert.equal(await adapter.shouldRefresh(second), false);
  const verify = mcpServerName => verifyAntigravityProject({ ...second, projectsDir, requireProjectMcpGrants: true, mcpServerName });
  assert.equal(await verify(secondName), true);
  assert.equal(await verify(firstName), false);
  assert.equal(await verify(), false);
});
