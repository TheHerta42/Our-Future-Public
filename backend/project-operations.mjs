import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { mkdtemp, opendir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { HubError } from './store.mjs';
import { directoryKey } from './runtime/deepseek-native-plugin/directory-grants.js';
import { codexClientEnvironment, codexHomeEnvironment } from './runtime/codex-project.mjs';
import { windowsSandboxArgs } from './windows-workspace-sandbox.mjs';
import { withSandboxStart } from './windows-sandbox-start.mjs';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const MAX_PATCH_FILES = 24;
const MAX_TESTS = 100;
const MAX_SCAN_ENTRIES = 3000;
const TEST_TIMEOUT_MS = 45_000;
const TEST_MAX_OUTPUT_BYTES = 64 * 1024;
const runExecutable = promisify(execFile);
// Only this fixed native bootstrap can write the isolated scratch signal.
// The test subprocess keeps its original read-only Node permission set.
const TEST_SANDBOX_BOOTSTRAP = `
const [signalFile, ...testArgs] = process.argv.slice(1);
require('node:fs').writeFileSync(signalFile, '', {flag:'wx'});
const child = require('node:child_process').spawnSync(process.execPath, testArgs, {stdio:'inherit', windowsHide:true});
process.exit(child.status ?? 1);
`;
const NODE_TEST_ENTRYPOINT = `
const { run } = require('node:test');
const { spec } = require('node:test/reporters');
const [cwd, file, marker] = process.argv.slice(1);
process.chdir(cwd);
console.log(marker);
const stream = run({ files: [file], isolation: 'none' });
stream.on('test:fail', () => { process.exitCode = 1; });
const report = stream.compose(spec);
report.on('end', () => console.log(marker + ':done'));
report.pipe(process.stdout);
`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TEST_DIRECTORIES = ['backend', 'frontend', 'src', 'test', 'tests'];
const SKIP_TEST_DIRECTORIES = new Set(['dist', 'build', 'coverage', 'releases']);
const FILE_DENIED = /^\.|[\u0000-\u001f<>:"|?*]|[. ]$|^(?:CON(?:IN\$|OUT\$)?|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
const SENSITIVE_FILE = /(?:^|\.)(?:sqlite(?:3)?|db)(?:$|[.-])|\.(?:pfx|p12|pem|key|kdbx)$|^(?:id_ed25519|id_rsa|credentials\.json)$/i;
const TEST_FILE = /(?:^test\.(?:mjs|cjs|js)$|\.test\.(?:mjs|cjs|js)$|^test-[^.]+\.mjs$)/i;

const fail = (status, code, message, details) => { throw new HubError(status, code, message, details); };

function checkedRoot(directory) {
  if (typeof directory === 'string' && isAbsolute(directory) && !/[\u0000-\u001f*]/.test(directory) &&
    !(process.platform === 'win32' && directory.startsWith('\\\\'))) {
    try {
      const actual = realpathSync.native(directory);
      if (directoryKey(actual) === directoryKey(directory) && statSync(actual).isDirectory()) return actual;
    } catch { /* A previously registered directory can become unavailable. */ }
  }
  fail(409, 'PROJECT_DIRECTORY_UNAVAILABLE', '项目目录不可用，请重新选择项目目录。');
}

function safePart(part) {
  return part.length > 0 && !FILE_DENIED.test(part) && !SENSITIVE_FILE.test(part) && part.toLowerCase() !== 'node_modules';
}

function partsFor(path) {
  if (typeof path !== 'string' || !path.length || path.length > 512) {
    fail(400, 'INVALID_PROJECT_PATH', '请提供项目内的相对文件路径。');
  }
  const parts = path.split(/[\\/]/);
  if (!parts.every(safePart)) fail(403, 'PROJECT_PATH_DENIED', '该路径不在可操作的项目文件范围内。');
  return parts;
}

function within(directory, path) {
  const rel = relative(directory, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function checkAuthorization(authorize) {
  const result = typeof authorize === 'function' && authorize();
  if (result === false || typeof result?.then === 'function') {
    fail(403, 'PROJECT_OPERATION_NOT_AUTHORIZED', '该事项当前未授权此操作。');
  }
}

function sourceText(bytes) {
  try {
    const text = utf8.decode(bytes);
    if (!text.includes('\0')) return text;
  } catch { /* The source must be representable in the patch format. */ }
  fail(415, 'PROJECT_FILE_NOT_TEXT', '此操作只支持 UTF-8 文本文件。');
}

function fileNotFound(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function fileStatus(path) {
  try { return lstatSync(path); }
  catch (error) { if (fileNotFound(error)) return null; throw error; }
}

function sameFile(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino;
}

function verifyParent(file) {
  const path = dirname(file.path);
  const current = fileStatus(path);
  if (!current?.isDirectory() || !sameFile(current, file.parent) ||
    directoryKey(realpathSync.native(path)) !== directoryKey(path)) {
    fail(409, 'PROJECT_FILE_CHANGED', '项目文件目录已发生变化，请重新读取后再试。', { path: file.displayPath });
  }
}

function stageFile(file, property, path, bytes) {
  verifyParent(file);
  const fd = openSync(path, 'wx', file.mode);
  file[property] = path;
  try {
    file[`${property}Info`] = fstatSync(fd);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function safeRead(path, info, allowedLinks = 1) {
  let file;
  try {
    file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(file);
    if (!opened.isFile() || opened.nlink !== allowedLinks || !sameFile(opened, info)) {
      fail(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。');
    }
    if (opened.size > MAX_FILE_BYTES) fail(413, 'PROJECT_FILE_TOO_LARGE', '该文件超过单次项目操作的大小上限。');
    const buffer = Buffer.alloc(opened.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(file, buffer, total, buffer.length - total, total);
      if (!count) break;
      total += count;
    }
    const current = fstatSync(file);
    if (total !== opened.size || current.mtimeMs !== opened.mtimeMs || current.ctimeMs !== opened.ctimeMs) {
      fail(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。');
    }
    return buffer.subarray(0, total);
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

export class ProjectOperations {
  constructor({ protectedPaths = [], launchTest = null } = {}) {
    this.protectedPaths = protectedPaths.filter(path => typeof path === 'string' && isAbsolute(path)).map(path => resolve(path));
    this.launchTest = launchTest;
    this.runningTests = new Set();
  }

  isProtected(path) {
    return this.protectedPaths.some(protectedPath => within(protectedPath, path));
  }

  fileAt(root, parts, { allowMissing = false } = {}) {
    const path = join(root, ...parts);
    if (this.isProtected(path)) fail(403, 'PROJECT_PATH_DENIED', '该路径不在可操作的项目文件范围内。');
    let existing = root;
    for (const [index, part] of parts.entries()) {
      existing = join(existing, part);
      const final = index === parts.length - 1;
      const info = fileStatus(existing);
      if (!info) {
        if (allowMissing && final) return { path, info: null };
        fail(404, 'PROJECT_FILE_NOT_FOUND', '找不到该项目文件或其父目录。');
      }
      if ((final ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) ||
        directoryKey(realpathSync.native(existing)) !== directoryKey(existing)) {
        fail(403, 'PROJECT_PATH_DENIED', '该路径必须指向项目内的普通文件，不得使用链接。');
      }
      if (final) return { path, info };
    }
  }

  readProjectFile(workspaceDir, { path }) {
    const root = checkedRoot(workspaceDir);
    const parts = partsFor(path);
    const current = this.fileAt(root, parts);
    const bytes = safeRead(current.path, current.info);
    return { path: parts.join('/'), text: sourceText(bytes), sha256: digest(bytes) };
  }

  applyPatch(workspaceDir, { changes, authorize }) {
    const root = checkedRoot(workspaceDir);
    if (!Array.isArray(changes) || !changes.length || changes.length > MAX_PATCH_FILES) {
      fail(400, 'INVALID_PROJECT_PATCH', `一次补丁应包含 1 至 ${MAX_PATCH_FILES} 个文件。`);
    }
    checkAuthorization(authorize);
    if (this.runningTests.has(directoryKey(root))) fail(409, 'PROJECT_TEST_RUNNING', '项目测试正在运行，结束后可继续修改。');
    const paths = new Set();
    let total = 0;
    const files = changes.map(change => {
      const parts = partsFor(change?.path);
      if (typeof change.content !== 'string' || !change.content.isWellFormed() || change.content.includes('\0') ||
        (change.baseSha256 !== null && (typeof change.baseSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(change.baseSha256)))) {
        fail(400, 'INVALID_PROJECT_PATCH', '每项改动需要 UTF-8 文本和原文件的 SHA-256。新文件将原 SHA-256 设为 null。');
      }
      const { path, info } = this.fileAt(root, parts, { allowMissing: true });
      const displayPath = parts.join('/');
      const key = directoryKey(path);
      if (paths.has(key)) fail(400, 'INVALID_PROJECT_PATCH', '同一补丁不能多次修改同一个文件。');
      paths.add(key);
      const content = Buffer.from(change.content);
      if (content.length > MAX_FILE_BYTES || (total += content.length) > MAX_PATCH_BYTES) {
        fail(413, 'PROJECT_FILE_TOO_LARGE', '补丁超过单次项目操作的大小上限。');
      }
      const original = info && safeRead(path, info);
      if (original) sourceText(original);
      if ((original ? digest(original) : null) !== change.baseSha256) {
        fail(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。', { path: displayPath });
      }
      return { parts, path, displayPath, content, original, parent: lstatSync(dirname(path)), baseSha256: change.baseSha256,
        sha256: digest(content), mode: info ? info.mode & 0o777 : 0o644 };
    });

    const changedFiles = files.filter(file => file.baseSha256 !== file.sha256);
    const committed = [];
    try {
      checkAuthorization(authorize);
      for (const file of changedFiles) {
        const prefix = join(dirname(file.path), `.our-future-patch-${randomUUID()}`);
        stageFile(file, 'staged', `${prefix}.tmp`, file.content);
        if (file.original) stageFile(file, 'backup', `${prefix}.bak`, file.original);
      }
      checkAuthorization(authorize);
      for (const file of changedFiles) {
        verifyParent(file);
        const { path, info } = this.fileAt(root, file.parts, { allowMissing: true });
        if ((info ? digest(safeRead(path, info)) : null) !== file.baseSha256) {
          fail(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。', { path: file.displayPath });
        }
        if (digest(safeRead(file.staged, file.stagedInfo)) !== file.sha256) {
          fail(409, 'PROJECT_FILE_CHANGED', '待写入的补丁发生变化，请重新提交。', { path: file.displayPath });
        }
        if (file.original) renameSync(file.staged, path);
        else linkSync(file.staged, path);
        committed.push(file);
      }
    } catch (error) {
      const unresolved = [];
      for (const file of committed.reverse()) {
        try {
          // Only roll back the version written by this operation.
          verifyParent(file);
          const info = fileStatus(file.path);
          if (!sameFile(info, file.stagedInfo) || digest(safeRead(file.path, info, file.original ? 1 : 2)) !== file.sha256) {
            throw new Error('Patch result was changed during rollback');
          }
          if (file.backup) {
            if (digest(safeRead(file.backup, file.backupInfo)) !== file.baseSha256) throw new Error('Backup was changed');
            renameSync(file.backup, file.path);
          } else unlinkSync(file.path);
        } catch {
          unresolved.push(file.displayPath);
          file.keepBackup = true;
        }
      }
      if (unresolved.length) fail(409, 'PROJECT_PATCH_PARTIAL', '补丁未能完整回滚，请核对列出的文件。', { files: unresolved });
      if (error instanceof HubError) throw error;
      fail(409, 'PROJECT_PATCH_FAILED', '无法写入项目文件，已撤销本次补丁。');
    } finally {
      for (const file of changedFiles) {
        for (const kind of file.keepBackup ? ['staged'] : ['staged', 'backup']) {
          const temporary = file[kind];
          if (!temporary) continue;
          try {
            verifyParent(file);
            if (sameFile(fileStatus(temporary), file[`${kind}Info`])) unlinkSync(temporary);
          } catch { /* The temporary file is unavailable or no longer belongs to this operation. */ }
        }
      }
    }
    return { files: changedFiles.map(file => ({ path: file.displayPath, sha256: file.sha256 })) };
  }

  testDescriptor(root, parts) {
    const current = this.fileAt(root, parts);
    const id = parts.join('/');
    const entrySha256 = digest(safeRead(current.path, current.info));
    return { id, label: `node --test ${id.includes(' ') ? JSON.stringify(id) : id}`,
      fingerprint: digest(JSON.stringify(['node-test-v1', directoryKey(root), id, entrySha256])) };
  }

  async catalog(workspaceDir) {
    const root = checkedRoot(workspaceDir);
    const candidates = [];
    let entries = 0;
    const scan = async (parts, depth) => {
      const directory = join(root, ...parts);
      if (this.isProtected(directory)) return;
      try {
        if (directoryKey(realpathSync.native(directory)) !== directoryKey(directory)) return;
        for await (const entry of await opendir(directory)) {
          if (++entries > MAX_SCAN_ENTRIES || candidates.length >= MAX_TESTS) break;
          if (!safePart(entry.name) || (entry.isDirectory() && SKIP_TEST_DIRECTORIES.has(entry.name.toLowerCase()))) continue;
          const pathParts = [...parts, entry.name];
          if (entry.isDirectory() && (parts.length ? depth > 0 : TEST_DIRECTORIES.includes(entry.name.toLowerCase()))) {
            await scan(pathParts, depth - 1);
          } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
            try { candidates.push(this.testDescriptor(root, pathParts)); }
            catch (error) { if (!(error instanceof HubError) && !fileNotFound(error)) throw error; }
          }
        }
      } catch (error) {
        if (!fileNotFound(error)) throw error;
      }
    };
    await scan([], 4);
    return candidates.sort((left, right) => left.id.localeCompare(right.id));
  }

  async runTest(workspaceDir, { testId, fingerprint, authorize, signal, timeoutMs = TEST_TIMEOUT_MS }) {
    const root = checkedRoot(workspaceDir);
    const parts = partsFor(testId);
    if (!TEST_FILE.test(parts.at(-1))) fail(400, 'INVALID_PROJECT_TEST', '请选择项目测试列表中的测试。');
    const verify = () => {
      signal?.throwIfAborted();
      checkAuthorization(authorize);
      if (this.testDescriptor(root, parts).fingerprint !== fingerprint) {
        fail(409, 'PROJECT_TEST_CHANGED', '该测试入口已经修改，请重新选择并授权。');
      }
    };
    verify();
    if (!this.launchTest) fail(503, 'PROJECT_TEST_RUNNER_UNAVAILABLE', '当前 Hub 未连接隔离测试运行器。');
    const key = directoryKey(root);
    if (this.runningTests.has(key)) fail(409, 'PROJECT_TEST_RUNNING', '该项目正在运行测试。');
    this.runningTests.add(key);
    try {
      const output = await this.launchTest({ cwd: root, file: join(root, ...parts), authorize: verify, signal,
        timeoutMs: Math.min(timeoutMs, TEST_TIMEOUT_MS),
        protectedPaths: this.protectedPaths.filter(path => within(root, path)) });
      return { testId: parts.join('/'), ...output };
    } finally { this.runningTests.delete(key); }
  }
}

/** Use the preconfigured native sandbox to run a single Node test, without invoking a model. */
export function createWindowsProjectTestLauncher(executable, { execute = runExecutable, platform = process.platform, codexHome } = {}) {
  if (platform !== 'win32' || typeof executable !== 'string' || !isAbsolute(executable) || extname(executable).toLowerCase() !== '.exe') {
    return null;
  }
  const env = codexHomeEnvironment(Object.fromEntries(Object.entries(codexClientEnvironment()).filter(([name]) =>
    !name.toUpperCase().endsWith('_PROXY'))), codexHome);
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return async ({ cwd, file, authorize, protectedPaths, signal, timeoutMs = TEST_TIMEOUT_MS }) => {
    const marker = `our-future-test:${randomUUID()}`;
    const sandboxCwd = dirname(process.execPath);
    const profile = `our-future-test-${randomUUID()}`;
    checkAuthorization(authorize);
    // If the workspace already contains the temp area, keep its native grant read-only.
    const scratch = within(cwd, tmpdir()) ? null : await mkdtemp(join(tmpdir(), 'our-future-test-start-'));
    const startedFile = scratch && join(scratch, 'started');
    let result;
    let exitCode = 0;
    let interrupted = false;
    try {
      const grants = [[':root', 'read'], ...protectedPaths.map(path => [path, 'deny'])];
      const bootstrap = [];
      if (scratch) {
        grants.push([scratch, 'write']);
        bootstrap.push('--eval', TEST_SANDBOX_BOOTSTRAP, '--', startedFile);
      }
      const args = windowsSandboxArgs(profile, grants, [process.execPath, ...bootstrap,
        '--permission', `--allow-fs-read=${cwd}`,
        '--eval', NODE_TEST_ENTRYPOINT, '--', cwd, file, marker,
      ]);
      await withSandboxStart(env.CODEX_HOME, signal, startedFile, async () => {
        checkAuthorization(authorize);
        try {
          result = await execute(executable, args, { cwd: sandboxCwd, env, signal, maxBuffer: TEST_MAX_OUTPUT_BYTES,
            timeout: timeoutMs, windowsHide: true, shell: false });
        } catch (error) {
          signal?.throwIfAborted();
          result = error;
          exitCode = Number.isInteger(error.code) ? error.code : null;
          interrupted = error.killed === true || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        }
      });
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    const lines = String(result.stdout ?? '').split(/\r?\n/);
    const markerIndex = lines.indexOf(marker);
    if (markerIndex < 0) fail(503, 'PROJECT_TEST_RUNNER_UNAVAILABLE', '隔离测试运行器未能启动该测试。');
    const done = `${marker}:done`;
    const output = [...lines.slice(markerIndex + 1).filter(line => line !== done), String(result.stderr ?? '')]
      .join('\n').trim().slice(0, TEST_MAX_OUTPUT_BYTES);
    return { passed: exitCode === 0 && lines.includes(done), exitCode, output, interrupted };
  };
}
