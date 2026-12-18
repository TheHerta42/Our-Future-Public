import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assignmentPrompt } from './acp-runner.mjs';
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs';
import { bridgeRequest } from './deepseek-project.mjs';
import { nativeContextUsage } from './deepseek-native-plugin/context-pressure.js';

const PROVIDER = 'deepseek-harness-acp';
const identifier = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const turnStates = new Set(['accepted', 'running', 'finished', 'cancelled', 'interrupted']);

function validMcpScope(url, token) {
  try {
    const endpoint = new URL(url);
    return endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(endpoint.hostname) &&
      endpoint.pathname === '/mcp' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
      typeof token === 'string' && /^[A-Za-z0-9_-]{24,128}$/.test(token);
  } catch {
    return false;
  }
}

export function preferDeepseekDesktopRunner(acp, bridge = {}, {
  timeoutMs = ASSIGNMENT_TIMEOUT_MS, requestTimeoutMs = 5000, pollIntervalMs = 500,
} = {}) {
  const request = bridgeRequest(bridge);
  if (!request) return acp;
  if (![timeoutMs, requestTimeoutMs, pollIntervalMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= ASSIGNMENT_TIMEOUT_MS)) {
    throw new TypeError('DeepSeek Desktop run timing must be positive and at most one hour');
  }

  async function exchange(path, payload, signal) {
    const limit = AbortSignal.timeout(requestTimeoutMs);
    return request(path, payload, signal ? AbortSignal.any([signal, limit]) : limit).catch(() => null);
  }

  return {
    ...acp,
    async run(job, hooks = {}) {
      const { signal = job.signal, onSession, onStarted, hasAcceptedReceipt } = hooks;
      const { runId, resumeSessionId: sessionId, workspaceDir: path, nativeProjectId: workspaceId } = job;
      const cancelled = { state: 'cancelled', reason: 'provider_cancelled', provider: PROVIDER };
      if (signal?.aborted) return cancelled;
      if (job.recipient !== 'deepseek' || !identifier.test(sessionId ?? '') || !identifier.test(runId ?? '') ||
        typeof workspaceId !== 'string' || !workspaceId || typeof path !== 'string' || !isAbsolute(path) ||
        typeof hasAcceptedReceipt !== 'function') return acp.run(job, hooks);
      if (job.resumeNativeProjectId != null && job.resumeNativeProjectId !== workspaceId) {
        return { state: 'blocked', reason: 'provider_task_session_scope_changed', provider: PROVIDER };
      }
      if (!validMcpScope(job.mcpUrl, job.mcpToken)) throw new TypeError('DeepSeek Desktop requires a scoped loopback MCP endpoint');
      // The desktop turn bridge cannot select a model. ACP resumes the same saved session and confirms the model before sending.
      if (job.requestedModel || job.reasoningEffort || job.resetToClientDefault || job.resetEffortToDefault) return acp.run(job, hooks);

      const deadline = AbortSignal.timeout(timeoutMs);
      const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const capabilities = await exchange('/capabilities', undefined, operation);
      if (signal?.aborted) return cancelled;
      if (deadline.aborted) return { state: 'blocked', reason: 'provider_timeout', provider: PROVIDER };
      const desktop = capabilities?.value?.capabilities?.turns;
      if (desktop?.dispatch !== true || !Number.isInteger(desktop.workspaceToolsVersion) || desktop.workspaceToolsVersion < 1 ||
        (desktop.hubOrigin && desktop.hubOrigin !== new URL(job.mcpUrl).origin) ||
        (job.taskPermissionsManaged && desktop.taskPermissions !== true)) {
        return acp.run(job, hooks);
      }

      const identity = { requestId: runId, path, sessionId };
      const metadata = { provider: PROVIDER, externalRunId: sessionId, cwd: path, workspaceDir: path,
        nativeProjectId: workspaceId, launchMode: 'deepseek_desktop_bridge' };
      const stateOf = reply => reply?.requestId === runId && reply?.value?.sessionId === sessionId &&
        turnStates.has(reply.value.state) ? reply.value.state : null;
      let started = false;
      let providerLimit;
      const reportedBlocks = new Set();
      const uncertain = reason => ({ state: 'needs_review', reason, provider: PROVIDER, ...(started && metadata) });
      const cancelTurn = () => exchange('/turns/cancel', identity);
      const recordStart = async () => {
        if (started) return;
        try {
          await onSession?.(metadata);
          await onStarted?.(metadata);
          started = true;
        } catch (error) {
          await cancelTurn();
          throw error;
        }
      };
      const observe = async reply => {
        const state = stateOf(reply);
        if (state && !started) {
          const usage = nativeContextUsage(reply.value.contextAtDispatch);
          if (usage) metadata.contextAtDispatch = usage;
        }
        if (state && Array.isArray(reply.value.blockedTools)) {
          for (const tool of reply.value.blockedTools.slice(0, 32)) {
            if (typeof tool !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(tool) || reportedBlocks.has(tool)) continue;
            reportedBlocks.add(tool);
            await hooks.onEvent?.({ type: 'tool_blocked', tool, reason: '本轮原生工具调用受限，请使用工作区对应工具。' });
          }
        }
        if (state === 'interrupted' && ['provider_quota_exhausted', 'provider_rate_limited'].includes(reply.value.reason)) {
          providerLimit = reply.value.reason;
        }
        if (state === 'running' || state === 'finished') await recordStart();
        return state;
      };
      const resultFromReceipt = async () => {
        if (await hasAcceptedReceipt(runId) !== true) return null;
        await recordStart();
        return { state: 'finished', ...metadata };
      };
      const settleStop = async () => {
        const previousReceipt = await resultFromReceipt();
        if (previousReceipt) return previousReceipt;
        const state = stateOf(await cancelTurn());
        const receipt = await resultFromReceipt();
        if (receipt) return receipt;
        if (state === 'cancelled' && signal?.aborted) return { ...cancelled, stopConfirmed: true, ...(started && metadata) };
        return uncertain(deadline.aborted ? 'provider_timeout' : 'provider_desktop_cancel_unconfirmed');
      };

      const dispatched = await exchange('/turns/start', { ...identity, workspaceId,
        prompt: assignmentPrompt(job), mcpUrl: job.mcpUrl, mcpToken: job.mcpToken }, operation);
      if (dispatched?.status === 409 && dispatched.errorCode === 'session/not-active') {
        if (signal?.aborted) return cancelled;
        if (deadline.aborted) return { state: 'blocked', reason: 'provider_timeout', provider: PROVIDER };
        return acp.run(job, hooks);
      }
      if (dispatched?.status === 409 && dispatched.errorCode === 'session/busy') {
        return { state: 'blocked', reason: 'provider_session_busy', provider: PROVIDER,
          sessionBusyOrigin: 'deepseek_desktop_bridge' };
      }

      let state = await observe(dispatched);
      if (!state && !operation.aborted) state = await observe(await exchange('/turns/status', identity, operation));
      if (operation.aborted) return settleStop();
      if (!state) return await resultFromReceipt() ?? uncertain('provider_desktop_start_unconfirmed');

      while (!operation.aborted) {
        const receipt = await resultFromReceipt();
        if (receipt) return receipt;
        if (state === 'finished' || state === 'interrupted') return uncertain(providerLimit ?? 'provider_turn_incomplete');
        if (state === 'cancelled') return { ...cancelled, stopConfirmed: true, ...(started && metadata) };
        try {
          await delay(pollIntervalMs, undefined, { signal: operation });
        } catch (error) {
          if (!operation.aborted) throw error;
          break;
        }
        state = await observe(await exchange('/turns/status', identity, operation));
        if (!state && !operation.aborted) {
          // An unanswered status request does not permit delivery by another runner.
          return await resultFromReceipt() ?? uncertain('provider_desktop_status_unconfirmed');
        }
      }
      return settleStop();
    },
  };
}
