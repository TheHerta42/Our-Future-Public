import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ASSISTANTS, ASSISTANT_NAMES, DAILY_ROOM, HubStore, HubError, normalizeMemberModels } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { mcpResponse } from './rpc.mjs';
import { WorkflowPolicyError } from './workflow.mjs';
import { adoptWorkflowAssistance, requestWorkflowAssistance, stopWaitingForWorkflowAssistance,
  workflowAssistanceList } from './workflow-assistance.mjs';
import { deferWorkflowMessage, reviseCompletedWorkflow, workflowRevisionHistory, WORKFLOW_REVISION_SCHEMA } from './workflow-revisions.mjs';
import { CasualChat } from './casual-chat.mjs';
import { startCasualWorker } from './casual-runner.mjs';
import { streamOperatorNotices, streamTimeline } from './timeline-stream.mjs';
import { createWorkbenchApprovals, ProjectConnections } from './workbench.mjs';
import { directoryStillMatches, WorkspaceCatalog } from './workspaces.mjs';
import { TaskPermissions } from './task-permissions.mjs';
import { createWindowsProjectTestLauncher } from './project-operations.mjs';
import { isModelId as validModelId } from './model-id.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';
const HOST = '127.0.0.1';
const MAX_BODY = 3 * 1024 * 1024;
const COOKIE_NAME = 'our_future_console';
const MEMBERS = new Set(['codex', 'antigravity', 'deepseek']);
const runExecutable = promisify(execFile);
const PICKER_ELECTRON = join(HERE, '..', 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
const PICKER_ENTRYPOINT = join(HERE, 'windows-folder-picker.cjs');
const PICK_DIRECTORY_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
if (-not [Environment]::UserInteractive) { exit 2 }
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Opacity = 0
$isFile = $env:OUR_FUTURE_PICK_KIND -eq 'file'
$dialog = if ($isFile) { New-Object System.Windows.Forms.OpenFileDialog } else { New-Object System.Windows.Forms.FolderBrowserDialog }
try {
  if ($isFile) {
    $dialog.Title = '选择参考文件'
    if ($env:OUR_FUTURE_PICK_INITIAL_PATH) { $dialog.InitialDirectory = $env:OUR_FUTURE_PICK_INITIAL_PATH }
  } else {
    $dialog.Description = '选择目录'
    $dialog.ShowNewFolderButton = $false
    if ($env:OUR_FUTURE_PICK_INITIAL_PATH) { $dialog.SelectedPath = $env:OUR_FUTURE_PICK_INITIAL_PATH }
  }
  $owner.Show()
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $selectedPath = if ($isFile) { $dialog.FileName } else { $dialog.SelectedPath }
    [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($selectedPath))
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`, 'utf16le').toString('base64');
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'], ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.webp', 'image/webp'],
  ['.woff2', 'font/woff2'], ['.ico', 'image/x-icon'],
]);

function token() {
  return randomBytes(32).toString('base64url');
}

function limitFromEnvironment(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} 须为正整数。`);
  return value;
}

function matchesSecret(value, secret) {
  if (typeof value !== 'string' || typeof secret !== 'string') return false;
  const actual = Buffer.from(value);
  const expected = Buffer.from(secret);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HubError(415, 'JSON_REQUIRED', '请以 application/json 提交请求。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      req.resume();
      throw new HubError(413, 'REQUEST_TOO_LARGE', '请求超过大小限制。');
    }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HubError(400, 'INVALID_JSON', '请求正文须为 JSON 对象。');
  }
}

function isDrivePath(value) {
  return typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value) &&
    !/[<>:"|?*\u0000-\u001f]/.test(value.slice(2));
}

