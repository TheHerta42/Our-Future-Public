import { execFile, spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import rendererRuntime from '../desktop/rendererRuntime.cjs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { windowsSandboxArgs } from './windows-workspace-sandbox.mjs';
import { withSandboxStart } from './windows-sandbox-start.mjs';

const timeoutMs = 60_000;
const maxOutputBytes = 64 * 1024;
const executeFile = promisify(execFile);
const moduleFile = fileURLToPath(import.meta.url);
const hiddenCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const envKeys = 'systemroot windir comspec path pathext temp tmp userprofile home homedrive homepath localappdata appdata programdata programfiles programfiles(x86) commonprogramfiles commonprogramfiles(x86) systemdrive lang lc_all'.split(' ');

// This fixed bootstrap runs under the restricted OS token. Check the actual filesystem
// result independently of PowerShell language mode before starting the requested command.
const terminalEntry = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const [root, temp, outside, protectedFile, grantJson, marker, shell, shellType, command] = process.argv.slice(1);
function rejection(operation) {
  try { operation(); return false; }
  catch (error) { return ['EACCES', 'EPERM', 'ENOENT'].includes(error.code); }
}
if (!rejection(() => fs.readFileSync(protectedFile)) ||
    !rejection(() => fs.closeSync(fs.openSync(outside, 'r+')))) process.exit(125);
const grant = JSON.parse(grantJson);
if (grant) {
  const actual = fs.realpathSync.native(grant.path);
  const info = fs.statSync(actual, {bigint:true});
  if (require('node:path').relative(grant.path, actual) !== '' || !info.isDirectory() ||
      info.dev + ':' + info.ino !== grant.identity) process.exit(126);
}
process.chdir(root);
for (const key of Object.keys(process.env)) {
  if (!${JSON.stringify(envKeys)}.includes(key.toLowerCase())) delete process.env[key];
}
process.env.TEMP = process.env.TMP = temp;
// Only the sandboxed child receives this override. Never inherit PYTHONPATH,
// PYTHONSTARTUP, or other user-controllable interpreter settings.
process.env.PYTHONIOENCODING = 'utf-8';
fs.writeFileSync(require('node:path').join(temp, '.our-future-sandbox-started'), '', {flag:'wx'});
console.log(marker);
const shellArgs = shellType === 'bash' ? ['--noprofile','--norc','-c',command.replace(/\\r\\n/g, '\\n')] :
  ['-NoLogo','-NoProfile','-NonInteractive','-Command',command + '\\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }'];
const child = spawnSync(shell, shellArgs, { cwd: root, stdio:'inherit', windowsHide:true });
process.exit(child.status ?? 1);
`;

function childEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => envKeys.includes(key.toLowerCase())));
}

// Browser helpers and the Windows broker can finish before all temporary handles close.
// Preserve the command result and retry removal of only the same scratch directory.
export async function cleanupOperatorScratch(directory) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    if (!['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(error.code)) throw error;
    let original;
    try { original = await lstat(directory, { bigint: true }); }
    catch (statError) { if (statError.code === 'ENOENT') return; throw statError; }
    const retry = async delayMs => {
      try {
        const current = await lstat(directory, { bigint: true });
        if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) return;
        await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch (retryError) {
        if (retryError.code === 'ENOENT') return;
        if (delayMs < 60_000 && ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(retryError.code)) {
          const next = Math.min(delayMs * 2, 60_000);
          setTimeout(retry, next, next).unref();
        } else process.emitWarning(`工作台临时目录清理失败（${retryError.code}）：${directory}`);
      }
    };
    setTimeout(retry, 1000, 1000).unref();
  }
}

function contains(parent, path) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function sensitivePaths(protectedPaths, sandboxHome) {
  const paths = new Set(protectedPaths.map(path => resolve(path)));
  for (const name of ['.codex', '.dsh', '.gemini', '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.git-credentials', '.npmrc', '.netrc', '.pypirc']) {
    paths.add(join(homedir(), name));
  }
  for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA].filter(Boolean)) {
    for (const name of ['Credentials', 'Vault', 'Protect']) paths.add(join(base, 'Microsoft', name));
  }
  if (process.env.LOCALAPPDATA) {
    paths.add(join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data'));
    paths.add(join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data'));
    paths.add(join(process.env.LOCALAPPDATA, 'Our Future', 'Gemini Edge'));
    paths.add(join(process.env.LOCALAPPDATA, 'Our Future', 'Gemini Chrome'));
  }
  if (process.env.APPDATA) paths.add(join(process.env.APPDATA, 'Mozilla', 'Firefox', 'Profiles'));
  if (sandboxHome) paths.add(resolve(sandboxHome));
  return [...paths];
}

export async function captureWriteDirectory(path, { directory, protectedPaths = [], sandboxHome }) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.startsWith('\\\\') ||
      hiddenCharacters.test(path) || /[*?]/.test(path) || path.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || /[:<>|"]/.test(path.slice(2))))) {
    throw new Error('请选择一个明确的本机绝对目录。单个文件请使用文件写入授权。');
  }
  const lexical = resolve(path);
  const root = await boundDirectory(directory);
  if (dirname(lexical) === lexical || contains(lexical, homedir()) || contains(lexical, tmpdir()) ||
      contains(lexical, root) || contains(root, lexical)) {
    throw new Error('请选择工作区以外的具体目录，不能授权磁盘根目录、用户根目录、整个临时区或工作区的上级目录。');
  }
  const privatePaths = sensitivePaths(protectedPaths, sandboxHome);
  for (const name of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']) {
    if (process.env[name]) privatePaths.push(process.env[name]);
  }
  if (privatePaths.some(privatePath => contains(lexical, privatePath) || contains(privatePath, lexical))) {
    throw new Error('该目录包含或属于系统、工作台运行数据或凭据保护范围，请选择其他具体目录。');
  }
  let actual, info;
  try {
    actual = await realpath(lexical);
    info = await stat(lexical, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    throw new Error('此目录尚不存在。单个文件请使用文件写入授权，也可明确选择一个现有的目标父目录。');
  }
  if (!info.isDirectory()) throw new Error('所选路径是文件，请使用单文件写入授权。');
  if (relative(actual, lexical) !== '' || info.ino === 0n) throw new Error('授权目录必须有稳定的本机身份，不能经过目录链接。');
  for (let cursor = lexical; dirname(cursor) !== cursor; cursor = dirname(cursor)) {
    if ((await lstat(cursor)).isSymbolicLink()) throw new Error('授权目录路径不能经过目录链接。');
  }
  return { path: actual, identity: info.dev + ':' + info.ino };
}

export async function canonicalWriteDirectory(path, options) {
  return (await captureWriteDirectory(path, options)).path;
}

async function boundDirectory(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || directory.startsWith('\\\\')) throw new Error('请绑定一个本机项目目录。');
  const resolved = await realpath(directory);
  if (relative(resolved, directory) || !(await stat(resolved)).isDirectory()) throw new Error('已绑定的项目目录发生变化。');
  return resolved;
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
      cwd: process.env.SystemRoot, env: childEnvironment(), windowsHide: true, stdio: 'ignore',
    });
    killer.on('error', () => child.kill());
    killer.on('exit', code => { if (code) child.kill(); });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

// Windows PowerShell 5 can write a local-codepage line, then pass a child
// process's UTF-8 bytes straight through. Decode after joining split chunks.
// A legacy line must not corrupt subsequent UTF-8 diagnostics or the marker.
export function decodeTerminalOutput(chunks) {
  const bytes = Buffer.concat(chunks);
  const utf8 = new TextDecoder('utf-8');
  if (isUtf8(bytes)) return utf8.decode(bytes);
  const legacy = new TextDecoder('gb18030');
  const lines = [];
  for (let offset = 0; offset < bytes.length;) {
    const lf = bytes.indexOf(10, offset);
    const end = lf < 0 ? bytes.length : lf + 1;
    const line = bytes.subarray(offset, end);
    lines.push((isUtf8(line) ? utf8 : legacy).decode(line));
    offset = end;
  }
  return lines.join('');
}

function captureProcess(file, args, directory, signal, env = childEnvironment(), limitMs = timeoutMs) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: directory, env, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const output = { stdout: [], stderr: [] };
    const lengths = { stdout: 0, stderr: 0 };
    let truncated = false;
    let interrupted;
    for (const channel of ['stdout', 'stderr']) {
      child[channel].on('data', chunk => {
        const remaining = maxOutputBytes - lengths[channel];
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) {
          const kept = chunk.subarray(0, remaining);
          output[channel].push(kept);
          lengths[channel] += kept.length;
        }
      });
    }
    const stop = reason => {
      if (interrupted) return;
      interrupted = reason;
      stopTree(child);
    };
    const abort = () => stop(signal.reason ?? new Error('本次操作已取消。'));
    const timer = setTimeout(() => stop(new Error('本次操作超过 ' + limitMs / 1000 + ' 秒，已停止。')), limitMs);
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', reject);
    child.once('close', exitCode => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (interrupted) return reject(interrupted);
      resolve({ exitCode, stdout: decodeTerminalOutput(output.stdout), stderr: decodeTerminalOutput(output.stderr), truncated });
    });
  });
}

export function normalizeTerminalCommand(command) {
  if (typeof command !== 'string' || !command.trim() || !command.isWellFormed() ||
      command.length > 4096 || hiddenCharacters.test(command.replace(/\r\n|[\n\t]/g, ''))) {
    throw new Error('终端脚本须为有效文本，最长 4096 字符，可使用换行和制表符。');
  }
  return command;
}

async function installedBash(signal) {
  const systemDirectory = join(process.env.SystemRoot, 'System32');
  const registry = join(systemDirectory, 'reg.exe');
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const { stdout } = await executeFile(registry, ['query', hive + '\\SOFTWARE\\GitForWindows', '/v', 'InstallPath'],
        { cwd: systemDirectory, env: childEnvironment(), windowsHide: true, timeout: 5000, signal });
      const installPath = stdout.match(/^\s*InstallPath\s+REG_SZ\s+(.+?)\s*$/im)?.[1];
      if (installPath && isAbsolute(installPath)) return await realpath(join(installPath, 'bin', 'bash.exe'));
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code !== 1 && error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('尚未找到已注册的 Git for Windows Bash。请选择 PowerShell 或安装 Git for Windows。');
}

export async function runTerminalCommand({ directory, command, shell = 'powershell', signal, sandboxExecutable, sandboxHome, protectedPaths = [], approvedWriteDirectory = null, longRunning = false }) {
  normalizeTerminalCommand(command);
  if (shell !== 'powershell' && shell !== 'bash') throw new Error('请选择 PowerShell 或 Git Bash。');
  const root = await boundDirectory(directory);
  if (process.platform !== 'win32' || typeof sandboxExecutable !== 'string' ||
      !isAbsolute(sandboxExecutable) || extname(sandboxExecutable).toLowerCase() !== '.exe') {
    throw new Error('当前没有可用的 Windows 工作区终端沙箱。');
  }
  const privatePaths = sensitivePaths(protectedPaths, sandboxHome);
  if (privatePaths.some(path => contains(path, root))) throw new Error('已绑定目录位于工作台保护区域内。');
  let approved = null;
  if (approvedWriteDirectory !== null) {
    if (typeof approvedWriteDirectory?.path !== 'string' || typeof approvedWriteDirectory.identity !== 'string') {
      throw new Error('额外目录需要本次审批时固定的路径与目录身份。');
    }
    approved = await captureWriteDirectory(approvedWriteDirectory.path, { directory: root, protectedPaths, sandboxHome });
    if (approved.path !== approvedWriteDirectory.path || approved.identity !== approvedWriteDirectory.identity) {
      throw new Error('额外写入目录在审批后发生变化，请重新选择并授权。');
    }
  }
  const executable = await realpath(sandboxExecutable);
  const env = childEnvironment();
  if (sandboxHome) env.CODEX_HOME = sandboxHome;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  if (process.env.USERNAME) env.USERNAME = process.env.USERNAME;
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const interpreter = shell === 'bash' ? await installedBash(signal) : powershell;
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-terminal-'));
  try {
    if (contains(root, scratch)) throw new Error('所选目录覆盖系统临时区，无法独立验证工作区边界。');
    const temporary = join(scratch, 'work');
    const canary = join(scratch, 'outside.txt');
    const privateCanary = join(scratch, 'protected.txt');
    await mkdir(temporary);
    await writeFile(canary, randomUUID(), { flag: 'wx' });
    await writeFile(privateCanary, randomUUID(), { flag: 'wx' });
    const nonce = randomUUID();
    const marker = 'our-future-workspace-terminal:' + nonce;
    const profile = 'our-future-terminal-' + nonce;
    const grants = [[':root', 'read'], [root, 'write'], [temporary, 'write'], [privateCanary, 'deny'],
      ...privatePaths.map(path => [path, 'deny'])];
    if (approved) grants.push([approved.path, 'write']);
    // Launch from a system directory to avoid loading project-controlled broker configuration.
    const brokerDirectory = dirname(powershell);
    const args = windowsSandboxArgs(profile, grants,
      [process.execPath, '-e', terminalEntry, '--', root, temporary, canary, privateCanary, JSON.stringify(approved), marker, interpreter, shell, command]);
    const result = await withSandboxStart(sandboxHome, signal, join(temporary, '.our-future-sandbox-started'),
      () => captureProcess(executable, args, brokerDirectory, signal, env, longRunning ? 600_000 : timeoutMs));
    const lines = result.stdout.split('\n');
    const start = lines.findIndex(line => line.trimEnd() === marker);
    if (start < 0) {
      if (result.exitCode === 126) throw new Error('额外写入目录在启动前发生变化，请重新选择并授权。');
      const diagnostic = result.stderr.trim().split(/(?:\| cmd=|cmdline|command.line|lpCommandLine)/i)[0].slice(0, 320);
      if (/apply deny-read ACLs/i.test(diagnostic)) {
        throw Object.assign(new Error('工作台未能为受保护目录设置禁止读取规则（Windows WRITE_DAC），已在命令启动前停止。请由用户检查本机终端隔离配置，无需重新授权项目或更换助手。保留已完成的成果，勿重复尝试该命令。项目中的网页、SVG 或 PDF 可用 inspect_browser_page 预览。'),
          { code: 'WORKSPACE_SANDBOX_ACL_UNAVAILABLE' });
      }
      throw Object.assign(new Error('工作区沙箱未能验证隔离边界，命令未执行。' + diagnostic),
        { code: 'WORKSPACE_SANDBOX_UNAVAILABLE' });
    }
    const stdout = lines.slice(start + 1).join('\n');
    if (result.exitCode === 0) return { ...result, stdout };
    const denied = /UnauthorizedAccess|Permission\s*denied|EACCES|EPERM|Access (?:is )?denied|拒绝访问/i.test(result.stderr);
    const encoding = !denied && /UnicodeEncodeError:\s*['"](?:gbk|gb2312|cp936|ascii)['"]/i.test(result.stderr);
    return { ...result, stdout, failureCode: denied ? 'WORKSPACE_PERMISSION_DENIED' : 'COMMAND_FAILED',
      message: denied ? '工作区沙箱拒绝了该操作，请查看错误输出。' :
        encoding ? 'Python 输出了当前编码无法表示的字符。请先确认已写入的结果，使用隔离模式时可加 -X utf8 单独核验，无需重做已完成的操作。' :
          '命令以非零状态退出。' };
  } finally { await cleanupOperatorScratch(scratch); }
}

export function normalizeBrowserPage({ url, width = 1024, height = 768, steps = [] }) {
  if (typeof url !== 'string' || url.length > 2048 || hiddenCharacters.test(url)) throw new Error('请输入本机 HTTP 或 HTTPS 地址。');
  const target = new URL(url);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
      !(target.hostname === 'localhost' || target.hostname === '[::1]' || isIP(target.hostname) === 4 && target.hostname.startsWith('127.'))) {
    throw new Error('浏览器只接受不含登录凭据的本机回环 HTTP 或 HTTPS 地址。');
  }
  if (!Number.isInteger(width) || width < 320 || width > 1920 || !Number.isInteger(height) || height < 240 || height > 1200) {
    throw new Error('视口宽度须在 320–1920 之间，高度须在 240–1200 之间。');
  }
  if (!Array.isArray(steps) || steps.length > 8) throw new Error('一次浏览器操作最多包含八个步骤。');
  const actions = steps.map(step => {
    if (!step || !['click', 'fill'].includes(step.action) || typeof step.selector !== 'string' ||
        !step.selector.trim() || step.selector.length > 256 || hiddenCharacters.test(step.selector) ||
        Object.keys(step).some(key => !['action', 'selector', ...(step.action === 'fill' ? ['value'] : [])].includes(key)) ||
        (step.action === 'fill' && (typeof step.value !== 'string' || step.value.length > 2000 || hiddenCharacters.test(step.value)))) {
      throw new Error('浏览器步骤须指定有效的点击或填写目标。');
    }
    return step.action === 'click' ? { action: 'click', selector: step.selector } :
      { action: 'fill', selector: step.selector, value: step.value };
  });
  return { url: target.href, width, height, steps: actions };
}

export async function inspectBrowserPage({ directory, signal, ...options }) {
  const request = normalizeBrowserPage(options);
  const root = await boundDirectory(directory);
  signal?.throwIfAborted();
  const executable = rendererRuntime.electronExecutable();
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-browser-'));
  try {
    await writeFile(join(scratch, 'request.json'), JSON.stringify(request), { mode: 0o600 });
    const args = ['--user-data-dir=' + join(scratch, 'profile'), '--disable-background-networking',
      '--disable-component-update', '--no-first-run', moduleFile, '--our-future-inspect', scratch];
    const result = await captureProcess(executable, args, root, signal);
    let report;
    try { report = JSON.parse(await readFile(join(scratch, 'response.json'), 'utf8')); }
    catch { throw new Error('隔离浏览器未能返回检查结果。' + result.stderr.trim().slice(-300)); }
    if (result.exitCode !== 0 || report.error) {
      const error = new Error(report.error || '隔离浏览器检查失败。');
      if (report.rendererFailed) error.code = 'BROWSER_RENDERER_UNAVAILABLE';
      throw error;
    }
    const png = await readFile(join(scratch, 'capture.png'));
    if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
        png.readUInt32BE(16) !== request.width || png.readUInt32BE(20) !== request.height) throw new Error('浏览器截图尺寸验证失败。');
    return { ...report, png };
  } finally {
    await cleanupOperatorScratch(scratch);
  }
}

// This function is serialized into an isolated renderer world. Its arguments are data.
async function performStep({ action, selector, value }) {
  const start = performance.now();
  let element;
  do {
    element = document.querySelector(selector);
    if (element?.getClientRects().length) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (performance.now() - start < 2500);
  if (!element?.getClientRects().length || element.matches(':disabled')) throw new Error('未找到可操作的页面元素。');
  element.scrollIntoView({ block: 'center' });
  if (action === 'click') {
    if (typeof element.click !== 'function') throw new Error('当前元素不支持点击。');
    element.click();
  } else {
    const type = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement :
      element instanceof HTMLInputElement ? HTMLInputElement : null;
    if (!type || element.readOnly || element.type === 'file') throw new Error('当前元素不支持文本填写。');
    Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

async function captureInElectron(scratch) {
  const { app, BrowserWindow, session } = await import('electron');
  let rendererFailure;
  app.on('render-process-gone', (_event, _contents, details) => { rendererFailure = details; });
  // Fractional monitor scaling otherwise leaves even emulated media queries between whole CSS pixels.
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
  let code = 0;
  try {
    const { url, width, height, steps } = normalizeBrowserPage(JSON.parse(await readFile(join(scratch, 'request.json'), 'utf8')));
    const origin = new URL(url).origin;
    app.setPath('userData', join(scratch, 'profile'));
    await app.whenReady();
    const memory = session.fromPartition('our-future-inspect', { cache: false });
    memory.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    memory.setPermissionCheckHandler(() => false);
    memory.on('will-download', event => event.preventDefault());
    await memory.setProxy({ mode: 'direct' });
    let statusCode = null;
    let blockedNavigation = false;
    memory.webRequest.onBeforeRequest((details, reply) => {
      const target = new URL(details.url);
      const local = target.origin === origin && !target.username && !target.password;
      const allowed = local || (details.resourceType !== 'mainFrame' && target.protocol === 'data:');
      if (!allowed && details.resourceType === 'mainFrame') blockedNavigation = true;
      reply({ cancel: !allowed });
    });
    memory.webRequest.onHeadersReceived((details, reply) => {
      if (details.resourceType === 'mainFrame') statusCode = details.statusCode;
      reply({});
    });
    const win = new BrowserWindow({ width, height, useContentSize: true, show: false,
      webPreferences: { session: memory, sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, webSecurity: true, offscreen: true } });
    const contents = win.webContents;
    await contents.loadURL('about:blank');
    // Window bounds are desktop DIPs and can be clamped to the monitor's working area.
    // Size the page itself before navigation so responsive layout and output pixels agree.
    contents.debugger.attach('1.3');
    await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: false,
    });
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, to) => {
      if (new URL(to).origin !== origin) { blockedNavigation = true; event.preventDefault(); }
    });
    await contents.loadURL(url);
    const inPage = code => contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
    const settle = async () => {
      // Allow scheduled rendering and same-origin navigations triggered by UI actions.
      await new Promise(resolve => setTimeout(resolve, 150));
      while (contents.isLoadingMainFrame()) await new Promise(resolve => setTimeout(resolve, 50));
      if (blockedNavigation || new URL(contents.getURL()).origin !== origin) throw new Error('浏览器阻止了跳转到授权来源以外的页面。');
    };
    await settle();
    for (const step of steps) {
      await inPage('(' + performStep.toString() + ')(' + JSON.stringify(step) + ')');
      await settle();
    }
    const { cssVisualViewport } = await contents.debugger.sendCommand('Page.getLayoutMetrics');
    const viewport = await inPage('({width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio})');
    if (viewport.width !== width || viewport.height !== height || viewport.pixelRatio !== 1) {
      throw new Error(`浏览器视口尺寸验证失败：请求 ${width}×${height}，实际 ${viewport.width}×${viewport.height}，像素比 ${viewport.pixelRatio}。`);
    }
    const { data } = await contents.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: true,
      clip: { x: cssVisualViewport.pageX, y: cssVisualViewport.pageY, width, height, scale: 1 },
    });
    const page = await inPage('({title: document.title.slice(0, 512), text: (document.body?.innerText || "").slice(0, 4000)})');
    await writeFile(join(scratch, 'capture.png'), Buffer.from(data, 'base64'));
    await writeFile(join(scratch, 'response.json'), JSON.stringify({ url: contents.getURL(), width, height, statusCode, ...page }));
  } catch (error) {
    code = 1;
    // Chromium can reject the pending navigation one main-loop turn before
    // it reports the failed process launch.
    if (!rendererFailure && error.code === 'ERR_FAILED') {
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    await writeFile(join(scratch, 'response.json'), JSON.stringify({
      error: rendererRuntime.rendererMessage(rendererFailure) || String(error.message).slice(0, 512),
      rendererFailed: !!rendererFailure,
    }));
  } finally { app.exit(code); }
}

if (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE && process.argv.includes('--our-future-inspect')) {
  // Electron emits ready after its main module has finished evaluating.
  captureInElectron(process.argv[process.argv.indexOf('--our-future-inspect') + 1]).catch(() => process.exit(1));
}
