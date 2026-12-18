import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { acceptsEffort } from '../reasoning.mjs';

function sameDirectory(left, right) {
  if (typeof left !== 'string') return false;
  if (process.platform === 'win32') return normalize(left).toLowerCase() === normalize(right).toLowerCase();
  return normalize(left) === normalize(right);
}

function directoryId(directory) {
  const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
  return createHash('sha256').update(key).digest('hex');
}

export function codexHomeEnvironment(env, codexHome) {
  if (codexHome === undefined) return env;
  const scoped = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'CODEX_HOME'));
  scoped.CODEX_HOME = codexHome;
  return scoped;
}

export function codexClientEnvironment() {
  const allowed = /^(APPDATA|LOCALAPPDATA|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|USERNAME|SYSTEMROOT|WINDIR|PATH|PATHEXT|TEMP|TMP|COMSPEC|SYSTEMDRIVE|CODEX_HOME|LANG|LC_[A-Z_]+|(?:ALL|HTTPS?)_PROXY)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)));
  const existingNoProxy = Object.entries(process.env).find(([name]) => name.toUpperCase() === 'NO_PROXY')?.[1];
  env.NO_PROXY = ['127.0.0.1', '::1', existingNoProxy].filter(Boolean).join(',');
  return env;
}

async function withAppServer(executable, directory, spawnProcess, use, signal, codexHome, env = process.env) {
  const child = spawnProcess(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: codexHomeEnvironment(env, codexHome),
  });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let requestId = 0;
  let pending;
  let connectionError;

  function disconnect(error) {
    connectionError = error;
    pending?.reject(error);
    pending = null;
  }

  const closed = new Promise(resolve => {
    child.once('close', () => {
      disconnect(new Error('Codex App Server disconnected'));
      resolve();
    });
  });
  child.on('error', disconnect);
  child.stdin.on('error', disconnect);

  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!pending || message?.id !== pending.id) return;
    const request = pending;
    pending = null;
    if (message.error) request.reject(Object.assign(new Error('Codex project request failed'), { code: message.error.code }));
    else request.resolve(message.result);
  });

  const stop = (message) => {
    disconnect(new Error(message));
    child.kill();
  };
  const cancel = () => stop('Codex project request cancelled');
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const deadline = setTimeout(() => stop('Codex project request timed out'), 15_000);
  deadline.unref();

  function request(method, params) {
    if (connectionError) return Promise.reject(connectionError);
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      pending = { id, resolve, reject };
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'our-future-project-link', title: 'Our Future', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    return await use(request);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
    lines.close();
    child.stdin.end();
    const exitDeadline = setTimeout(() => child.kill(), 750);
    try { await closed; } finally { clearTimeout(exitDeadline); }
  }
}

export async function readCodexModelCatalog(request) {
  const ids = new Set();
  const efforts = new Map();
  const cursors = new Set();
  let cursor;
  let catalogDefault = null;
  do {
    const page = await request('model/list', { limit: 100, includeHidden: false, ...(cursor && { cursor }) });
    if (!Array.isArray(page?.data)) throw new Error('Invalid model catalog');
    for (const entry of page.data) {
      if (entry?.hidden || typeof entry?.model !== 'string' || !/^[a-z0-9][a-z0-9._/-]{0,127}$/i.test(entry.model)) continue;
      ids.add(entry.model);
      if (Array.isArray(entry.supportedReasoningEfforts)) {
        const supported = entry.supportedReasoningEfforts.map(option => option?.reasoningEffort)
          .filter(value => typeof value === 'string' && value.length > 0);
        efforts.set(entry.model, { supported, defaultEffort: entry.defaultReasoningEffort });
      }
      if (entry.isDefault) catalogDefault = entry.model;
    }
    cursor = page.nextCursor;
    if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw new Error('Invalid model catalog cursor');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return { ids, catalogDefault, efforts };
}

export function probeCodexModels({ executable, codexHome, spawnProcess = spawn, clientConfig = true },
  { workspaceDir, workDir, signal } = {}) {
  const cwd = workspaceDir ?? workDir;
  return withAppServer(executable, cwd, spawnProcess, async request => {
    const { account, requiresOpenaiAuth } = await request('account/read', { refreshToken: false });
    if (!account && requiresOpenaiAuth !== false) {
      return { probed: false, authStatus: 'login_required', switchSupported: false };
    }
    const { config } = await request('config/read', { cwd, includeLayers: false });
    // exec --ignore-user-config cannot use a catalog supplied by a custom profile.
    if (!clientConfig && ((config.model_provider && config.model_provider !== 'openai') ||
      config.model_catalog_json || config.openai_base_url)) {
      return { probed: true, authStatus: 'ready', candidates: [], defaultModel: null,
        switchSupported: false, note: 'model_catalog_unavailable' };
    }
    const { ids, catalogDefault, efforts } = await readCodexModelCatalog(request);
    const configured = clientConfig ? config.model : null;
    const defaultModel = configured ? (ids.has(configured) ? configured : null) : catalogDefault;
    // The desktop App Server can override reasoning per turn. A plain CLI
    // probe is not sufficient proof that its launch path can do the same.
    const reasoning = clientConfig ? [...efforts].flatMap(([model, { supported, defaultEffort }]) => {
      const levels = [...new Set(supported.filter(value => acceptsEffort('codex', value)))];
      const preferred = levels.includes(config.model_reasoning_effort) ? config.model_reasoning_effort : defaultEffort;
      return levels.length ? [{ model, levels, current: levels.includes(preferred) ? preferred : null }] : [];
    }) : [];
    return { probed: true, authStatus: 'ready', candidates: [...ids], switchSupported: ids.size > 0,
      ...(reasoning.length && { reasoning }), defaultModel };
  }, signal, codexHome, codexClientEnvironment());
}

async function matchesCanonicalDirectory(path, directory) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  return await realpath(path).then(resolved => sameDirectory(resolved, directory), () => false);
}

