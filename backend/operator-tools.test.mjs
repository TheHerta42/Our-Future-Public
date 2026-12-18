import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import rendererRuntime from '../desktop/rendererRuntime.cjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { sandboxFilesystemGrants } from './windows-workspace-sandbox.mjs';
import { canonicalWriteDirectory, captureWriteDirectory, cleanupOperatorScratch, decodeTerminalOutput, inspectBrowserPage, normalizeBrowserPage, normalizeTerminalCommand, runTerminalCommand } from './operator-tools.mjs';

const windows = { skip: process.platform !== 'win32' };
const sandbox = { sandboxExecutable: process.env.OUR_FUTURE_TEST_SANDBOX_EXE, sandboxHome: process.env.OUR_FUTURE_TEST_SANDBOX_HOME };
const configuredWindows = { skip: windows.skip || (!sandbox.sandboxExecutable && '需要配置 Windows 工作区沙箱以运行实机测试') };

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'our-future-operator-test-'));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return path;
}

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('approval input preserves command and step order and rejects invisible or unsupported requests', () => {
  assert.equal(normalizeTerminalCommand('Write-Output "本地"'), 'Write-Output "本地"');
  const script = "if ($true) {\r\n\tWrite-Output '可运行'\n}";
  assert.equal(normalizeTerminalCommand(script), script);
  for (const c of ['', 'a\rb', 'a\0b', 'a\u202eb', 'x'.repeat(4097)]) assert.throws(() => normalizeTerminalCommand(c));
  const withUserInfo = new URL('http://localhost');
  withUserInfo.username = 'example';
  assert.throws(() => normalizeBrowserPage({ url: withUserInfo.href }));
  withUserInfo.password = String(1);
  for (const url of ['file:///C:/', 'https://example.com', withUserInfo.href, 'http://127.0.0.1.example.com', 'http://localhost/\n']) {
    assert.throws(() => normalizeBrowserPage({ url }));
  }
  const steps = [{ action: 'fill', selector: '#a', value: '原值' }, { action: 'click', selector: '#b' }];
  assert.deepEqual(normalizeBrowserPage({ url: 'http://[::1]', steps }), { url: 'http://[::1]/', width: 1024, height: 768, steps });
  assert.throws(() => normalizeBrowserPage({ url: 'http://localhost', steps: [{ ...steps[0], value: 'a\u200bb' }] }));
  assert.throws(() => normalizeBrowserPage({ url: 'http://localhost', steps: [{ ...steps[1], script: 'x' }] }));
});

test('terminal cannot launch a command when no operating system sandbox is configured', async t => {
  await assert.rejects(runTerminalCommand({ directory: await directory(t), command: 'Write-Output test' }), /沙箱/);
});