async function pickWindowsDirectory(initialPath, { signal, kind }) {
  const unavailable = () => new HubError(501, 'DIRECTORY_PICKER_UNAVAILABLE', '当前 Hub 环境无法显示 Windows 目录选择窗口。');
  if (process.platform !== 'win32') throw unavailable();
  const powershell = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, OUR_FUTURE_PICK_INITIAL_PATH: initialPath ?? '', OUR_FUTURE_PICK_KIND: kind };
  const deadline = AbortSignal.timeout(120_000);
  let profile;
  try {
    const hasElectron = await stat(PICKER_ELECTRON).then(file => file.isFile(), () => false);
    if (hasElectron) {
      profile = await mkdtemp(join(tmpdir(), 'our-future-folder-picker-'));
      env.OUR_FUTURE_PICKER_PROFILE = profile;
      delete env.ELECTRON_RUN_AS_NODE;
    }
    const executable = hasElectron ? PICKER_ELECTRON : powershell;
    const args = hasElectron ? [PICKER_ENTRYPOINT] :
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', PICK_DIRECTORY_SCRIPT];
    const { stdout } = await runExecutable(executable, args, {
      env, windowsHide: !hasElectron, maxBuffer: 128 * 1024, signal: AbortSignal.any([signal, deadline]),
    });
    return stdout.trim() ? Buffer.from(stdout.trim(), 'base64').toString('utf8') : null;
  } catch (error) {
    if (signal.aborted) return null;
    if (deadline.aborted || error.code === 'ENOENT' || error.code === 2) throw unavailable();
    throw new HubError(500, 'DIRECTORY_PICKER_FAILED', '无法打开系统目录选择窗口。');
  } finally {
    // Windows can still hold temporary files after the helper exits.
    if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

function evidenceEndpoint(projectId, evidenceId) {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/evidence/${encodeURIComponent(evidenceId)}`;
}

function evidenceReference(ref, projectId) {
  return { ...ref, authorizedEndpoint: evidenceEndpoint(projectId, ref.id ?? ref.evidenceId) };
}

function evidenceBytes(value) {
  if (typeof value !== 'string' || value.length > 2 * 1024 * 1024 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new HubError(400, 'INVALID_EVIDENCE', '请提供有效的 contentBase64。');
  }
  return Buffer.from(value, 'base64');
}

function acquireDatabase(store) {
  const key = token();
  store.db.exec(`CREATE TABLE IF NOT EXISTS hub_lease (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), pid INTEGER NOT NULL, lease_key TEXT NOT NULL
  ) STRICT`);
  store.transaction(() => {
    const current = store.db.prepare('SELECT pid FROM hub_lease WHERE singleton = 1').get();
    if (current) {
      let running = current.pid > 0;
      if (running) {
        try { process.kill(current.pid, 0); } catch (error) {
          if (error.code === 'ESRCH') running = false;
          else if (error.code !== 'EPERM') throw error;
        }
      }
      if (running) throw new HubError(409, 'HUB_ALREADY_RUNNING', '这个数据库已有 Hub 实例在运行。');
    }
    store.db.prepare(`INSERT INTO hub_lease(singleton, pid, lease_key) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET pid=excluded.pid, lease_key=excluded.lease_key`).run(process.pid, key);
  });
  return () => store.db.prepare('DELETE FROM hub_lease WHERE singleton = 1 AND lease_key = ?').run(key);
}

async function serveFrontend(res, frontendDir, path) {
  if (!frontendDir) return false;
  const file = resolve(frontendDir, path === '/' ? 'index.html' : `.${path}`);
  const fromRoot = relative(frontendDir, file);
  if (!fromRoot || fromRoot.startsWith('..') || isAbsolute(fromRoot)) return false;
  const type = contentTypes.get(extname(file));
  if (!type) return false;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size,
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" });
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  return true;
}

export async function startHub({
  filename, port = 4318, operatorToken = token(), assistantTokens = {}, frontendDir = null,
  runner = null, integrations = null, autoDispatch = Boolean(runner || integrations), runRoot = null, executionOptions,
  casualResponder = null, reportError = error => console.error(error), pickDirectory = pickWindowsDirectory, testLauncher = null,
  localRuntime = {},
} = {}) {
  if (!filename) throw new Error('Database filename is required.');
  if (typeof operatorToken !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(operatorToken)) {
    throw new Error('Operator token must be 16–128 URL-safe characters.');
  }
  const persistentTokens = new Map();
  for (const [member, key] of Object.entries(assistantTokens)) {
    if (!MEMBERS.has(member) || typeof key !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(key) ||
        key === operatorToken || persistentTokens.has(key)) {
      throw new Error('Assistant tokens must be distinctive and tied to a supported member.');
    }
    persistentTokens.set(key, { member });
  }

  if (filename !== ':memory:') await mkdir(dirname(resolve(filename)), { recursive: true });
  const store = new HubStore(filename);
  let releaseDatabase;
  let execution;
  let chat;
  let casualWorker;
  let connections;
  let taskPermissions;
  const workspaces = new WorkspaceCatalog(store);
  const shutdown = new AbortController();
  const approvals = createWorkbenchApprovals();
  const runtimeRoot = runRoot ?? join(filename === ':memory:' ? HERE : dirname(resolve(filename)), 'runs');
  function closeStore() {
    try { releaseDatabase?.(); } finally { store.close(); }
  }
  try {
    releaseDatabase = acquireDatabase(store);
    chat = new CasualChat(store);
    execution = new HubExecution(store, executionOptions);
    store.db.exec(WORKFLOW_REVISION_SCHEMA);
    connections = new ProjectConnections(store, {
      adapters: integrations?.adapters,
      directoryGrants: integrations?.directoryGrants,
      runnableMembers: Object.keys(integrations?.runners ?? {}),
      nativeRequiredMembers: integrations?.nativeRequiredMembers,
      workspaceRoutes: integrations?.workspaceRoutes,
      workspaces,
      signal: shutdown.signal,
    });
    const pluginDirectory = join(HERE, 'runtime', 'deepseek-native-plugin');
    const protectedPaths = [...(integrations?.protectedPaths ?? []), runtimeRoot, join(HERE, 'data'), join(pluginDirectory, 'our-future-native.local.json'),
      join(pluginDirectory, 'our-future-native.grants.local.json')];
    if (filename !== ':memory:') {
      const database = resolve(filename);
      protectedPaths.push(database, ...['-wal', '-shm', '-journal', '.integrations.json', '.codex.json'].map(suffix => database + suffix));
    }
    const databaseDirectory = filename !== ':memory:' && dirname(resolve(filename));
    taskPermissions = new TaskPermissions({ store, execution, connections, approvals, protectedPaths, testLauncher,
      localRuntime: { ...localRuntime, ...(databaseDirectory && { databaseDirectory }) } });
    await workspaces.importProjects();
  } catch (error) {
    closeStore();
    throw error;
  }

  const sessions = new Map();
  const runTokens = new Map();
  const activeRuns = new Map();
  const frontend = frontendDir && resolve(frontendDir);
  let origin;
  let closing = false;
  let closePromise;
  let polling = null;
  let directoryPickerBusy = false;

  function cookieName() {
    return `${COOKIE_NAME}_${server.address().port}`;
  }

  function isOperator(req, bearer) {
    if (matchesSecret(bearer, operatorToken)) return true;
    const name = cookieName();
    const cookie = req.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(`${name}=`));
    const session = cookie?.slice(name.length + 1);
    const expiry = sessions.get(session);
    if (!expiry || expiry < Date.now()) {
      sessions.delete(session);
      return false;
    }
    return true;
  }

  async function pickDirectoryForRequest(initialPath, res, kind = 'directory') {
    if (!['file', 'directory'].includes(kind)) throw new HubError(400, 'INVALID_PICKER_KIND', '请选择文件或目录。');
    if (initialPath !== undefined && (typeof initialPath !== 'string' || initialPath.length > 32_767 ||
        /[\u0000-\u001f]/.test(initialPath))) {
      throw new HubError(400, 'INVALID_DIRECTORY_PATH', '起始目录须为有效的路径字符串。');
    }
    if (directoryPickerBusy) throw new HubError(409, 'DIRECTORY_PICKER_BUSY', '已有目录选择窗口，请先完成当前选择。');
    if (res.destroyed) return;
    if (shutdown.signal.aborted) throw new HubError(503, 'HUB_SHUTTING_DOWN', '本机 Hub 正在关闭。');
    directoryPickerBusy = true;
    const disconnected = new AbortController();
    const onDisconnect = () => disconnected.abort();
    res.once('close', onDisconnect);
    try {
      const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
      const path = await pickDirectory(isDrivePath(initialPath) ? win32.normalize(initialPath) : undefined, { signal, kind });
      if (res.destroyed) return;
      if (path === null) return json(res, 200, { cancelled: true });
      if (!isDrivePath(path)) {
        throw new HubError(400, 'INVALID_DIRECTORY_PATH', '请选择带盘符的 Windows 目录。');
      }
      return json(res, 200, { cancelled: false, path });
    } finally {
      res.off('close', onDisconnect);
      directoryPickerBusy = false;
    }
  }

  async function operatorApi(req, res, parts, url, bearer) {
    const method = req.method;
    const [resource, projectId, section, key, tail, extra, more] = parts;
    if (resource === 'system' && projectId === 'notices' && parts.length === 2 && method === 'GET') {
      return streamOperatorNotices(req, res, store, shutdown.signal, () => isOperator(req, bearer));
    }
    if (resource === 'system' && projectId === 'approvals') {
      if (parts.length === 2 && method === 'GET') return json(res, 200, approvals.list().map(item => ({
        ...item,
        projectTitle: store.requireProject(item.projectId, 'user').title,
        taskTitle: store.requireTask(item.projectId, item.taskId, 'user').title,
      })));
      if (parts.length === 3 && method === 'POST') return json(res, 200, await approvals.decide(section, (await readJson(req)).decision));
    }
    if (resource === 'system' && parts.length === 2 &&
        (projectId === 'shutdown' || projectId === 'pick-directory')) {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        throw new HubError(405, 'METHOD_NOT_ALLOWED', '此接口仅接受 POST 请求。');
      }
      const hasBody = req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0;
      const body = hasBody ? await readJson(req) : {};
      if (projectId === 'pick-directory') return pickDirectoryForRequest(body.initialPath, res, body.kind);
      res.setHeader('Connection', 'close');
      json(res, 202, { status: 'shutting_down' });
      void close().catch(reportError);
      return;
    }
    if (resource === 'workspaces') {
      if (parts.length === 1 && method === 'GET') return json(res, 200, await workspaces.list());
      if (parts.length === 1 && method === 'POST') return json(res, 201, await workspaces.create(await readJson(req)));
      if (parts.length === 2 && method === 'PATCH') return json(res, 200, await workspaces.rename(projectId, await readJson(req)));
    }
    if (resource !== 'projects') throw new HubError(404, 'NOT_FOUND', '接口不存在。');
    if (!projectId) {
      if (method === 'GET') return json(res, 200, store.listProjects('user', { archived: url.searchParams.get('archived') === 'true' }));
      if (method === 'POST') {
        const project = store.registerProject(await workspaces.projectInput(await readJson(req)));
        if (integrations || project.workspaceId) await connections.associate(project.projectId, undefined, { optional: true });
        return json(res, 201, store.getProject(project.projectId));
      }
    }
    if (!section) {
      if (method === 'GET') return json(res, 200, store.getProject(projectId, 'user'));
      if (method === 'PATCH') return json(res, 200, store.editProject(projectId, await readJson(req)));
      if (method === 'DELETE') {
        const body = await readJson(req);
        if (connections.pending.has(projectId)) {
          throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在处理，请完成后再删除。');
        }
        return json(res, 200, store.setProjectArchived(projectId, true, body));
      }
    }
    if (section === 'restore' && parts.length === 3 && method === 'POST') {
      return json(res, 200, store.setProjectArchived(projectId, false, await readJson(req)));
    }
    if (section === 'connections') {
      if (parts.length === 3 && method === 'GET') {
        await connections.refreshWorkspaceRoutes(projectId);
        return json(res, 200, connections.view(projectId));
      }
      if (parts.length === 3 && method === 'POST') {
        return json(res, 200, await connections.associate(projectId, (await readJson(req)).directory, { force: true }));
      }
      if (parts.length === 5 && tail === 'confirm' && method === 'POST') {
        await readJson(req);
        return json(res, 200, await connections.confirm(projectId, key));
      }
      if (parts.length === 5 && tail === 'authorize-directory' && method === 'POST') {
        const { expectedDirectory } = await readJson(req);
        return json(res, 200, await connections.grantDirectory(projectId, key, expectedDirectory));
      }
    }
    if (section === 'tags' && parts.length === 3 && method === 'PATCH') {
      return json(res, 200, store.updateProjectTags(projectId, (await readJson(req)).tags));
    }
    if (section === 'models' && parts.length === 3 && method === 'GET') {
      return json(res, 200, await memberCapabilities(projectId, url));
    }
    if (section === 'test-commands' && parts.length === 3 && method === 'GET') {
      return json(res, 200, await taskPermissions.catalog(projectId));
    }
    if (section === 'chat') {
      if (parts.length === 3 && method === 'GET') {
        return json(res, 200, chat.list(projectId, 'user', { before: url.searchParams.get('before') }));
      }
      if (parts.length === 3 && method === 'POST') {
        const message = chat.post(projectId, await readJson(req));
        casualWorker?.wake();
        return json(res, 200, message);
      }
      if (parts.length === 5 && key && tail === 'reopen' && method === 'POST') {
        const message = chat.reopen(projectId, { ...await readJson(req), messageId: key });
        casualWorker?.wake();
        return json(res, 200, message);
      }
    }
    if (section === 'tasks' && !key) {
      if (method === 'GET') return json(res, 200, store.listTasks(projectId, 'user', { archived: url.searchParams.get('archived') === 'true' }));
      if (method === 'POST') {
        const task = await readJson(req);
        const models = normalizeMemberModels(task.memberModels);
        const modelEntries = Object.entries(models);
        const existing = typeof task.taskId === 'string' && store.db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND task_id=?')
          .get(projectId, task.taskId);
        if (!existing && (task.launchMembers !== undefined || modelEntries.length)) {
          await connections.refreshWorkspaceRoutes(projectId);
        }
        if (!existing && task.workflow === undefined && task.launchMembers !== undefined) {
          const available = new Set(connections.view(projectId).apps.filter(app => app.runnable).map(app => app.member));
          if (!Array.isArray(task.launchMembers) || task.launchMembers.some(member => !available.has(member))) {
            throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE', '先关联本机项目目录，并选择可启动的成员。');
          }
        }
        if (!existing) {
          await Promise.all(modelEntries.map(([member, model]) => requireAvailableModel(projectId, member, model)));
        }
        const initializePermissions = await taskPermissions.prepareCreation(projectId, task);
        return json(res, 201, store.createTask({ ...task, projectId }, {
          initializePermissions,
          startWorkflow: (created, options, now) => execution.startWorkflow(created, options, now),
        }));
      }
    }
    if (section === 'tasks' && key && tail === 'execution-permissions') {
      if (parts.length === 5 && method === 'GET') return json(res, 200, taskPermissions.snapshot(projectId, key));
      if (parts.length === 5 && method === 'POST') return json(res, 200, await taskPermissions.append(projectId, key, await readJson(req)));
      if (parts.length === 6 && method === 'DELETE') return json(res, 200, taskPermissions.revoke(projectId, key, extra));
    }
    // 收件箱按 (projectId, taskId, recipient) 三元组严格隔离。
    if (section === 'tasks' && key && tail === 'inboxes' && extra && method === 'GET') {
      const taskId = key;
      const recipient = extra;
      if (parts.length === 6) {
        return json(res, 200, store.inbox(projectId, recipient, 'user', { taskId }));
      }
      if (parts.length === 8 && parts[6] === 'handoffs' && parts[7]) {
        const detail = store.handoff(projectId, recipient, parts[7], 'user', { taskId });
        return json(res, 200, {
          ...detail,
          evidence: detail.evidence.map(ref => evidenceReference(ref, projectId)),
        });
      }
    }
    if (section === 'tasks' && key && !extra) {
      if (!tail) {
        if (method === 'GET') return json(res, 200, store.getTask(projectId, key, 'user'));
        if (method === 'PATCH') return json(res, 200, store.editTask(projectId, key, await readJson(req)));
        if (method === 'DELETE') return json(res, 200, store.setTaskArchived(projectId, key, true, await readJson(req)));
      }
      if (tail === 'restore' && method === 'POST') {
        return json(res, 200, store.setTaskArchived(projectId, key, false, await readJson(req)));
      }
      if (tail === 'goal') {
        if (method === 'GET') return json(res, 200, store.taskGoal(projectId, key));
        if (method === 'PUT' || method === 'DELETE') {
          return json(res, 200, store.setTaskGoal(projectId, key, await readJson(req), { remove: method === 'DELETE' }));
        }
      }
      if (tail === 'timeline' && method === 'GET') return json(res, 200, store.timeline(projectId, key, 'user'));
      if (tail === 'events' && parts.length === 5 && method === 'GET') {
        return streamTimeline(req, res, store, projectId, key, shutdown.signal, () => isOperator(req, bearer));
      }
      if ((tail === 'messages' || tail === 'handoffs') && method === 'POST') {
        const message = await readJson(req);
        if (message.kind === 'quick_dispatch' && tail === 'messages') await connections.refreshWorkspaceRoutes(projectId);
        if (tail === 'handoffs' && message.kind === 'quick_dispatch') {
          throw new HubError(400, 'INVALID_KIND', '群聊快捷派单须通过 messages 接口提交。');
        }
        if (message.requestedModel != null && !hasOperationReceipt(projectId, message.requestId)) {
          store.requireTask(projectId, key, 'user', { active: true });
          const route = modelRoute(projectId, message.recipient);
          if (!validModelId(message.requestedModel)) {
            throw new HubError(400, 'INVALID_MODEL', '指定的模型 ID 格式不正确。');
          }
          if (!offersModel(await modelCapabilities(projectId, route), message.requestedModel)) {
            throw new HubError(409, 'model_unavailable', '当前运行器未确认该模型可用，请刷新模型列表后重试。');
          }
        }
        return json(res, 200, store.send(projectId, key, 'user', message));
      }
      if (tail === 'control' && method === 'POST') {
        const control = await readJson(req);
        if (typeof control.action !== 'string') throw new HubError(400, 'INVALID_ACTION', '缺少有效的操作名。');
        if (control.action === 'expedite') control.action = 'prioritize';
        if (control.action === 'recover' && [...activeRuns.values()].some(run =>
          run.projectId === projectId && run.handoffId === control.handoffId && run.stoppingForAdjustment)) {
          throw new HubError(409, 'WORKFLOW_STOP_IN_PROGRESS', '旧交办仍在停止，请等待运行器确认或进入结果核对。');
        }
        const beforeRoleChange = (task, member, body, options) => taskPermissions.beforeRoleChange(task, member, body, options);
        if (control.action === 'defer_workflow_message') {
          return json(res, 200, deferWorkflowMessage(store, execution, projectId, key, control));
        }
        if (control.action === 'revise_completed_workflow') {
          return json(res, 200, reviseCompletedWorkflow(store, execution, projectId, key, control, beforeRoleChange));
        }
        if (control.action === 'retarget_workflow' && control.requestedModel != null &&
            !hasOperationReceipt(projectId, control.requestId)) {
          if (!validModelId(control.requestedModel) || !MEMBERS.has(control.recipient)) {
            throw new HubError(400, 'INVALID_MODEL', '请选择该助手可用的模型。');
          }
          store.requireTask(projectId, key, 'user', { active: true });
          await connections.refreshWorkspaceRoutes(projectId);
          await requireAvailableModel(projectId, control.recipient, control.requestedModel);
        }
        let result;
        switch (control.action) {
          case 'request_workflow_assistance':
            result = requestWorkflowAssistance(store, execution, projectId, key, control);
            break;
          case 'adopt_workflow_assistance':
            result = adoptWorkflowAssistance(store, execution, projectId, key, control);
            break;
          case 'stop_waiting_for_workflow_assistance':
            result = stopWaitingForWorkflowAssistance(store, execution, projectId, key, control);
            break;
          default:
            result = execution.control(projectId, key, 'user', control, { beforeRoleChange });
        }
        const workflow = result.stopHandoffId && execution.workflow(projectId, key);
        const stoppingHandoffId = workflow?.status === 'stopping'
          ? JSON.parse(workflow.metadata).pendingAdjustment?.handoffId : null;
        for (const run of activeRuns.values()) {
          if (run.projectId !== projectId) continue;
          if (run.handoffId === result.stopHandoffId && run.handoffId === stoppingHandoffId) {
            run.stoppingForAdjustment = true;
            run.controller.abort();
          } else if (control.action === 'withdraw_handoff' && result.status === 'cancelled' && run.handoffId === result.handoffId) {
            run.controller.abort();
          }
        }
        return json(res, 200, result);
      }
      if (tail === 'evidence' && method === 'POST') {
        const { id, name, mimeType, mediaType, inputVersion, contentBase64 } = await readJson(req);
        const file = store.publishEvidence({ projectId, taskId: key, id, name, inputVersion,
          mediaType: mediaType ?? mimeType, bytes: evidenceBytes(contentBase64) });
        const { bytes, ...metadata } = file;
        return json(res, 201, evidenceReference(metadata, projectId));
      }
      if (tail === 'runs' && method === 'GET') {
        return json(res, 200, execution.runsFor(projectId, key));
      }
      if (tail === 'sessions' && method === 'GET') {
        return json(res, 200, execution.taskSessions(projectId, key, connections.binding(projectId)?.directory));
      }
      if (tail === 'models' && method === 'GET') {
        store.requireTask(projectId, key, 'user');
        return json(res, 200, await memberCapabilities(projectId, url));
      }
      if (tail === 'models' && method === 'PATCH') {
        const update = await readJson(req);
        store.requireTask(projectId, key, 'user', { active: true });
        const models = normalizeMemberModels({ [update.member]: update.model });
        if (update.model != null && !hasOperationReceipt(projectId, update.requestId)) {
          await connections.refreshWorkspaceRoutes(projectId);
          await requireAvailableModel(projectId, update.member, models[update.member]);
        }
        return json(res, 200, store.setTaskMemberModel(projectId, key, update));
      }
      if (tail === 'metrics' && method === 'GET') return json(res, 200, execution.metrics(projectId, key));
      if (tail === 'workflow' && method === 'GET') {
        const task = store.requireTask(projectId, key, 'user');
        const workflow = execution.workflow(projectId, key);
        if (!workflow) return json(res, 200, null);
        const state = execution.workflowContext(workflow, { operator: true });
        const finalArtifact = state.status === 'completed' && state.artifactVersion
          ? store.evidenceRef(projectId, state.artifactVersion) : null;
        return json(res, 200, {
          ...state, inputVersion: task.input_version, finalArtifact,
          assistance: workflowAssistanceList(store, projectId, key, state.workflowId, task.input_version),
          deferredMessages: store.deferredWorkflowMessages(task, state.workflowId),
          revisionHistory: workflowRevisionHistory(store, projectId, key),
        });
      }
      if (tail === 'goal' && method === 'PATCH') {
        return json(res, 200, store.updateGoal(projectId, key, 'user', await readJson(req)));
      }
    }
    if (section === 'inboxes' && key && method === 'GET') {
      if (!tail) return json(res, 200, store.inbox(projectId, key, 'user'));
      if (tail === 'handoffs' && extra && (!more || more === 'receipts')) {
        const detail = store.handoff(projectId, key, extra, 'user');
        if (more) return json(res, 200, execution.receiptHistory(projectId, extra));
        return json(res, 200, { ...detail, evidence: detail.evidence.map(ref => evidenceReference(ref, projectId)) });
      }
    }
    if (section === 'operations' && key && !tail && method === 'GET') {
      return json(res, 200, store.operationReceipt(projectId, 'user', key));
    }
    if (section === 'evidence' && key && !tail && method === 'GET') {
      const { bytes, ...metadata } = store.evidence(projectId, key, 'user');
      if (url.searchParams.get('download') === '1') {
        const name = encodeURIComponent(metadata.name).replace(/['()*]/g, char =>
          `%${char.charCodeAt(0).toString(16)}`);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${name}`, 'Content-Length': bytes.length });
        return res.end(bytes);
      }
      const isText = /^(text\/|application\/(?:json|xml))/.test(metadata.mimeType);
      const contentPreview = isText ? bytes.subarray(0, 64000).toString('utf8') : '';
      return json(res, 200, { ...evidenceReference(metadata, projectId), contentPreview,
        lineCount: contentPreview ? contentPreview.replace(/\r?\n$/, '').split(/\r?\n/).length : 0,
        fetchedAt: new Date().toISOString(),
        downloadEndpoint: `${evidenceEndpoint(projectId, key)}?download=1` });
    }
    throw new HubError(404, 'NOT_FOUND', '接口不存在。');
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
      throw new HubError(403, 'ORIGIN_FORBIDDEN', '请从本机 Hub 地址访问。');
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HubError(400, 'INVALID_URL', '请求地址无效。');
    if (closing) throw new HubError(503, 'HUB_SHUTTING_DOWN', '本机 Hub 正在关闭。');
    const url = new URL(req.url, origin);
    const path = url.pathname;
    const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

    if (req.method === 'GET' && (path === '/health' || path === '/api/v1/health')) {
      return json(res, 200, { status: 'ok', version: VERSION });
    }
    if (path === '/open' && req.method === 'GET') {
      if (!matchesSecret(url.searchParams.get('token'), operatorToken)) {
        throw new HubError(401, 'AUTH_REQUIRED', '启动链接无效，请使用 Hub 终端给出的链接。');
      }
      const session = token();
      const maxAge = 12 * 60 * 60;
      const now = Date.now();
      for (const [key, expires] of sessions) if (expires < now) sessions.delete(key);
      sessions.set(session, now + maxAge * 1000);
      const destination = url.searchParams.get('view') === 'chat'
        ? `/chat.html?project=${DAILY_ROOM}` : '/?source=hub';
      res.writeHead(303, { Location: destination,
        'Set-Cookie': `${cookieName()}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` });
      return res.end();
    }
    if (path === '/mcp') {
      const identity = runTokens.get(bearer) ?? persistentTokens.get(bearer);
      if (!identity) throw new HubError(401, 'AUTH_REQUIRED', 'MCP 连接须提供助手凭证。');
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        throw new HubError(405, 'METHOD_NOT_ALLOWED', '这个 MCP 地址使用单次 JSON 响应。');
      }
      const disconnected = new AbortController();
      const cancel = () => disconnected.abort();
      res.once('close', cancel);
      let reply;
      try {
        const signals = [shutdown.signal, disconnected.signal, ...(identity.signal ? [identity.signal] : [])];
        reply = await mcpResponse(await readJson(req), { ...identity, signal: AbortSignal.any(signals) }, store, execution, chat, taskPermissions);
      } finally {
        res.off('close', cancel);
      }
      if (res.destroyed) return;
      if (reply === null) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, 200, reply);
    }
    if (path.startsWith('/api/v1/')) {
      if (!isOperator(req, bearer)) throw new HubError(401, 'AUTH_REQUIRED', '请先从 Hub 启动链接打开控制台。');
      let parts;
      try {
        parts = path.slice('/api/v1/'.length).split('/').map(decodeURIComponent);
      } catch {
        throw new HubError(400, 'INVALID_URL', '请求地址无效。');
      }
      return operatorApi(req, res, parts, url, bearer);
    }
    if (req.method === 'GET' && await serveFrontend(res, frontend, path)) return;
    if (path === '/' && req.method === 'GET') {
      return json(res, 503, { code: 'FRONTEND_NOT_BUILT', message: 'Hub 已启动，控制台尚无可用构建。' });
    }
    throw new HubError(404, 'NOT_FOUND', '接口不存在。');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (error instanceof HubError || error instanceof WorkflowPolicyError) {
        return json(res, error.status ?? error.statusCode ?? 400,
          { code: error.code, message: error.message, current: error.current ?? error.details });
      }
      reportError(error);
      return json(res, 500, { code: 'INTERNAL_ERROR', message: 'Hub 未能完成这次操作。' });
    });
  });
  try {
    await new Promise((done, fail) => {
      server.once('error', fail);
      server.listen(port, HOST, () => { server.removeListener('error', fail); done(); });
    });
  } catch (error) {
    closeStore();
    throw error;
  }
  origin = `http://${HOST}:${server.address().port}`;
  try {
    execution.recoverInterrupted();
    if (casualResponder) casualWorker = startCasualWorker(chat, casualResponder, { reportError });
  } catch (error) {
    await new Promise(done => server.close(done));
    closeStore();
    throw error;
  }

  const capabilitiesCache = new Map();
  const offersModel = (capabilities, model) => capabilities?.probed === true &&
    capabilities.switchSupported === true && capabilities.candidates?.includes(model);

  function hasOperationReceipt(projectId, requestId) {
    try { return Boolean(store.operationReceipt(projectId, 'user', requestId)); }
    catch (error) {
      if (error instanceof HubError && error.code === 'OPERATION_NOT_FOUND') return false;
      throw error;
    }
  }

  async function memberCapabilities(projectId, url) {
    const member = url.searchParams.get('member') ?? 'antigravity';
    if (!ASSISTANTS.includes(member)) throw new HubError(400, 'INVALID_MEMBER', '请选择项目中的助手。');
    store.requireProject(projectId, member);
    await connections.refreshWorkspaceRoutes(projectId);
    return modelCapabilities(projectId, modelRoute(projectId, member));
  }

  async function requireAvailableModel(projectId, member, model) {
    store.requireProject(projectId, member, { active: true });
    if (!offersModel(await modelCapabilities(projectId, modelRoute(projectId, member)), model)) {
      throw new HubError(409, 'model_unavailable', `${ASSISTANT_NAMES[member]}当前无法使用模型 ${model}，请刷新模型列表后重试。`);
    }
  }

  function modelRoute(projectId, recipient) {
    if (!ASSISTANTS.includes(recipient)) return null;
    if (!integrations) {
      return !runner?.handoffId && (runner?.members ?? ['antigravity']).includes(recipient) &&
        typeof runner?.probe === 'function' ? { runner, member: recipient, directory: null, nativeProjectId: null } : null;
    }
    const selected = integrations.runners[recipient];
    if (typeof selected?.probe !== 'function') return null;
    const connection = connections.view(projectId);
    const app = connection.apps.find(entry => entry.member === recipient && entry.runnable);
    if (!app) return null;
    return { runner: selected, member: recipient, directory: connection.directory,
      nativeProjectId: app.state === 'linked' ? app.nativeProjectId : null };
  }

  function capabilityEntry(projectId, route) {
    const cached = route && capabilitiesCache.get(`${projectId}:${route.member}`);
    return cached && cached.runner === route.runner && cached.directory === route.directory &&
      cached.nativeProjectId === route.nativeProjectId ? cached : null;
  }

  function cachedModelCapabilities(projectId, route) {
    const cached = capabilityEntry(projectId, route);
    return cached && Date.now() - cached.at < 60_000 ? cached.payload : null;
  }

  async function modelCapabilities(projectId, route) {
    if (!route) {
      return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: null,
        switchSupported: false, managed: false,
        note: '当前运行器仅支持客户端默认模型。' };
    }
    const cached = cachedModelCapabilities(projectId, route);
    if (cached) return cached;
    const pending = capabilityEntry(projectId, route)?.pending;
    if (pending) return pending;
    const key = `${projectId}:${route.member}`;
    const entry = { ...route, pending: probeModelCapabilities(projectId, route) };
    capabilitiesCache.set(key, entry);
    try {
      const payload = await entry.pending;
      if (payload.probed && capabilitiesCache.get(key) === entry) {
        capabilitiesCache.set(key, { ...route, payload, at: Date.now() });
      }
      return payload;
    } finally {
      if (capabilitiesCache.get(key) === entry) capabilitiesCache.delete(key);
    }
  }

  async function probeModelCapabilities(projectId, route) {
    const probeRoot = join(runtimeRoot, '.capabilities-probe');
    let probeDir;
    try {
      await mkdir(probeRoot, { recursive: true });
      probeDir = await mkdtemp(join(probeRoot, `${route.member}-`));
      const probed = await route.runner.probe({ projectId, member: route.member, nativeProjectId: route.nativeProjectId,
        workDir: probeDir, workspaceDir: route.directory, timeoutMs: 20_000 });
      // 仅保留脱敏字段（模型 ID/枚举/布尔），不回传路径、CLI 参数或 stderr
      const payload = {
        probed: probed.probed === true,
        authStatus: typeof probed.authStatus === 'string' && /^[a-z][a-z_]{0,31}$/.test(probed.authStatus)
          ? probed.authStatus : 'unknown',
        defaultModel: validModelId(probed.defaultModel) ? probed.defaultModel : null,
        candidates: Array.isArray(probed.candidates) ? probed.candidates.filter(validModelId) : null,
        switchSupported: typeof probed.switchSupported === 'boolean' ? probed.switchSupported : null,
        managed: true,
        note: typeof probed.note === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(probed.note) ? probed.note
          : probed.note ? 'probe_failed' : null,
      };
      return payload;
    } catch {
      return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: null,
        switchSupported: null, managed: true,
        note: '能力探测失败，仅保证系统默认派发可用。' };
    } finally {
      if (probeDir) await rm(probeDir, { recursive: true, force: true }).catch(reportError);
    }
  }

  function dispatch() {
    if (closing || !(runner || integrations) || (!integrations && activeRuns.size > 0)) return;
    const runningMembers = new Set([...activeRuns.values()].map(run => run.member));
    const job = execution.reserveDispatch(integrations ? {
      members: Object.keys(integrations.runners).filter(member => !runningMembers.has(member)),
      eligible: item => connections.eligible(item) && (integrations.runners[item.recipient].supports?.(item) ?? true),
    } : { members: runner.members ?? ['antigravity'], handoffId: runner.handoffId });
    if (!job) return;
    const selectedRunner = integrations?.runners[job.recipient] ?? runner;
    const boundDirectory = integrations ? connections.binding(job.projectId)?.directory : null;
    const connection = integrations
      ? connections.view(job.projectId).apps.find(app => app.member === job.recipient)
      : null;
    const nativeProjectId = connection?.state === 'linked' ? connection.nativeProjectId : null;
    const credential = token();
    const controller = new AbortController();
    const workDir = join(runtimeRoot, job.runId);
    const sessionProvider = selectedRunner.taskSessionProvider;
    const activeRun = {
      controller, projectId: job.projectId, member: job.recipient, handoffId: job.handoffId, stoppingForAdjustment: false,
    };
    let reportedStart = false;
    let invokedRunner = false;
    activeRun.promise = Promise.resolve().then(async () => {
      const taskPermissionsManaged = taskPermissions.requiresManagedRuntime(job.projectId, job.taskId);
      const supportsTaskPermissions = selectedRunner.supportsTaskPermissions !== false;
      if (taskPermissionsManaged && !supportsTaskPermissions) {
        return execution.markDispatchFailed(job.runId, 'provider_task_permissions_unsupported');
      }
      if (job.requestedModel) {
        const route = modelRoute(job.projectId, job.recipient);
        if (!route || route.runner !== selectedRunner ||
            !offersModel(await modelCapabilities(job.projectId, route), job.requestedModel)) {
          return execution.markDispatchFailed(job.runId, 'model_unavailable');
        }
      }
      await mkdir(workDir, { recursive: true });
      let workspaceDir;
      if (boundDirectory || selectedRunner.usesProjectDirectory) {
        const workspaceLabel = boundDirectory ?? store.requireProject(job.projectId).workspace_label;
        if (isAbsolute(workspaceLabel) && await stat(workspaceLabel).then(info => info.isDirectory(), () => false)) {
          workspaceDir = workspaceLabel;
        }
      }
      if (boundDirectory && store.projectWorkspace(job.projectId) && !(await directoryStillMatches(boundDirectory))) {
        return execution.markDispatchFailed(job.runId, 'provider_executable_or_workspace_missing');
      }
      const workspace = boundDirectory && workspaceDir
        ? { registeredDirectory: boundDirectory, launchDirectory: workspaceDir }
        : undefined;
      const taskTitle = workspace ? store.requireTask(job.projectId, job.taskId, 'user').title : undefined;
      const existingSession = execution.confirmedTaskSession(job.projectId, job.taskId, job.recipient);
      if (existingSession && !sessionProvider) {
        return execution.markDispatchFailed(job.runId, 'provider_session_resume_unsupported');
      }
      if (sessionProvider && !workspaceDir) {
        return execution.markDispatchFailed(job.runId, 'provider_executable_or_workspace_missing');
      }
      const resumeSession = sessionProvider && workspaceDir
        ? execution.resumeTaskSession(job, sessionProvider, workspaceDir) : null;
      const resetToClientDefault = !job.requestedModel && resumeSession?.model_override_active === 1;
      const recordSession = metadata => {
        if (sessionProvider && workspaceDir) execution.recordTaskSession(job, sessionProvider, workspaceDir, metadata);
      };
      if (controller.signal.aborted) return execution.markDispatchEnded(job.runId, { state: 'cancelled', stopConfirmed: true });
      if (boundDirectory && !workspaceDir) {
        return execution.markDispatchFailed(job.runId, 'provider_executable_or_workspace_missing');
      }
      runTokens.set(credential, { member: job.recipient, run: { ...job, supportsTaskPermissions }, workspace, signal: controller.signal });
      invokedRunner = true;
      const result = await selectedRunner.run({ ...job, taskTitle, taskPermissionsManaged, mcpUrl: `${origin}/mcp`, mcpToken: credential, workDir, workspaceDir, nativeProjectId,
          ...(resumeSession && { resumeSessionId: resumeSession.external_id, resumeNativeProjectId: resumeSession.native_project_id }),
          ...(resetToClientDefault && { resetToClientDefault: true }) }, {
          signal: controller.signal,
          requestApproval: integrations ? prompt => approvals.request(job, { ...prompt,
            signal: prompt.signal ? AbortSignal.any([controller.signal, prompt.signal]) : controller.signal,
          }) : undefined,
          hasAcceptedReceipt() {
            return Boolean(store.db.prepare(`SELECT 1 FROM execution_receipt_history receipts
              JOIN execution_claims claims USING(claim_id)
              WHERE claims.run_id=? AND receipts.handoff_id=? AND receipts.accepted=1`).get(job.runId, job.handoffId));
          },
          onSession: recordSession,
          onStarted(metadata) {
            reportedStart = true;
            if (metadata?.externalRunId) recordSession(metadata);
            if (resetToClientDefault && metadata?.externalRunId === resumeSession.external_id &&
                validModelId(metadata.effectiveModel ?? metadata.model)) {
              execution.setSessionModelOverride(resumeSession, 0);
            }
            return execution.markStarted(job.runId, metadata);
          },
          onEvent(event) {
            if (event?.type === 'approval') execution.recordApproval?.(job.runId, event);
            if (event?.type === 'approval_result') execution.recordApprovalDecision(job.runId, event);
            if (event?.type === 'tool_blocked' && !controller.signal.aborted) {
              taskPermissions.recordToolBlock(execution.getHandoff(job.projectId, job.handoffId), job.recipient, event.tool, event.reason);
            }
          },
        });
      const saved = sessionProvider && execution.confirmedTaskSession(job.projectId, job.taskId, job.recipient);
      if (saved && result.externalRunId && result.externalRunId !== saved.external_id) {
        return execution.markDispatchFailed(job.runId, 'provider_task_session_conflict', { uncertain: true });
      }
      execution.recordNativeProjectLink(job.runId, result);
      const linkSession = integrations?.sessionLinks?.[job.recipient];
      if (linkSession && workspace && result.externalRunId && !controller.signal.aborted) {
        // The DeepSeek Desktop rename path opens a persistent writer and prevents the next ACP resume.
        const link = await linkSession({ projectId: job.projectId, workspaceDir, sessionId: result.externalRunId,
          taskTitle: sessionProvider === 'deepseek-harness-acp' ? undefined : taskTitle,
          signal: controller.signal }).catch(() => null);
        if (link?.state === 'linked' && link.nativeProjectId) {
          connections.saveApp(job.projectId, job.recipient, link);
          execution.recordNativeProjectLink(job.runId, { nativeProjectId: link.nativeProjectId, nativeProjectLinked: true });
        }
      }
      const receiptOnlyExit = sessionProvider === 'antigravity-native' || result.launchMode === 'deepseek_desktop_bridge';
      const confirmedStop = result.stopConfirmed === true ||
        (!receiptOnlyExit && result.stopConfirmed !== false && ['finished', 'completed'].includes(result.state));
      if (activeRun.stoppingForAdjustment && !confirmedStop) {
        // Some adapters can close their listener without confirming the provider's turn has ended.
        return execution.markDispatchEnded(job.runId, {
          ...result, state: 'needs_review', stopConfirmed: false,
          reason: '运行器未能确认旧交办已停止，请核对工作区和客户端。',
        });
      }
      if (result.state === 'blocked' || result.state === 'awaiting_approval') {
        if (['codex-app-server', 'deepseek-harness-acp'].includes(sessionProvider) && resumeSession &&
          !reportedStart && !result.externalRunId &&
          !controller.signal.aborted && result.state === 'blocked' && result.reason === 'provider_session_busy' &&
          execution.deferBusySession(job.runId, result.sessionBusyOrigin)) return;
        const waiting = result.state === 'awaiting_approval' || result.reason === 'provider_approval_required';
        const sidecarRejectedBeforeSend = sessionProvider === 'antigravity-native' && result.state === 'blocked' &&
          ['native_sidecar_resume_unavailable', 'native_sidecar_conversation_mismatch',
            'native_sidecar_conversation_busy'].includes(result.reason);
        execution.markDispatchFailed(job.runId, result.reason ?? '运行器未能启动。', {
          awaitingApproval: waiting, uncertain: reportedStart && !sidecarRejectedBeforeSend,
        });
      } else {
        execution.markDispatchEnded(job.runId, result);
      }
    }).catch(error => {
      const uncertain = reportedStart || (activeRun.stoppingForAdjustment && invokedRunner);
      if (error instanceof HubError && error.code.startsWith('provider_task_session_')) {
        return execution.markDispatchFailed(job.runId, error.code, { uncertain });
      }
      reportError(error);
      execution.markDispatchFailed(job.runId, '运行器中断，请核对本轮运行。', { uncertain });
    }).finally(() => {
      runTokens.delete(credential);
      activeRuns.delete(job.runId);
    });
    activeRuns.set(job.runId, activeRun);
  }

  if (autoDispatch && (runner || integrations)) {
    polling = setInterval(() => { try { dispatch(); } catch (error) { reportError(error); } }, 400);
  }

  async function drainAndClose() {
    clearInterval(polling);
    shutdown.abort();
    const jobs = [...activeRuns.values()];
    for (const { controller } of jobs) controller.abort();
    const requests = new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
    const drainDeadline = setTimeout(() => server.closeAllConnections(), 2_000);
    drainDeadline.unref();
    try {
      const results = await Promise.allSettled([requests, connections.drain(), casualWorker?.close(), ...jobs.map(job => job.promise)]);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      clearTimeout(drainDeadline);
      closeStore();
    }
  }

  function close() {
    if (!closePromise) {
      closing = true;
      closePromise = drainAndClose();
    }
    return closePromise;
  }

  return {
    origin, operatorUrl: `${origin}/open?token=${operatorToken}`, store, execution, chat, dispatch, close,
  };
}

