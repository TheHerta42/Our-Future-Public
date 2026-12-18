import assert from 'node:assert/strict';
import test from 'node:test';
import { preferDeepseekDesktopRunner } from './deepseek-desktop-runner.mjs';

const runId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
const workspaceId = 'workbench-workspace';
const path = process.cwd();
const job = { projectId: 'project', taskId: 'task', inputVersion: 'v1', handoffId: 'handoff', runId,
  recipient: 'deepseek', nativeProjectId: workspaceId, purpose: 'workflow', step: 'execute',
  workspaceDir: path, resumeSessionId: sessionId, mcpUrl: 'http://127.0.0.1:4318/mcp',
  mcpToken: 'a-test-scope-token-0000000000' };
const identity = { requestId: runId, path, sessionId };
const provider = 'deepseek-harness-acp';
const fallback = { state: 'finished', provider, fallback: true };
const capabilities = { capabilities: { turns: { dispatch: true, workspaceToolsVersion: 1 } } };

function ok(value, requestId = runId) {
  return Response.json({ protocolVersion: 1, ok: true, requestId, value });
}

function reject(code, status = 409) {
  return Response.json({ protocolVersion: 1, ok: false, error: { code } }, { status });
}

function fixture(respond, { limit = 1000 } = {}) {
  const requests = [];
  const starts = [];
  const sessions = [];
  const fallbackRuns = [];
  let received = false;
  const hooks = { onStarted: value => starts.push(value), onSession: value => sessions.push(value),
    hasAcceptedReceipt: id => { assert.equal(id, runId); return received; } };
  const acp = { taskSessionProvider: provider, run: async (...args) => { fallbackRuns.push(args); return fallback; } };
  const runner = preferDeepseekDesktopRunner(acp, {
    baseUrl: 'http://127.0.0.1:19389/our-future-dsh', token: 'test-bridge-token',
    async fetchImpl(url, request) {
      assert.equal(new URL(url).origin, 'http://127.0.0.1:19389');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, 'Bearer test-bridge-token');
      const endpoint = new URL(url).pathname.replace('/our-future-dsh', '');
      const body = request.body ? JSON.parse(request.body) : undefined;
      requests.push({ endpoint, body });
      const answer = await respond(endpoint, body, () => { received = true; });
      assert.ok(answer instanceof Response, `Unexpected bridge request: ${endpoint}`);
      return answer;
    },
  }, { requestTimeoutMs: 50, pollIntervalMs: 1, timeoutMs: limit });

  return { runner, hooks, requests, starts, sessions, fallbackRuns };
}

test('desktop does not receive a prompt when the exact session lacks a desktop capability', async () => {
  const f = fixture(endpoint => endpoint === '/capabilities' && ok({ capabilities: { workspaces: { attachSession: true } } }));
  assert.equal(f.runner.taskSessionProvider, provider);
  assert.deepEqual(await f.runner.run(job, f.hooks), fallback);
  assert.deepEqual(f.requests, [{ endpoint: '/capabilities', body: undefined }]);
  assert.deepEqual(f.fallbackRuns, [[job, f.hooks]]);
});

test('keeps the exact ACP session on a mismatched Hub origin and dispatches on authorized port 4318', async () => {
  const hubOrigin = 'http://127.0.0.1:4318';
  const f = fixture((endpoint, input, submitReceipt) => {
    if (endpoint === '/capabilities') return ok({ capabilities: { turns: { dispatch: true, workspaceToolsVersion: 1, hubOrigin } } });
    assert.equal(endpoint, '/turns/start');
    assert.equal(input.mcpUrl, `${hubOrigin}/mcp`);
    assert.equal(input.sessionId, sessionId);
    assert.equal(input.workspaceId, workspaceId);
    submitReceipt();
    return ok({ sessionId, state: 'running', contextAtDispatch: { pressureTokens: 524918, contextWindow: 1048576, privateText: 'ignored' } });
  });
  const request = { ...job, resumeNativeProjectId: workspaceId };
  const mismatched = { ...request, mcpUrl: 'http://127.0.0.1:53188/mcp' };
  assert.deepEqual(await f.runner.run(mismatched, f.hooks), fallback);
  assert.deepEqual(f.requests, [{ endpoint: '/capabilities', body: undefined }]);
  assert.deepEqual(f.fallbackRuns, [[mismatched, f.hooks]]);
  assert.deepEqual(f.starts, []);

  const result = await f.runner.run(request, f.hooks);
  assert.equal(result.state, 'finished');
  assert.equal(result.launchMode, 'deepseek_desktop_bridge');
  assert.deepEqual(result.contextAtDispatch, { pressureTokens: 524918, contextWindow: 1048576 });
  assert.deepEqual(f.starts[0].contextAtDispatch, result.contextAtDispatch);
  assert.equal(result.externalRunId, sessionId);
  assert.deepEqual(f.requests.map(({ endpoint }) => endpoint), ['/capabilities', '/capabilities', '/turns/start']);
  assert.equal(f.fallbackRuns.length, 1);
});

