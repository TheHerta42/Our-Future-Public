import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalDirectory, verifyAntigravityProject } from './antigravity-project.mjs';
import { directoryKey, openDirectoryGrants } from './deepseek-native-plugin/directory-grants.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const projectIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const requestLifetime = 30_000;
const pollEvery = 200;
const maxBytes = 128 * 1024;
const blocked = reason => ({ state: 'blocked', reason });
const uncertain = (reason = 'native_sidecar_confirmation_missing', fields = {}) => ({ state: 'uncertain', reason, ...fields });
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

function contains(parent, child) {
  const tail = relative(parent, child);
  return tail === '' || (!isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`));
}

const absolute = path => typeof path === 'string' && isAbsolute(path);
const validIdentity = ({ projectId, nativeProjectId }) => typeof projectId === 'string' && projectIdentifier.test(projectId) &&
  typeof nativeProjectId === 'string' && uuid.test(nativeProjectId);

async function openScope({ queueDir, keyFile, workspaceDir, projectId, nativeProjectId, directoryGrantsFile, projectMode }) {
  const shared = ['override', 'bound'].includes(projectMode);
  if (![queueDir, keyFile].every(absolute) || (shared ? !absolute(directoryGrantsFile) :
    (!absolute(workspaceDir) || !validIdentity({ projectId, nativeProjectId })))) {
    throw new TypeError('Expected one native project and absolute sidecar paths');
  }
  const [queue, keyPath] = await Promise.all([realpath(queueDir), realpath(keyFile)]);
  if (!(await lstat(queue)).isDirectory() ||
      !(await lstat(keyPath)).isFile()) throw new TypeError('Sidecar mailbox and key require protected paths outside the workspace');
  const key = await readFile(keyPath);
  if (key.length !== 32) throw new TypeError('Sidecar key must contain 32 raw bytes');
  if (shared) {
    const workspace = projectMode === 'bound' && workspaceDir !== undefined ? await canonicalDirectory(workspaceDir) : undefined;
    if (workspace === null || (workspace && (!samePath(workspace, workspaceDir) ||
        !samePath(queue, queueDir) || !samePath(keyPath, keyFile)))) {
      throw new TypeError('The bound Sidecar needs exact canonical project and mailbox paths');
    }
    return { queue, keyPath, key, directoryGrantsFile, projectMode, workspace };
  }
  const workspace = await canonicalDirectory(workspaceDir);
  if (!workspace || contains(workspace, queue) || contains(workspace, keyPath) || contains(queue, workspace)) {
    throw new TypeError('Sidecar mailbox and key require protected paths outside the workspace');
  }
  return { queue, workspace, projectId, nativeProjectId, key };
}

async function requestScope(mailbox, request) {
  if (!mailbox) return null;
  const { projectId, nativeProjectId, workspaceDir } = request;
  if (!mailbox.projectMode) {
    return projectId === mailbox.projectId && nativeProjectId === mailbox.nativeProjectId ? mailbox : null;
  }
  if (!validIdentity(request) || !absolute(workspaceDir)) return null;
  const [workspace, grantFile] = await Promise.all([
    canonicalDirectory(workspaceDir), realpath(mailbox.directoryGrantsFile).catch(() => null),
  ]);
  if (!workspace || !grantFile || !samePath(workspaceDir, workspace) ||
      (mailbox.workspace && !samePath(workspace, mailbox.workspace)) ||
      contains(workspace, mailbox.queue) || contains(workspace, mailbox.keyPath) || contains(mailbox.queue, workspace) ||
      contains(workspace, grantFile)) return null;
  const grants = await openDirectoryGrants(grantFile).catch(() => null);
  if (!grants?.has(directoryKey(workspace))) return null;
  return { ...mailbox, projectId, nativeProjectId, workspaceDir };
}

function signature(key, kind, payload) {
  return createHmac('sha256', key).update(`our-future/antigravity-sidecar/${kind}/v1\0`)
    .update(JSON.stringify(payload)).digest('hex');
}

function packet(scope, kind, fields) {
  const payload = { projectId: scope.projectId, nativeProjectId: scope.nativeProjectId, workspaceDir: scope.workspaceDir, ...fields };
  return `${JSON.stringify({ payload, signature: signature(scope.key, kind, payload) })}\n`;
}

async function readPacket(scope, kind, path) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > maxBytes) return null;
    const data = await readFile(path, 'utf8');
    const { payload, signature: recorded } = JSON.parse(data);
    if (!payload || (scope.projectId !== undefined && (payload.projectId !== scope.projectId ||
        payload.nativeProjectId !== scope.nativeProjectId || payload.workspaceDir !== scope.workspaceDir)) ||
        typeof recorded !== 'string' || !/^[a-f0-9]{64}$/.test(recorded)) return null;
    const actual = signature(scope.key, kind, payload);
    return timingSafeEqual(Buffer.from(recorded, 'hex'), Buffer.from(actual, 'hex')) ? payload : null;
  } catch {
    return null;
  }
}

function validRequest(request, runId) {
  if (request?.runId !== runId || !Number.isSafeInteger(request?.expiresAt)) return false;
  const hasResumeTarget = typeof request.resumeSessionId === 'string' && uuid.test(request.resumeSessionId);
  if (request.inspectOnly === true) return hasResumeTarget && request.title === undefined && request.prompt === undefined;
  return request.inspectOnly === undefined && typeof request.title === 'string' && request.title.trim() && request.title.length <= 200 &&
    typeof request.prompt === 'string' && request.prompt.trim() && Buffer.byteLength(request.prompt) <= 64 * 1024 &&
    !request.prompt.includes('\0') && JSON.stringify(request.prompt).length <= 24_000 &&
    (request.resumeSessionId === undefined || hasResumeTarget);
}

async function writePacket(scope, kind, destination, fields) {
  const encoded = packet(scope, kind, fields);
  if (Buffer.byteLength(encoded) > maxBytes) throw new RangeError('Sidecar packet exceeds the mailbox limit');
  const temporary = join(dirname(destination), `.of-sidecar-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, encoded, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function queueRequest(scope, request) {
  const destination = join(scope.queue, request.runId);
  const stage = join(scope.queue, `.of-sidecar-${randomUUID()}`);
  const kind = request.resumeSessionId ? 'resume' : 'request';
  const requestPath = join(stage, kind + '.json');
  await mkdir(stage, { mode: 0o700 });
  try {
    // A legacy worker must not interpret a continuation as permission to create a conversation.
    await writePacket(scope, kind, requestPath, request);
    try {
      await rename(stage, destination);
      return true;
    } catch (error) {
      if (!(await lstat(destination).catch(() => null))?.isDirectory()) throw error;
      return false;
    }
  } finally {
    await rm(requestPath, { force: true }).catch(() => {});
    await rmdir(stage).catch(() => {});
  }
}

async function claim(runDirectory) {
  let marker;
  try {
    marker = await open(join(runDirectory, 'claimed'), 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try { await marker.sync(); } finally { await marker.close(); }
  return true;
}

const safeReasons = new Set(['provider_cancelled', 'native_sidecar_unavailable', 'native_sidecar_confirmation_missing',
  'native_sidecar_expired', 'native_sidecar_scope_changed', 'native_sidecar_project_mismatch',
  'native_sidecar_resume_unavailable', 'native_sidecar_conversation_mismatch', 'native_sidecar_conversation_busy',
  'native_sidecar_conversation_ready', 'native_sidecar_conversation_read_address', 'native_sidecar_conversation_read_auth',
  'native_sidecar_conversation_read_http', 'native_sidecar_conversation_read_transport',
  'native_sidecar_conversation_read_id', 'native_sidecar_conversation_read_project', 'native_sidecar_conversation_read_status']);

function safeResult(outcome, resumeSessionId) {
  const exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : null;
  if (outcome?.state === 'started' && typeof outcome.externalRunId === 'string' && uuid.test(outcome.externalRunId) &&
      outcome.nativeProjectLinked === true) {
    if (resumeSessionId && outcome.externalRunId.toLowerCase() !== resumeSessionId.toLowerCase()) {
      return uncertain('native_sidecar_conversation_mismatch', { exitCode });
    }
    return { state: 'started', exitCode, externalRunId: outcome.externalRunId, nativeProjectLinked: true };
  }
  const reason = safeReasons.has(outcome?.reason) ? outcome.reason : 'native_sidecar_confirmation_missing';
  const safeId = typeof outcome?.externalRunId === 'string' && uuid.test(outcome.externalRunId) &&
    (!resumeSessionId || outcome.externalRunId.toLowerCase() === resumeSessionId.toLowerCase()) ? outcome.externalRunId : null;
  return outcome?.state === 'blocked' ? { ...blocked(reason), exitCode }
    : uncertain(reason, { exitCode, ...(safeId && { externalRunId: safeId }) });
}

export function createAntigravitySidecarLaunch(config) {
  const verified = openScope({ ...config, projectMode: config.projectMode ?? (config.directoryGrantsFile ? 'override' : undefined) })
    .catch(() => null);
  async function readiness(mailbox, scope, resumeSessionId, inspectOnly) {
    if (!scope) return blocked('native_sidecar_unavailable');
    const ready = await readPacket(mailbox, 'ready', join(mailbox.queue, 'ready.json'));
    if (ready?.projectMode !== mailbox.projectMode || !Number.isSafeInteger(ready?.at) ||
      Math.abs(Date.now() - ready.at) > requestLifetime + 3000) return blocked('native_sidecar_unavailable');
    if (mailbox.projectMode === 'bound' && ready.boundNativeProjectId !== scope.nativeProjectId) {
      return blocked('native_sidecar_project_mismatch');
    }
    if ((resumeSessionId && ready.supportsConversationResume !== true) ||
        (inspectOnly && ready.supportsConversationInspection !== true)) {
      return blocked('native_sidecar_resume_unavailable');
    }
    return { state: 'ready' };
  }
  const launch = async ({ projectId, nativeProjectId, workspaceDir, runId, title, prompt, resumeSessionId, inspectOnly, signal }) => {
    const mailbox = await verified;
    const scope = await requestScope(mailbox, { projectId, nativeProjectId, workspaceDir });
    const request = { runId, title, prompt, resumeSessionId, inspectOnly, expiresAt: Date.now() + requestLifetime };
    if (!scope || typeof runId !== 'string' || !uuid.test(runId) || !validRequest(request, runId)) {
      return blocked('native_sidecar_unavailable');
    }
    if (signal?.aborted) return blocked('provider_cancelled');
    const runDirectory = join(scope.queue, runId);
    const resultPath = join(runDirectory, 'result.json');
    const existing = await readPacket(scope, 'result', resultPath);
    if (existing?.runId === runId) return safeResult(existing, resumeSessionId);
    const ready = await readiness(mailbox, scope, resumeSessionId, inspectOnly);
    if (ready.state !== 'ready') return ready;

    let queued = false;
    try {
      signal?.throwIfAborted();
      await queueRequest(scope, request);
      queued = true;
      while (Date.now() < request.expiresAt && !signal?.aborted) {
        const outcome = await readPacket(scope, 'result', resultPath);
        if (outcome?.runId === runId) return safeResult(outcome, resumeSessionId);
        await pause(Math.max(1, Math.min(pollEvery, request.expiresAt - Date.now())), undefined, { signal });
      }
    } catch {
      if (!queued) return blocked(signal?.aborted ? 'provider_cancelled' : 'native_sidecar_unavailable');
    }

    const reason = signal?.aborted ? 'provider_cancelled' : 'native_sidecar_expired';
    try {
      if (await claim(runDirectory)) {
        await rm(join(runDirectory, resumeSessionId ? 'resume.json' : 'request.json'), { force: true });
        await writePacket(scope, 'result', resultPath, { runId, ...blocked(reason), exitCode: null });
        return blocked(reason);
      }
    } catch {
      // A queue error after publication cannot establish whether the worker acted.
    }
    const outcome = await readPacket(scope, 'result', resultPath);
    return outcome?.runId === runId ? safeResult(outcome, resumeSessionId) : uncertain();
  };
  launch.checkReady = async params => {
    const mailbox = await verified;
    return readiness(mailbox, await requestScope(mailbox, params));
  };
  launch.inspectContinuation = ({ projectId, nativeProjectId, workspaceDir, runId, resumeSessionId, signal }) =>
    launch({ projectId, nativeProjectId, workspaceDir, runId, resumeSessionId, inspectOnly: true, signal });
  launch.heartbeat = async () => {
    const mailbox = await verified;
    if (!mailbox) return null;
    const ready = await readPacket(mailbox, 'ready', join(mailbox.queue, 'ready.json'));
    if (!ready || !Number.isSafeInteger(ready.at)) return null;
    return { fresh: Math.abs(Date.now() - ready.at) <= requestLifetime + 3000, at: ready.at };
  };
  return launch;
}

export async function runAntigravitySidecarMailbox(config, launchNative, { signal, boundNativeProjectId } = {}) {
  const scope = await openScope(config);
  let readyAt = 0;
  while (!signal?.aborted) {
    if (Date.now() - readyAt >= 2000) {
      readyAt = Date.now();
      await writePacket(scope, 'ready', join(scope.queue, 'ready.json'), {
        at: readyAt, projectMode: scope.projectMode, boundNativeProjectId,
        supportsConversationResume: true, supportsConversationInspection: true,
      });
    }
    for (const entry of await readdir(scope.queue, { withFileTypes: true })) {
      if (signal?.aborted) break;
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const runDirectory = join(scope.queue, entry.name);
      const resumePath = join(runDirectory, 'resume.json');
      const resume = await readPacket(scope, 'resume', resumePath);
      const requestPath = resume ? resumePath : join(runDirectory, 'request.json');
      const request = resume ?? await readPacket(scope, 'request', requestPath);
      if (!validRequest(request, entry.name) || !!resume !== !!request.resumeSessionId ||
          (scope.projectMode && !validIdentity(request)) || !(await claim(runDirectory))) continue;
      let outcome;
      try {
        await rm(requestPath, { force: true });
        if (signal?.aborted) outcome = blocked('provider_cancelled');
        else if (request.expiresAt <= Date.now() || request.expiresAt > Date.now() + requestLifetime) outcome = blocked('native_sidecar_expired');
        else if (scope.projectMode && !(await requestScope(scope, request))) outcome = blocked('native_sidecar_scope_changed');
        else outcome = await launchNative(scope.projectMode ? request : { ...request, workspaceDir: scope.workspace }, signal);
      } catch {
        outcome = uncertain();
      }
      const resultScope = scope.projectMode ? { ...scope, projectId: request.projectId,
        nativeProjectId: request.nativeProjectId, workspaceDir: request.workspaceDir } : scope;
      await writePacket(resultScope, 'result', join(runDirectory, 'result.json'), {
        runId: entry.name, ...safeResult(outcome, request.resumeSessionId),
      });
    }
    await pause(pollEvery, undefined, { signal }).catch(error => { if (!signal?.aborted) throw error; });
  }
}

async function appContext() {
  const { USERPROFILE: profile, LOCALAPPDATA: local, ANTIGRAVITY_EXECUTABLE_DATA_DIR: data } = process.env;
  if (process.platform !== 'win32' || ![profile, local, data].every(path => typeof path === 'string' && isAbsolute(path))) return null;
  const cwd = process.cwd();
  const sidecarId = basename(cwd);
  const configDirectory = join(profile, '.gemini', 'config');
  if (!samePath(dirname(cwd), join(configDirectory, 'sidecars')) ||
      !samePath(data, join(profile, '.gemini', 'antigravity', 'sidecar_data', sidecarId, 'data'))) return null;
  const expectedLocal = join(profile, 'AppData', 'Local');
  if (!samePath(await realpath(local), expectedLocal)) return null;
  const executable = join(expectedLocal, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  if (!samePath(await realpath(executable), executable) || !(await lstat(executable)).isFile()) return null;
  return { executable, sidecarId, appConfig: join(configDirectory, 'config.json'), projectsDir: join(configDirectory, 'projects') };
}

async function appBinding(context) {
  try {
    const config = JSON.parse((await readFile(context.appConfig, 'utf8')).replace(/^\uFEFF/, ''));
    const binding = config?.sidecars?.[context.sidecarId];
    return binding?.enabled === true && typeof binding.projectId === 'string' && uuid.test(binding.projectId)
      ? binding.projectId : null;
  } catch {
    return null;
  }
}

function invokeAgentApi(executable, args, timeoutMs, signal, projectId) {
  return new Promise(resolveResult => {
    if (signal?.aborted || timeoutMs <= 0) return resolveResult({ exitCode: null, output: '', started: false });
    const child = spawn(executable, ['agentapi', ...args], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: projectId ? { ...process.env, ANTIGRAVITY_PROJECT_ID: projectId } : process.env,
    });
    const chunks = [];
    let size = 0;
    let started = false;
    const stop = () => child.kill();
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.once('spawn', () => { started = true; });
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) stop();
      else chunks.push(chunk);
    });
    const finish = exitCode => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolveResult({ started, exitCode, output: exitCode === 0 && size <= maxBytes ? Buffer.concat(chunks).toString('utf8') : '' });
    };
    child.once('error', () => finish(null));
    child.once('close', finish);
  });
}