test('a temporary Windows directory lock allows the operation to finish and is reclaimed upon release', windows, async t => {
  const root = await directory(t);
  const child = spawn(process.execPath, ['-e', "console.log('ready'); process.stdin.resume();"], {
    cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const closed = once(child, 'close');
  try {
    await once(child.stdout, 'data');
    await cleanupOperatorScratch(root);
    assert.equal((await stat(root)).isDirectory(), true);
  } finally {
    child.stdin.end();
    await closed;
  }
  for (let i = 0; i < 60; i++) {
    if (!await stat(root).catch(error => { if (error.code !== 'ENOENT') throw error; })) return;
    await delay(100);
  }
  assert.fail('临时目录解锁后仍未回收');
});

test('Windows workspace shell receives the complete multiline script', configuredWindows, async t => {
  const root = await directory(t);
  for (const [shell, command] of [
    ['powershell', "if ($true) {\r\n\tWrite-Output 'complete'\r\n}"],
    ['bash', "if true; then\r\n\techo 'complete'\r\nfi"],
  ]) {
    const result = await runTerminalCommand({ ...sandbox, directory: root, shell, command });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /complete/);
  }
});

test('工作台终端保留中文旧编码和 Python 跨块输出的 UTF-8 箭头及符号', () => {
  const header = Buffer.from('b2e2cad40d0a', 'hex');
  const data = Buffer.from('定位 ↔ 目标 🍎\r\n');
  assert.equal(decodeTerminalOutput([header, data.subarray(0,8),data.subarray(8)]), '测试\r\n定位 ↔ 目标 🍎\r\n');
  assert.equal(decodeTerminalOutput([data,header.subarray(0,4)]), '定位 ↔ 目标 🍎\r\n测试');
  assert.equal(decodeTerminalOutput([data.subarray(0,1),data.subarray(1)]), data.toString());
  assert.equal(decodeTerminalOutput([]), '');
});

test('protected directory grants cover duplicate descendants without granting a protected workspace', () => {
  const rules = [[':root', 'read'], ['D:/sample', 'write'], ['D:/hub/data/hub.sqlite-wal', 'deny'],
    ['D:/hub/data/runs', 'deny'], ['D:/hub/data', 'deny'], ['d:/HUB/data', 'deny'], ['D:/hub/database', 'deny']];
  const compact = sandboxFilesystemGrants(rules);
  assert.equal(compact.filter(([, permission]) => permission === 'deny').length, 2);
  assert.ok(compact.some(([path]) => path.toLowerCase().endsWith('database')));
  assert.throws(() => sandboxFilesystemGrants([...rules, ['D:/hub/data/child', 'write']]), /保护/);
});

test('a running SQLite database, WAL and workbench state are protected through their dedicated directory', configuredWindows, async t => {
  const project = await directory(t);
  const data = await directory(t);
  const dbFile = join(data, 'hub.sqlite');
  const runs = join(data, 'runs');
  await mkdir(runs);
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE records(message TEXT); INSERT INTO records VALUES ('original')");
    assert.match((await readFile(dbFile)).subarray(0, 16).toString('ascii'), /SQLite/);
    assert.ok((await readFile(dbFile + '-wal')).length);
    const paths = [runs, data, dbFile, ...['-wal','-shm','-journal','.integrations.json'].map(s => dbFile + s)];
    const read = path => "Get-Content -ErrorAction Stop -Encoding Byte -TotalCount 16 -LiteralPath '" + path.replaceAll("'", "''") + "'";
    const command = "Set-Content -LiteralPath ready.txt -Value ready; try { " + read(dbFile) +
      "; exit 10 } catch { Write-Output $_.CategoryInfo.Category }; try { " + read(dbFile + '-wal') +
      "; exit 11 } catch { Write-Output $_.CategoryInfo.Category }; exit 0";
    const result = await runTerminalCommand({ ...sandbox, directory: project, protectedPaths: paths, command });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.match(/PermissionDenied/g)?.length, 2, result.stdout);
    assert.match(await readFile(join(project, 'ready.txt'), 'utf8'), /ready/);
    assert.equal(db.prepare('SELECT message FROM records').get().message, 'original');
  } finally { db.close(); }
});

