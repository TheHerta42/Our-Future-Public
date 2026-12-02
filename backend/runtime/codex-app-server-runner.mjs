import { spawn } from 'node:child_process';
import { isAbsolute, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs';
import { assignmentPrompt, AUTH_FAILURE, codexMcpTools, codexRunEnvironment, codexStderrLimit, scopedEndpoint, supportsAssignment, TOKEN_ENV } from './codex-runner.mjs';
import { codexHomeEnvironment, probeCodexModels, readCodexModelCatalog } from './codex-project.mjs';
import { HUB_PERMISSION_TOOL_TIMEOUT_MS } from './deepseek-native-plugin/hub-tool-names.js';
import { modelLimitReason } from './deepseek-native-plugin/model-limits.js';

const PROVIDER = 'codex-app-server';
const SESSION_BUSY = 'provider_session_busy';
// The installed stdio App Server reports generic interactive clients as "vscode".
const INTERACTIVE_SOURCES = new Set(['appServer', 'vscode']);
const DISABLED_FEATURES = ['shell_tool', 'skill_mcp_dependency_install', 'apps', 'plugins', 'hooks'];
const MCP_SCOPE_FIELDS = new Set(['url', 'bearer_token_env_var', 'environment_id', 'enabled', 'required',
  'startup_timeout_sec', 'tool_timeout_sec', 'startup_readiness', 'default_tools_approval_mode', 'enabled_tools']);

function sameDirectory(actual, expected) {
  return typeof actual === 'string' && isAbsolute(actual) && relative(expected, actual) === '';
}

function runError(reason) {
  return new Error(reason);
}

function connect(executable, args, { cwd, env, signal, spawnProcess, rejectedRequest }) {
  if (signal.aborted) throw signal.reason;
  const child = spawnProcess(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 0;
  let failure = null;
  let authFailed = false;
  let stderrLimit;
  let pendingTurn;
  const terminalTurns = new Map();
  const limitReasons = new Map();
  const closed = new Promise(resolve => child.once('close', resolve));

  function disconnect(error) {
    if (failure) return;
    failure = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    pendingTurn?.reject(error);
    pendingTurn = null;
  }
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  const cancel = () => disconnect(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  child.on('error', () => disconnect(runError('provider_connection_lost')));
  child.stdin.on('error', () => disconnect(runError('provider_connection_lost')));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => {
    authFailed ||= AUTH_FAILURE.test(text);
    stderrLimit ??= codexStderrLimit(text);
  });
  child.once('close', () => disconnect(runError(authFailed ? 'provider_authentication_required' : stderrLimit ?? 'provider_connection_lost')));

  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.method && Object.hasOwn(message, 'id')) {
      rejectedRequest?.(message.method, message.params);
      send({ id: message.id, error: { code: -32601, message: 'Interactive requests are unavailable.' } });
      return;
    }
    if (message?.method === 'error') {
      const { threadId, turnId, willRetry, error } = message.params ?? {};
      const reason = modelLimitReason(error);
      if (reason && threadId && turnId && willRetry === false) limitReasons.set(JSON.stringify([threadId, turnId]), reason);
      return;
    }
    if (message?.method === 'turn/completed') {
      const { threadId, turn } = message.params ?? {};
      if (threadId && turn?.id) {
        const key = JSON.stringify([threadId, turn.id]);
        const terminal = { ...turn, limitReason: modelLimitReason(turn.error) ?? limitReasons.get(key) };
        terminalTurns.set(key, terminal);
        if (pendingTurn?.key === key) {
          pendingTurn.resolve(terminal);
          pendingTurn = null;
        }
      }
      return;
    }
    const request = pending.get(message?.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) {
      const { code, message: detail } = message.error;
      let reason = modelLimitReason(message.error) ?? request.reason;
      // An idle desktop thread can still own the writer in another App Server process.
      if (request.resumeThreadId && code === -32600 && detail === `thread ${request.resumeThreadId} already has an active writer`) {
        reason = SESSION_BUSY;
      } else if (AUTH_FAILURE.test(detail ?? '')) {
        reason = 'provider_authentication_required';
      }
      request.reject(runError(reason));
    } else {
      request.resolve(message.result);
    }
  });

  return {
    request(method, params, reason = 'provider_protocol_error') {
      if (failure) return Promise.reject(failure);
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const resumeThreadId = method === 'thread/resume' ? params.threadId : undefined;
        pending.set(id, { resolve, reject, reason, resumeThreadId });
        send({ id, method, params });
      });
    },
    notify: send,
    waitForTurn(threadId, turnId) {
      const key = JSON.stringify([threadId, turnId]);
      if (terminalTurns.has(key)) return Promise.resolve(terminalTurns.get(key));
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => { pendingTurn = { key, resolve, reject }; });
    },
    async close() {
      signal.removeEventListener('abort', cancel);
      if (!child.stdin.destroyed) child.stdin.end();
      const force = setTimeout(() => child.kill('SIGKILL'), 750);
      try { await closed; } finally {
        clearTimeout(force);
        lines.close();
      }
    },
  };
}

