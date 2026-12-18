import assert from 'node:assert/strict';
import test from 'node:test';
import { mcpResponse } from '../../rpc.mjs';
import { prepareTurnTools } from './turn-tools.js';

const mcpUrl = 'http://127.0.0.1:4318/mcp';
const mcpToken = 'synthetic_run_credential-for-test';
const identity = { member: 'deepseek', run: {} };
const toolNames = ['claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'checkpoint', 'finish'];
const fullName = name => `mcp__our-future-hub__${name}`;

function fakeAgent() {
  const registrations = new Map();
  const agent = { ctx: { tools: { register(definition, options) {
    assert.equal(registrations.has(definition.name), false);
    registrations.set(definition.name, { definition, options });
    return () => registrations.delete(definition.name);
  } } } };
  return { agent, registrations };
}

function mockMcp(t, call, list = request => mcpResponse(request, identity)) {
  return t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(String(endpoint), mcpUrl);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${mcpToken}`);
    assert.equal(options.body.includes(mcpToken), false);
    const request = JSON.parse(options.body);
    assert.equal(request.jsonrpc, '2.0');
    assert.equal(typeof request.id, 'string');
    if (request.method === 'tools/list') return Response.json(list(request));
    assert.equal(request.method, 'tools/call');
    const result = await call(request.params, options.signal);
    return Response.json({ jsonrpc: '2.0', id: request.id, result });
  });
}

test('proxies the six run tools only for the exact claimed turn and native agent', async t => {
  const { agent, registrations } = fakeAgent();
  const { agent: otherAgent } = fakeAgent();
  let active = false;
  const signal = new AbortController().signal;
  const preparation = new AbortController();
  const args = { projectId: 'project', requestId: 'claim-1' };
  const assignment = { assignment: { handoffId: 'handoff-1' } };
  const fetchMock = mockMcp(t, params => {
    assert.deepEqual(params, { name: 'claim_next', arguments: args });
    return { structuredContent: assignment, content: [{ type: 'text', text: JSON.stringify(assignment) }] };
  });

  const { names, dispose } = await prepareTurnTools({ agent, mcpUrl, mcpToken, signal,
    prepareSignal: preparation.signal, isTurnActive: () => active });
  preparation.abort();
  const actualSpecs = mcpResponse({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, identity).result.tools;
  assert.ok(actualSpecs.some(spec => spec.name === 'control'));
  assert.deepEqual(names, toolNames.map(fullName));
  assert.deepEqual([...registrations.keys()], names);
  assert.equal(JSON.stringify([...registrations.values()]).includes(mcpToken), false);
  for (const name of toolNames) {
    const spec = actualSpecs.find(spec => spec.name === name);
    const { definition } = registrations.get(fullName(name));
    assert.equal(definition.description, spec.description);
    assert.deepEqual(definition.parameters, spec.inputSchema);
  }

  const { definition: claim, options } = registrations.get(fullName('claim_next'));
  assert.equal(options.when({ agent, signal }), false);
  await assert.rejects(claim.execute(args, { agent, signal }), /not active/);
  active = true;
  assert.equal(options.when({ agent, signal }), true);
  assert.equal(options.when({ agent: otherAgent, signal }), false);
  await assert.rejects(claim.execute(args, { agent: otherAgent, signal }), /not active/);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(await claim.execute(args, { agent, signal }), assignment);
  assert.deepEqual(claim.output.render(args, assignment), [{ type: 'text', text: JSON.stringify(assignment) }]);
  assert.equal(fetchMock.mock.callCount(), 2);
  dispose();
  dispose();
  assert.equal(registrations.size, 0);
  assert.equal(options.when({ agent, signal }), false);
  await assert.rejects(claim.execute(args, { agent, signal }), /not active/);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('cancels an in-flight tool and removes registrations when the turn ends', async t => {
  const { agent, registrations } = fakeAgent();
  const lifetime = new AbortController();
  const execSignal = new AbortController().signal;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  mockMcp(t, (_params, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    notifyStarted(signal);
  }));
  await prepareTurnTools({ agent, mcpUrl, mcpToken, signal: lifetime.signal, isTurnActive: () => true });
  const { definition: claim, options } = registrations.get(fullName('claim_next'));
  const call = claim.execute({}, { agent, signal: execSignal });
  const requestSignal = await started;
  const rejection = assert.rejects(call, /tool request was cancelled/);
  lifetime.abort();
  await rejection;
  assert.equal(requestSignal.aborted, true);
  assert.equal(registrations.size, 0);
  assert.equal(options.when({ agent, signal: execSignal }), false);
});

test('exposes the Hub-advertised project operation inside the scoped turn and rejects arbitrary tool names', async t => {
  const { agent, registrations } = fakeAgent();
  const args = { projectId: 'project', handoffId: 'handoff', claimId: 'claim', requestId: 'test-1', testId: 'unit' };
  mockMcp(t, params => {
    assert.deepEqual(params, { name: 'run_project_test', arguments: args });
    return { structuredContent: { passed: true } };
  }, request => {
    const response = mcpResponse(request, identity);
    for (const name of ['run_project_test', 'arbitrary_shell']) {
      response.result.tools.push({ name, description: 'test fixture', inputSchema: { type: 'object', properties: {} } });
    }
    return response;
  });
  const { names, dispose } = await prepareTurnTools({ agent, mcpUrl, mcpToken, isTurnActive: () => true });
  t.after(dispose);
  assert.ok(names.includes(fullName('run_project_test')));
  assert.ok(!names.includes(fullName('arbitrary_shell')));
  const { definition } = registrations.get(fullName('run_project_test'));
  assert.deepEqual(await definition.execute(args, { agent, signal: new AbortController().signal }), { passed: true });
});

test('rejects an incomplete tool list before registering any tools', async t => {
  const { agent, registrations } = fakeAgent();
  mockMcp(t, assert.fail, request => {
    const response = mcpResponse(request, identity);
    response.result.tools = response.result.tools.filter(tool => tool.name !== 'finish');
    return response;
  });
  await assert.rejects(prepareTurnTools({ agent, mcpUrl, mcpToken, isTurnActive: () => false }), /tools are incomplete/);
  assert.equal(registrations.size, 0);
});

test('honors preparation cancellation and rolls back a partial native registration', async t => {
  const { agent, registrations } = fakeAgent();
  const preparation = new AbortController();
  preparation.abort();
  const fetchMock = mockMcp(t, assert.fail);
  const prepare = options => prepareTurnTools({ agent, mcpUrl, mcpToken, isTurnActive: () => false, ...options });
  await assert.rejects(prepare({ prepareSignal: preparation.signal }), /tool request was cancelled/);
  assert.equal(fetchMock.mock.callCount(), 0);

  const register = agent.ctx.tools.register;
  agent.ctx.tools.register = (definition, options) => {
    if (definition.name === fullName('read_evidence')) throw new Error('Duplicate native tool');
    return register(definition, options);
  };
  await assert.rejects(prepare(), /Duplicate native tool/);
  assert.equal(registrations.size, 0);
});

test('rejects other endpoints before sending authorization and hides authorization echoes', async t => {
  const { agent, registrations } = fakeAgent();
  const fetchMock = mockMcp(t, () => ({ structuredContent: { value: mcpToken } }));
  for (const otherUrl of ['http://localhost:4318/mcp', `${mcpUrl}/extra`, `${mcpUrl}?extra=1`, 'https://127.0.0.1/mcp']) {
    await assert.rejects(prepareTurnTools({ agent, mcpUrl: otherUrl, mcpToken, isTurnActive: () => false }), /Invalid local/);
  }
  assert.equal(fetchMock.mock.callCount(), 0);

  const { dispose } = await prepareTurnTools({ agent, mcpUrl, mcpToken, isTurnActive: () => true });
  t.after(dispose);
  const { definition: claim } = registrations.get(fullName('claim_next'));
  await assert.rejects(claim.execute({}, { agent, signal: new AbortController().signal }), /Invalid response/);
  assert.equal(fetchMock.mock.callCount(), 2);
});