async function main() {
  const live = process.argv.includes('--live');
  const chatLive = process.argv.includes('--chat-live');
  const daily = chatLive || process.argv.includes('--chat');
  const filename = resolve(process.env.OUR_FUTURE_DB ?? join(HERE, 'data', 'hub.sqlite'));
  const assistantTokens = Object.fromEntries([...MEMBERS].flatMap(member => {
    const value = process.env[`OUR_FUTURE_${member.toUpperCase()}_TOKEN`];
    return value ? [[member, value]] : [];
  }));
  let runner = null;
  let integrations = null;
  let testSandboxExecutable = process.env.OUR_FUTURE_TEST_SANDBOX_EXE;
  let testSandboxHome;
  if (live) {
    runner = (await import('./runtime/index.mjs')).createRuntimeFromEnvironment();
  } else {
    const loadLocalConfig = suffix => readFile(`${filename}.${suffix}.json`, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const connected = await loadLocalConfig('integrations');
    if (connected !== null) {
      const { createProjectIntegrations } = await import('./runtime/project-integrations.mjs');
      const config = JSON.parse(connected);
      integrations = await createProjectIntegrations(config, process.env, { filename });
      testSandboxExecutable ??= config.codex?.executable;
      testSandboxHome = testSandboxExecutable === config.codex?.executable ? config.codex?.desktop?.codexHome : undefined;
    } else {
      const codexConfig = await loadLocalConfig('codex');
      if (codexConfig !== null) {
        const { createCodexRunner } = await import('./runtime/codex-runner.mjs');
        const { executable, handoffId } = JSON.parse(codexConfig);
        if (typeof handoffId !== 'string' || !handoffId.trim()) {
          throw new Error('Codex 接入试跑须指定一条既有交办。');
        }
        runner = createCodexRunner({ executable, handoffId });
      }
    }
  }
  let casualResponder = null;
  if (chatLive) {
    const { createGeminiChatResponder } = await import('./casual-runner.mjs');
    try {
      casualResponder = createGeminiChatResponder(process.env, { userDefaults: process.argv.includes('--user-defaults') });
    } catch (error) {
      console.error(`Antigravity 自动回复暂不可用。已连接的助手仍可回复。\n${error.message}`);
    }
  }
  const hub = await startHub({ filename, assistantTokens, runner, integrations, casualResponder,
    localRuntime: { sandboxExecutable: testSandboxExecutable, sandboxHome: testSandboxHome },
    testLauncher: createWindowsProjectTestLauncher(testSandboxExecutable, { codexHome: testSandboxHome }),
    port: Number(process.env.OUR_FUTURE_PORT ?? 4318),
    executionOptions: { maximumAutomaticStarts: limitFromEnvironment('OUR_FUTURE_AUTO_START_LIMIT', 10),
      reviewReturnLimit: limitFromEnvironment('OUR_FUTURE_REVIEW_RETURN_LIMIT', 2) },
    frontendDir: join(HERE, '..', 'frontend', 'dist') });
  const stop = async () => { try { await hub.close(); } catch (error) { console.error(error); process.exitCode = 1; } };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let operatorUrl = hub.operatorUrl;
  if (daily) {
    try {
      try { hub.store.requireProject(DAILY_ROOM); }
      catch (error) {
        if (error.code !== 'PROJECT_NOT_FOUND') throw error;
        hub.store.registerProject({ projectId: DAILY_ROOM, title: '日常群聊' });
      }
      operatorUrl += '&view=chat';
    } catch (error) { await hub.close(); throw error; }
  }
  console.log(`Our Future Hub ${VERSION} · ${hub.origin}`);
  console.log(JSON.stringify({ type: 'hub_ready', version: VERSION, origin: hub.origin, operatorUrl }));
  console.log(`${daily ? '日常群聊启动链接' : '控制台启动链接'} ${operatorUrl}`);
  if (daily && process.platform === 'win32' && process.argv.includes('--open-browser')) {
    const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', operatorUrl], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    browser.once('error', () => console.error('请复制上方启动链接到本机浏览器。'));
    browser.unref();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