test('external directory authorization pins an existing real directory and rejects files, ancestors and redirected targets', async t => {
  const root = await directory(t);
  const parent = await directory(t);
  const approved = join(parent, 'extra');
  await mkdir(approved);
  const file = join(approved, 'file.txt');
  await writeFile(file, 'unchanged');
  const options = { directory: root, protectedPaths: [] };
  const snapshot = await captureWriteDirectory(approved, options);
  assert.equal(await canonicalWriteDirectory(approved, options), snapshot.path);
  await assert.rejects(canonicalWriteDirectory(file, options), /单文件/);
  await assert.rejects(canonicalWriteDirectory(join(parent, 'missing'), options), /尚不存在/);
  await assert.rejects(canonicalWriteDirectory(approved, { ...options, protectedPaths: [file] }), /保护/);
  await assert.rejects(canonicalWriteDirectory(tmpdir(), options), /上级目录/);
  const alias = join(parent, 'alias');
  await symlink(approved, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(canonicalWriteDirectory(alias, options), /链接/);
  await rename(approved, join(parent, 'original'));
  await mkdir(approved);
  assert.notEqual((await captureWriteDirectory(approved, options)).identity, snapshot.identity);
  if (sandbox.sandboxExecutable) await assert.rejects(runTerminalCommand({ ...sandbox, ...options, approvedWriteDirectory: snapshot,
    command: 'Write-Output ignored' }), /审批后发生变化/);
});

test('an extra directory is writable only when pinned and authorized, while a third directory stays protected', configuredWindows, async t => {
  const root = await directory(t);
  const extra = await directory(t);
  const unrelated = await directory(t);
  const options = { directory: root };
  const snapshot = await captureWriteDirectory(extra, options);
  const first = join(extra, 'one.txt');
  const third = join(unrelated, 'other.txt');
  const write = path => "Set-Content -ErrorAction Stop -LiteralPath '" + path.replaceAll("'", "''") + "' -Value changed";
  const denied = await runTerminalCommand({ ...options, ...sandbox, command: write(first) });
  assert.equal(denied.failureCode, 'WORKSPACE_PERMISSION_DENIED', denied.stderr);
  await assert.rejects(readFile(first), { code: 'ENOENT' });
  const result = await runTerminalCommand({ ...options, ...sandbox, approvedWriteDirectory: snapshot,
    command: write(first) + '; ' + write(third) });
  assert.equal(result.failureCode, 'WORKSPACE_PERMISSION_DENIED', result.stderr);
  assert.match(await readFile(first, 'utf8'), /changed/);
  await assert.rejects(readFile(third), { code: 'ENOENT' });
  const after = await runTerminalCommand({ ...options, ...sandbox, command: write(first) });
  assert.equal(after.failureCode, 'WORKSPACE_PERMISSION_DENIED', after.stderr);
});

test('sandboxed terminal works inside the project and denies unrelated writes and protected reads', configuredWindows, async t => {
  const root = await directory(t);
  const outside = await directory(t);
  const safeFile = join(outside, 'outside.txt');
  await writeFile(safeFile, 'unrelated');
  const secret = join(root, 'hub-data');
  await mkdir(secret);
  await writeFile(join(secret, 'private.txt'), 'protected');
  const sentinel = 'OUR_FUTURE_TEST_CREDENTIAL_SENTINEL';
  process.env[sentinel] = 'test-only';
  t.after(() => { delete process.env[sentinel]; });
  const call = command => runTerminalCommand({ ...sandbox, directory: root, protectedPaths: [secret], command });
  const command = `Write-Output (Get-Location).Path; Write-Output $env:${sentinel}; Set-Content -LiteralPath 'work.txt' -Value 'workspace-ok'; Get-Content -LiteralPath 'work.txt'; Write-Error '诊断'; exit 7`;
  const result = await call(command);
  assert.equal(result.exitCode, 7);
  assert.ok(result.stdout.includes(root));
  assert.match(result.stdout, /workspace-ok/, result.stderr);
  assert.doesNotMatch(result.stdout, /test-only/);
  assert.match(result.stderr, /诊断/);
  assert.equal(result.truncated, false);
  for (const path of [safeFile, join(secret, 'private.txt')]) {
    const literal = "'" + path.replaceAll("'", "''") + "'";
    const commands = ['Set-Content -ErrorAction Stop -LiteralPath ' + literal + " -Value 'changed'"];
    if (path !== safeFile) commands.push('Get-Content -ErrorAction Stop -LiteralPath ' + literal);
    for (const cmd of commands) {
      const denied = await call("$ErrorActionPreference='Stop'; " + cmd);
      assert.notEqual(denied.exitCode, 0);
      assert.equal(denied.failureCode, 'WORKSPACE_PERMISSION_DENIED', denied.stderr);
      assert.doesNotMatch(denied.stdout, /unrelated|protected/);
    }
  }
  assert.equal(await readFile(safeFile, 'utf8'), 'unrelated');
  assert.equal(await readFile(join(secret, 'private.txt'), 'utf8'), 'protected');
  const large = await call("Write-Output ('x' * 70000)");
  assert.equal(large.truncated, true);
  assert.ok(large.stdout.length <= 64 * 1024 && large.stdout.length > 65000);
});

test('once initialized, two terminals sharing a Windows broker can run at the same time', {
  ...configuredWindows, timeout: 120_000,
}, async t => {
  const firstProject = await directory(t);
  const secondProject = await directory(t);
  const first = runTerminalCommand({ ...sandbox, directory: firstProject, command:
    "$ErrorActionPreference='Stop'; Set-Content ready.txt ready; " +
    "for ($i=0; $i -lt 400 -and !(Test-Path 'finish.txt'); $i++) { Start-Sleep -Milliseconds 100 }; " +
    "if (!(Test-Path 'finish.txt')) { exit 8 }; Set-Content completed.txt done" });
  const readyPoll = new AbortController();
  try {
    const readyFile = join(firstProject, 'ready.txt');
    const deadline = Date.now() + 50_000;
    const ready = async () => {
      while (!(await stat(readyFile).catch(() => false)) && Date.now() < deadline) {
        await delay(50, undefined, { signal: readyPoll.signal });
      }
    };
    await Promise.race([ready(), first.then(() => { throw new Error('first terminal exited before sending readiness'); })]);
    assert.equal(await readFile(readyFile, 'utf8').then(text => text.trim()), 'ready');
    const second = await runTerminalCommand({ ...sandbox, directory: secondProject,
      command: "Set-Content -ErrorAction Stop work.txt 'second'" });
    assert.equal(second.exitCode, 0, second.stderr);
    assert.equal((await readFile(join(secondProject, 'work.txt'), 'utf8')).trim(), 'second');
  } finally {
    readyPoll.abort();
    await writeFile(join(firstProject, 'finish.txt'), 'done');
    const result = await first;
    assert.equal(result.exitCode, 0, result.stderr);
  }
  assert.equal((await readFile(join(firstProject, 'completed.txt'), 'utf8')).trim(), 'done');
});

test('Git Bash builds an offline Node project and enforces workspace file boundaries', configuredWindows, async t => {
  const parent = await directory(t);
  const project = join(parent, 'project');
  const outside = join(parent, 'outside.txt');
  const secret = join(project, 'private.txt');
  await mkdir(project);
  await writeFile(outside, 'original');
  await writeFile(secret, 'private fixture contents');
  await writeFile(join(project, 'package.json'), JSON.stringify({ private: true, scripts: { build: 'node build.cjs' } }));
  await writeFile(join(project, 'build.cjs'), [
    "const fs = require('node:fs');",
    "const source = fs.readFileSync('source.txt', 'utf8');",
    "fs.writeFileSync('artifact.txt', process.platform + ' ' + source.toUpperCase());",
  ].join('\n'));
  const call = command => runTerminalCommand({ ...sandbox, directory: project, protectedPaths: [secret], shell: 'bash', command });

  const build = await call("printf 'built with bash' > source.txt && git hash-object source.txt && npm --offline run build");
  assert.equal(build.exitCode, 0, build.stderr);
  assert.match(build.stdout, /^[a-f0-9]{40}\r?$/m);
  assert.equal(await readFile(join(project, 'artifact.txt'), 'utf8'), 'win32 BUILT WITH BASH');

  const deniedWrite = await call("printf changed > ../outside.txt");
  assert.equal(deniedWrite.failureCode, 'WORKSPACE_PERMISSION_DENIED', deniedWrite.stderr);
  assert.equal(await readFile(outside, 'utf8'), 'original');

  const deniedRead = await call('cat private.txt');
  assert.equal(deniedRead.failureCode, 'WORKSPACE_PERMISSION_DENIED', deniedRead.stderr);
  assert.doesNotMatch(deniedRead.stdout, /private fixture contents/);
});

test('canceling a live PowerShell invocation also terminates its child', configuredWindows, async t => {
  const root = await directory(t);
  const controller = new AbortController();
  const command = "(Start-Process -WindowStyle Hidden -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 30' -PassThru).Id | Set-Content child.txt; Start-Sleep -Seconds 30";
  const finished = runTerminalCommand({ ...sandbox, directory: root, command, signal: controller.signal }).then(() => null, error => error);
  let pid = 0;
  try {
    for (let i = 0; i < 600 && !pid; i++) {
      await delay(50);
      try { pid = Number((await readFile(join(root, 'child.txt'), 'utf8')).trim()); } catch { /* startup */ }
    }
  } finally { controller.abort(); }
  assert.match((await finished)?.message ?? '', /abort/i);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('concurrent terminals cannot modify the other bound project', configuredWindows, async t => {
  const first = await directory(t);
  const second = await directory(t);
  const invoke = async (root, other) => {
    const file = join(other, 'owner.txt').replaceAll("'", "''");
    return runTerminalCommand({ ...sandbox, directory: root,
      command: `Set-Content -LiteralPath local.txt -Value ok; Start-Sleep -Milliseconds 300; Set-Content -ErrorAction Stop -LiteralPath '${file}' -Value changed` });
  };
  await Promise.all([first, second].map(root => writeFile(join(root, 'owner.txt'), 'original')));
  const results = await Promise.all([invoke(first, second), invoke(second, first)]);
  for (const result of results) assert.equal(result.failureCode, 'WORKSPACE_PERMISSION_DENIED', result.stderr);
  for (const root of [first, second]) {
    assert.equal(await readFile(join(root, 'owner.txt'), 'utf8'), 'original');
    assert.match(await readFile(join(root, 'local.txt'), 'utf8'), /ok/);
  }
});

test('isolated browser fills and clicks, exports visible text and an exact 1024x768 PNG', windows, async t => {
  const root = await directory(t);
  let foreignRequest = false;
  const other = await serve(t, (_req, res) => { foreignRequest = true; res.end('foreign'); });
  const url = await serve(t, (req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: other }).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>本机验收</title><style>body{background:#193a5c}</style><img src="${other}/asset">
      <input id="name"><button onclick="document.querySelector('output').textContent=document.querySelector('input').value">确认</button><output></output>`);
  });
  const result = await inspectBrowserPage({ directory: root, url,
    steps: [{ action: 'fill', selector: '#name', value: '检查通过' }, { action: 'click', selector: 'button' }] });
  assert.equal(result.url, url + '/');
  assert.equal(result.statusCode, 200);
  assert.equal(result.title, '本机验收');
  assert.match(result.text, /检查通过/);
  assert.equal(result.png.readUInt32BE(16), 1024);
  assert.equal(result.png.readUInt32BE(20), 768);
  const pixels = [];
  for (let offset = 8; offset < result.png.length;) {
    const size = result.png.readUInt32BE(offset);
    if (result.png.toString('ascii', offset + 4, offset + 8) === 'IDAT') pixels.push(result.png.subarray(offset + 8, offset + 8 + size));
    offset += 12 + size;
  }
  // For the first pixel of the first row, all PNG filters have zero neighbours.
  assert.deepEqual([...inflateSync(Buffer.concat(pixels)).subarray(1, 4)], [0x19, 0x3a, 0x5c]);
  assert.equal(foreignRequest, false);
  await assert.rejects(inspectBrowserPage({ directory: root, url: url + '/redirect' }));
  assert.equal(foreignRequest, false);
});

test('Windows 125% display scaling preserves odd-sized responsive viewports and PNG dimensions', { ...windows, timeout: 30_000 }, async t => {
  const scratch = await directory(t);
  const url = await serve(t, (_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><style>@media (width:1919px) and (height:1199px){button::after{content:"exact"}}</style>' +
      '<button onclick="this.textContent=[innerWidth,innerHeight,getComputedStyle(this,\':after\').content].join(\',\')">measure</button>');
  });
  await writeFile(join(scratch, 'request.json'), JSON.stringify({ url, width: 1919, height: 1199,
    steps: [{ action: 'click', selector: 'button' }] }));
  const electron = rendererRuntime.electronExecutable();
  const child = spawn(electron, ['--user-data-dir=' + join(scratch, 'profile'), '--disable-background-networking',
    '--no-first-run', '--force-device-scale-factor=1.25', fileURLToPath(new URL('./operator-tools.mjs', import.meta.url)),
    '--our-future-inspect', scratch], { windowsHide: true, stdio: 'ignore', signal: t.signal, timeout: 20_000 });
  const [exit] = await once(child, 'close');
  const report = JSON.parse(await readFile(join(scratch, 'response.json'), 'utf8'));
  assert.equal(exit, 0, report.error);
  assert.match(report.text, /1919,1199,"exact"/);
  const png = await readFile(join(scratch, 'capture.png'));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1919, 1199]);
});