function identifiers(output) {
  const conversations = new Set();
  const projects = new Set();
  const workspaceUris = new Set();
  const rootConversations = new Set();
  const sidecars = new Set();
  function visit(value, parent = '') {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      const field = key.replace(/[_-]/g, '').toLowerCase();
      if (field === 'workspaceuris' && Array.isArray(item)) {
        for (const uri of item) workspaceUris.add(uri);
      }
      if (field === 'sidecarid' && parent === 'sidecar' && typeof item === 'string') sidecars.add(item);
      if (typeof item === 'string' && uuid.test(item)) {
        if (field === 'conversationid' || field === 'cascadeid' || (field === 'id' && ['root', 'conversation', 'cascade'].includes(parent))) {
          conversations.add(item.toLowerCase());
        }
        if (field === 'projectid' || (field === 'id' && parent === 'project')) projects.add(item.toLowerCase());
        if (field === 'rootconversationid') rootConversations.add(item.toLowerCase());
      } else if (typeof item === 'object') visit(item, field);
    }
  }
  const text = output.trim();
  try {
    const value = JSON.parse(text);
    if (typeof value === 'string' && uuid.test(value)) conversations.add(value.toLowerCase());
    else visit(value, 'root');
  } catch {
    const line = /^(?:(?:created(?: a new)? conversation(?: with ID)?|new conversation(?: ID)?|conversation ID)\s*:?\s+)?([a-f0-9-]{36})$/i.exec(text);
    if (line && uuid.test(line[1])) conversations.add(line[1].toLowerCase());
  }
  return { conversations, projects, workspaceUris, rootConversations, sidecars };
}

