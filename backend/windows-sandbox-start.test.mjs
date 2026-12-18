import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { acquireSandboxStart } from './windows-sandbox-start.mjs';

test('Windows broker startup coordinates across processes and releases on owner exit', {
  skip: process.platform !== 'win32', timeout: 15_000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'our-future-start-lock-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = `
    import { acquireSandboxStart } from ${JSON.stringify(new URL('./windows-sandbox-start.mjs', import.meta.url).href)};
    await acquireSandboxStart(process.argv[1]);
    process.send('acquired');
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', source, home], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { if (owner.exitCode === null && !owner.killed) owner.kill(); });
  assert.deepEqual(await once(owner, 'message'), ['acquired', undefined]);

  const independent = await acquireSandboxStart(join(home, 'other'));
  independent();
  const cancelled = new AbortController();
  const waiting = assert.rejects(acquireSandboxStart(home, cancelled.signal), { name: 'AbortError' });
  await delay(20);
  cancelled.abort();
  await waiting;

  let admitted = false;
  const next = acquireSandboxStart(home).then(release => { admitted = true; return release; });
  await delay(50);
  assert.equal(admitted, false);
  owner.kill();
  const release = await next;
  assert.equal(admitted, true);
  release();
  release();
});
