import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createWindowsProjectTestLauncher, ProjectOperations } from './project-operations.mjs';
import { runTerminalCommand } from './operator-tools.mjs';
import { acquireSandboxStart } from './windows-sandbox-start.mjs';

const allow = () => true;

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'our-future-project-operations-')));
  t.after(() => { if (realpathSync(root) === root) rmSync(root, { recursive: true, force: true }); });
  return root;
}

test('patches require the current digests and write UTF-8 only inside the bound project', t => {
  const root = workspace(t);
  const secret = join(root, 'private');
  mkdirSync(secret);
  writeFileSync(join(secret, 'notes.txt'), 'secret');
  writeFileSync(join(root, 'main.mjs'), '\uFEFFconsole.log(1);\r\n');
  const operations = new ProjectOperations({ protectedPaths: [secret] });
  const { text, sha256 } = operations.readProjectFile(root, { path: 'main.mjs' });
  assert.equal(text, '\uFEFFconsole.log(1);\r\n');
  assert.throws(() => operations.readProjectFile(root, { path: '../main.mjs' }), { code: 'PROJECT_PATH_DENIED' });
  assert.throws(() => operations.readProjectFile(root, { path: 'private/notes.txt' }), { code: 'PROJECT_PATH_DENIED' });
  assert.throws(() => operations.readProjectFile(root, { path: 'main.mjs:hidden' }), { code: 'PROJECT_PATH_DENIED' });
  linkSync(join(root, 'main.mjs'), join(root, 'hardlink.mjs'));
  assert.throws(() => operations.readProjectFile(root, { path: 'hardlink.mjs' }), { code: 'PROJECT_PATH_DENIED' });
  rmSync(join(root, 'hardlink.mjs'));

  const changes = [
    { path: 'main.mjs', baseSha256: sha256, content: '\uFEFFconsole.log(2);\r\n' },
    { path: 'new.mjs', baseSha256: null, content: 'export const value = 2;\n' },
  ];
  assert.throws(() => operations.applyPatch(root, { changes }), { code: 'PROJECT_OPERATION_NOT_AUTHORIZED' });
  assert.deepEqual(operations.applyPatch(root, { changes, authorize: allow }).files.map(file => file.path), ['main.mjs', 'new.mjs']);
  assert.equal(readFileSync(join(root, 'main.mjs'), 'utf8'), changes[0].content);
  assert.equal(readFileSync(join(root, 'new.mjs'), 'utf8'), changes[1].content);
  assert.throws(() => operations.applyPatch(root, { changes, authorize: allow }), { code: 'PROJECT_FILE_CHANGED' });
});

test('patch rolls back a created file if a concurrent edit invalidates a later replacement', t => {
  const root = workspace(t);
  const operations = new ProjectOperations();
  const existing = join(root, 'existing.txt');
  writeFileSync(existing, 'before');
  const { sha256 } = operations.readProjectFile(root, { path: 'existing.txt' });
  const changes = [
    { path: 'new.txt', baseSha256: null, content: 'new' },
    { path: 'existing.txt', baseSha256: sha256, content: 'after' },
  ];
  let checks = 0;
  const authorize = () => {
    if (++checks === 3) writeFileSync(existing, 'concurrent edit');
    return true;
  };
  assert.throws(() => operations.applyPatch(root, { changes, authorize }), { code: 'PROJECT_FILE_CHANGED' });
  assert.equal(readFileSync(existing, 'utf8'), 'concurrent edit');
  assert.deepEqual(readdirSync(root), ['existing.txt']);
});

test('direct project reads and patches support packaged assets while test discovery skips generated copies', async t => {
  const root = workspace(t);
  const operations = new ProjectOperations();
  const assetDir = join(root, 'src', 'dist');
  mkdirSync(assetDir, { recursive: true });
  const asset = '/* 发布包 */';
  writeFileSync(join(assetDir, 'bundle.js'), asset);
  writeFileSync(join(assetDir, 'bundle.test.js'), '');
  writeFileSync(join(root, 'src', 'source.test.js'), '');
  const { text, sha256 } = operations.readProjectFile(root, { path: 'src/dist/bundle.js' });
  assert.equal(text.length, asset.length);
  const patch = { path: 'src/dist/bundle.js', baseSha256: sha256, content: asset + '\n' };
  operations.applyPatch(root, { authorize: allow, changes: [patch] });
  assert.equal(readFileSync(join(assetDir, 'bundle.js'), 'utf8'), patch.content);
  assert.deepEqual((await operations.catalog(root)).map(entry => entry.id), ['src/source.test.js']);
  for (const path of ['src/dist/secret.sqlite', 'src/dist/.env', 'node_modules/pkg/index.js']) {
    assert.throws(() => operations.readProjectFile(root, { path }), { code: 'PROJECT_PATH_DENIED' });
  }
});

