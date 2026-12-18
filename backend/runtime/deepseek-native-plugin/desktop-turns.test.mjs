import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDesktopTurns } from './desktop-turns.js';
import { createNativeLinkServer } from './index.js';

const sessionId = '00000000-0000-4000-8000-000000000103';
const requestId = '00000000-0000-4000-8000-000000000104';
const otherRequestId = '00000000-0000-4000-8000-000000000105';
const hubOrigin = 'http://127.0.0.1:4318';
const token = 'local-for-test-only-0123456789012345678';
const toolName = 'mcp__our-future-hub__claim_next';

async function fixture(t, configure = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'our-future-dsh-desktop-'));
  const directory = await realpath(temporary);
  const events = new EventEmitter();
  const lifetime = new AbortController();
  t.after(async () => { lifetime.abort(); await rm(temporary, { recursive: true, force: true }); });
  const prompts = [];
  const guards = new Set();
  const toolLeases = [];
  const cancelled = [];
  const idle = Promise.withResolvers();
  const agent = {
    session: { header: { cwd: directory } }, status: 'idle', inbox: { nextTurn: [], nextStep: [], remove(id) {
      const index = this.nextTurn.findIndex(message => message.id === id);
      if (index < 0) return false;
      this.nextTurn.splice(index, 1);
      return true;
    } },
    ctx: {
      on(key, listener) { events.on(key, listener); return () => events.off(key, listener); },
      tools: { guard(guard) { guards.add(guard); return () => guards.delete(guard); } },
    },
    runMaintenance: task => task(lifetime.signal),
    whenIdle: () => idle.promise,
    cancel(cause, options) { cancelled.push({ cause, options }); },
  };
  const ctx = { inject: configure.inject, agents: { get: id => id === sessionId ? agent : undefined }, sessionController: { async prompt(request) {
    prompts.push(request);
    agent.inbox.nextTurn.push({ id: request.requestId, source: { rpcId: request.requestId } });
    return { accepted: true };
  } } };
  const turns = createDesktopTurns(ctx, { hubOrigin, signal: lifetime.signal, async prepareTools(options) {
    const lease = { active: options.isTurnActive, disposed: false };
    toolLeases.push(lease);
    await configure.prepare?.(options);
    return { names: [toolName], dispose() { lease.disposed = true; } };
  } });
  const workspace = { id: 'native-project', path: directory, sessionIds: [sessionId] };
  const input = { path: directory, workspaceId: workspace.id, requestId, sessionId, prompt: '请回执',
    mcpUrl: `${hubOrigin}/mcp`, mcpToken: token };
  const claim = (id, turn) => {
    agent.inbox.remove(id);
    events.emit('agent/inbox/claimed', { agent, turn, message: { source: { rpcId: id } } });
  };
  const end = (turn, kind = 'completed', error) => events.emit('session/event', agent.session, { type: 'turn/end', data: { turn, reason: { kind, error } } });
  return { agent, directory, turns, workspace, input, prompts, guards, toolLeases, cancelled, claim, end };
}

test('coordinates concurrent admissions and limits the temporary tools to the exact desktop turn', async t => {
  const f = await fixture(t);
  const start = input => f.turns.start(input, f.directory, f.workspace);
  assert.deepEqual(await Promise.all([start(f.input), start(f.input)]), [
    { sessionId, state: 'accepted' }, { sessionId, state: 'accepted' },
  ]);
  assert.deepEqual(f.prompts, [{ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: '请回执' }] }]);
  assert.equal(f.toolLeases[0].active(), false);
  f.claim(otherRequestId, 2);
  assert.equal(f.toolLeases[0].active(), false);
  f.claim(requestId, 3);
  assert.equal(f.toolLeases[0].active(), true);
  assert.equal([...f.guards][0]({ agent: f.agent, name: toolName }), undefined);
  assert.equal([...f.guards][0]({ agent: f.agent, name: 'todo_write' }), undefined);
  assert.match([...f.guards][0]({ agent: f.agent, name: 'pwsh' }), /run_terminal_command.*report_tool_block/);
  f.end(2);
  assert.deepEqual(await f.turns.command(f.input, f.directory), { sessionId, state: 'running', blockedTools: ['pwsh'] });
  f.end(3);
  assert.equal(f.toolLeases[0].disposed, true);
  assert.equal(f.guards.size, 0);
  assert.deepEqual(await start(f.input), { sessionId, state: 'finished', blockedTools: ['pwsh'] });
  assert.deepEqual(await start({ ...f.input, requestId: otherRequestId }), { sessionId, state: 'accepted' });
  assert.equal(f.prompts.length, 2);
});

