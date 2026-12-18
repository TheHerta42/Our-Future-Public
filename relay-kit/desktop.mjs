import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createConnectionPool } from './core.mjs';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROCESS_NAMES = Object.freeze({
  workbuddy: ['workbuddy.exe', 'workbuddy-app.exe'],
  'workbuddy-intl': ['workbuddyai.exe', 'workbuddyai-app.exe'],
});

const EXE_BASENAMES = Object.freeze({
  workbuddy: 'workbuddy.exe',
  'workbuddy-intl': 'workbuddyai.exe',
});

const SHORTCUT_NAMES = Object.freeze({
  workbuddy: 'WorkBuddy.lnk',
  'workbuddy-intl': 'WorkBuddy AI.lnk',
});

export function parseTasklistCsv(stdout) {
  const names = new Set();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const endQuote = line.indexOf('"', 1);
    if (endQuote <= 1) continue;
    names.add(line.slice(1, endQuote).trim().toLowerCase());
  }
  return names;
}

export async function findRunningWorkBuddyMembers({ platform = process.platform, exec = execFileAsync } = {}) {
  if (platform !== 'win32') return { workbuddy: false, 'workbuddy-intl': false };
  try {
    const { stdout } = await exec('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    const running = parseTasklistCsv(stdout);
    return {
      workbuddy: PROCESS_NAMES.workbuddy.some(name => running.has(name)),
      'workbuddy-intl': PROCESS_NAMES['workbuddy-intl'].some(name => running.has(name)),
    };
  } catch {
    return { workbuddy: false, 'workbuddy-intl': false };
  }
}

export async function resolveShortcutTarget(lnkPath, { exec = execFileAsync } = {}) {
  try {
    const { stdout } = await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:OUR_FUTURE_LNK_PATH); Write-Output $s.TargetPath',
      ],
      {
        env: { ...process.env, OUR_FUTURE_LNK_PATH: lnkPath },
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 32 * 1024,
      },
    );
    const target = String(stdout ?? '').trim();
    return target || null;
  } catch {
    return null;
  }
}

export async function resolveWorkBuddyClientExecutable(
  member,
  { env = process.env, exists = existsSync, resolveShortcut = resolveShortcutTarget } = {},
) {
  if (!Object.hasOwn(EXE_BASENAMES, member)) return null;
  const expectedBase = EXE_BASENAMES[member];
  if (!expectedBase) return null;

  const override = member === 'workbuddy-intl'
    ? env.OUR_FUTURE_WORKBUDDY_INTL_APP_EXE
    : env.OUR_FUTURE_WORKBUDDY_APP_EXE;
  if (typeof override === 'string' && isAbsolute(override) && basename(override).toLowerCase() === expectedBase && exists(override)) {
    return override;
  }

  const folder = member === 'workbuddy-intl' ? 'WorkBuddyAI' : 'WorkBuddy';
  const exeName = member === 'workbuddy-intl' ? 'WorkBuddyAI.exe' : 'WorkBuddy.exe';
  const standardPaths = [
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', folder, exeName),
    join(env.ProgramFiles || 'C:\\Program Files', folder, exeName),
    join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', folder, exeName),
  ].filter(Boolean);

  for (const candidate of standardPaths) {
    if (isAbsolute(candidate) && exists(candidate)) return candidate;
  }

  const shortcutName = SHORTCUT_NAMES[member];
  const shortcutDirs = [
    env.APPDATA && join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    env.USERPROFILE && join(env.USERPROFILE, 'Desktop'),
  ].filter(Boolean);

  for (const dir of shortcutDirs) {
    const lnkPath = join(dir, shortcutName);
    if (!isAbsolute(lnkPath) || !exists(lnkPath)) continue;
    const target = await resolveShortcut(lnkPath);
    if (
      typeof target === 'string' &&
      isAbsolute(target) &&
      exists(target) &&
      basename(target).toLowerCase() === expectedBase
    ) {
      return target;
    }
  }

  return null;
}

const applications = new Map([
  ['workbuddy.exe','Tencent Technology (Shenzhen) Company Limited'],
  ['workbuddyai.exe','Tencent Technology (Shenzhen) Company Limited'],
  ['deepseek harness.exe','Hangzhou DeepSeek Artificial Intelligence Co., Ltd.'],
  ['antigravity.exe','Google LLC'],
  ['agy.exe','Google LLC'],
]);

function launchEnvironment() {
  // Do not pass a Hub/relay grant or provider credential into the UI process.
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:OUR_FUTURE|LOCAL_RELAY|RELAY|ELECTRON|NODE_OPTIONS|NODE_PATH)|token|secret|password|(?:api|private)[_-]?key/i.test(key)));
}

export async function verifiedClient(executable, exec = execFileAsync) {
  if (process.platform !== 'win32' || !isAbsolute(executable) || executable.startsWith('\\\\')) return false;
  const publisher = applications.get(basename(executable).toLowerCase());
  if (!publisher) return false;
  try {
    if ((await realpath(executable)).toLowerCase() !== executable.toLowerCase()) return false;
    const before = await stat(executable);
    const { stdout } = await exec(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',
        "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:STATION_APP; if($s.Status -eq 'Valid'){$s.SignerCertificate.GetNameInfo('SimpleName',$false)}"],
      { env:{SystemRoot:process.env.SystemRoot, WINDIR:process.env.SystemRoot, STATION_APP:executable,
          PSModulePath:join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','Modules')},
        windowsHide:true, timeout:9500, maxBuffer:8192 });
    const after = await stat(executable);
    return stdout.trim() === publisher && before.isFile() && before.ino === after.ino &&
      before.size === after.size && before.mtimeMs === after.mtimeMs;
  } catch { return false; }
}