test('an explicit not-active reply allows the original exact ACP continuation once', async () => {
  const f = fixture(endpoint => endpoint === '/capabilities' ? ok(capabilities) : reject('session/not-active'));
  assert.deepEqual(await f.runner.run(job, f.hooks), fallback);
  assert.equal(f.fallbackRuns.length, 1);
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start']);
});

test('an older desktop plugin resumes through the same ACP session before dispatch', async () => {
  const f = fixture(() => ok({ capabilities: { turns: { dispatch: true, taskPermissions: true } } }));
  assert.deepEqual(await f.runner.run(job, f.hooks), fallback);
  assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities']);
  assert.deepEqual(f.fallbackRuns, [[job, f.hooks]]);
});

test('a desktop plugin without task-permission tools resumes the managed task through guarded ACP', async () => {
  const f = fixture(endpoint => endpoint === '/capabilities' && ok(capabilities));
  const managed = { ...job, taskPermissionsManaged: true };
  assert.deepEqual(await f.runner.run(managed, f.hooks), fallback);
  assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities']);
  assert.deepEqual(f.fallbackRuns, [[managed, f.hooks]]);
});

test('selected model continues with the same ACP session and project grant before any desktop turn', async () => {
  const f = fixture(() => assert.fail('unexpected desktop submission'));
  const request = { ...job, requestedModel: 'fixture-model', resumeNativeProjectId: workspaceId };
  assert.deepEqual(await f.runner.run(request, f.hooks), fallback);
  assert.deepEqual(f.fallbackRuns, [[request, f.hooks]]);
  const wrongProject = await f.runner.run({ ...request, resumeNativeProjectId: 'other' }, f.hooks);
  assert.equal(wrongProject.reason, 'provider_task_session_scope_changed');
  const reset = { ...request, requestedModel: null, resetToClientDefault: true };
  assert.deepEqual(await f.runner.run(reset, f.hooks), fallback);
  assert.deepEqual(f.fallbackRuns, [[request, f.hooks], [reset, f.hooks]]);
  assert.equal(f.requests.length, 0);
});

test('a busy desktop session remains available for automatic waiting without ACP or a start', async () => {
  const f = fixture(endpoint => endpoint === '/capabilities' ? ok(capabilities) : reject('session/busy'));
  assert.deepEqual(await f.runner.run(job, f.hooks), { state: 'blocked', reason: 'provider_session_busy', provider,
    sessionBusyOrigin: 'deepseek_desktop_bridge' });
  assert.equal(f.fallbackRuns.length, 0);
  assert.equal(f.starts.length, 0);
  assert.equal(f.sessions.length, 0);
});

test('a desktop native tool denial reaches the workbench without native arguments or duplicate reports', async () => {
  const events = [];
  const f = fixture((endpoint, _input, submitReceipt) => {
    if (endpoint === '/capabilities') return ok(capabilities);
    if (endpoint === '/turns/status') submitReceipt();
    return ok({ sessionId, state: 'running', blockedTools: ['pwsh', 'pwsh', 'bad name with command arguments'] });
  });
  assert.equal((await f.runner.run(job, { ...f.hooks, onEvent: event => events.push(event) })).state, 'finished');
  assert.deepEqual(events.map(({ type, tool }) => [type, tool]), [['tool_blocked', 'pwsh']]);
});

test('desktop limits are reported without resending through another client or exposing native text', async () => {
  for (const [reason, expected] of [
    ['provider_quota_exhausted', 'provider_quota_exhausted'], ['provider_rate_limited', 'provider_rate_limited'],
    ['other raw client text', 'provider_turn_incomplete'],
  ]) {
    const f = fixture(endpoint => endpoint === '/capabilities' ? ok(capabilities) : ok({ sessionId, state: 'interrupted', reason }));
    assert.equal((await f.runner.run(job, f.hooks)).reason, expected);
    assert.equal(f.fallbackRuns.length, 0);
    assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start']);
  }
});