test('test grants pin the exact command and entry bytes and recheck authorization just before launch', async t => {
  const root = workspace(t);
  const testPath = join(root, 'thing.test.mjs');
  writeFileSync(testPath, 'import test from "node:test"; test("thing", () => {});');
  writeFileSync(join(root, '.hidden.test.mjs'), 'hidden');
  let authorized = true;
  let launches = 0;
  const operations = new ProjectOperations({ launchTest: async ({ file, authorize }) => {
    await Promise.resolve();
    authorize();
    assert.equal(file, testPath);
    launches += 1;
    return { passed: true, exitCode: 0 };
  } });
  const catalog = await operations.catalog(root);
  assert.deepEqual(catalog.map(({ id }) => id), ['thing.test.mjs']);
  const [{ id: testId, fingerprint }] = catalog;
  const command = { testId, fingerprint, authorize: () => authorized };
  assert.deepEqual(await operations.runTest(root, command), { testId, passed: true, exitCode: 0 });
  assert.equal((await operations.runTest(root, command)).passed, true);
  const revoked = operations.runTest(root, command);
  authorized = false;
  await assert.rejects(revoked, { code: 'PROJECT_OPERATION_NOT_AUTHORIZED' });
  authorized = true;
  writeFileSync(testPath, 'changed');
  await assert.rejects(operations.runTest(root, command), { code: 'PROJECT_TEST_CHANGED' });
  assert.equal(launches, 2);
});