export async function startVerifiedClient(executable) {
  if (!await verifiedClient(executable)) throw new Error('无法验证客户端签名，已停止自动打开。请检查本机安装。');
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], { detached:true, windowsHide:false, stdio:'ignore', shell:false, env:launchEnvironment() });
    child.once('error', () => reject(new Error('客户端没有成功启动，请检查安装和运行权限。')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export function createLocalAppLauncher({env = process.env, launch = startVerifiedClient, exec = execFileAsync} = {}) {
  const appFiles = new Map([
    ['antigravity', [join(env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
      join(env.ProgramFiles || '', 'Antigravity', 'Antigravity.exe')]],
    ['deepseek', [join(env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      join(env.ProgramFiles || '', 'DeepSeek Harness', 'DeepSeek Harness.exe')]],
  ]);
  const starts = createConnectionPool({ ttl: 15_000 });
  const client = id => appFiles.get(id)?.find(f => isAbsolute(f) && existsSync(f));
  return {
    installed: id => Boolean(client(id)),
    async locate(id) {
      const path=client(id);
      return path && await verifiedClient(path,exec) ? path : undefined;
    },
    async open(id) {
      const exe = client(id);
      if (!exe) throw new Error('未在本机找到该助手的桌面应用。命令行运行器可独立使用。');
      return starts.read(id, async () => {
        const {stdout} = await exec('tasklist.exe', ['/FO','CSV','/NH'], { windowsHide:true, timeout:3500, maxBuffer:2048*1024 });
        if (parseTasklistCsv(stdout).has(basename(exe).toLowerCase())) return {running:true, launched:false};
        await launch(exe);
        return {running:false, launched:true};
      });
    }
  };
}

export function createWorkBuddyClientLauncher({
  platform = process.platform,
  env = process.env,
  launchCooldownMs = 30_000,
  statusCacheMs = 2500,
  findRunning = findRunningWorkBuddyMembers,
  resolveExecutable = resolveWorkBuddyClientExecutable,
  spawnClient = startVerifiedClient,
  verify = verifiedClient,
  exists = existsSync,
} = {}) {
  let runningCache = null;
  let runningInFlight = null;
  const executableCache = new Map();
  const executableInFlight = new Map();
  const lastLaunchAt = new Map();
  const absentUntil = new Map();
  const launchJobs = createConnectionPool({ttl:0});
  const signed = createConnectionPool({ttl:60_000});

  async function runningStatus() {
    if (platform !== 'win32') return { workbuddy: false, 'workbuddy-intl': false };
    if (runningCache && Date.now() - runningCache.at < statusCacheMs) {
      return runningCache.value;
    }
    if (!runningInFlight) {
      runningInFlight = Promise.resolve()
        .then(() => findRunning({ platform }))
        .then(value => {
          runningCache = { value, at: Date.now() };
          return value;
        })
        .catch(() => ({ workbuddy: false, 'workbuddy-intl': false }))
        .finally(() => {
          runningInFlight = null;
        });
    }
    return runningInFlight;
  }

  async function resolveCachedExecutable(member) {
    if (platform !== 'win32') return null;
    if (executableCache.has(member)) {
      const cached = executableCache.get(member);
      if (cached && exists(cached)) return cached;
      if (cached === null && absentUntil.get(member) > Date.now()) return null;
      executableCache.delete(member);
    }
    if (!executableInFlight.has(member)) {
      const lookup = Promise.resolve()
        .then(() => resolveExecutable(member, { env, exists }))
        .then(exe => {
          executableCache.set(member, exe ?? null);
          if (!exe) absentUntil.set(member, Date.now() + 12_000);
          return exe ?? null;
        })
        .catch(() => null)
        .finally(() => {
          executableInFlight.delete(member);
        });
      executableInFlight.set(member, lookup);
    }
    return executableInFlight.get(member);
  }

  async function isRunning(member) {
    const status = await runningStatus();
    return status?.[member] === true;
  }

  async function hasClient(member) {
    return Boolean(await resolveCachedExecutable(member));
  }

  async function ensure(member, reopen) {
    if (!Object.hasOwn(EXE_BASENAMES,member)) throw new Error('未知的桌面版本。');
    if (platform !== 'win32') return { running: false, launched: false };
    const running = await isRunning(member);
    // A tray process may have no main window. Only an explicit model refresh
    // after window_unavailable may call the official entry point again.
    if (running && !reopen) return { running: true, launched: false };

    const previous = lastLaunchAt.get(member);
    if (previous !== undefined && Date.now() - previous < launchCooldownMs) {
      return { running, launched: false, coolingDown: true };
    }

    const executable = await resolveCachedExecutable(member);
    if (!executable) return { running, launched: false };

    lastLaunchAt.set(member, Date.now());
    runningCache = null;
    try { await spawnClient(executable); } catch (error) { lastLaunchAt.delete(member); throw error; }
    return { running, launched: true, executable };
  }

  function ensureRunning(member, { reopen = false } = {}) {
    return launchJobs.read(member, () => ensure(member, reopen));
  }
  async function trusted(member) {
    const executable = await resolveCachedExecutable(member);
    return !!executable && signed.read(executable, () => verify(executable), {cache: Boolean});
  }
  function refresh(member) {
    runningCache = null;
    const old = executableCache.get(member);
    if (old) signed.invalidate(old);
    executableCache.delete(member);
    absentUntil.delete(member);
  }
  return { isRunning, hasClient, ensureRunning, trusted, refresh };
}
