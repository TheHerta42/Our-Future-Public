import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolveDesktopExecutable } from './codex-installation.mjs';

test('a missing desktop binary recovers only to a unique verified sibling, without following PATH or staging builds', async t => {
  const local = await mkdtemp(join(tmpdir(), 'our-future-codex-version-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  const root = join(local, 'OpenAI', 'Codex', 'bin');
  const binary = async name => {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    const p = join(dir, 'codex.exe');
    await writeFile(p, '');
    return p;
  };
  const old = join(root, 'aaaaaaaaaaaaaaaa', 'codex.exe');
  const verified = [];
  const verify = async path => { verified.push(path); return true; };
  const resolve = path => resolveDesktopExecutable(path, { local, verify });
  await binary('.staging-1234567890abcdef');
  assert.equal(await resolve(old), old);
  const valid = await binary('bbbbbbbbbbbbbbbb');
  assert.equal(await resolve(old), valid);
  assert.equal(await resolve(valid), valid);
  assert.equal(await resolveDesktopExecutable(old, {local, verify: async () => false}), old);
  assert.equal(await resolveDesktopExecutable(old, {local, verify: async () => { throw Error(); }}), old);
  const custom = join(local, 'Custom', 'aaaaaaaaaaaaaaaa', 'codex.exe');
  assert.equal(await resolve(custom), custom);
  await binary('cccccccccccccccc');
  assert.equal(await resolve(old), old);
  assert.deepEqual(verified, [valid]);
});
