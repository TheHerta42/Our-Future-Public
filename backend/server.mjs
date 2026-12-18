import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ASSISTANTS, ASSISTANT_NAMES, DAILY_ROOM, HubStore, HubError, normalizeMemberModels, normalizeMemberEfforts } from './store.mjs';
import { advertisedEfforts, offersEffort } from './reasoning.mjs';
import { createStation } from './station.mjs';
import { edition as stationEdition } from '../relay-kit/core.mjs';
import { localStationConfig } from './station-service.mjs';
import { HubExecution } from './execution.mjs';
import { stageModelEntries, stageEffortEntries } from './workflow-models.mjs';
import { teamCommand, teamView, teamModelEntries, teamDispatch, planDelivery } from './team.mjs';
import { projectRosters,changeRoster } from './team-staffing.mjs';
import { canScheduleTeam, assignmentTeam } from './team-scheduling.mjs';
import { mcpResponse } from './rpc.mjs';
import { createGeminiDriver, containsSensitiveContent } from './runtime/gemini-web-driver.mjs';
import { parallelPlan, dispatchParallel } from './parallel-dispatch.mjs';
import { createGeminiMemberRunner } from './runtime/gemini-member-runner.mjs';
import { createGeminiReadback } from './gemini-readback.mjs';
import { readPrefix } from './runtime/gemini-read-prefix.mjs';
import { inspectGeminiAccount, openGeminiBrowserWindow, resolveGeminiBrowserSpec } from './runtime/gemini-cdp.mjs';
import { WorkflowPolicyError } from './workflow.mjs';
import { adoptWorkflowAssistance, requestWorkflowAssistance, stopWaitingForWorkflowAssistance,
  workflowAssistanceList } from './workflow-assistance.mjs';