test('Windows test launcher does not fall back when the isolated Node process cannot start', async t => {
  const root = workspace(t);
  const executable = join(root, 'codex.exe');
  const file = join(root, 'thing.test.mjs');
  let launched = false;
  const runner = createWindowsProjectTestLauncher(executable, { platform: 'win32', execute: async (actual, args, options) => {
    launched = true;
    assert.equal(actual, executable);
    assert.equal(options.shell, false);
    assert.ok(args.some(arg => /^permissions\.our-future-test-[0-9a-f-]+=\{network=\{enabled=false\}/.test(arg)));
    assert.ok(args.includes('windows.sandbox="elevated"'));
    assert.ok(args.includes('--permission'));
    assert.equal(args[args.indexOf('sandbox') + 1], '-P');
    assert.equal(args.at(-2), file);
    return { stdout: '', stderr: 'sandbox unavailable' };
  } });
  await assert.rejects(runner({ cwd: root, file, authorize: allow, protectedPaths: [] }), { code: 'PROJECT_TEST_RUNNER_UNAVAILABLE' });
  assert.equal(launched, true);
});

test('configured Windows broker runs a real Node test with directory reads and denied writes', {
  skip: process.platform !== 'win32' || (!process.env.OUR_FUTURE_TEST_SANDBOX_EXE && '需要 Windows 工作区沙箱'),
}, async t => {
  const root = workspace(t);
  const protectedDir = join(root, 'private');
  mkdirSync(protectedDir);
  writeFileSync(join(protectedDir, 'receipt.txt'), 'private');
  writeFileSync(join(root, 'input.txt'), 'permitted');
  const file = join(root, 'actual.test.mjs');
  writeFileSync(file, `import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
test('actual workspace test', () => {
  assert.equal(readFileSync('input.txt','utf8'), 'permitted');
  assert.throws(() => readFileSync('private/receipt.txt'), /denied|permission|not permitted|ENOENT/i);
  assert.throws(() => writeFileSync('out.txt','changed'), {code:'ERR_ACCESS_DENIED'});
});`);
  const run = createWindowsProjectTestLauncher(process.env.OUR_FUTURE_TEST_SANDBOX_EXE, { codexHome: process.env.OUR_FUTURE_TEST_SANDBOX_HOME });
  const result = await run({ cwd: root, file, authorize: allow, protectedPaths: [protectedDir] });
  assert.equal(result.passed, true, result.output);
  assert.match(result.output, /actual workspace test/);
  assert.deepEqual(readdirSync(root).sort(), ['actual.test.mjs', 'input.txt', 'private']);
});

test('Node entrypoint runs the exact test path with no child-process or project write permission', async t => {
  const root = workspace(t);
  const file = join(root, 'thing.test.mjs');
  writeFileSync(file, `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
test('permission scope', () => {
  assert.throws(() => writeFileSync('out.txt', 'blocked'), { code: 'ERR_ACCESS_DENIED' });
  assert.throws(() => execFileSync(process.execPath, ['--version']), { code: 'ERR_ACCESS_DENIED' });
});`);
  const run = promisify(execFile);
  const runner = createWindowsProjectTestLauncher(join(root, 'codex.exe'), {
    platform: 'win32',
    // Run the exact Node arguments for this synthetic test without requiring a provisioned Windows sandbox.
    execute: (executable, args, options) => {
      const index = args.indexOf('--');
      return run(args[index + 1], args.slice(index + 2), options);
    },
  });
  const result = await runner({ cwd: root, file, authorize: allow, protectedPaths: [] });
  assert.equal(result.passed, true);
  assert.match(result.output, /permission scope/);
  assert.deepEqual(readdirSync(root), ['thing.test.mjs']);
});

test('the project launcher waits for startup, rechecks authorization, and releases before a long test finishes', {
  skip: process.platform !== 'win32', timeout: 12_000,
}, async t => {
  const home = workspace(t);
  const project = workspace(t);
  const file = join(project, 'held.test.mjs');
  const done = join(project, 'finish.txt');
  writeFileSync(file, `import {test} from 'node:test';
import {existsSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
test('wait for peer', async () => {
  const limit = Date.now() + 5_000;
  while (!existsSync('finish.txt') && Date.now() < limit) await delay(25);
  if (!existsSync('finish.txt')) throw Error('peer never started');
});`);
  let launches = 0;
  const admitted = Promise.withResolvers();
  const execute = promisify(execFile);
  const runner = createWindowsProjectTestLauncher(join(home, 'codex.exe'), {
    codexHome: home, execute: (_file, args, options) => {
      ++launches;
      admitted.resolve();
      const index = args.indexOf('--');
      return execute(args[index + 1], args.slice(index + 2), options);
    },
  });
  const release = await acquireSandboxStart(home);
  let authorized = true;
  const options = { cwd: project, file, authorize: () => authorized, protectedPaths: [] };
  const revoked = assert.rejects(runner(options), {code:'PROJECT_OPERATION_NOT_AUTHORIZED'});
  await delay(100);
  assert.equal(launches, 0);
  authorized = false;
  release();
  await revoked;
  authorized = true;
  const running = runner(options);
  try {
    await Promise.race([admitted.promise, running]);
    const peer = await acquireSandboxStart(home);
    peer();
  } finally {
    writeFileSync(done, 'ok');
    const result = await running;
    assert.equal(result.passed, true, result.output);
  }
  assert.equal(launches, 1);
});

test('a terminal can write its own project while a read-only project test is running on the same broker', {
  skip: process.platform !== 'win32' || !process.env.OUR_FUTURE_TEST_SANDBOX_EXE,
  timeout: 120_000,
}, async t => {
  const project = workspace(t);
  const terminalProject = workspace(t);
  const file = join(project, 'waiting.test.mjs');
  const done = join(project, 'finish.txt');
  writeFileSync(file, `import { test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
test('read-only test completes after the terminal', async () => {
  assert.throws(() => writeFileSync('out.txt', ''), {code:'ERR_ACCESS_DENIED'});
  const deadline = Date.now() + 35_000;
  while (!existsSync('finish.txt') && Date.now() < deadline) await delay(50);
  assert.ok(existsSync('finish.txt'));
});`);
  const sandboxExecutable = process.env.OUR_FUTURE_TEST_SANDBOX_EXE;
  const sandboxHome = process.env.OUR_FUTURE_TEST_SANDBOX_HOME;
  const launched = Promise.withResolvers();
  const execute = promisify(execFile);
  const run = createWindowsProjectTestLauncher(sandboxExecutable, { codexHome: sandboxHome,
    execute: (...args) => { const result = execute(...args); launched.resolve(); return result; } });
  const waiting = run({ cwd: project, file, authorize: allow, protectedPaths: [] });
  try {
    await Promise.race([launched.promise, waiting.then(() => { throw new Error('test launcher exited early'); })]);
    const result = await runTerminalCommand({ sandboxExecutable, sandboxHome, directory: terminalProject,
      command: "Set-Content -ErrorAction Stop work.txt 'mixed'" });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(readFileSync(join(terminalProject, 'work.txt'), 'utf8').trim(), 'mixed');
  } finally {
    writeFileSync(done, 'ok');
    const result = await waiting;
    assert.equal(result.passed, true, result.output);
  }
  assert.deepEqual(readdirSync(project).sort(), ['finish.txt', 'waiting.test.mjs']);
});
