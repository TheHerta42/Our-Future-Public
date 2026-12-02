import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { assignmentPrompt } from './acp-runner.mjs';
import { antigravityHubTools, antigravityProjectId } from './antigravity-project.mjs';
import { antigravityPromptSha256 } from './antigravity-stop-hook.mjs';
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs';
import { directoryKey } from './deepseek-native-plugin/directory-grants.js';
import { supportsScopedAssignment } from '../workflow.mjs';

const PROVIDER = 'antigravity-native';
const DEFAULT_MCP_SERVER = 'our-future-hub';
const mcpServerPattern = /^our-future-hub(?:-[a-z0-9]+)*$/;
const RELAY = fileURLToPath(new URL('./antigravity-native-relay.mjs', import.meta.url));
const STOP_HOOK = new URL('./antigravity-stop-hook.mjs', import.meta.url);
export const ANTIGRAVITY_NATIVE_PROMPT = 'antigravity-native-prompt.txt';

export { supportsScopedAssignment as supportsAntigravityNativeRun };

export function probeAntigravityNativeModels() {
  // Native new-conversation may substitute flash, and send-message cannot set or confirm a model.
  return { probed: true, authStatus: 'unknown', candidates: [], defaultModel: null,
    switchSupported: false, note: 'native_model_selection_unverified' };
}

function isInside(directory, candidate) {
  const path = relative(directory, candidate);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

function scopedCredential(job) {
  let endpoint;
  try {
    endpoint = new URL(job.mcpUrl);
  } catch {
    throw new TypeError('An authenticated loopback Hub MCP endpoint is required');
  }
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.pathname !== '/mcp' || !endpoint.port || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || typeof job.mcpToken !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(job.mcpToken)) {
    throw new TypeError('An authenticated loopback Hub MCP endpoint is required');
  }
  const { projectId, handoffId, runId } = job;
  if (![projectId, handoffId, runId].every(value => typeof value === 'string' && value.length > 0)) {
    throw new TypeError('An exact Hub project, handoff and run are required');
  }
  return JSON.stringify({ url: endpoint.href, token: job.mcpToken, projectId, handoffId, runId });
}

async function publishExclusive(path, contents) {
  const stage = join(dirname(path), `.our-future-${randomUUID()}.tmp`);
  const handle = await open(stage, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await link(stage, path);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    await unlink(stage).catch(() => {});
  }
}

async function removeOwnedFile(path, contents) {
  if (await readFile(path, 'utf8').catch(() => null) === contents) {
    await unlink(path).catch(() => {});
  }
}

function launchReason(launch, fallback) {
  return typeof launch?.reason === 'string' && /^[a-z][a-z0-9_]{2,95}$/.test(launch.reason)
    ? launch.reason : fallback;
}

