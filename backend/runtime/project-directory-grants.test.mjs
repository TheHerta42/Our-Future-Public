import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createProjectDirectoryGrants } from './project-directory-grants.mjs';

test('native directory grants persist only canonical directories and reject a retargeted path', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'of-native-grants-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const child = join(project, 'child');
  const sibling = join(root, 'sibling');
  await mkdir(child, { recursive: true });
  await mkdir(sibling);
  const file = join(root, 'native.directory-grants.json');
  const original = createProjectDirectoryGrants(file);
  assert.equal(await original.has({ workspaceDir: project }), false);
  assert.equal((await original.grant({ workspaceDir: root })).state, 'blocked');
  await Promise.all([original.grant({ workspaceDir: project }), original.grant({ workspaceDir: project })]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, directories: [project] });

  const reopened = createProjectDirectoryGrants(file);
  assert.equal(await reopened.has({ workspaceDir: project }), true);
  for (const outside of [root, child, sibling]) assert.equal(await reopened.has({ workspaceDir: outside }), false);
  await rename(project, join(root, 'old-project'));
  await symlink(sibling, project, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await reopened.has({ workspaceDir: project }), false);
  assert.equal((await reopened.grant({ workspaceDir: project })).state, 'blocked');
});