import { deferWorkflowMessage, reviseCompletedWorkflow, workflowRevisionHistory, WORKFLOW_REVISION_SCHEMA } from './workflow-revisions.mjs';
import { CasualChat } from './casual-chat.mjs';
import { startCasualWorker } from './casual-runner.mjs';
import { streamOperatorNotices, streamTimeline } from './timeline-stream.mjs';
import { WorkBuddyDeliveries } from './workbuddy-deliveries.mjs';
import { startLocalWorkBuddy } from './workbuddy-local.mjs';
import { createWorkBuddyClientLauncher } from './workbuddy-launcher.mjs';
import { createMemberStatusReporter } from './member-status.mjs';
import { DESKTOP_MEMBERS, DESKTOP_MEMBER_NAMES, isDesktopMember, isDesktopModelId } from './desktop-members.mjs';
import { createWorkbenchApprovals, ProjectConnections } from './workbench.mjs';
import { directoryStillMatches, WorkspaceCatalog } from './workspaces.mjs';
import { directoryKey } from './runtime/deepseek-native-plugin/directory-grants.js';
import { TaskPermissions } from './task-permissions.mjs';
import { createWindowsProjectTestLauncher } from './project-operations.mjs';
import { isModelId as validModelId } from './model-id.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = '1.0.0';
const HOST = '127.0.0.1';
const MAX_BODY = 3 * 1024 * 1024;
const COOKIE_NAME = 'our_future_console';
const MEMBERS = new Set(ASSISTANTS);
const runExecutable = promisify(execFile);
const INSTALL_ROOT = join(HERE, '..');
const PICKER_ELECTRON = join(INSTALL_ROOT, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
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

function matchesSecret(value, reference) {
  if (typeof value !== 'string' || typeof reference !== 'string') return false;
  const actual = Buffer.from(value);
  const expected = Buffer.from(reference);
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

async function seedDemo(store) {
  const fixture = await readFile(join(HERE, 'fixtures', 'ledger-v1.csv'));
  const alternate = Buffer.from(fixture.toString('utf8').replace(/\b18\b/, '19'));
  for (const [projectId, content] of [['ledger-demo', fixture], ['ledger-other', alternate]]) {
    store.registerProject({ projectId, title: '核账示例', description: '核对固定版本的金额明细',
      workspaceLabel: projectId === 'ledger-demo' ? '日常验收' : '项目隔离验收',
      members: ['codex', 'antigravity', 'deepseek'] });
    store.createTask({ projectId, taskId: 'check-totals', title: '核对两笔金额',
      goal: '读取已登记的原表并回传笔数、逐笔金额和合计。', initiator: 'codex' });
    store.publishEvidence({ projectId, taskId: 'check-totals', inputVersion: 'v1',
      id: 'ledger-v1', name: 'ledger-v1.csv', mediaType: 'text/csv', bytes: content });
  }
  store.createTask({ projectId: 'ledger-demo', taskId: 'notes', title: '整理复核说明',
    goal: '在核账完成后整理一段复核说明。', initiator: 'codex' });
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
  demo = false, runner = null, integrations = null, autoDispatch = Boolean(runner || integrations), runRoot = null, executionOptions,
  casualResponder = null, casualGraceMs, casualTimeoutMs,
  reportError = error => console.error(error), pickDirectory = pickWindowsDirectory, testLauncher = null,
  localRuntime = {}, workBuddy = null, geminiBrowser, geminiDownloadDir, geminiMember = false,
  memberStatusOptions = {}, stationOptions = {},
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
  const chatResponders = Array.isArray(casualResponder) ? casualResponder : casualResponder ? [casualResponder] : [];
  let connections;
  let taskPermissions;
  let gemini;
  let workBuddyBridge;
  let workBuddyLocal;
  let workBuddyClientLauncher;
  let memberStatus;
  let station;
  const workBuddyDeliveries = new Map();
  const workspaces = new WorkspaceCatalog(store);
  const shutdown = new AbortController();
  const approvals = createWorkbenchApprovals();
  const runtimeRoot = runRoot ?? join(filename === ':memory:' ? HERE : dirname(resolve(filename)), 'runs');
  function closeStore() {
    try { releaseDatabase?.(); } finally { store.close(); }
  }
  try {
    releaseDatabase = acquireDatabase(store);
    chat = new CasualChat(store, { responders: chatResponders, manualMembers: Object.keys(assistantTokens) });
    execution = new HubExecution(store, executionOptions);
    store.db.exec(WORKFLOW_REVISION_SCHEMA);
    if (geminiMember) {
      integrations = { ...integrations, adapters: { ...integrations?.adapters,
        gemini: async () => ({ state: 'session_ready', detail: '通过专用浏览器接单，项目文件操作由 Hub 核验。' }) },
        runners: { ...integrations?.runners, gemini: createGeminiMemberRunner({ driver: () => gemini,
          account: job => store.requireTask(job.projectId, job.taskId, 'gemini').gemini_slot }) } };
    }
    // A local, permission-only setup may supply protected paths with no
    // native runners. Reading an authorized attachment still needs a roster.
    if (integrations && integrations.runners == null) integrations = { ...integrations, runners: {} };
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
    protectedPaths.push(join(HERE,'..','desktop','station-settings'));
    if (stationOptions.serviceConfig?.root) {
      protectedPaths.push(join(stationOptions.serviceConfig.root,'.local'));
      // Some Windows sandbox versions prepare missing protected paths as
      // directories. Do not turn a future settings file into a directory.
      const relayConfig=join(stationOptions.serviceConfig.root,'relay.config.json');
      if (existsSync(relayConfig)) protectedPaths.push(relayConfig);
    }
    protectedPaths.push(
      join(INSTALL_ROOT, 'workspace', 'gemini-downloads'), join(INSTALL_ROOT, 'backend', 'runtime', 'deepseek-native-plugin'));
    if (process.env.LOCALAPPDATA) {
      for (const directory of ['WorkBuddy', 'WorkBuddy International']) {
        protectedPaths.push(join(process.env.LOCALAPPDATA, 'Our Future', directory));
      }
    }
    if (workBuddy) {
      const { executable, stateDir } = workBuddy.local ?? {};
      protectedPaths.push(...[workBuddy.keyPath, workBuddy.certPath, stateDir].filter(path => typeof path === 'string' && isAbsolute(path)));
      if (typeof executable === 'string' && isAbsolute(executable)) protectedPaths.push(dirname(executable));
    }
    if (filename !== ':memory:') {
      const database = resolve(filename);
      protectedPaths.push(database, ...['-wal', '-shm', '-journal', '.integrations.json', '.codex.json', '.gemini-web.json'].map(suffix => database + suffix));
    }
    const databaseDirectory = filename !== ':memory:' && dirname(resolve(filename));
    taskPermissions = new TaskPermissions({ store, execution, connections, approvals, protectedPaths, testLauncher,
      localRuntime: { ...localRuntime, ...(databaseDirectory && { databaseDirectory }) } });
    gemini = createGeminiDriver({ store, execution, approvals, permissions: taskPermissions, filename, runRoot: runtimeRoot,
      browser: geminiBrowser, downloadDir: geminiDownloadDir });
    store.delegation.chat = chat;
    store.delegation.activeSlot = () => gemini.slot().activeSlot;
    store.delegation.available = (project, task, member) => {
      if (isDesktopMember(member)) return !workBuddyLocal?.blocked(project,member) &&
        !taskPermissions.requiresManagedRuntime(project,task);
      if (!integrations) return Boolean(assistantTokens[member] || runner?.members?.includes(member));
      const target = integrations.runners[member];
      if (!target || target.supportsTaskPermissions === false && taskPermissions.requiresManagedRuntime(project,task)) return false;
      return connections.eligible({project_id:project,recipient:member,handoff_rowid:Number.MAX_SAFE_INTEGER});
    };
    await gemini.recover();
    if (demo) await seedDemo(store);
    await workspaces.importProjects();
  } catch (error) {
    closeStore();
    throw error;
  }

  const sessions = new Map();
  const runTokens = new Map();
  const activeRuns = new Map();
  const geminiReadback=createGeminiReadback({store,execution,runRoot:runtimeRoot,active:id=>activeRuns.has(id)});
  store.hasGeminiReceipt=geminiReadback.available;
  store.hasGeminiReadPrefix=(handoff,runId)=>!activeRuns.has(runId) && !!readPrefix(store.db,runtimeRoot,handoff,runId);
  store.delegation.stopRuns = handoffs => {
    for (const job of activeRuns.values()) if (handoffs.includes(job.handoffId)) job.controller.abort();
  };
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

  function serviceInfo() {
    const open = store.db.prepare(`SELECT count(*) AS n FROM execution_runs
      WHERE ended_at IS NULL AND state IN ('starting','running','closing','waiting_approval')`).get().n;
    const chatJobs = store.db.prepare(`SELECT count(*) AS n FROM chat_messages
      WHERE status='claimed' OR (status='open' AND automatic_epoch=?)`).get(chat.epoch).n;
    const review = store.db.prepare("SELECT count(*) AS n FROM execution_runs WHERE ended_at IS NULL AND state='reconciling'").get().n;
    return { edition: '中转站版 ' + stationEdition, profile: stationOptions.serviceConfig?.profile ?? '本地工作台',
      teamDiscussion: true, readOnlyTeam: true,
      active: Math.max(open, activeRuns.size) + chatJobs + connections.pending.size, review };
  }

  async function operatorApi(req, res, parts, url, bearer) {
    const method = req.method;
    const [resource, projectId, section, key, tail, extra, more] = parts;
    if (resource === 'system' && projectId === 'assistant-cards' && parts.length === 2) {
      const cards=store.delegation.cards;
      if (method==='GET') return json(res,200,{items:cards.list()});
      if (method==='POST') return json(res,200,cards.save(await readJson(req),containsSensitiveContent));
    }
    if (resource === 'system' && projectId === 'delegations' && parts.length === 2) {
      if (method === 'GET') return json(res, 200, {items:store.delegation.list()});
      if (method === 'POST') {
        const {projectId:project,id,...decision} = await readJson(req);
        if (typeof project !== 'string' || typeof id !== 'string') throw new HubError(400,'INVALID_REQUEST','请选中一个调度通知。');
        if (decision.action==='showDesktop') {
          const seat=typeof decision.handoffId==='string' && store.delegation.seat(decision.handoffId);
          if (!workBuddyLocal || !seat || seat.project!==project || seat.batch!==id || !isDesktopMember(seat.member) ||
            !['running','summarizing'].includes(seat.state)) {
            throw new HubError(409,'DESKTOP_NOT_WAITING','请核对原调度和对应的本机桌面助手。');
          }
          store.delegation.current(store.delegation.batch(id));
          return json(res,200,await workBuddyLocal.showWaitingWindow(project,seat.member,seat.id));
        }
        const result=store.delegation.decide(project,id,decision);
        if (decision.action!=='read') casualWorker?.wake();
        return json(res, 200, result);
      }
      throw new HubError(405,'METHOD_NOT_ALLOWED','只支持查看与处理调度。');
    }
    if (resource === 'system' && projectId === 'workbench' && method === 'GET' && parts.length === 2) {
      return json(res, 200, serviceInfo());
    }
    if (resource === 'system' && projectId === 'station' && parts.length === 2) {
      if (!station) throw new HubError(503, 'STATION_STARTING', '中转站还在准备，请稍后刷新。');
      if (method === 'GET') return json(res, 200, await station.snapshot({
        projectId:url.searchParams.get('projectId') || null,
        scope:url.searchParams.get('scope') || 'project', refresh:url.searchParams.get('refresh') === '1',
      }));
      if (method === 'POST') return json(res, 200, await station.action(await readJson(req)));
      throw new HubError(405, 'METHOD_NOT_ALLOWED', '中转站接口支持 GET 和 POST。');
    }
    if (resource === 'system' && projectId === 'gemini-slot' && parts.length === 2) {
      if (method === 'GET') return json(res, 200, gemini.slot());
      if (method === 'POST') {
        const body = await readJson(req);
        if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'activeSlot')) throw new HubError(400, 'INVALID_SLOT', '请只提供 activeSlot。');
        const updated = await gemini.switchSlot(body.activeSlot);
        memberStatus?.invalidate?.();
        return json(res, 200, updated);
      }
      throw new HubError(405, 'METHOD_NOT_ALLOWED', '槽位接口支持 GET 和 POST。');
    }
    if (resource === 'system' && projectId === 'gemini-accounts' && parts.length === 2) {
      const inspectSlot = memberStatusOptions.inspectGemini ?? inspectGeminiAccount;
      const resolveBrowser = memberStatusOptions.resolveGeminiBrowser ?? resolveGeminiBrowserSpec;
      const autoLaunch = memberStatusOptions.autoLaunchGemini ??
        (process.platform === 'win32' && process.env.OUR_FUTURE_GEMINI_AUTO_LAUNCH !== '0');
      const buildSnapshot = async () => {
        const slotInfo = gemini.slot();
        const [edgeInfo, chromeInfo] = await Promise.all([
          inspectSlot(9222, { timeoutMs: 1500 }).catch(() => ({
            port: 9222, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null,
          })),
          inspectSlot(9223, { timeoutMs: 1500 }).catch(() => ({
            port: 9223, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null,
          })),
        ]);
        return {
          activeSlot: slotInfo.activeSlot,
          busy: Boolean(slotInfo.busy),
          autoLaunch: Boolean(autoLaunch),
          accounts: [
            {
              slot: 'edge',
              label: '账号一 · Edge',
              port: 9222,
              active: slotInfo.activeSlot === 'edge', busy:Boolean(slotInfo.busySlots?.edge),
              ...edgeInfo,
              ...(slotInfo.pendingChecks?.edge && {pendingCheck:true}),
              canAutoLaunch: Boolean(autoLaunch && resolveBrowser(9222)),
            },
            {
              slot: 'chrome',
              label: '账号二 · Chrome',
              port: 9223,
              active: slotInfo.activeSlot === 'chrome', busy:Boolean(slotInfo.busySlots?.chrome),
              ...chromeInfo,
              ...(slotInfo.pendingChecks?.chrome && {pendingCheck:true}),
              canAutoLaunch: Boolean(autoLaunch && resolveBrowser(9223)),
            },
          ],
        };
      };
      if (method === 'GET') return json(res, 200, await buildSnapshot());
      if (method === 'POST') {
        const body = await readJson(req);
        if (!body || !['edge', 'chrome'].includes(body.slot) ||
            Object.keys(body).some(k => !['action', 'slot'].includes(k))) {
          throw new HubError(400, 'INVALID_GEMINI_ACCOUNT_ACTION', '请提供有效的云端账号操作（switch 或 open）与槽位（edge 或 chrome）。');
        }
        if (body.action === 'switch') {
          await gemini.switchSlot(body.slot);
          memberStatus?.invalidate?.();
          return json(res, 200, await buildSnapshot());
        }
        if (body.action === 'open') {
          const opener = memberStatusOptions.openGeminiWindow ?? openGeminiBrowserWindow;
          await opener(body.slot === 'chrome' ? 9223 : 9222);
          memberStatus?.invalidate?.();
          return json(res, 200, await buildSnapshot());
        }
        throw new HubError(400, 'INVALID_GEMINI_ACCOUNT_ACTION', '请提供有效的云端账号操作（switch 或 open）与槽位（edge 或 chrome）。');
      }
      res.setHeader('Allow', 'GET, POST');
      throw new HubError(405, 'METHOD_NOT_ALLOWED', '云端账号接口支持 GET 和 POST。');
    }
    if (resource === 'system' && projectId === 'members' && parts.length === 2) {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        throw new HubError(405, 'METHOD_NOT_ALLOWED', '成员连接状态接口仅支持 GET 请求。');
      }
      return json(res, 200, { members: await memberStatus.snapshot() });
    }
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
      if (body?.onlyIdle && serviceInfo().active) {
        throw new HubError(409, 'WORKBENCH_BUSY', '还有正在执行的交办、聊天或项目关联，未停止服务。');
      }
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
        const request = await readJson(req);
        if (request.projectDirectory !== undefined && request.workspaceId !== undefined) {
          throw new HubError(400,'AMBIGUOUS_PROJECT_DIRECTORY','请选择一个已有工作区或一个项目目录。');
        }
        if (request.projectDirectory !== undefined) {
          if (!await directoryStillMatches(request.projectDirectory)) {
            throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '请选择已有文件夹。若是目录链接，请直接选择它指向的文件夹。');
          }
          const chosen = await workspaces.create({ directory:request.projectDirectory, name:String(request.title ?? '').trim().slice(0,120) });
          request.workspaceId = chosen.workspaceId;
          request.workspaceLabel = request.projectDirectory;
        }
        const input = await workspaces.projectInput(request);
        const connect = request.connectDirectory !== undefined;
        if (connect && (!input.workspaceId || typeof request.connectDirectory !== 'string' ||
            directoryKey(input.workspaceLabel) !== directoryKey(request.connectDirectory) ||
            !await directoryStillMatches(request.connectDirectory))) {
          throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '请核对本次要连接的文件夹。');
        }
        const duplicate = store.db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(typeof input.projectId === 'string' ? input.projectId : null);
        const project = store.registerProject(input);
        // Replaying a successful creation must never renew a revoked directory grant.
        if (!duplicate) {
          if (integrations || project.workspaceId) await connections.associate(project.projectId,
            connect ? input.workspaceLabel : undefined, { optional: !connect, connect, expectedDirectory:null });
          await station.onNewProject(project.projectId);
        }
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
    if (isDesktopMember(section) && parts.length === 3) {
      const editionTag = section === 'workbuddy' ? {} : { member: section };
      store.requireProject(projectId, 'user');
      if (!workBuddyBridge) {
        if (method === 'GET') return json(res, 200, { ...editionTag, available: false, ...(workBuddy && { reason: 'bridge_unavailable' }) });
        throw new HubError(503, 'WORKBUDDY_UNAVAILABLE', '本机 WorkBuddy 桥接入口尚未就绪。');
      }
      const status = async () => {
        const verification = await desktopVerification(projectId, section);
        const view = workBuddyBridge.view(projectId, section);
        const local = workBuddyLocal?.view(projectId,section);
        return { ...view, ...local,
          ...workBuddyDeliveries.get(section).workflowAvailability(projectId, null, view.state === 'paired'),
          ...verification };
      };
      if (method === 'GET') return json(res, 200, await status());
      station.assertIdle(projectId, section);
      if (method === 'POST') {
        const body = await readJson(req);
        if (body.action === 'connect_local' || body.action === 'rebind_local') {
          const replace = body.action === 'rebind_local';
          if (replace ? Object.keys(body).length !== 2 || typeof body.expectedDevice !== 'string' ||
              !/^[a-f0-9]{64}$/.test(body.expectedDevice) : Object.keys(body).length !== 1) {
            throw new HubError(400, 'BRIDGE_BAD_REQUEST', '请在本机工作台核对设备后重试。');
          }
          if (!workBuddyLocal || shutdown.signal.aborted) throw new HubError(503, 'WORKBUDDY_LOCAL_UNAVAILABLE', '本机助手连接暂不可用。');
          if (replace) {
            const before = await desktopVerification(projectId, section);
            if (before.localVerified !== false) throw new HubError(409,'BRIDGE_PAIRING_CHANGED','当前配对无需换绑，请刷新中转站。');
          }
          await workBuddyLocal.connect(projectId, section, replace ? body.expectedDevice : undefined);
          station.record(projectId, section, 'paired');
          return json(res, 200, await status());
        }
        const invite = workBuddyBridge.invite(projectId, body, section);
        station.record(projectId, section, 'manual');
        return json(res, 201, invite);
      }
      if (method === 'DELETE') {
        const revoked = workBuddyBridge.revoke(projectId, section);
        workBuddyLocal?.invalidateStatus(projectId, section);
        station.record(projectId, section, 'revoked');
        return json(res, 200, revoked);
      }
    }
    if (section === 'connections') {
      if (parts.length === 3 && method === 'GET') {
        await connections.refreshWorkspaceRoutes(projectId);
        return json(res, 200, { ...connections.view(projectId), ...(!integrations && {manualDispatch:true}) });
      }
      if (parts.length === 3 && method === 'POST') {
        const choice = await readJson(req);
        return json(res, 200, await connections.associate(projectId, choice.directory,
          { force: true, connect: choice.connect === true, expectedDirectory: choice.expectedDirectory }));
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
    if (section === 'team-rosters' && parts.length === 3) {
      if (method === 'GET') return json(res,200,projectRosters(store,projectId));
      if (method === 'POST') return json(res,200,changeRoster(store,projectId,await readJson(req)));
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
      if (projectId === DAILY_ROOM && parts.length === 3) chat.ensureDailyRoom();
      if (parts.length === 3 && method === 'GET') {
        return json(res, 200, { ...chat.list(projectId, 'user', { before: url.searchParams.get('before') }),
          capabilities: chat.capabilities(projectId) });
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
        const efforts = normalizeMemberEfforts(task.memberEfforts);
        const modelEntries = [...Object.entries(models), ...stageModelEntries(task.workflow)];
        const roleEfforts = stageEffortEntries(task.workflow);
        const nativeLaunchMembers = Array.isArray(task.launchMembers)
          ? task.launchMembers.filter(member => !isDesktopMember(member)) : null;
        const existing = typeof task.taskId === 'string' && store.db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND task_id=?')
          .get(projectId, task.taskId);
        if(!existing) for(const id of [task.currentOwner,...(Array.isArray(task.launchMembers)?task.launchMembers:[]),
          ...Object.values(task.workflow?.roles ?? {}),...Object.keys(models),...Object.keys(efforts)])
          store.requireDispatchAllowed(projectId,id);
        if (!existing && (nativeLaunchMembers?.length || modelEntries.length || roleEfforts.length || Object.keys(efforts).length)) {
          await connections.refreshWorkspaceRoutes(projectId);
        }
        if (!existing && task.workflow === undefined && task.launchMembers !== undefined && (nativeLaunchMembers?.length || !nativeLaunchMembers)) {
          const available = new Set(connections.view(projectId).apps.filter(app => app.runnable).map(app => app.member));
          if (!nativeLaunchMembers || nativeLaunchMembers.some(member => !available.has(member))) {
            throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE', '先关联本机项目目录，并选择可启动的成员。');
          }
        }
        if (!existing) {
          await Promise.all(modelEntries.map(([member, model]) => requireAvailableModel(projectId, member, model,
            { geminiSlot: task.geminiSlot })));
          await Promise.all(Object.entries(efforts).map(([member, effort]) =>
            requireAvailableEffort(projectId, member, models[member], effort)));
          await checkRoleEfforts(projectId, roleEfforts, models);
          await requireDesktopTargets(projectId, [task.currentOwner, task.executionPermissions?.executor,
            ...(Array.isArray(task.launchMembers) ? task.launchMembers : []), ...Object.values(task.workflow?.roles ?? {})]);
        }
        const checkOwner = !existing && integrations && task.currentOwner && task.currentOwner !== 'user' &&
          !isDesktopMember(task.currentOwner) && !task.workflow && task.launchMembers === undefined;
        if (checkOwner) await connections.refreshWorkspaceRoutes(projectId, member => member === task.currentOwner);
        const initializePermissions = await taskPermissions.prepareCreation(projectId, task);
        if (checkOwner && !connections.view(projectId).apps.some(app=>app.member===task.currentOwner && app.runnable)) {
          throw new HubError(409,'PROJECT_RUNTIME_UNAVAILABLE','这位负责人当前未连接此项目。请先连接，或选择「稍后指定」。');
        }
        return json(res, 201, store.createTask({ ...task, projectId }, {
          initializePermissions,
          startWorkflow: (created, options, now) => execution.startWorkflow(created, options, now),
        }));
      }
    }
    if (section==='tasks' && key && tail==='gemini' && extra && parts[6]==='confirm-stop' && parts.length===7 && method==='POST') {
      if(activeRuns.has((store.db.prepare('SELECT run_id FROM outbox WHERE handoff_id=?').get(extra))?.run_id))
        throw new HubError(409,'WEB_BUSY','本轮还在本机执行，不能解除占用。');
      return json(res,200,gemini.confirmStopped(projectId,key,extra,await readJson(req)));
    }
    if (section==='tasks' && key && tail==='gemini' && extra && parts[6]==='preview' && parts.length===7 && method==='GET') {
      store.requireTask(projectId,key,'user',{active:true});
      const reply=store.cloudPreview?.(projectId,key,extra);
      if(!reply) throw new HubError(404,'GEMINI_PREVIEW_MISSING','本次交办没有可单独查看的留存正文。未触发新请求。');
      return json(res,200,reply);
    }
    if (section==='tasks' && key && tail==='gemini' && extra && parts[6]==='readback' && parts.length===7 && method==='POST') {
      return json(res,200,geminiReadback.readback(projectId,key,extra,await readJson(req)));
    }
    if (section === 'tasks' && key && tail === 'gemini-assistant' && parts.length === 5) {
      if (method === 'GET') return json(res, 200, gemini.assistantHistory(projectId, key));
      if (method === 'POST') return json(res, 202, gemini.assign(projectId, key, await readJson(req)));
    }
    if (section === 'tasks' && key && isDesktopMember(tail) && parts.length <= 7) {
      const deliveries = workBuddyDeliveries.get(tail);
      const editionTag = tail === 'workbuddy' ? {} : { member: tail };
      store.requireTask(projectId, key, 'user');
      if (parts.length === 5 && method === 'GET') {
        const verification = await desktopVerification(projectId, tail);
        const paired = workBuddyBridge?.view(projectId, tail).state === 'paired';
        const history = deliveries?.history(projectId, key, paired) ??
          { ...editionTag, projectId, taskId: key, paired: false, canDispatch: false, deliveries: [] };
        return json(res, 200, { ...history, ...verification });
      }
      if (parts.length === 5 && method === 'POST') return json(res, 200, await enqueueWorkBuddy(projectId, key, await readJson(req), tail));
      if (parts.length === 7 && parts[6] === 'readback' && method === 'POST') {
        if (!workBuddyLocal) throw new HubError(409,'DESKTOP_OFFLINE','本地桌面桥未启用。');
        return json(res,200,await workBuddyLocal.readback(projectId,key,tail,extra,await readJson(req)));
      }
      if (parts.length === 7 && parts[6] === 'recovery' && method === 'POST') {
        const pairing = workBuddyBridge?.view(projectId, tail);
        if (pairing?.state !== 'paired') throw new HubError(409, 'BRIDGE_NOT_PAIRED', '当前项目尚未配对。');
        const body = await readJson(req);
        const currentPairing = workBuddyBridge.view(projectId, tail);
        if (currentPairing.state !== 'paired' || currentPairing.deviceFingerprint !== pairing.deviceFingerprint) {
          throw new HubError(409, 'BRIDGE_NOT_PAIRED', '项目配对已变化。');
        }
        return json(res, 200, { ...deliveries.authorizeRecovery(projectId, key, extra, body, currentPairing.deviceFingerprint), ...editionTag });
      }
      if (parts.length === 6 && method === 'DELETE' && deliveries) return json(res, 200, { ...deliveries.cancel(projectId, key, extra), ...editionTag });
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
        if (tail === 'messages' && message.kind === 'parallel_dispatch') {
          if (!hasOperationReceipt(projectId,message.requestId)) {
            const { people,selected } = parallelPlan(store,projectId,key,message);
            await connections.refreshWorkspaceRoutes(projectId, member => people.includes(member));
            await requireDesktopTargets(projectId,people);
            for (const member of people) {
              if (integrations && !isDesktopMember(member) &&
                  !connections.view(projectId).apps.some(app => app.member === member && app.runnable)) {
                throw new HubError(409,'PROJECT_RUNTIME_UNAVAILABLE',ASSISTANT_NAMES[member]+' 尚未连接当前项目，未派发给任何人。');
              }
              const {model,effort}=selected[member];
              if (model) await requireAvailableModel(projectId,member,model,{taskId:key});
              if (effort) await requireAvailableEffort(projectId,member,model,effort);
            }
          }
          return json(res,200,dispatchParallel(store,projectId,key,message,taskPermissions,containsSensitiveContent));
        }
        if (tail === 'messages' && message.kind === 'quick_dispatch' && isDesktopMember(message.recipient)) {
          return json(res, 200, await enqueueWorkBuddy(projectId, key, message, message.recipient));
        }
        if (message.kind === 'quick_dispatch' && tail === 'messages' && !hasOperationReceipt(projectId, message.requestId)) {
          store.requireDispatchAllowed(projectId,message.recipient);
          await connections.refreshWorkspaceRoutes(projectId, member => member === message.recipient);
          if (integrations && ASSISTANTS.includes(message.recipient) &&
              !connections.view(projectId).apps.some(app => app.member === message.recipient && app.runnable)) {
            throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE', '这位助手尚未连接当前项目。请先在「助手项目关联」连接。');
          }
          if (message.requestedEffort != null) {
            const current = store.requireTask(projectId, key, 'user', {active:true});
            normalizeMemberEfforts({ [message.recipient]: message.requestedEffort });
            const model = message.requestedModel === undefined ? JSON.parse(current.member_models)[message.recipient] : message.requestedModel;
            await requireAvailableEffort(projectId, message.recipient, model, message.requestedEffort);
          }
        }
        if (tail === 'handoffs' && message.kind === 'quick_dispatch') {
          throw new HubError(400, 'INVALID_KIND', '群聊快捷派单须通过 messages 接口提交。');
        }
        if (message.requestedModel != null && !hasOperationReceipt(projectId, message.requestId)) {
          store.requireTask(projectId, key, 'user', { active: true });
          const route = modelRoute(projectId, message.recipient);
          if (!validModelId(message.requestedModel)) {
            throw new HubError(400, 'INVALID_MODEL', '指定的模型 ID 格式不正确。');
          }
          if (isDesktopMember(message.recipient) && !isDesktopModelId(message.recipient, message.requestedModel)) {
            throw new HubError(400, 'INVALID_MODEL', '请选择该桌面助手自己的模型。');
          }
          const capabilities = isDesktopMember(message.recipient)
            ? await desktopModelCapabilities(projectId, message.recipient)
            : geminiMember && message.recipient === 'gemini'
            ? await gemini.modelCapabilities(store.requireTask(projectId, key, 'user').gemini_slot)
            : await modelCapabilities(projectId, route);
          if (!offersModel(capabilities, message.requestedModel)) {
            throw new HubError(409, 'model_unavailable', '当前运行器未确认该模型可用，请刷新模型列表后重试。');
          }
        }
        return json(res, 200, store.send(projectId, key, 'user', message));
      }
      if (tail === 'team-readiness' && method === 'GET' && parts.length === 5) {
        const task = store.requireTask(projectId, key, 'user', { active: true });
        const members = [...new Set(url.searchParams.getAll('member'))];
        const active = store.projectMembers(projectId);
        if (!members.length || members.some(member => !ASSISTANTS.includes(member) || !active.includes(member))) {
          throw new HubError(400, 'TEAM_MEMBER_UNKNOWN', '请先在项目中选择可用助手。');
        }
        const directory = connections.binding(projectId)?.directory ?? null;
        const view = connections.view(projectId);
        const checks = [];
        for (const member of members) {
          const app = view.apps.find(row => row.member === member);
          const unsupported = integrations?.runners[member]?.supportsTaskPermissions === false;
          const state = app?.state ?? 'unbound';
          const info = { member, state, supportsReadOnly: !unsupported };
          try {
            if (integrations) {
              const verify = await connections.preflightTeam(projectId, [member], { taskId: key, inspectOnly: true });
              verify();
              if (!app?.runnable) throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE', '请先确认当前项目目录和助手连接。');
              if (!teamProvider(projectId, member, app)) throw new HubError(409, 'TEAM_SESSION_UNAVAILABLE', '当前连接不支持独立会话。');
            }
            checks.push({ ...info, ready: true });
          } catch (error) {
            if (!(error instanceof HubError)) throw error;
            checks.push({ ...info, ready: false, code: error.code, detail: error.message });
          }
        }
        return json(res, 200, { directory, inputVersion: task.input_version, checks, readOnlyTeam: true });
      }
      if (tail === 'team' && method === 'GET') {
        return json(res, 200, teamView(store, projectId, key));
      }
      if (tail === 'team' && method === 'POST') {
        const command = await readJson(req);
        if (['entrust','workflow'].includes(command?.action) && !hasOperationReceipt(projectId, command.requestId)) {
          const task = store.requireTask(projectId,key,'user',{active:true});
          store.verifyVersion(task,command.expectedVersion,command.expectedRevision);
          const {member,options,route}=planDelivery(store, task, command);
          const verifyDirectory=()=>{
            if (command.expectedDirectory !== (connections.binding(projectId)?.directory ?? null)) {
              throw new HubError(409,'PROJECT_DIRECTORY_CHANGED','项目目录已变更。请重新核对确认单。');
            }
          };
          verifyDirectory();
          if (route==='lead' && integrations) {
            const verify=await connections.preflightTeam(projectId,[member],{taskId:key,roles:[{member,sessionScope:'shared'}]});
            if (!connections.view(projectId).apps.find(a=>a.member===member)?.runnable ||
              !store.delegation.available(projectId,key,member)) {
              throw new HubError(409,'PROJECT_RUNTIME_UNAVAILABLE','总策划尚未连接当前项目，请检查关联。');
            }
            verify();
          }
          if (route==='workflow') {
            await requireDesktopTargets(projectId, Object.values(options.roles ?? {}));
            const entries=stageModelEntries(options);
            const roleEfforts=stageEffortEntries(options);
            if (entries.length || roleEfforts.length) await connections.refreshWorkspaceRoutes(projectId);
            await Promise.all(entries.map(([id,model])=>requireAvailableModel(projectId,id,model,{taskId:key})));
            await checkRoleEfforts(projectId,roleEfforts,JSON.parse(task.member_models));
          }
          verifyDirectory();
        }
        if (['launch','approve','discuss'].includes(command?.action) && !hasOperationReceipt(projectId, command.requestId)) {
          const task = store.requireTask(projectId, key, 'user', { active: true });
          store.verifyVersion(task, command.expectedVersion, command.expectedRevision);
          if (command.expectedDirectory !== undefined && command.expectedDirectory !== (connections.binding(projectId)?.directory ?? null)) {
            throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '登记目录已变化，未派发。请重新核对当前项目。');
          }
          const {plan, roles, scopes} = teamDispatch(store, task, command);
          const entries = teamModelEntries(plan, command.roleIds);
          const verifyRoute = integrations ? await connections.preflightTeam(projectId,
            [...new Set(roles.map(role => role.member))], {taskId:key, roles:scopes}) : undefined;
          if (!integrations && entries.length) await connections.refreshWorkspaceRoutes(projectId);
          if (integrations) {
            const { apps } = connections.view(projectId);
            for (const role of roles) {
              const app = apps.find(item => item.member === role.member);
              if (!app?.runnable) throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE',
                `「${role.name}」暂时无法启动。请先关联本机项目目录并检查助手连接，也可以先保存分工。`);
              if (!teamProvider(projectId, role.member, app)) throw new HubError(409, 'TEAM_SESSION_UNAVAILABLE',
                `「${role.name}」当前连接不支持独立会话，请换用已连接的原生会话或其他助手。`);
              const specialist = role.id !== plan.coordinator?.id;
              if (integrations.runners[role.member]?.supportsTaskPermissions === false &&
                  (specialist || plan.readOnly || taskPermissions.requiresManagedRuntime(projectId, key))) {
                throw new HubError(409, 'TEAM_PERMISSIONS_UNAVAILABLE',
                  `「${role.name}」当前连接不支持本次所需的执行权限，请为该岗位改选助手。`);
              }
            }
          }
          await Promise.all(entries.map(([member, model]) => requireAvailableModel(projectId, member, model, { taskId: key })));
          await checkRoleEfforts(projectId,roles,JSON.parse(task.member_models));
          verifyRoute?.();
        }
        const candidates=command?.action==='discuss' && integrations && !hasOperationReceipt(projectId,command.requestId)
          ? connections.view(projectId).apps.filter(app=>app.runnable && ASSISTANTS.includes(app.member) &&
            integrations.runners[app.member]?.supportsTaskPermissions!==false && teamProvider(projectId,app.member,app)).map(app=>app.member)
          : undefined;
        return json(res, 200, teamCommand(store, execution, projectId, key, command, {
          candidates,
          beforeRoleChange:(...args)=>taskPermissions.beforeRoleChange(...args)
        }));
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
        if (control.action === 'start_workflow' && !hasOperationReceipt(projectId, control.requestId)) {
          await requireDesktopTargets(projectId, Object.values(control.roles ?? {}));
          const entries = stageModelEntries(control);
          const roleEfforts = stageEffortEntries(control);
          if (entries.length || roleEfforts.length) {
            const task = store.requireTask(projectId, key, 'user', { active: true });
            await connections.refreshWorkspaceRoutes(projectId);
            await Promise.all(entries.map(([member, model]) => requireAvailableModel(projectId, member, model, { taskId: key })));
            await checkRoleEfforts(projectId, roleEfforts, JSON.parse(task.member_models));
          }
        }
        if (control.action === 'defer_workflow_message') {
          return json(res, 200, deferWorkflowMessage(store, execution, projectId, key, control));
        }
        if (control.action === 'revise_completed_workflow') {
          return json(res, 200, reviseCompletedWorkflow(store, execution, projectId, key, control, beforeRoleChange));
        }
        if (['retarget_workflow', 'reassign'].includes(control.action) && isDesktopMember(control.recipient) &&
            !hasOperationReceipt(projectId,control.requestId)) await requireDesktopTargets(projectId, [control.recipient]);
        if (control.action === 'retarget_workflow' && control.requestedModel != null &&
            !hasOperationReceipt(projectId, control.requestId)) {
          if (!validModelId(control.requestedModel) || (!MEMBERS.has(control.recipient) && !isDesktopMember(control.recipient))) {
            throw new HubError(400, 'INVALID_MODEL', '请选择该助手可用的模型。');
          }
          store.requireTask(projectId, key, 'user', { active: true });
          await connections.refreshWorkspaceRoutes(projectId);
          await requireAvailableModel(projectId, control.recipient, control.requestedModel, { taskId: key });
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
        if (control.action === 'interrupt' && execution.workflow(projectId, key)?.status === 'interrupted') {
          gemini.cancelTasksByWorkflowTask(projectId, key);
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
        return json(res, 200, await memberCapabilities(projectId, url, key));
      }
      if (tail === 'models' && method === 'PATCH') {
        const update = await readJson(req);
        store.requireTask(projectId, key, 'user', { active: true });
        const models = normalizeMemberModels({ [update.member]: update.model });
        if (update.effort !== undefined) normalizeMemberEfforts({ [update.member]: update.effort });
        if ((update.model != null || update.effort != null) && !hasOperationReceipt(projectId, update.requestId)) {
          await connections.refreshWorkspaceRoutes(projectId, member => member === update.member);
          if (update.model != null) await requireAvailableModel(projectId, update.member, models[update.member], {taskId: key});
          if (update.effort != null) await requireAvailableEffort(projectId, update.member, update.model, update.effort);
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
          throw new HubError(401, 'AUTH_REQUIRED', '原启动链接已失效，请从托盘或桌面的「主工作台」重新打开。');
      }
      const session = token();
      const maxAge = 12 * 60 * 60;
      const now = Date.now();
      for (const [key, expires] of sessions) if (expires < now) sessions.delete(key);
      sessions.set(session, now + maxAge * 1000);
        const view = url.searchParams.get('view');
        const destination = view === 'chat' ? `/chat.html?project=${DAILY_ROOM}`
          : view === 'service' ? '/service.html' : '/?source=hub';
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
        reply = await mcpResponse(await readJson(req), { ...identity, signal: AbortSignal.any(signals) }, store, execution, chat, taskPermissions, gemini);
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
      if (!isOperator(req, bearer)) throw new HubError(401, 'AUTH_REQUIRED', '请单击右下角托盘图标，或双击桌面的「主工作台」重新打开。');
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
    if (workBuddy) {
      try {
        const { startWorkBuddyBridge } = await import('./workbuddy-bridge.mjs');
        workBuddyBridge = await startWorkBuddyBridge({ ...workBuddy, store, execution });
      } catch {
        reportError(new Error('WorkBuddy 桥接入口启动失败。请检查桥接端口和本机 Hub 专用证书。'));
      }
    }
    const hasDesktopHistory = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workbuddy_deliveries'").get();
    for (const member of DESKTOP_MEMBERS) {
      if (workBuddyBridge) workBuddyDeliveries.set(member, workBuddyBridge.forMember(member));
      else if (hasDesktopHistory) workBuddyDeliveries.set(member, new WorkBuddyDeliveries(store, execution, { member, initialize: false }));
    }
    execution.recoverInterrupted();
    if (workBuddyBridge && workBuddy.local) {
      try {
        workBuddyClientLauncher = workBuddy.local.clientLauncher ?? createWorkBuddyClientLauncher();
        workBuddyLocal = startLocalWorkBuddy({
          ...workBuddy.local,
          autoLaunchClients: workBuddy.local.autoLaunchClients === true,
          clientLauncher: workBuddyClientLauncher,
          store,
          bridge: workBuddyBridge,
          reportError,
        });
        store.workBuddyBlocked = workBuddyLocal.blocked;
      }
      catch { reportError(new Error('WorkBuddy 本机自动连接暂不可用。')); }
    }
    memberStatus = createMemberStatusReporter({
      store,
      integrations,
      runner,
      activeRuns,
      gemini,
      geminiMember,
      workBuddyBridge,
      workBuddyClientLauncher,
      autoLaunchWorkBuddy: workBuddy?.local?.autoLaunchClients === true,
      ...memberStatusOptions,
    });
    station = createStation({
      store, connections, memberStatus, gemini, chatEpoch:chat.epoch, bridge:workBuddyBridge, local:workBuddyLocal,
      launcher:workBuddyClientLauncher, signal:shutdown.signal, reportError,
      autoConnect:workBuddy?.local?.autoConnectProjects === true,
      autoLaunch:workBuddy?.local?.autoLaunchClients === true, ...stationOptions,
    });
    station.begin();
    if (chatResponders.length) casualWorker = startCasualWorker(chat, chatResponders, {
      reportError, recordTokens:station?.recordTokens, graceMs: casualGraceMs ?? (persistentTokens.size ? 2000 : 250), timeoutMs: casualTimeoutMs,
    });
  } catch (error) {
    await station?.close();
    await workBuddyLocal?.close();
    await workBuddyBridge?.close();
    await new Promise(done => server.close(done));
    closeStore();
    throw error;
  }

  const capabilitiesCache = new Map();

  // Keep a historical or manually paired device distinct from a verified local route.
  // Only a locally managed pairing needs the loopback handshake. It never opens a window.
  async function desktopVerification(projectId, member) {
    if (!workBuddyLocal?.view(projectId,member).managedHere) return {};
    const verified = await workBuddyLocal.checkLocal(projectId,member).catch(() => false);
    if (verified && workBuddyLocal.view(projectId,member).managedHere) return {localVerified:true};
    return {localVerified:false, canDispatch:false, canAssignWorkflow:false,
      workflowUnavailableReason: `${DESKTOP_MEMBER_NAMES[member]} 已保存配对，但本机未通过验证。请在中转站核对设备。`};
  }

  async function requireDesktopTargets(projectId, members) {
    for (const member of new Set(members.filter(isDesktopMember))) {
      const check = await desktopVerification(projectId, member);
      if (check.localVerified === false) {
        throw new HubError(409, 'WORKBUDDY_DEVICE_UNVERIFIED', check.workflowUnavailableReason);
      }
    }
  }

  async function enqueueWorkBuddy(projectId, taskId, body, member) {
    const pairing = workBuddyBridge?.view(projectId, member);
    if (pairing?.state !== 'paired') throw new HubError(409, 'WORKBUDDY_NOT_PAIRED', `请先为本项目配对 ${DESKTOP_MEMBER_NAMES[member]} 桌面桥。`);
    const fields = ['kind','recipient','requestId','text','expectedVersion','expectedRevision','captureToGoal','requestedModel','delegationMode','dualCloud','management',
      'delegationBudget','delegationScope','delegationMembers'];
    if (Object.keys(body).some(key => !fields.includes(key)) || body.captureToGoal ||
        (body.kind !== undefined && body.kind !== 'quick_dispatch') || (body.recipient !== undefined && body.recipient !== member)) {
      throw new HubError(400, 'WORKBUDDY_INVALID_DISPATCH', 'WorkBuddy 日常派单仅支持事项文本。');
    }
    if (!hasOperationReceipt(projectId, body.requestId)) {
      store.requireDispatchAllowed(projectId,member);
      await requireDesktopTargets(projectId, [member]);
      if (body.requestedModel != null) await requireAvailableModel(projectId, member, body.requestedModel, { taskId });
    }
    return workBuddyDeliveries.get(member).enqueue(projectId, taskId, body);
  }
  const offersModel = (capabilities, model) => capabilities?.probed === true &&
    capabilities.switchSupported === true && capabilities.candidates?.includes(model);

  function hasOperationReceipt(projectId, requestId) {
    try { return Boolean(store.operationReceipt(projectId, 'user', requestId)); }
    catch (error) {
      if (error instanceof HubError && error.code === 'OPERATION_NOT_FOUND') return false;
      throw error;
    }
  }

  async function desktopModelCapabilities(projectId, member, options = {}) {
    store.requireProject(projectId, 'user');
    const paired = workBuddyBridge?.view(projectId, member).state === 'paired';
    if (paired && workBuddyLocal?.modelCapabilities) {
      const verification = await desktopVerification(projectId, member);
      if (verification.localVerified === false) return { probed:false, authStatus:'unknown', defaultModel:null,
        candidates:null, switchSupported:false, managed:true, note:verification.workflowUnavailableReason };
      return workBuddyLocal.modelCapabilities(projectId, member, options);
    }
    return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: null,
      switchSupported: false, managed: Boolean(paired), note: paired
        ? '请在本机托管该助手后读取桌面模型列表。' : '请先为项目连接此版本的 WorkBuddy。' };
  }

  async function memberCapabilities(projectId, url, taskId) {
    const member = url.searchParams.get('member') ?? 'antigravity';
    if (isDesktopMember(member)) return desktopModelCapabilities(projectId, member, { refresh: url.searchParams.get('refresh') === '1' });
    if (!ASSISTANTS.includes(member)) throw new HubError(400, 'INVALID_MEMBER', '请选择项目中的助手。');
    store.requireProject(projectId, member);
    if (geminiMember && member === 'gemini') {
      const geminiSlot = taskId ? store.requireTask(projectId, taskId, 'user').gemini_slot : url.searchParams.get('geminiSlot');
      return gemini.modelCapabilities(geminiSlot, { refresh: url.searchParams.get('refresh') === '1' });
    }
    await connections.refreshWorkspaceRoutes(projectId);
    return modelCapabilities(projectId, modelRoute(projectId, member), {refresh:url.searchParams.get('refresh') === '1'});
  }

  async function requireAvailableModel(projectId, member, model, { taskId, geminiSlot } = {}) {
    store.requireProject(projectId, member, { active: true });
    if (isDesktopMember(member) && !isDesktopModelId(member, model)) {
      throw new HubError(400, 'INVALID_MODEL', '请选择该桌面助手自己的模型。');
    }
    const capabilities = isDesktopMember(member) ? await desktopModelCapabilities(projectId, member)
      : geminiMember && member === 'gemini'
      ? await gemini.modelCapabilities(taskId ? store.requireTask(projectId, taskId, 'user').gemini_slot : geminiSlot)
      : await modelCapabilities(projectId, modelRoute(projectId, member));
    if (!offersModel(capabilities, model)) {
      throw new HubError(409, 'model_unavailable', `${ASSISTANT_NAMES[member]}当前无法使用模型 ${model}，请刷新模型列表后重试。`);
    }
  }

  async function checkRoleEfforts(projectId, roles, models) {
    // Task defaults apply unless a position explicitly selects another model,
    // including the client default. Capability probes are shared per runner.
    await Promise.all(roles.filter(role => role.effort).map(({member, model, effort}) =>
      requireAvailableEffort(projectId, member, model === 'default' ? null : model ?? models[member], effort, true)));
  }

  async function requireAvailableEffort(projectId, member, model, effort, role = false) {
    store.requireProject(projectId, member, {active:true});
    const caps = await modelCapabilities(projectId, modelRoute(projectId, member));
    // Old App Servers did not expose levels. Their native runner validates saved
    // Codex position settings before the prompt. Never infer levels for ACP.
    if (role && member === 'codex' && !caps?.reasoning) return;
    if (!offersEffort(caps, model, effort)) {
      throw new HubError(409, 'provider_reasoning_effort_unavailable',
        `${ASSISTANT_NAMES[member]}当前模型不支持所选思考强度，请刷新列表或改为跟随客户端。`);
    }
  }

  function runtimeFor(member, link) {
    const target = integrations?.runners[member] ?? runner;
    return link?.state === 'session_ready' && target?.directRunner ? target.directRunner : target;
  }

  function modelRoute(projectId, recipient) {
    if (!ASSISTANTS.includes(recipient)) return null;
    if (!integrations) {
      return !runner?.handoffId && (runner?.members ?? ['antigravity']).includes(recipient) &&
        typeof runner?.probe === 'function' ? { runner, member: recipient, directory: null, nativeProjectId: null } : null;
    }
    const connection = connections.view(projectId);
    const app = connection.apps.find(entry => entry.member === recipient && entry.runnable);
    const selected = runtimeFor(recipient, app);
    if (!app || typeof selected?.probe !== 'function') return null;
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

  async function modelCapabilities(projectId, route, {refresh=false} = {}) {
    if (!route) {
      return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: null,
        switchSupported: false, managed: false,
        note: '当前运行器仅支持客户端默认模型。' };
    }
    const cached = cachedModelCapabilities(projectId, route);
    if (cached && !refresh) return cached;
    const pending = capabilityEntry(projectId, route)?.pending;
    if (pending) return pending;
    const key = `${projectId}:${route.member}`;
    const entry = { ...route, pending: probeModelCapabilities(projectId, route, refresh) };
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

  async function probeModelCapabilities(projectId, route, refresh) {
    const probeRoot = join(runtimeRoot, '.capabilities-probe');
    let probeDir;
    try {
      await mkdir(probeRoot, { recursive: true });
      probeDir = await mkdtemp(join(probeRoot, `${route.member}-`));
      const probed = await route.runner.probe({ projectId, member: route.member, nativeProjectId: route.nativeProjectId,
        workDir: probeDir, workspaceDir: route.directory, timeoutMs: 20_000, ...(refresh && {refresh:true}) });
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
      const reasoning = advertisedEfforts(route.member, probed.reasoning, payload);
      if (reasoning.length) payload.reasoning = reasoning;
      return payload;
    } catch {
      return { probed: false, authStatus: 'unknown', defaultModel: null, candidates: null,
        switchSupported: null, managed: true,
        note: '能力探测失败，仅保证系统默认派发可用。' };
    } finally {
      if (probeDir) await rm(probeDir, { recursive: true, force: true }).catch(reportError);
    }
  }

  function teamProvider(projectId, member, app) {
    const connection = app ?? (integrations && connections.view(projectId).apps.find(item => item.member === member));
    const target = runtimeFor(member, connection);
    if (target?.taskSessionProvider || !target?.teamSessionProvider) return target?.taskSessionProvider;
    return target.teamSessionProvider(projectId, connection?.state === 'linked' ? connection.nativeProjectId : null);
  }

  function dispatch() {
    if (closing || !(runner || integrations)) return;
    const parallelRunner = item => item.recipient === 'codex' &&
      teamProvider(item.project_id, item.recipient) === 'codex-app-server';
    const job = execution.reserveDispatch({
      ...(integrations ? { members: Object.keys(integrations.runners) } :
        { members: runner.members ?? ['antigravity'], handoffId: runner.handoffId }),
      parallelRunner,
      eligible: item => {
        const team = assignmentTeam(store.db, item);
        if (!integrations && activeRuns.size && (!team || !parallelRunner(item))) return false;
        if (!canScheduleTeam(item, team, activeRuns.values(), parallelRunner(item))) return false;
        return !integrations || (connections.eligible(item) && (integrations.runners[item.recipient].supports?.(item) ?? true));
      },
    });
    if (!job) return;
    const boundDirectory = integrations ? connections.binding(job.projectId)?.directory : null;
    const connection = integrations
      ? connections.view(job.projectId).apps.find(app => app.member === job.recipient)
      : null;
    const selectedRunner = runtimeFor(job.recipient,connection);
    const nativeProjectId = connection?.state === 'linked' ? connection.nativeProjectId : null;
    const credential = token();
    const controller = new AbortController();
    const workDir = join(runtimeRoot, job.runId);
    const sessionProvider = job.team ? teamProvider(job.projectId, job.recipient, connection) : selectedRunner.taskSessionProvider;
    const activeRun = {
      taskId: job.taskId, team: job.team, cloudSlot:job.cloudSlot,
      controller, projectId: job.projectId, member: job.recipient, handoffId: job.handoffId, stoppingForAdjustment: false,
    };
    let reportedStart = false;
    let invokedRunner = false;
    activeRun.promise = Promise.resolve().then(async () => {
      const taskPermissionsManaged = job.team?.coordinator === false || job.team?.readOnly === true ||
        taskPermissions.requiresManagedRuntime(job.projectId, job.taskId);
      const supportsTaskPermissions = selectedRunner.supportsTaskPermissions !== false;
      if (taskPermissionsManaged && !supportsTaskPermissions) {
        return execution.markDispatchFailed(job.runId, 'provider_task_permissions_unsupported');
      }
      // The Gemini runner verifies its account's visible model immediately before sending.
      const choice=store.delegation.cards.choice(job.handoffId);
      if ((job.requestedModel || job.reasoningEffort || choice?.effortSource==='auto') && !(geminiMember && job.recipient === 'gemini')) {
        const route = modelRoute(job.projectId, job.recipient);
        const caps = route && route.runner === selectedRunner ? await modelCapabilities(job.projectId, route) : null;
        if (job.requestedModel && (!caps || !offersModel(caps, job.requestedModel))) {
          return execution.markDispatchFailed(job.runId, 'model_unavailable');
        }
        if (controller.signal.aborted) return execution.markDispatchEnded(job.runId,{state:'cancelled',stopConfirmed:true});
        store.delegation.cards.tune(job,choice,caps);
        // Older Codex role settings are also validated by its native runner.
        if (job.reasoningEffort && (caps?.reasoning || job.recipient !== 'codex') &&
            !offersEffort(caps, job.requestedModel, job.reasoningEffort)) {
          return execution.markDispatchFailed(job.runId, 'provider_reasoning_effort_unavailable');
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
      const title = workspace ? store.requireTask(job.projectId, job.taskId, 'user').title : undefined;
      const taskTitle = title && job.sessionTitle ? `${title} · ${job.sessionTitle}` : title;
      const existingSession = execution.confirmedTaskSession(job.projectId, job.taskId, job.recipient, job.sessionScope);
      if ((existingSession || job.team) && !sessionProvider) {
        return execution.markDispatchFailed(job.runId, 'provider_session_resume_unsupported');
      }
      if (sessionProvider && !workspaceDir) {
        return execution.markDispatchFailed(job.runId, 'provider_executable_or_workspace_missing');
      }
      const resumeSession = sessionProvider && workspaceDir
        ? execution.resumeTaskSession(job, sessionProvider, workspaceDir) : null;
      const resetToClientDefault = !job.requestedModel && resumeSession?.model_override_active === 1;
      const resetEffortToDefault = !job.reasoningEffort && resumeSession?.effort_override_active === 1;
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
          ...(resetEffortToDefault && {resetEffortToDefault: true}),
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
            if (resetEffortToDefault && metadata?.externalRunId === resumeSession.external_id && metadata.requestedReasoningEffort) {
              execution.setSessionEffortOverride(resumeSession, 0);
            }
            return execution.markStarted(job.runId, metadata);
          },
          onEvent(event) {
            if (event?.type === 'context_usage' && !controller.signal.aborted) execution.recordContextUsage(job, event);
            if (event?.type === 'approval') execution.recordApproval?.(job.runId, event);
            if (event?.type === 'approval_result') execution.recordApprovalDecision(job.runId, event);
            if (event?.type === 'tool_blocked' && !controller.signal.aborted) {
              taskPermissions.recordToolBlock(execution.getHandoff(job.projectId, job.handoffId), job.recipient, event.tool, event.reason);
            }
          },
        });
      const saved = sessionProvider && execution.confirmedTaskSession(job.projectId, job.taskId, job.recipient, job.sessionScope);
      if (saved && result.externalRunId && result.externalRunId !== saved.external_id) {
        return execution.markDispatchFailed(job.runId, 'provider_task_session_conflict', { uncertain: true });
      }
      station?.recordTokens(job.runId, result.tokenReport);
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
      controller.abort();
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
      const closeDesktopBridge = async () => {
        await Promise.allSettled([station?.close(),workBuddyLocal?.close()]);
        await workBuddyBridge?.close();
      };
      const results = await Promise.allSettled([requests, gemini.close(), closeDesktopBridge(), connections.drain(), casualWorker?.close(), ...jobs.map(job => job.promise)]);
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
  const demo = process.argv.includes('--demo');
  const live = process.argv.includes('--live');
  const chatLive = process.argv.includes('--chat-live');
  const daily = chatLive || process.argv.includes('--chat');
  const filename = resolve(process.env.OUR_FUTURE_DB ?? join(HERE, 'data', demo ? 'demo.sqlite' : 'hub.sqlite'));
  const assistantTokens = Object.fromEntries([...MEMBERS].flatMap(member => {
    const value = process.env[`OUR_FUTURE_${member.toUpperCase()}_TOKEN`];
    return value ? [[member, value]] : [];
  }));
  let runner = null;
  let integrations = null;
  let testSandboxExecutable = process.env.OUR_FUTURE_TEST_SANDBOX_EXE;
  let testSandboxHome;
  let chatClients;
  const meterRoots={};
  if (live) {
    runner = (await import('./runtime/index.mjs')).createRuntimeFromEnvironment();
  } else if (!demo) {
    const loadLocalConfig = suffix => readFile(`${filename}.${suffix}.json`, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const connected = await loadLocalConfig('integrations');
    if (connected !== null) {
      const { createProjectIntegrations } = await import('./runtime/project-integrations.mjs');
      const { resolveInstalledClients } = await import('./runtime/codex-installation.mjs');
      const config = await resolveInstalledClients(JSON.parse(connected));
      // Restrict archive attribution to explicitly configured local clients.
      // Only registered execution thread IDs are eligible for reading.
      const home=process.env.USERPROFILE;
      if (config.codex) meterRoots.codex=config.codex.desktop?.codexHome ?? process.env.CODEX_HOME ?? (home && join(home,'.codex'));
      if (config.deepseek) meterRoots.deepseek=config.deepseek.dshHome ?? process.env.DSH_HOME ?? (home && join(home,'.dsh'));
      integrations = await createProjectIntegrations(config, process.env, { filename });
      chatClients = config;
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
  const chatScratch = join(dirname(filename), 'runs', 'chat');
  if (chatLive) {
    const { createGeminiChatResponder } = await import('./casual-runner.mjs');
    try {
      casualResponder = createGeminiChatResponder(process.env, {
        userDefaults: process.argv.includes('--user-defaults'), scratch: chatScratch,
      });
    } catch (error) {
      console.error(`Antigravity暂时无法自动接话。已连接的助手仍可主动接话。\n${error.message}`);
    }
  } else if (!demo && !daily && !live && !runner) {
    const { localChatResponders } = await import('./casual-local.mjs');
    casualResponder = localChatResponders(chatClients, process.env, { scratch: chatScratch });
  }
  const nativeStation = !demo && !live && !daily && process.env.OUR_FUTURE_DESKTOP_STATION === '1';
  const hub = await startHub({ filename, demo, assistantTokens, runner, integrations, casualResponder,
    stationOptions: nativeStation ? {serviceConfig:await localStationConfig(),native:true,requireInstalled:true,meterRoots,
      autoConnect:process.env.OUR_FUTURE_WORKBUDDY_AUTO_CONNECT === '1',
      initFailure:process.env.OUR_FUTURE_WORKBUDDY_INIT_FAILURE} : {},
    workBuddy: process.env.OUR_FUTURE_WORKBUDDY_ENABLED === '1' ? {
      keyPath: process.env.OUR_FUTURE_WORKBUDDY_KEY,
      certPath: process.env.OUR_FUTURE_WORKBUDDY_CERT,
      port: Number(process.env.OUR_FUTURE_WORKBUDDY_PORT ?? 43218),
      ...(process.platform === 'win32' && process.env.OUR_FUTURE_WORKBUDDY_LOCAL_EXE && {
        local: {
          executable: process.env.OUR_FUTURE_WORKBUDDY_LOCAL_EXE,
          autoConnectProjects: process.env.OUR_FUTURE_WORKBUDDY_AUTO_CONNECT === '1',
          autoLaunchClients: process.env.OUR_FUTURE_WORKBUDDY_AUTO_LAUNCH === '1',
        },
      }),
    } : null,
    localRuntime: { sandboxExecutable: testSandboxExecutable, sandboxHome: testSandboxHome },
    testLauncher: createWindowsProjectTestLauncher(testSandboxExecutable, { codexHome: testSandboxHome }),
    port: Number(process.env.OUR_FUTURE_PORT ?? 4318),
    executionOptions: { maximumAutomaticStarts: limitFromEnvironment('OUR_FUTURE_AUTO_START_LIMIT', 10),
      reviewReturnLimit: limitFromEnvironment('OUR_FUTURE_REVIEW_RETURN_LIMIT', 2) },
    geminiMember: !demo && !live && !runner, autoDispatch: Boolean(runner || integrations || (!demo && !live)),
    frontendDir: join(HERE, '..', 'frontend', 'dist') });
  const stop = async () => { try { await hub.close(); } catch (error) { console.error(error); process.exitCode = 1; } };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let operatorUrl = hub.operatorUrl;
  if (daily) {
    try {
      hub.chat.ensureDailyRoom();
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