// The native Stop hook is optional. Keep pre-existing project customizations intact.
async function stageStopHook(work, agents, workspaceDir, job, prompt) {
  // Use the Hub's Node binary; resolving "node" in the project could launch an unrelated command.
  if (process.versions.electron || /["`$%\r\n!]/u.test(process.execPath)) return null;
  const hookFile = join(agents, 'hooks.json');
  const present = await lstat(hookFile).then(() => true, error => error.code !== 'ENOENT');
  if (present) return null;
  let folder;
  let config;
  let published = false;
  const cleanup = async () => {
    if (published) await removeOwnedFile(hookFile, config);
    if (folder) {
      await unlink(join(folder, 'scope.json')).catch(() => {});
      const names = await readdir(folder).catch(() => []);
      for (const name of names) {
        if (name.startsWith('antigravity-stop-') && name.endsWith('.json') &&
            antigravityProjectId.test(name.slice('antigravity-stop-'.length, -5))) await unlink(join(folder, name)).catch(() => {});
      }
      await rmdir(folder).catch(() => {});
    }
  };
  try {
    folder = await mkdtemp(join(work, 'antigravity-stop-'));
    const scopeFile = join(folder, 'scope.json');
    const promptSha256 = antigravityPromptSha256(prompt);
    await writeFile(scopeFile, JSON.stringify({ runId: job.runId, workspaceDir, promptSha256,
      resumeSessionId: job.resumeSessionId }), { flag: 'wx', mode: 0o600 });
    // Hook commands go through the client's shell. Only base64url path arguments reach that shell.
    const moduleArg = Buffer.from(STOP_HOOK.href).toString('base64url');
    const scopeArg = Buffer.from(scopeFile).toString('base64url');
    const loadHook = "import(Buffer.from(process.argv[1],'base64url').toString()).then(m=>m.runStopHook(Buffer.from(process.argv[2],'base64url').toString()))";
    const node = /^[\w.:/\\-]+$/.test(process.execPath) ? process.execPath : `"${process.execPath}"`;
    config = JSON.stringify({ 'our-future-turn-status': { Stop: [{ type: 'command',
      command: `${node} -e "${loadHook}" ${moduleArg} ${scopeArg}`, timeout: 5 }] } }, null, 2) + '\n';
    published = await publishExclusive(hookFile, config);
    if (published) return { folder, cleanup };
  } catch {
    // Restricted or concurrently customized workspaces can still report the ordinary Hub receipt.
  }
  await cleanup();
  return null;
}

async function observedStop(folder, runId, conversationId) {
  if (!antigravityProjectId.test(conversationId)) return null;
  const stopFile = join(folder, `antigravity-stop-${conversationId.toLowerCase()}.json`);
  try {
    const info = await lstat(stopFile);
    if (!info.isFile() || info.size > 2048) return null;
    const event = JSON.parse(await readFile(stopFile, 'utf8'));
    if (event.runId === runId && typeof event.conversationId === 'string' &&
        event.conversationId.toLowerCase() === conversationId.toLowerCase() &&
        ['native_agent_terminated', 'native_turn_ended_without_receipt'].includes(event.reason)) return event.reason;
  } catch { /* A missing or unreadable observation cannot establish a native stop. */ }
  return null;
}

export function createAntigravityNativeRunner({
  workspaceDir, timeoutMs = ASSIGNMENT_TIMEOUT_MS, pollIntervalMs = 500, launchNative, grantFile: stableGrantFile,
  grantDirectory, hasDirectoryGrant, mcpServerName = DEFAULT_MCP_SERVER,
} = {}) {
  const shared = workspaceDir === undefined && typeof hasDirectoryGrant === 'function';
  if (!shared && (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir))) {
    throw new TypeError('Antigravity native workspace must be an absolute path');
  }
  if (![timeoutMs, pollIntervalMs].every(value => Number.isInteger(value) && value > 0 && value <= 2_147_483_647)) {
    throw new TypeError('Antigravity native run timing must be positive');
  }
  if (launchNative !== undefined && typeof launchNative !== 'function') {
    throw new TypeError('Antigravity native launcher must be a function');
  }
  if (typeof mcpServerName !== 'string' || mcpServerName.length > 64 || mcpServerName !== mcpServerName.trim() ||
      !mcpServerPattern.test(mcpServerName)) {
    throw new TypeError('Antigravity MCP server name must be our-future-hub with optional lowercase alphanumeric suffixes');
  }
  if (stableGrantFile !== undefined && (typeof stableGrantFile !== 'string' || !isAbsolute(stableGrantFile) ||
      !/^[a-z0-9_-]+\.json$/i.test(basename(stableGrantFile)))) {
    throw new TypeError('Antigravity native grant file must be an absolute JSON file path');
  }
  if (shared && (typeof grantDirectory !== 'string' || !isAbsolute(grantDirectory) || stableGrantFile || !launchNative)) {
    throw new TypeError('Antigravity shared native runner requires a protected grant directory and Sidecar');
  }

  return {
    members: ['antigravity'],
    supportsTaskPermissions: false,
    usesProjectDirectory: true,
    taskSessionProvider: 'antigravity-native',
    supports: supportsScopedAssignment,
    probe: probeAntigravityNativeModels,
    async run(job, { signal, onStarted, onSession, hasAcceptedReceipt } = {}) {
      const blocked = reason => ({ state: 'blocked', reason, provider: PROVIDER });
      const cancelled = { state: 'cancelled', reason: 'provider_cancelled', provider: PROVIDER };
      if (job.recipient !== 'antigravity' || !supportsScopedAssignment(job)) return blocked('provider_not_configured');
      if (job.taskPermissionsManaged) return blocked('provider_task_permissions_unsupported');
      if (signal?.aborted) return cancelled;
      if (job.requestedModel) return blocked('model_unavailable');
      const { resumeSessionId } = job;
      if (resumeSessionId !== undefined) {
        if (!launchNative || (!shared && !stableGrantFile)) return blocked('native_sidecar_resume_unavailable');
        if (typeof resumeSessionId !== 'string' || !antigravityProjectId.test(resumeSessionId) ||
            (job.resumeNativeProjectId !== undefined && job.resumeNativeProjectId !== job.nativeProjectId)) {
          return blocked('native_sidecar_conversation_mismatch');
        }
      }
      if (typeof hasAcceptedReceipt !== 'function') throw new TypeError('An exact-run receipt verifier is required');
      if (typeof job.nativeProjectId !== 'string' || !job.nativeProjectId.trim()) {
        return blocked('provider_native_project_required');
      }
      if (typeof job.workspaceDir !== 'string' || !isAbsolute(job.workspaceDir) ||
          typeof job.workDir !== 'string' || !isAbsolute(job.workDir)) {
        return blocked('provider_workspace_required');
      }
      const [workspace, enrolled, work, credentialParent] = await Promise.all(
        [job.workspaceDir, shared ? job.workspaceDir : workspaceDir, job.workDir,
          shared ? dirname(grantDirectory) : stableGrantFile ? dirname(stableGrantFile) : tmpdir()]
          .map(path => realpath(path).catch(() => null)),
      );
      if (!workspace || !enrolled || relative(workspace, enrolled) ||
          !(await stat(workspace).then(info => info.isDirectory(), () => false)) ||
          !work || !credentialParent || isInside(workspace, work) || isInside(workspace, credentialParent)) {
        return blocked('provider_workspace_required');
      }
      if (shared && !(await hasDirectoryGrant({ projectId: job.projectId, workspaceDir: job.workspaceDir }))) {
        return blocked('provider_workspace_required');
      }

      const credential = scopedCredential(job);
      const agents = join(workspace, '.agents');
      const config = join(agents, 'mcp_config.json');
      const prompt = join(work, ANTIGRAVITY_NATIVE_PROMPT);
      const promptText = assignmentPrompt(job, mcpServerName);
      let agentsCreated = false;
      let grantDir;
      let grantFile;
      let configurationText;
      let grantPublished = false;
      let configLinked = false;
      let promptWritten = false;
      let stopObservation;
      const session = {};

      try {
        await mkdir(agents).then(() => { agentsCreated = true; }, error => {
          if (error.code !== 'EEXIST') throw error;
        });
        if (!(await lstat(agents)).isDirectory()) return blocked('provider_native_mcp_config_conflict');
        if (await lstat(config).then(() => true, error => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        })) return blocked('provider_native_mcp_config_conflict');

        if (shared) {
          const folder = join(credentialParent, basename(grantDirectory));
          await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
          if (!(await lstat(folder)).isDirectory() || isInside(workspace, await realpath(folder))) {
            return blocked('provider_native_mcp_grant_conflict');
          }
          const identity = createHash('sha256').update(directoryKey(workspace)).digest('hex');
          grantFile = join(folder, `${identity}.json`);
        } else if (stableGrantFile) {
          grantFile = join(credentialParent, basename(stableGrantFile));
        } else {
          grantDir = await mkdtemp(join(credentialParent, 'our-future-antigravity-'));
          grantFile = join(grantDir, 'grant.json');
        }
        grantPublished = await publishExclusive(grantFile, credential);
        if (!grantPublished) return blocked('provider_native_mcp_grant_conflict');
        configurationText = JSON.stringify({ mcpServers: { [mcpServerName]: {
          command: process.execPath,
          args: [RELAY, grantFile],
          enabledTools: antigravityHubTools,
          ...(process.versions.electron ? { env: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
        } } }, null, 2) + '\n';
        if (signal?.aborted) return cancelled;
        configLinked = await publishExclusive(config, configurationText);
        if (!configLinked) return blocked('provider_native_mcp_config_conflict');
        if (launchNative) stopObservation = await stageStopHook(work, agents, workspace, job, promptText);
        if (!launchNative) {
          await writeFile(prompt, promptText, { mode: 0o600, flag: 'wx' });
          promptWritten = true;
        }
        if (signal?.aborted) return cancelled;
        await onStarted?.({
          provider: PROVIDER,
          workspaceDir: workspace,
          nativeProjectId: job.nativeProjectId,
          launchMode: launchNative ? 'native_app_sidecar' : 'native_app_manual',
        });

        const expiresAt = Date.now() + timeoutMs;
        let timeoutReason = 'provider_native_receipt_timeout';
        if (launchNative && !signal?.aborted) {
          const deadline = AbortSignal.timeout(timeoutMs);
          const launchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
          const title = typeof job.taskTitle === 'string' ? job.taskTitle.trim() : '';
          // A failed response can follow a successful submission. Only a verified block ends immediately.
          const launch = await Promise.resolve().then(() => launchNative({
            projectId: job.projectId,
            nativeProjectId: job.nativeProjectId,
            workspaceDir: workspace,
            runId: job.runId,
            title: title || 'Our Future 交办',
            prompt: promptText,
            resumeSessionId,
            signal: launchSignal,
          })).catch(() => null);
          if (launch?.state === 'blocked') {
            return signal?.aborted ? cancelled : blocked(launchReason(launch, 'provider_native_launch_blocked'));
          }
          if (typeof launch?.externalRunId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(launch.externalRunId)) {
            if (resumeSessionId && launch.externalRunId.toLowerCase() !== resumeSessionId.toLowerCase()) {
              return { state: 'interrupted', reason: 'native_sidecar_conversation_mismatch', provider: PROVIDER };
            }
            session.externalRunId = launch.externalRunId;
            if (launch.nativeProjectLinked === true) {
              session.nativeProjectId = job.nativeProjectId;
              session.nativeProjectLinked = true;
              await onSession?.({ ...session, provider: PROVIDER, cwd: workspace, workspaceDir: workspace });
            }
          }
          if (launch?.state !== 'started') timeoutReason = launchReason(launch, 'provider_native_launch_uncertain');
        }
        while (!signal?.aborted) {
          if (await hasAcceptedReceipt(job.runId) === true) {
            return { state: 'finished', provider: PROVIDER, ...session };
          }
          if (stopObservation && session.nativeProjectLinked) {
            const reason = await observedStop(stopObservation.folder, job.runId, session.externalRunId);
            if (reason) {
              if (await hasAcceptedReceipt(job.runId) === true) return { state: 'finished', provider: PROVIDER, ...session };
              if (signal?.aborted) return { ...cancelled, ...session };
              return { state: 'interrupted', reason, provider: PROVIDER, ...session };
            }
          }
          const remaining = expiresAt - Date.now();
          if (remaining <= 0) break;
          await delay(Math.min(pollIntervalMs, remaining), undefined, { signal });
        }
        if (signal?.aborted) return { ...cancelled, ...session };
        return { state: 'interrupted', reason: timeoutReason, provider: PROVIDER, ...session };
      } catch (error) {
        if (signal?.aborted && error?.name === 'AbortError') return { ...cancelled, ...session };
        throw error;
      } finally {
        await stopObservation?.cleanup();
        if (grantPublished) await removeOwnedFile(grantFile, credential);
        if (configLinked) await removeOwnedFile(config, configurationText);
        if (promptWritten) await removeOwnedFile(prompt, promptText);
        if (agentsCreated) await rmdir(agents).catch(() => {});
        if (grantDir) await rmdir(grantDir).catch(() => {});
      }
    },
  };
}