test('requires the same attached directory and Hub endpoint and can cancel only the owned turn', async t => {
  const f = await fixture(t);
  const start = (input = f.input, workspace = f.workspace) => f.turns.start(input, f.directory, workspace);
  assert.equal((await start({ ...f.input, mcpUrl: 'http://127.0.0.1:8888/mcp' })).code, 'hub/endpoint-forbidden');
  assert.equal((await start(f.input, { ...f.workspace, sessionIds: [] })).code, 'session/workspace-mismatch');
  f.agent.status = 'running';
  assert.equal((await start()).code, 'session/busy');
  f.agent.status = 'idle';
  assert.equal((await start()).state, 'accepted');
  f.agent.inbox.nextTurn.push({ id: otherRequestId, source: { rpcId: otherRequestId } });
  assert.equal((await f.turns.command(f.input, f.directory, true)).state, 'cancelled');
  assert.equal(f.agent.inbox.nextTurn[0].id, otherRequestId);
  assert.equal(f.cancelled.length, 0);
});

test('uses the attached session native input measurement and continues when no measurement is available', async t => {
  let cleanup;
  let sample = { pressureTokens: 50, contextWindow: 100, privateDiagnostic: 'ignored' };
  const measured = [];
  const f = await fixture(t, { inject(deps, mount) {
    assert.deepEqual(deps, ['tokenMeter']);
    mount({ tokenMeter: { contextPressure(session) { measured.push(session); return sample; } },
      effect(register) { cleanup = register(); } });
  } });
  async function dispatch(id, turn) {
    const accepted = await f.turns.start({ ...f.input, requestId: id }, f.directory, f.workspace);
    assert.deepEqual(accepted.contextAtDispatch, id === requestId ? { pressureTokens: 50, contextWindow: 100 } : undefined);
    f.claim(id, turn);
    f.end(turn);
    return f.prompts.at(-1).content[0].text;
  }
  assert.match(await dispatch(requestId, 1), /请回执[\s\S]*上次请求输入 50 tokens[\s\S]*100 tokens[\s\S]*50\.0%/);
  sample = { contextWindow: 100 };
  assert.equal(await dispatch(otherRequestId, 2), f.input.prompt);
  cleanup();
  assert.equal(await dispatch('new-request', 3), f.input.prompt);
  assert.deepEqual(measured, [f.agent.session, f.agent.session]);
});

test('DeepSeek terminal events publish only a scoped, sanitized quota or rate reason', async t => {
  for (const [error, reason] of [
    [{ code: 'insufficient_quota', message: 'private account diagnostic', status: 429 }, 'provider_quota_exhausted'],
    [{ code: 'api_error', message: 'private account diagnostic', status: 429 }, 'provider_rate_limited'],
  ]) {
    const f = await fixture(t);
    await f.turns.start(f.input, f.directory, f.workspace);
    f.claim(requestId, 11);
    f.end(10, 'error', error);
    assert.deepEqual(await f.turns.command(f.input, f.directory), { sessionId, state: 'running' });
    f.end(11, 'error', error);
    assert.deepEqual(await f.turns.command(f.input, f.directory), { sessionId, state: 'interrupted', reason });
  }
});

test('the existing local bridge authenticates native delivery and reports the exact run', async t => {
  const f = await fixture(t);
  const registry = { async resolveByPath(directory) { return directory === f.directory ? f.workspace : null; } };
  const server = createNativeLinkServer(registry, { token, directories: [f.directory], desktopTurns: f.turns });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/our-future-dsh`;
  const send = (suffix, body, bearer = token) => fetch(`${base}${suffix}`, {
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  assert.equal((await (await send('/capabilities')).json()).value.capabilities.turns.dispatch, true);
  assert.equal((await send('/turns/start', f.input, 'wrong')).status, 401);
  assert.equal((await send('/turns/start', { ...f.input, requestId: [requestId] })).status, 400);
  assert.deepEqual(await (await send('/turns/start', f.input)).json(), {
    protocolVersion: 1, ok: true, value: { sessionId, state: 'accepted' }, requestId,
  });
  f.claim(requestId, 10);
  f.end(10);
  assert.equal((await (await send('/turns/status', f.input)).json()).value.state, 'finished');
});