async function resolveCodexDesktopProject(codexHome, directory) {
  const canonicalHome = await realpath(codexHome);
  const db = new DatabaseSync(join(canonicalHome, '.codex-global-state.sqlite'), { readOnly: true });
  let settings;
  try {
    const rows = db.prepare('SELECT key, value FROM settings WHERE scope = ? AND key IN (?, ?)').all(
      'global', 'local-projects', 'app-server-project-id-by-legacy-project-id-by-host',
    );
    settings = Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]));
  } finally {
    db.close();
  }

  const matches = [];
  for (const [legacyId, project] of Object.entries(settings['local-projects'] ?? {})) {
    if (project?.id !== legacyId || !Array.isArray(project.rootPaths)) continue;
    const matchedRoots = await Promise.all(project.rootPaths.map(path => matchesCanonicalDirectory(path, directory)));
    if (matchedRoots.includes(true)) matches.push({ legacyId, rootCount: project.rootPaths.length });
  }
  if (matches.length === 0) {
    return { state: 'manual', detail: '请在当前 Codex 桌面端侧栏添加这个目录，再回工作台重新核对。' };
  }
  if (matches.length !== 1 || matches[0].rootCount !== 1) {
    return { state: 'manual', detail: '该目录对应多个 Codex 项目或项目包含多个目录，请先在 Codex 中核对。' };
  }

  const nativeIds = new Set();
  const byHost = settings['app-server-project-id-by-legacy-project-id-by-host'] ?? {};
  for (const [host, mappings] of Object.entries(byHost)) {
    if (!host.startsWith('local:') || !await matchesCanonicalDirectory(host.slice('local:'.length), canonicalHome)) continue;
    if (!mappings || !Object.hasOwn(mappings, matches[0].legacyId)) continue;
    const id = mappings[matches[0].legacyId];
    if (typeof id === 'string' && /^[\w-]{1,128}$/.test(id)) nativeIds.add(id);
  }
  if (nativeIds.size !== 1) {
    return { state: 'manual', detail: 'Codex 已登记该目录，但尚未读到唯一的本机项目编号。请在当前桌面端打开该项目后重新核对。' };
  }
  return { nativeProjectId: [...nativeIds][0], codexHome: canonicalHome };
}