async function initialize(connection, cwd) {
  await connection.request('initialize', {
    clientInfo: { name: 'our-future-hub', title: 'Our Future', version: '1.0' },
    capabilities: { experimentalApi: true, explicitGatewayOauth: true },
  });
  connection.notify({ method: 'initialized' });
  const result = await connection.request('config/read', { cwd, includeLayers: false });
  const config = result?.config;
  if (!config || !config.mcp_servers || config.features?.shell_tool !== false ||
      config.web_search !== 'disabled') throw runError('provider_scope_unverified');
  return config;
}

function otherServers(servers) {
  return Object.keys(servers).filter(name => name !== 'our_future' && servers[name]?.enabled !== false);
}

export function createCodexAppServerRunner({ executable, projectId, allowStandaloneSession = false,
  codexHome, timeoutMs = ASSIGNMENT_TIMEOUT_MS, spawnProcess = spawn } = {}) {
  const standalone = allowStandaloneSession === true && projectId === null;
  if (typeof executable !== 'string' || !isAbsolute(executable) ||
      (!standalone && (typeof projectId !== 'string' || !/^[\w-]{1,128}$/.test(projectId)))) {
    throw new TypeError('Codex App Server requires an absolute executable and a native project ID or explicit standalone mode');
  }
  if (codexHome !== undefined && (typeof codexHome !== 'string' || !isAbsolute(codexHome))) {
    throw new TypeError('Codex App Server requires an absolute Codex home');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('Codex App Server timeoutMs must be positive');

  return {
    members: ['codex'],
    supportsTaskPermissions: true,
    usesProjectDirectory: true,
    supports: supportsAssignment,
    probe: options => probeCodexModels({ executable, spawnProcess, codexHome }, options),
    async run(job, { signal = job.signal, onSession, onStarted, onEvent } = {}) {
      const provider = PROVIDER;
      if (job.recipient !== 'codex' || !supportsAssignment(job) || (job.nativeProjectId && job.nativeProjectId !== projectId)) {
        return { state: 'blocked', reason: 'provider_not_configured', provider };
      }
      const cwd = job.workspaceDir;
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) return { state: 'blocked', reason: 'provider_workspace_required', provider };
      if (signal?.aborted) return { state: 'cancelled', reason: 'provider_cancelled', provider };
      const resumeSessionId = job.resumeSessionId;
      if (resumeSessionId !== undefined && (typeof resumeSessionId !== 'string' || !/^[\w-]{1,128}$/.test(resumeSessionId))) {
        return { state: 'blocked', reason: 'provider_thread_resume_failed', provider };
      }
      const endpoint = scopedEndpoint(job.mcpUrl);
      if (typeof job.mcpToken !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(job.mcpToken)) {
        throw new TypeError('Codex App Server requires a scoped credential');
      }
      const taskTitle = typeof job.taskTitle === 'string' ? job.taskTitle.trim().replace(/\s+/g, ' ') : '';
      const mcpTools = codexMcpTools(job);
      const toolTimeoutSec = HUB_PERMISSION_TOOL_TIMEOUT_MS / 1000;
      const req = new AbortController();
      const cancel = () => req.abort(runError('provider_cancelled'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      const deadline = setTimeout(() => req.abort(runError('provider_timeout')), timeoutMs);
      deadline.unref();

      const args = [
        'app-server', '--listen', 'stdio://',
        ...DISABLED_FEATURES.flatMap(feature => ['--disable', feature]),
        '-c', 'web_search="disabled"',
        '-c', `mcp_servers.our_future.url=${JSON.stringify(endpoint.href)}`,
        '-c', `mcp_servers.our_future.bearer_token_env_var="${TOKEN_ENV}"`,
        '-c', 'mcp_servers.our_future.enabled=true',
        '-c', 'mcp_servers.our_future.required=true',
        '-c', `mcp_servers.our_future.enabled_tools=${JSON.stringify(mcpTools)}`,
        '-c', `mcp_servers.our_future.tool_timeout_sec=${toolTimeoutSec}`,
        '-c', 'mcp_servers.our_future.default_tools_approval_mode="approve"',
      ];
      const env = codexHomeEnvironment(codexRunEnvironment(job.mcpToken), codexHome);
      let connection;
      let externalRunId;
      let turnRequested = false;
      let turnId;
      let turnCompleted = false;
      const options = { cwd, env, signal: req.signal, spawnProcess, rejectedRequest(method, params) {
        if (!turnRequested || !externalRunId || params?.threadId !== externalRunId || (turnId && params.turnId !== turnId)) return;
        const tool = { 'item/commandExecution/requestApproval': 'commandExecution', 'item/fileChange/requestApproval': 'fileChange',
          'item/permissions/requestApproval': 'permissions' }[method];
        if (typeof tool === 'string') void Promise.resolve().then(() => onEvent?.({ type: 'tool_blocked', tool,
          reason: '原生工具授权未开放，请使用工作区对应工具。' })).catch(() => {});
      } };

      try {
        connection = connect(executable, args, options);
        let config = await initialize(connection, cwd);
        const extra = otherServers(config.mcp_servers);
        if (extra.length) {
          if (extra.some(name => !/^[\w-]{1,128}$/.test(name))) throw runError('provider_scope_unverified');
          await connection.close();
          connection = null;
          const overrides = extra.flatMap(name => ['-c', `mcp_servers.${name}.enabled=false`]);
          connection = connect(executable, [...args, ...overrides], options);
          config = await initialize(connection, cwd);
        }
        const servers = config.mcp_servers;
        const own = servers.our_future;
        if (otherServers(servers).length || own?.url !== endpoint.href || own.bearer_token_env_var !== TOKEN_ENV ||
            (own.environment_id && own.environment_id !== 'local') ||
            Object.keys(own).some(key => !MCP_SCOPE_FIELDS.has(key)) ||
            own.enabled === false || own.required !== true || own.default_tools_approval_mode !== 'approve' ||
            own.tool_timeout_sec !== toolTimeoutSec ||
            JSON.stringify(own.enabled_tools) !== JSON.stringify(mcpTools)) throw runError('provider_scope_unverified');

        const matchesSession = thread => typeof thread?.id === 'string' && /^[\w-]{1,128}$/.test(thread.id) &&
          INTERACTIVE_SOURCES.has(thread.source) && thread.ephemeral === false &&
          (thread.projectId ?? null) === projectId && sameDirectory(thread.cwd, cwd);
        let model = job.requestedModel;
        if (resumeSessionId && !model && job.resetToClientDefault) {
          model = config.model || (await readCodexModelCatalog(connection.request)).catalogDefault;
          if (!model) throw runError('model_switch_rejected');
        }
        const modelOverride = model ? { model } : {};
        let session;
        if (resumeSessionId) {
          const { thread: existing } = await connection.request('thread/read', {
            threadId: resumeSessionId, includeTurns: false,
          }, 'provider_thread_resume_failed');
          if (!matchesSession(existing) || existing.id !== resumeSessionId) throw runError('provider_scope_unverified');
          if (existing.status?.type === 'active') throw runError(SESSION_BUSY);
          session = await connection.request('thread/resume', {
            ...modelOverride, threadId: resumeSessionId, cwd, runtimeWorkspaceRoots: [cwd],
            approvalPolicy: 'never', sandbox: 'read-only', excludeTurns: true,
          }, 'provider_thread_resume_failed');
          if (session?.thread?.id !== resumeSessionId || session.thread.source !== existing.source) {
            throw runError('provider_scope_unverified');
          }
        } else {
          session = await connection.request('thread/start', {
            ...modelOverride, cwd, projectId, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false,
            ...(standalone && { runtimeWorkspaceRoots: [cwd] }),
          }, 'provider_thread_start_failed');
        }
        if (model && session?.model !== model) throw runError('model_switch_rejected');
        const thread = session?.thread;
        const roots = session?.runtimeWorkspaceRoots;
        if ((standalone || resumeSessionId) && roots !== undefined &&
            (!Array.isArray(roots) || roots.length !== 1 || !sameDirectory(roots[0], cwd))) throw runError('provider_scope_unverified');
        if (!matchesSession(thread) || session.approvalPolicy !== 'never' || session.sandbox?.type !== 'readOnly' ||
            session.sandbox.networkAccess === true) throw runError('provider_scope_unverified');
        if (thread.status?.type === 'active') throw runError(SESSION_BUSY);
        externalRunId = thread.id;
        const metadata = { provider, externalRunId, cwd, nativeProjectId: projectId, nativeSource: thread.source,
          ...(typeof session.model === 'string' && { effectiveModel: session.model, modelSource: 'client_reported' }) };
        await onSession?.(metadata);
        if (taskTitle && (!resumeSessionId || thread.name !== taskTitle)) {
          await connection.request('thread/name/set', { threadId: externalRunId, name: taskTitle });
        }

        if (req.signal.aborted) throw req.signal.reason;
        turnRequested = true;
        const started = await connection.request('turn/start', {
          ...modelOverride, threadId: externalRunId, cwd, approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          input: [{ type: 'text', text: assignmentPrompt({ ...job, taskTitle }) }],
        }, 'provider_turn_start_unconfirmed');
        turnId = started?.turn?.id;
        if (!turnId) throw runError('provider_turn_start_unconfirmed');
        await onStarted?.(metadata);

        const turn = await connection.waitForTurn(externalRunId, turnId);
        if (turn.status === 'interrupted') return { state: 'cancelled', reason: 'provider_cancelled', stopConfirmed: true, ...metadata };
        if (turn.status !== 'completed') {
          return { state: 'needs_review', reason: turn.limitReason ?? (AUTH_FAILURE.test(turn.error?.message ?? '')
            ? 'provider_authentication_required' : 'provider_turn_incomplete'), ...metadata };
        }
        turnCompleted = true;

        const { thread: saved } = await connection.request('thread/read', { threadId: externalRunId, includeTurns: false });
        const nativeTitleVerified = !taskTitle || saved?.name === taskTitle;
        const sessionVerified = matchesSession(saved) && saved.id === externalRunId && saved.source === thread.source;
        return { state: 'finished', ...metadata, nativeTitleVerified,
          ...(standalone ? { sessionVerified } : { nativeProjectLinked: sessionVerified && nativeTitleVerified }) };
      } catch (error) {
        const reason = req.signal.reason?.message ?? (typeof error?.message === 'string' && /^(?:provider_[a-z_]+|model_switch_rejected)$/.test(error.message)
          ? error.message : 'provider_connection_lost');
        return {
          state: turnCompleted ? 'finished' : reason === 'provider_cancelled' ? 'cancelled' : turnRequested ? 'needs_review' : 'blocked',
          reason, provider, externalRunId, cwd, ...(turnCompleted && { nativeProjectId: projectId,
            ...(standalone ? { sessionVerified: false } : { nativeProjectLinked: false }) }),
        };
      } finally {
        if (req.signal.aborted && turnId && !turnCompleted && connection) {
          connection.notify({ id: 'shutdown-interrupt', method: 'turn/interrupt', params: { threadId: externalRunId, turnId } });
        }
        clearTimeout(deadline);
        signal?.removeEventListener('abort', cancel);
        await connection?.close();
      }
    },
  };
}