async function matchesWorkspace(uris, workspaceDir) {
  if (!uris.size) return false;
  const canonical = await Promise.all([...uris].map(async uri => {
    try { return await canonicalDirectory(fileURLToPath(uri)); } catch { return null; }
  }));
  return canonical.every(path => path && samePath(path, workspaceDir));
}

async function appConversation(conversationId, timeoutMs, signal) {
  if (signal?.aborted || timeoutMs <= 0) return { reason: 'native_sidecar_conversation_read_transport' };
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrf } = process.env;
  let origin;
  try {
    origin = new URL(address?.startsWith('http://') ? address : 'http://' + address);
  } catch {
    return { reason: 'native_sidecar_conversation_read_address' };
  }
  if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname) ||
      !origin.port || origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash) {
    return { reason: 'native_sidecar_conversation_read_address' };
  }
  if (!csrf) return { reason: 'native_sidecar_conversation_read_auth' };
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (origin.hostname === 'localhost') origin.hostname = '127.0.0.1';
    const response = await fetch(new URL('/product.v1.ConversationService/GetConversation', origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'x-antigravity-csrf-token': csrf },
      body: JSON.stringify({ conversationId }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 401 || response.status === 403) return { reason: 'native_sidecar_conversation_read_auth' };
    if (!response.ok) return { reason: 'native_sidecar_conversation_read_http' };
    const result = await response.json();
    return { conversation: result?.conversation ?? result };
  } catch {
    return { reason: 'native_sidecar_conversation_read_transport' };
  }
}