export function createCodexProjectLink({ executable, preferredProjectId, desktop, spawnProcess = spawn } = {}) {
  if (desktop && (typeof desktop.codexHome !== 'string' || !isAbsolute(desktop.codexHome) ||
      typeof desktop.isDirectoryAuthorized !== 'function')) {
    throw new TypeError('Codex desktop project checks require an absolute Codex home and a directory grant checker');
  }

  const link = async ({ projectId, title, workspaceDir, signal } = {}) => {
    if (typeof executable !== 'string' || !isAbsolute(executable)) {
      return { state: 'unavailable', detail: '尚未配置 Codex CLI 的本机可执行文件。' };
    }
    if (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir)) {
      return { state: 'manual', detail: '请先为 Hub 项目指定已有的本机目录。' };
    }
    if (typeof projectId !== 'string' || !projectId.trim() || (!desktop && (typeof title !== 'string' || !title.trim()))) {
      return { state: 'manual', detail: '请先在 Hub 中登记项目名称和编号。' };
    }
    let directory;
    try {
      directory = await realpath(workspaceDir);
      if (!(await stat(directory)).isDirectory()) {
        return { state: 'manual', detail: '所登记的工作路径需要是本机文件夹。' };
      }
    } catch {
      return { state: 'manual', detail: '无法读取所登记的工作目录。' };
    }

    try {
      if (desktop) {
        if (!sameDirectory(workspaceDir, directory) || !await desktop.isDirectoryAuthorized({ projectId, workspaceDir: directory })) {
          return { state: 'authorization_required', detail: '请在工作台授权当前登记的单个目录。' };
        }
        signal?.throwIfAborted();
        const stored = await resolveCodexDesktopProject(desktop.codexHome, directory);
        if (stored.state) return stored;
        signal?.throwIfAborted();
        return await withAppServer(executable, directory, spawnProcess, async request => {
          const { project } = await request('project/read', { projectId: stored.nativeProjectId });
          if (project?.id !== stored.nativeProjectId || !Array.isArray(project.roots) || project.roots.length !== 1 ||
              !await matchesCanonicalDirectory(project.roots[0]?.path, directory)) {
            return { state: 'manual', detail: 'Codex 侧栏项目与 App Server 记录不一致，请在桌面端核对后重试。' };
          }
          return { state: 'linked', nativeProjectId: project.id, detail: '已核对 Codex 侧栏项目和 App Server 中的同一目录。' };
        }, signal, stored.codexHome);
      }

      return await withAppServer(executable, directory, spawnProcess, async request => {
        if (preferredProjectId) {
          const { project } = await request('project/read', { projectId: preferredProjectId });
          if (project?.id !== preferredProjectId || !sameDirectory(project.roots?.[0]?.path, directory)) {
            return { state: 'unavailable', detail: 'Codex 桌面端项目与登记目录不一致。' };
          }
          return { state: 'linked', nativeProjectId: project.id, detail: '已核对 Codex 桌面端添加的本地项目。' };
        }
        let cursor;
        do {
          const page = await request('project/list', { limit: 100, cursor });
          const existing = page.data.find(project => sameDirectory(project.roots?.[0]?.path, directory));
          if (existing) return { state: 'linked', nativeProjectId: existing.id, detail: '已关联 Codex 中的本地项目。' };
          cursor = page.nextCursor;
        } while (cursor);

        const { project } = await request('project/create', {
          idempotencyKey: `our-future-hub-workspace:${directoryId(directory)}`,
          name: title.trim(),
          roots: [{ path: directory }],
          metadata: { ourFutureProjectId: projectId },
        });
        const stored = await request('project/read', { projectId: project.id });
        if (stored.project?.id !== project.id || !sameDirectory(stored.project.roots?.[0]?.path, directory)) {
          return { state: 'manual', detail: 'Codex 返回的本地项目目录与 Hub 登记目录不同，请检查关联。' };
        }
        return { state: 'linked', nativeProjectId: project.id, detail: '已在 Codex 本地项目库登记并读回目录。' };
      }, signal);
    } catch (error) {
      if (error.code === -32601) {
        return { state: 'manual', detail: '当前 Codex App Server 版本未提供项目登记，请在 Codex 中添加同一目录。' };
      }
      if (desktop) return { state: 'unavailable', detail: '暂时无法读回 Codex 桌面项目，请确认当前桌面端已打开。' };
      return { state: 'unavailable', detail: '当前 Windows 会话未能在 Codex 中登记本地项目。' };
    }
  };
  if (desktop) link.shouldRefresh = () => true;
  return link;
}

export async function attachCodexThreadToProject({
  executable, cwd, threadId, projectId, taskTitle, signal, spawnProcess = spawn,
}) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof executable !== 'string' || !isAbsolute(executable) ||
      signal?.aborted || typeof threadId !== 'string' || !/^[\w-]{1,128}$/.test(threadId) ||
      typeof projectId !== 'string' || !/^[\w-]{1,128}$/.test(projectId)) return false;

  return await withAppServer(executable, cwd, spawnProcess, async request => {
    const { project } = await request('project/read', { projectId });
    if (project?.id !== projectId || !sameDirectory(project.roots?.[0]?.path, cwd)) return false;

    const readThread = () => request('thread/read', { threadId, includeTurns: false });
    const { thread } = await readThread();
    if (thread?.id !== threadId || !sameDirectory(thread.cwd, cwd)) return false;

    let saved = thread;
    if (thread.projectId !== projectId) {
      await request('thread/metadata/update', { threadId, projectId });
      saved = (await readThread()).thread;
    }
    if (saved?.id !== threadId || saved.projectId !== projectId || !sameDirectory(saved.cwd, cwd)) return false;

    if (typeof taskTitle === 'string' && taskTitle.trim() && !saved.name) {
      // An unavailable naming method must not undo a verified project association.
      await request('thread/name/set', { threadId, name: taskTitle.trim() }).catch(() => {});
    }
    return true;
  }, signal);
}