test('a lost start response inspects the same request, preserves session and waits for the Hub receipt', async () => {
  let inspections = 0;
  const f = fixture((endpoint, input, submitReceipt) => {
    if (endpoint === '/capabilities') return ok(capabilities);
    if (endpoint === '/turns/start') {
      assert.deepEqual(input, { ...identity, workspaceId, prompt: input.prompt, mcpUrl: job.mcpUrl, mcpToken: job.mcpToken });
      assert.match(input.prompt, /同一事项的追问/);
      assert.match(input.prompt, /our-future-hub/);
      assert.match(input.prompt, new RegExp(runId));
      assert.doesNotMatch(input.prompt, new RegExp(job.mcpToken));
      throw new Error('dropped after dispatch');
    }
    assert.equal(endpoint, '/turns/status');
    assert.deepEqual(input, identity);
    inspections++;
    if (inspections === 2) submitReceipt();
    return ok({ sessionId, state: inspections === 1 ? 'running' : 'finished' });
  });
  const real = await f.runner.run(job, f.hooks);
  const metadata = { provider, externalRunId: sessionId, cwd: path, workspaceDir: path,
    nativeProjectId: workspaceId, launchMode: 'deepseek_desktop_bridge' };
  assert.deepEqual(real, { state: 'finished', ...metadata });
  assert.deepEqual(f.sessions, [metadata]);
  assert.deepEqual(f.starts, [metadata]);
  assert.equal(f.fallbackRuns.length, 0);
  assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start', '/turns/status', '/turns/status']);
});

test('unconfirmed delivery never falls back, including mismatched run IDs, sessions and a lost start response', async t => {
  const outcomes = [
    { name: 'wrong session', result: () => ok({ sessionId: runId, state: 'accepted' }) },
    { name: 'wrong request', result: () => ok({ sessionId, state: 'accepted' }, sessionId) },
    { name: 'lost start', result: () => { throw new Error('connection lost') } },
  ];
  for (const { name, result } of outcomes) await t.test(name, async () => {
    const f = fixture(endpoint => endpoint === '/capabilities' ? ok(capabilities)
      : endpoint === '/turns/start' ? result() : reject('session/not-active'));
    assert.deepEqual(await f.runner.run(job, f.hooks), { state: 'needs_review', reason: 'provider_desktop_start_unconfirmed', provider });
    assert.equal(f.fallbackRuns.length, 0);
    assert.equal(f.starts.length, 0);
    assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start', '/turns/status']);
  });
});

test('desktop completion without a Hub receipt stays pending reconciliation', async () => {
  const f = fixture(endpoint => endpoint === '/capabilities' ? ok(capabilities) : ok({ sessionId, state: 'finished' }));
  const result = await f.runner.run(job, f.hooks);
  assert.equal(result.state, 'needs_review');
  assert.equal(result.reason, 'provider_turn_incomplete');
  assert.equal(result.externalRunId, sessionId);
  assert.equal(f.starts.length, 1);
  assert.equal(f.fallbackRuns.length, 0);
});

test('an accepted desktop request only starts counting after the actual turn or the exact Hub receipt', async t => {
  await t.test('a later running status proves the turn started', async () => {
    let statuses = 0;
    const f = fixture((endpoint, _input, submitReceipt) => {
      if (endpoint === '/capabilities') return ok(capabilities);
      if (endpoint === '/turns/start') return ok({ sessionId, state: 'accepted' });
      statuses++;
      assert.equal(f.starts.length, statuses === 1 ? 0 : 1);
      assert.equal(f.sessions.length, statuses === 1 ? 0 : 1);
      if (statuses === 2) submitReceipt();
      return ok({ sessionId, state: statuses === 1 ? 'running' : 'finished' });
    });
    assert.equal((await f.runner.run(job, f.hooks)).state, 'finished');
    assert.equal(statuses, 2);
    assert.equal(f.starts.length, 1);
  });

  await t.test('an exact accepted receipt can arrive before the first status poll', async () => {
    const f = fixture((endpoint, _input, submitReceipt) => {
      if (endpoint === '/capabilities') return ok(capabilities);
      assert.equal(endpoint, '/turns/start');
      submitReceipt();
      return ok({ sessionId, state: 'accepted' });
    });
    assert.equal((await f.runner.run(job, f.hooks)).state, 'finished');
    assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start']);
    assert.equal(f.starts.length, 1);
    assert.equal(f.sessions.length, 1);
  });
});

test('cancellation targets only the same desktop turn and never falls back to ACP', async () => {
  const controller = new AbortController();
  const f = fixture((endpoint, input) => {
    if (endpoint === '/capabilities') return ok(capabilities);
    if (endpoint === '/turns/start') return ok({ sessionId, state: 'running' });
    assert.equal(endpoint, '/turns/cancel');
    assert.deepEqual(input, identity);
    return ok({ sessionId, state: 'cancelled' });
  });
  const result = await f.runner.run(job, { ...f.hooks, signal: controller.signal, onStarted: value => {
    f.hooks.onStarted(value);
    controller.abort();
  } });
  assert.equal(result.state, 'cancelled');
  assert.equal(result.externalRunId, sessionId);
  assert.equal(f.fallbackRuns.length, 0);
  assert.deepEqual(f.requests.map(request => request.endpoint), ['/capabilities', '/turns/start', '/turns/cancel']);
});