async function hasCurrentGrant(context, request, projectMode) {
  const identity = createHash('sha256').update(directoryKey(request.workspaceDir)).digest('hex');
  const file = projectMode ? join(context.runGrantsDir ?? join(context.queueDir, 'run-grants'), identity + '.json')
    : join(context.queueDir, 'current-grant.json');
  try {
    const entry = await lstat(file);
    if (!entry.isFile() || entry.size > 4096) return false;
    const grant = JSON.parse(await readFile(file, 'utf8'));
    return grant.projectId === request.projectId && grant.runId === request.runId;
  } catch {
    return false;
  }
}

export async function launchInApp(context, request, signal, projectMode, {
  invoke = invokeAgentApi, readConversation = appConversation,
} = {}) {
  const binding = await appBinding(context);
  if (!binding || (projectMode !== 'override' && binding !== request.nativeProjectId)) {
    return blocked(projectMode ? 'native_sidecar_project_mismatch' : 'native_sidecar_scope_changed');
  }
  const verify = () => verifyAntigravityProject({ projectsDir: context.projectsDir,
    nativeProjectId: request.nativeProjectId, workspaceDir: request.workspaceDir });
  if (projectMode && !(await verify())) return blocked('native_sidecar_project_mismatch');
  const override = projectMode === 'override' ? request.nativeProjectId : undefined;
  const query = externalRunId => invoke(context.executable, ['get-conversation-metadata', externalRunId],
    Math.min(5000, request.expiresAt - Date.now()), signal, override);
  const expected = request.nativeProjectId.toLowerCase();
  if (request.resumeSessionId) {
    const existingId = request.resumeSessionId.toLowerCase();
    const matchesSession = async metadata => {
      const observed = identifiers(metadata.output);
      return metadata.exitCode === 0 && observed.projects.size === 1 && observed.projects.has(expected) &&
        observed.rootConversations.size === 1 && observed.rootConversations.has(existingId) &&
        (!observed.conversations.size || (observed.conversations.size === 1 && observed.conversations.has(existingId))) &&
        observed.sidecars.size === 1 && observed.sidecars.has(context.sidecarId) &&
        await matchesWorkspace(observed.workspaceUris, request.workspaceDir) && await verify();
    };
    if (!(await matchesSession(await query(existingId)))) return blocked('native_sidecar_conversation_mismatch');
    const { conversation, reason } = await readConversation(existingId, Math.min(5000, request.expiresAt - Date.now()), signal);
    if (reason) return blocked(reason);
    const id = conversation?.id ?? conversation?.conversationId;
    if (typeof id !== 'string' || id.toLowerCase() !== existingId) return blocked('native_sidecar_conversation_read_id');
    const project = conversation?.metadata?.projectId ?? conversation?.projectId;
    if (typeof project !== 'string' || project.toLowerCase() !== expected) return blocked('native_sidecar_conversation_read_project');
    const state = conversation?.state?.runState ?? conversation?.runState;
    if (state === 'RUN_STATE_RUNNING' || state === 'RUN_STATE_CANCELLING') return blocked('native_sidecar_conversation_busy');
    if (state !== 'RUN_STATE_IDLE') return blocked('native_sidecar_conversation_read_status');
    if (request.inspectOnly === true) return blocked('native_sidecar_conversation_ready');
    if (await appBinding(context) !== binding || !(await hasCurrentGrant(context, request, projectMode))) {
      return blocked('native_sidecar_scope_changed');
    }
    const result = await invoke(context.executable, ['send-message', existingId, request.prompt],
      Math.min(15_000, request.expiresAt - Date.now()), signal, override);
    if (!result.started) return blocked(signal?.aborted ? 'provider_cancelled' : 'native_sidecar_unavailable');
    if (result.exitCode !== 0 || !(await matchesSession(await query(existingId)))) {
      return uncertain(undefined, { exitCode: result.exitCode, externalRunId: existingId });
    }
    return { state: 'started', exitCode: result.exitCode, externalRunId: existingId, nativeProjectLinked: true };
  }
  const result = await invokeAgentApi(context.executable, ['new-conversation', `--title=${request.title}`, '--', request.prompt],
    Math.min(22_000, request.expiresAt - Date.now()), signal, override);
  if (!result.started) return blocked(signal?.aborted ? 'provider_cancelled' : 'native_sidecar_unavailable');
  const { conversations } = identifiers(result.output);
  const [externalRunId] = conversations;
  if (result.exitCode !== 0 || conversations.size !== 1) return uncertain(undefined, { exitCode: result.exitCode });

  const metadata = await query(externalRunId);
  const observed = identifiers(metadata.output);
  if (metadata.exitCode === 0 && observed.projects.size === 1 && observed.projects.has(expected) &&
    (!observed.conversations.size || (observed.conversations.size === 1 && observed.conversations.has(externalRunId))) &&
    (!projectMode || (await matchesWorkspace(observed.workspaceUris, request.workspaceDir) && await verify()))) {
    return { state: 'started', exitCode: result.exitCode, externalRunId, nativeProjectLinked: true };
  }
  return uncertain(undefined, { exitCode: result.exitCode, ...(!observed.projects.size && { externalRunId }) });
}

