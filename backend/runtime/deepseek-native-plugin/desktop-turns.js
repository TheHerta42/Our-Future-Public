import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { directoryKey } from './directory-grants.js';
import { prepareTurnTools } from './turn-tools.js';
import { createContextReader, withContextUsage } from './context-pressure.js';
import { modelLimitReason } from './model-limits.js';
import { NATIVE_TOOL_DENIAL, nativeToolLabel } from './hub-tool-names.js';

const terminalStates = new Set(['finished', 'cancelled', 'interrupted']);
const runLifetime = 60 * 60_000;
const maxRememberedRuns = 256;
const failed = (status, code) => ({ status, code });
const pendingInput = agent => agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0;

export function createDesktopTurns(ctx, { hubOrigin, signal, prepareTools = prepareTurnTools }) {
  const readContextUsage = createContextReader(ctx);
  const runs = new Map();
  const sessions = new Map();
  const currentAgent = sessionId => ctx.agents.get(sessionId);
  const snapshot = run => ({ sessionId: run.sessionId, state: run.state, ...(run.reason && { reason: run.reason }),
    ...(run.contextAtDispatch && { contextAtDispatch: run.contextAtDispatch }),
    ...(run.blockedTools.size && { blockedTools: [...run.blockedTools] }) });
  const sameRun = (run, input, directory) => run.sessionId === input.sessionId && run.directory === directoryKey(directory);

  function settle(run, state) {
    if (terminalStates.has(run.state)) return;
    run.state = state;
    run.controller.abort();
    clearTimeout(run.timer);
    while (run.cleanup.length) {
      try { run.cleanup.pop()(); } catch { /* The host can dispose an already removed scope. */ }
    }
    run.agent = undefined;
    if (sessions.get(run.sessionId) === run) sessions.delete(run.sessionId);
    for (const [id, prior] of runs) {
      if (runs.size <= maxRememberedRuns) break;
      if (terminalStates.has(prior.state)) runs.delete(id);
    }
  }

  function cancelRun(run, agent) {
    run.controller.abort();
    if (currentAgent(run.sessionId) !== agent) return settle(run, 'interrupted');
    const queued = agent.inbox.nextTurn.find(message => message.source?.rpcId === run.id);
    if (queued && agent.inbox.remove(queued.id)) return settle(run, 'cancelled');
    if (run.turn !== null && !terminalStates.has(run.state)) {
      agent.cancel({ kind: 'hook', reason: 'Our Future 交办已停止' }, { keepInbox: true });
      return;
    }
    settle(run, 'interrupted');
  }

  async function start(input, directory, workspace) {
    if (!workspace || (input.workspaceId && input.workspaceId !== workspace.id) ||
      !workspace.sessionIds.includes(input.sessionId)) return failed(409, 'session/workspace-mismatch');
    if (input.mcpUrl !== new URL('/mcp', hubOrigin).href) return failed(403, 'hub/endpoint-forbidden');
    const fingerprint = createHash('sha256').update(JSON.stringify([input.prompt, input.mcpToken])).digest('hex');
    const replay = () => {
      const previous = runs.get(input.requestId);
      if (!previous) return null;
      return sameRun(previous, input, directory) && previous.fingerprint === fingerprint
        ? previous.admission.then(result => result.status ? result : snapshot(previous))
        : failed(409, 'turn/request-conflict');
    };
    const previous = replay();
    if (previous) return previous;
    const agent = currentAgent(input.sessionId);
    if (!agent) return failed(409, 'session/not-active');
    const origin = typeof agent.session.header?.cwd === 'string' && await realpath(agent.session.header.cwd).catch(() => null);
    if (!origin || directoryKey(origin) !== directoryKey(directory)) return failed(409, 'session/workspace-mismatch');
    const concurrent = replay();
    if (concurrent) return concurrent;
    if (currentAgent(input.sessionId) !== agent) return failed(409, 'session/not-active');
    if (sessions.has(input.sessionId) || agent.status !== 'idle' || pendingInput(agent)) return failed(409, 'session/busy');
    if (signal.aborted) return failed(503, 'bridge/stopping');

    const run = { id: input.requestId, sessionId: input.sessionId, directory: directoryKey(directory), fingerprint,
      agent, state: 'accepted', turn: null, controller: new AbortController(), cleanup: [], blockedTools: new Set() };
    runs.set(run.id, run);
    sessions.set(run.sessionId, run);
    const active = () => run.state === 'running' && !run.controller.signal.aborted && currentAgent(run.sessionId) === agent;
    let attempted = false;
    let enteredMaintenance = false;
    run.admission = Promise.resolve().then(() => agent.runMaintenance(async maintenanceSignal => {
      enteredMaintenance = true;
      const prepareSignal = AbortSignal.any([signal, run.controller.signal, maintenanceSignal, AbortSignal.timeout(6000)]);
      const tools = await prepareTools({ agent, mcpUrl: input.mcpUrl, mcpToken: input.mcpToken,
        signal: run.controller.signal, prepareSignal, isTurnActive: active });
      run.cleanup.push(tools.dispose);
      prepareSignal.throwIfAborted();
      if (pendingInput(agent)) return failed(409, 'session/busy');
      const allowedTools = new Set([...tools.names, 'todo_write']);
      run.cleanup.push(agent.ctx.tools.guard(call => {
        if (call.agent === agent && run.turn !== null && !terminalStates.has(run.state) && !allowedTools.has(call.name)) {
          if (run.blockedTools.size < 32) run.blockedTools.add(nativeToolLabel(call.name));
          return NATIVE_TOOL_DENIAL;
        }
      }));
      run.cleanup.push(agent.ctx.on('agent/inbox/claimed', ({ agent: owner, message, turn }) => {
        if (owner !== agent || message.source?.rpcId !== run.id || run.turn !== null || terminalStates.has(run.state)) return;
        run.turn = turn;
        run.state = 'running';
        if (run.controller.signal.aborted) queueMicrotask(() => cancelRun(run, agent));
      }));
      run.cleanup.push(agent.ctx.on('session/event', (session, event) => {
        if (session !== agent.session || event.type !== 'turn/end' || event.data.turn !== run.turn) return;
        const reason = event.data.reason;
        if (reason?.kind === 'error') run.reason = modelLimitReason(reason.error);
        settle(run, reason?.kind === 'completed' ? 'finished' : reason?.kind === 'aborted' ? 'cancelled' : 'interrupted');
      }));
      run.cleanup.push(agent.ctx.on('agent/disposed', ({ agent: owner }) => {
        if (owner === agent) settle(run, 'interrupted');
      }));
      attempted = true;
      run.contextAtDispatch = readContextUsage(agent.session);
      const acceptance = await ctx.sessionController.prompt({ sessionId: run.sessionId, requestId: run.id, mode: 'queue',
        content: [{ type: 'text', text: withContextUsage(input.prompt, run.contextAtDispatch) }] }, prepareSignal);
      if (acceptance?.accepted !== true) throw new Error('No verified prompt acceptance');
      return snapshot(run);
    })).then(result => {
      if (result.status) settle(run, 'interrupted');
      else void agent.whenIdle().then(() => {
        if (!terminalStates.has(run.state)) settle(run, 'interrupted');
      }, () => settle(run, 'interrupted'));
      return result;
    }).catch(() => {
      settle(run, 'interrupted');
      if (attempted) return snapshot(run);
      return enteredMaintenance ? failed(502, 'hub/tools-unavailable') : failed(409, 'session/busy');
    });
    run.timer = setTimeout(() => {
      void run.admission.then(() => {
        if (!terminalStates.has(run.state)) cancelRun(run, agent);
      });
    }, runLifetime);
    run.timer.unref();
    return run.admission;
  }

  async function command(input, directory, cancel = false) {
    const run = runs.get(input.requestId);
    if (!run || !sameRun(run, input, directory)) return failed(404, 'turn/not-found');
    if (cancel && !terminalStates.has(run.state)) run.controller.abort();
    const result = await run.admission;
    if (result.status) return result;
    if (cancel && !terminalStates.has(run.state)) {
      const agent = currentAgent(run.sessionId);
      if (agent && run.agent === agent) cancelRun(run, agent);
      else settle(run, 'interrupted');
    }
    return snapshot(run);
  }

  signal.addEventListener('abort', () => {
    for (const run of sessions.values()) {
      run.controller.abort();
      void run.admission.then(() => {
        if (terminalStates.has(run.state)) return;
        if (currentAgent(run.sessionId) === run.agent) cancelRun(run, run.agent);
        else settle(run, 'interrupted');
      });
    }
  }, { once: true });
  return { start, command };
}
