import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAcpRunner } from './acp-runner.mjs'

const sessionId = '00000000-0000-4000-8000-000000000101'
const fakeAcp = `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const mode = process.argv[2];
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
const input = createInterface({ input: process.stdin });
input.once('close', () => setTimeout(() => appendFileSync('closed.txt', 'closed\\n'), 60));
input.on('line', line => {
  const message = JSON.parse(line);
  appendFileSync('traffic.ndjson', line + '\\n');
  const { id, method } = message;
  if (method === 'initialize') return reply(id, { protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: mode === 'unsupported' ? {} : { resume: {} } } });
  if (method === 'session/new') return reply(id, { sessionId: '${sessionId}' });
  if (method === 'session/resume') {
    if (mode === 'wrong-workspace') return console.log(JSON.stringify({ jsonrpc: '2.0', id,
      error: { code: -32602, message: 'session cwd does not match' } }));
    if (mode === 'busy-session' || mode === 'foreign-busy-session') {
      const ownedId = mode === 'busy-session' ? message.params.sessionId : '00000000-0000-4000-8000-000000000102';
      return console.log(JSON.stringify({ jsonrpc: '2.0', id,
        error: { code: -32603, message: 'Internal error',
          data: { details: 'session "' + ownedId + '" is already owned by an active write handle' } } }));
    }
    if (mode === 'wrong-id') return reply(id, { sessionId: '00000000-0000-4000-8000-000000000102' });
    return reply(id, { configOptions: [{ category: 'model', currentValue: 'fixture-model' }] });
  }
  if (method === 'session/prompt') {
    if (mode === 'slow-turn') return setTimeout(() => reply(id, { stopReason: 'end_turn' }), 1300);
    if (mode === 'active-turn') {
      const progress = setInterval(() => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: message.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still working' } } } })), 250);
      return setTimeout(() => { clearInterval(progress); reply(id, { stopReason: 'end_turn' }); }, 1300);
    }
    return reply(id, { stopReason: 'end_turn' });
  }
});
`

async function fixture(t, mode, runnerOptions = {}) {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'our-future-acp-resume-'))
  t.after(() => rm(workspaceDir, { recursive: true, force: true, maxRetries: 4 }))
  await writeFile(join(workspaceDir, 'acp'), fakeAcp, 'utf8')
  const runner = createAcpRunner({ executable: process.execPath, args: ['acp', mode], resumeSessions: true, timeoutMs: 4000,
    ...runnerOptions })
  const job = {
    projectId: 'project', taskId: 'task', handoffId: 'handoff-one', runId: 'run-one', inputVersion: 'v1',
    recipient: 'antigravity', workspaceDir, mcpUrl: 'http://127.0.0.1:4318/mcp', mcpToken: 'first-run-credential',
  }
  async function traffic() {
    return (await readFile(join(workspaceDir, 'traffic.ndjson'), 'utf8')).trim().split('\n')
      .map(JSON.parse).filter(request => request.id !== undefined)
  }
  return { runner, job, traffic }
}

test('a follow-up resumes the same persisted ACP session with fresh MCP scope before delivery', async t => {
  const { runner, job, traffic } = await fixture(t, 'ready')
  const discovered = []
  const hooks = {
    async onSession(metadata) {
      discovered.push(metadata)
      const sent = await traffic()
      assert.equal(sent.at(-1).method, discovered.length === 1 ? 'session/new' : 'session/resume')
    },
  }
  const initial = await runner.run(job, hooks)
  assert.equal(await readFile(join(job.workspaceDir, 'closed.txt'), 'utf8'), 'closed\n')
  const resumed = await runner.run({ ...job, handoffId: 'handoff-two', runId: 'run-two',
    mcpToken: 'second-run-credential', resumeSessionId: initial.externalRunId }, hooks)
  assert.equal(initial.state, 'finished')
  assert.equal(resumed.state, 'finished')
  assert.deepEqual(discovered.map(item => item.externalRunId), [sessionId, sessionId])
  const sent = await traffic()
  assert.deepEqual(sent.map(request => request.method), [
    'initialize', 'session/new', 'session/prompt', 'initialize', 'session/resume', 'session/prompt',
  ])
  assert.equal(sent[4].params.cwd, job.workspaceDir)
  assert.equal(sent[4].params.sessionId, sessionId)
  assert.deepEqual(sent[4].params.mcpServers[0].env, [
    { name: 'OUR_FUTURE_RUN_MCP_URL', value: job.mcpUrl },
    { name: 'OUR_FUTURE_RUN_MCP_TOKEN', value: 'second-run-credential' },
  ])
  assert.equal(sent[5].params.sessionId, sessionId)
  assert.match(sent[5].params.prompt[0].text, /handoff-two/)
  assert.match(sent[5].params.prompt[0].text, /同一事项的追问/)
})

test('a missing resume capability or rejected session never falls through to a new conversation', async t => {
  for (const [mode, reason, methods] of [
    ['unsupported', 'provider_session_resume_unsupported', ['initialize']],
    ['wrong-workspace', 'provider_session_resume_failed', ['initialize', 'session/resume']],
    ['wrong-id', 'provider_session_resume_failed', ['initialize', 'session/resume']],
    ['foreign-busy-session', 'provider_session_resume_failed', ['initialize', 'session/resume']],
    ['busy-session', 'provider_session_busy', ['initialize', 'session/resume']],
  ]) {
    const { runner, job, traffic } = await fixture(t, mode)
    const result = await runner.run({ ...job, resumeSessionId: sessionId }, {
      onSession() { assert.fail('Unverified sessions may not be bound to the task') },
    })
    assert.equal(result.state, 'blocked', mode)
    assert.equal(result.reason, reason, mode)
    assert.equal(result.sessionBusyOrigin, mode === 'busy-session' ? 'acp_write_handle' : undefined, mode)
    assert.equal(result.externalRunId, null, mode)
    assert.deepEqual((await traffic()).map(request => request.method), methods, mode)
  }
})

test('a task session requires its project directory instead of the attempt directory', async t => {
  const { runner, job, traffic } = await fixture(t, 'ready')
  const result = await runner.run({ ...job, workDir: job.workspaceDir, workspaceDir: undefined })
  assert.equal(result.state, 'blocked')
  assert.equal(result.reason, 'provider_workspace_required')
  await assert.rejects(traffic(), { code: 'ENOENT' })
})

test('a longer assignment window gives a slow resumed task time without extending text chat', async t => {
  const { runner, job } = await fixture(t, 'slow-turn', { timeoutMs: 900, assignmentTimeoutMs: 4000 })
  const assignment = await runner.run({ ...job, resumeSessionId: sessionId })
  assert.equal(assignment.state, 'finished')
  assert.equal(assignment.externalRunId, sessionId)

  const chat = await runner.chat({ workDir: job.workspaceDir, prompt: 'fixture question' })
  assert.equal(chat.reason, 'provider_timeout')
})

test('progress on the resumed session keeps an assignment alive while a quiet turn times out', async t => {
  const options = { assignmentTimeoutMs: 4000, assignmentIdleTimeoutMs: 900 };
  const active = await fixture(t, 'active-turn', options);
  const activeResult = await active.runner.run({ ...active.job, resumeSessionId: sessionId });
  assert.equal(activeResult.state, 'finished');

  const stalled = await fixture(t, 'slow-turn', options);
  const stalledResult = await stalled.runner.run({ ...stalled.job, resumeSessionId: sessionId });
  assert.equal(stalledResult.reason, 'provider_timeout');
});