async function main() {
  if (process.argv[2] !== '--worker' || process.argv.length !== 4 || !isAbsolute(process.argv[3])) throw new Error('Invalid sidecar command');
  const context = await appContext();
  if (!context) throw new Error('Antigravity App sidecar context required');
  const config = JSON.parse((await readFile(process.argv[3], 'utf8')).replace(/^\uFEFF/, ''));
  const binding = await appBinding(context);
  if (!binding || (!config.projectMode && binding !== config.nativeProjectId)) {
    throw new Error('Antigravity App sidecar project binding changed');
  }
  if (config.projectMode === 'bound' && config.nativeProjectId !== undefined && binding !== config.nativeProjectId) {
    throw new Error('Antigravity App Sidecar is bound to a different native project');
  }
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) {
    throw new Error('Antigravity App sidecar credentials required');
  }
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  context.queueDir = await realpath(config.queueDir);
  if (config.runGrantsDir !== undefined) {
    if (!absolute(config.runGrantsDir)) throw new Error('Antigravity run grants need an absolute directory');
    context.runGrantsDir = config.runGrantsDir;
  }
  await runAntigravitySidecarMailbox(config, (request, signal) => launchInApp(context, request, signal, config.projectMode), {
    signal: controller.signal, boundNativeProjectId: config.projectMode === 'bound' ? binding : undefined,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch(() => { process.exitCode = 1; });
}
