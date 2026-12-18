import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createCodexAppServerRunner } from './codex-app-server-runner.mjs';

const job = {
  recipient: 'codex', purpose: 'daily', projectId: 'demo', taskId: 'check',
  taskTitle: '客户端连接示例', handoffId: 'handoff-1', runId: 'run-1', inputVersion: 'v1',
  workspaceDir: resolve('native test cwd'), nativeProjectId: 'native-project-1',
  mcpUrl: 'http://127.0.0.1:4500/mcp', mcpToken: 'synthetic-token-without-authority',
};
const nativeThread = {
  id: 'native-thread-1', cwd: job.workspaceDir, projectId: job.nativeProjectId,
  ephemeral: false, source: 'vscode', name: job.taskTitle,
};
const standaloneThread = { ...nativeThread, projectId: null };
const codexHome = resolve('enrolled codex home');

function fixture({ extra = true, sticky = false, completed = true, wrongDirectory = false,
  source = nativeThread.source, standalone = false, savedThread = standalone ? standaloneThread : nativeThread,
  resumedThread = standalone ? standaloneThread : nativeThread,
  readError, resumeError, failTurnStart = false, model, reportedModel = model, configuredModel, catalogModel,
  turnError, errorNotice, effortOptions, inheritedEffort, usageEvents = [] } = {}) {
  const methods = [];
  const dispatched = [];
  let attempts = 0;
  const projectId = standalone ? null : job.nativeProjectId;
  const runner = createCodexAppServerRunner({
    executable: process.execPath, projectId, allowStandaloneSession: standalone, codexHome, timeoutMs: 300,
    spawnProcess(executable, args, options) {
      attempts += 1;
      assert.equal(executable, process.execPath);
      assert.equal(options.cwd, job.workspaceDir);
      assert.equal(options.env.CODEX_HOME, codexHome);
      assert.equal(options.env.OUR_FUTURE_RUN_MCP_TOKEN, job.mcpToken);
      assert.ok(!args.some(argument => argument.includes(job.mcpToken)));
      assert.deepEqual(args.slice(0, 3), ['app-server', '--listen', 'stdio://']);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.stdin.end();
      const input = createInterface({ input: child.stdin });
      const write = message => child.stdout.write(JSON.stringify(message) + '\n');
      input.on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (!id) return;
        methods.push(method);
        let result = {};
        if (method === 'config/read') {
          assert.equal(params.cwd, job.workspaceDir);
          const disabled = args.some(arg => /mcp_servers\..*user-connector.*\.enabled=false/.test(arg)) && !sticky;
          result = { config: { model: configuredModel,
            web_search: 'disabled', features: { shell_tool: false }, mcp_servers: {
              ...(extra ? { 'user-connector': { enabled: !disabled } } : {}),
              our_future: { enabled: true, required: true, url: job.mcpUrl,
                bearer_token_env_var: 'OUR_FUTURE_RUN_MCP_TOKEN', default_tools_approval_mode: 'approve',
                enabled_tools: ['claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'finish',
                  'list_reference_files', 'read_reference_file', 'read_project_file', 'apply_project_patch', 'edit_project_text', 'run_project_test',
                  'run_terminal_command', 'inspect_browser_page', 'write_external_file', 'report_tool_block'],
                tool_timeout_sec: 180 },
            },
          } };
        } else if (method === 'model/list') {
          result = { data: catalogModel ? [{ model: catalogModel, isDefault: true,
            ...(effortOptions && { defaultReasoningEffort: 'medium',
              supportedReasoningEfforts: effortOptions.map(reasoningEffort => ({ reasoningEffort })) }) }] : [] };
        } else if (method === 'thread/start') {
          assert.deepEqual(params, { ...(model && { model }), cwd: job.workspaceDir, projectId,
            approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false,
            ...(standalone && { runtimeWorkspaceRoots: [job.workspaceDir] }) });
          result = { model: reportedModel, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
            thread: { ...nativeThread, projectId, source, cwd: wrongDirectory ? resolve('wrong cwd') : job.workspaceDir } };
        } else if (method === 'thread/resume') {
          assert.deepEqual(params, { ...(model && { model }), threadId: nativeThread.id, cwd: job.workspaceDir,
            runtimeWorkspaceRoots: [job.workspaceDir], approvalPolicy: 'never', sandbox: 'read-only', excludeTurns: true });
          if (resumeError) return write({ id, error: resumeError });
          result = { model: reportedModel, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never',
            thread: resumedThread, reasoningEffort: inheritedEffort, runtimeWorkspaceRoots: [job.workspaceDir] };
        } else if (method === 'thread/name/set') {
          assert.deepEqual(params, { threadId: nativeThread.id, name: job.taskTitle });
        } else if (method === 'turn/start') {
          dispatched.push(params);
          for (const event of usageEvents) write({ method: 'thread/tokenUsage/updated', params: {
            threadId: nativeThread.id, turnId: 'test-turn', ...event,
          } });
          assert.equal(params.model, model);
          assert.equal(params.threadId, nativeThread.id);
          assert.equal(params.cwd, job.workspaceDir);
          assert.equal(params.approvalPolicy, 'never');
          assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false });
          assert.match(params.input[0].text, /^Our Future 事项："客户端连接示例"/);
          if (failTurnStart) return write({ id, error: { code: -32603, message: 'failed to start turn' } });
          result = { turn: { id: 'test-turn', status: 'inProgress' } };
          if (errorNotice) write({ method: 'error', params: { threadId: nativeThread.id, turnId: 'test-turn', ...errorNotice } });
          // The terminal notification may reach this client before the start RPC response.
          if (completed) write({ method: 'turn/completed', params: {
            threadId: nativeThread.id, turn: { id: 'test-turn', status: turnError ? 'failed' : 'completed', error: turnError },
          } });
        } else if (method === 'turn/interrupt') {
          assert.deepEqual(params, { threadId: nativeThread.id, turnId: 'test-turn' });
        } else if (method === 'thread/read') {
          assert.deepEqual(params, { threadId: nativeThread.id, includeTurns: false });
          if (readError) return write({ id, error: readError });
          result = { thread: savedThread };
        }
        write({ id, result });
      });
      input.on('close', () => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    },
  });
  return { runner, methods, attempts: () => attempts, dispatched };
}

test('a stage uses only confirmed effort levels and the next shared role restores its model default', async () => {
  const model = 'fixture-model';
  const opts = { extra: false, catalogModel: model, reportedModel: model, effortOptions: ['low','medium','high'] };
  const selected = fixture(opts);
  assert.equal((await selected.runner.run({ ...job, reasoningEffort: 'high' })).state, 'finished');
  assert.equal(selected.dispatched[0].effort, 'high');
  const resumed = fixture({ ...opts, inheritedEffort: 'high' });
  assert.equal((await resumed.runner.run({ ...job, resumeSessionId: nativeThread.id })).state, 'finished');
  assert.equal(resumed.dispatched[0].effort, 'medium');
  const unsupported = fixture(opts);
  const rejected = await unsupported.runner.run({ ...job, reasoningEffort: 'xhigh' });
  assert.equal(rejected.reason, 'provider_reasoning_effort_unavailable');
  assert.equal(unsupported.dispatched.length, 0);
});

test('passes advanced Codex efforts only on models reporting them and clears a persistent override', async () => {
  const model = 'fixture-astra';
  const options = { extra:false, catalogModel:model, reportedModel:model,
    effortOptions:['low','medium','high','xhigh','max','ultra','persistent'] };
  for (const level of ['max','ultra','persistent']) {
    const target = fixture(options);
    assert.equal((await target.runner.run({...job, reasoningEffort:level})).state, 'finished');
    assert.equal(target.dispatched[0].effort, level);
  }
  const resumed = fixture({...options,inheritedEffort:'persistent'});
  assert.equal((await resumed.runner.run({...job,resumeSessionId:nativeThread.id})).state,'finished');
  assert.equal(resumed.dispatched[0].effort,'medium');
  const luna = fixture({...options,effortOptions:['high','max']});
  assert.equal((await luna.runner.run({...job,reasoningEffort:'ultra'})).reason,'provider_reasoning_effort_unavailable');
  assert.equal(luna.dispatched.length,0);
});

test('only the current thread and turn can supply last-call usage, even before turn/start returns', async () => {
  const tokenUsage = { modelContextWindow: 1000, last: { totalTokens: 750 }, total: { totalTokens: 19350 } };
  const { runner } = fixture({ extra: false, usageEvents: [
    { tokenUsage }, { threadId: 'elsewhere', tokenUsage: { ...tokenUsage, last: { totalTokens: 900 } } },
    { turnId: 'stale', tokenUsage }, { tokenUsage: { ...tokenUsage, modelContextWindow: 0 } },
    { tokenUsage: { ...tokenUsage, last: { totalTokens: -1 } } },
  ] });
  const events = [];
  assert.equal((await runner.run(job, { onEvent: event => events.push(event) })).state, 'finished');
  assert.deepEqual(events, [{ type: 'context_usage', pressureTokens: 750, contextWindow: 1000 }]);
});

test('selected model must be echoed by the original or resumed thread before sending any prompt', async () => {
  const model = 'fixture-model';
  for (const resumeSessionId of [undefined, nativeThread.id]) {
    const request = { ...job, requestedModel: model, resumeSessionId };
    const accepted = fixture({ extra: false, model });
    const success = await accepted.runner.run(request);
    assert.equal(success.state, 'finished');
    assert.equal(success.effectiveModel, model);
    assert.equal(success.modelSource, 'client_reported');
    for (const reportedModel of ['different-model', null]) {
      const refused = fixture({ extra: false, model, reportedModel });
      const failure = await refused.runner.run(request);
      assert.equal(failure.reason, 'model_switch_rejected');
      assert.equal(refused.methods.includes('turn/start'), false);
    }
  }
});

test('terminal quota and rate errors keep their reason, and earlier retry notices do not label a later failure', async () => {
  for (const [turnError, errorNotice, reason] of [
    [{ codexErrorInfo: 'usageLimitExceeded' }, null, 'provider_quota_exhausted'],
    [{ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } }, null, 'provider_rate_limited'],
    [{ message: 'failed' }, { willRetry: false, error: { codexErrorInfo: 'rateLimitExceeded' } }, 'provider_rate_limited'],
    [{ message: 'failed' }, { willRetry: true, error: { codexErrorInfo: 'rateLimitExceeded' } }, 'provider_turn_incomplete'],
    [{ message: 'failed' }, { willRetry: false, turnId: 'different-turn', error: { codexErrorInfo: 'rateLimitExceeded' } }, 'provider_turn_incomplete'],
  ]) {
    const { runner, methods } = fixture({ extra: false, turnError, errorNotice });
    const result = await runner.run(job);
    assert.equal(result.reason, reason);
    assert.equal(methods.filter(method => method === 'turn/start').length, 1);
  }
});

test('returning to the current client default replaces a sticky override on the same native session', async () => {
  const model = 'current-default';
  const request = { ...job, resetToClientDefault: true, resumeSessionId: nativeThread.id };
  for (const configuredModel of [model, undefined]) {
    const f = fixture({ extra: false, model, configuredModel, catalogModel: model });
    const result = await f.runner.run(request);
    assert.equal(result.state, 'finished');
    assert.equal(result.effectiveModel, model);
    assert.equal(f.methods.includes('model/list'), !configuredModel);
    assert.equal(f.methods.includes('thread/start'), false);
  }
  const missing = fixture({ extra: false });
  assert.equal((await missing.runner.run(request)).reason, 'model_switch_rejected');
  assert.equal(missing.methods.includes('turn/start'), false);
});

test('starts one genuine native source turn, isolates inherited MCP and verifies the saved title and project', async () => {
  const { runner, methods, attempts } = fixture();
  const starts = [];
  const result = await runner.run(job, { onStarted: metadata => starts.push(metadata) });
  assert.equal(result.state, 'finished');
  assert.equal(result.nativeSource, 'vscode');
  assert.equal(result.nativeProjectLinked, true);
  assert.equal(result.nativeTitleVerified, true);
  assert.equal(result.externalRunId, nativeThread.id);
  assert.equal(starts.length, 1);
  assert.equal(attempts(), 2);
  assert.deepEqual(methods, ['initialize', 'config/read', 'initialize', 'config/read',
    'thread/start', 'thread/name/set', 'turn/start', 'thread/read']);
});

test('resumes a saved task session and publishes its identity before sending a new turn', async () => {
  const { runner, methods } = fixture({ extra: false });
  const result = await runner.run({ ...job, resumeSessionId: nativeThread.id }, {
    onSession(metadata) {
      assert.equal(metadata.externalRunId, nativeThread.id);
      assert.equal(metadata.nativeProjectId, job.nativeProjectId);
      assert.ok(!methods.includes('turn/start'));
    },
    onStarted(metadata) {
      assert.equal(metadata.externalRunId, nativeThread.id);
      assert.ok(methods.includes('turn/start'));
    },
  });
  assert.equal(result.state, 'finished');
  assert.equal(result.externalRunId, nativeThread.id);
  assert.equal(result.nativeProjectLinked, true);
  assert.deepEqual(methods, ['initialize', 'config/read', 'thread/read', 'thread/resume', 'turn/start', 'thread/read']);
});

test('never opens a replacement thread if the saved session is missing, mismatched, or busy', async () => {
  const activeThread = { ...nativeThread, status: { type: 'active', activeFlags: [] } };
  const cases = [
    [{ readError: { code: -32602, message: 'thread unavailable' } }, 'provider_thread_resume_failed'],
    [{ savedThread: { ...nativeThread, projectId: 'different-project' } }, 'provider_scope_unverified'],
    [{ savedThread: activeThread }, 'provider_session_busy'],
    [{ resumedThread: activeThread }, 'provider_session_busy'],
    [{ resumedThread: { ...nativeThread, id: 'another-thread' } }, 'provider_scope_unverified'],
  ];
  for (const [config, reason] of cases) {
    const { runner, methods } = fixture({ extra: false, ...config });
    const result = await runner.run({ ...job, resumeSessionId: nativeThread.id }, {
      onSession() { assert.fail('must not announce an unverified session'); },
    });
    assert.equal(result.state, 'blocked');
    assert.equal(result.reason, reason);
    assert.ok(!methods.includes('thread/start'));
    assert.ok(!methods.includes('turn/start'));
  }
});

test('treats only the exact resume rejection for the saved writer as a recoverable busy session', async t => {
  const writerBusy = { code: -32600, message: `thread ${nativeThread.id} already has an active writer` };
  const cases = [
    ['exact resume rejection', { resumeError: writerBusy }, 'provider_session_busy'],
    ['different thread', { resumeError: { ...writerBusy, message: 'thread another-thread already has an active writer' } }, 'provider_thread_resume_failed'],
    ['different error code', { resumeError: { ...writerBusy, code: -32603 } }, 'provider_thread_resume_failed'],
    ['different request method', { readError: writerBusy }, 'provider_thread_resume_failed'],
  ];
  for (const [name, config, reason] of cases) {
    await t.test(name, async () => {
      const { runner, methods } = fixture({ extra: false, ...config });
      const result = await runner.run({ ...job, resumeSessionId: nativeThread.id }, {
        onSession() { assert.fail('must not announce the session before reconnecting'); },
        onStarted() { assert.fail('must not dispatch while reconnecting'); },
      });
      assert.equal(result.state, 'blocked');
      assert.equal(result.reason, reason);
      assert.equal(result.externalRunId, undefined);
      assert.ok(!methods.includes('thread/start'));
      assert.ok(!methods.includes('turn/start'));
    });
  }
});

test('reports the verified new thread even when the first turn cannot be confirmed', async () => {
  const { runner } = fixture({ extra: false, failTurnStart: true });
  const sessions = [];
  const result = await runner.run(job, { onSession: metadata => sessions.push(metadata) });
  assert.equal(result.state, 'needs_review');
  assert.equal(result.reason, 'provider_turn_start_unconfirmed');
  assert.equal(result.externalRunId, nativeThread.id);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].externalRunId, nativeThread.id);
});

test('opens and continues one persistent local session without requiring native project registration', async () => {
  assert.throws(() => createCodexAppServerRunner({ executable: process.execPath, projectId: null }), /explicit standalone/);
  const { runner, methods } = fixture({ standalone: true, extra: false });
  const standaloneJob = { ...job, nativeProjectId: undefined };
  const first = await runner.run(standaloneJob);
  assert.equal(first.state, 'finished');
  assert.equal(first.externalRunId, standaloneThread.id);
  assert.equal(first.nativeProjectId, null);
  assert.equal(first.sessionVerified, true);
  assert.ok(!Object.hasOwn(first, 'nativeProjectLinked'));
  const second = await runner.run({ ...standaloneJob, runId: 'run-2', resumeSessionId: first.externalRunId });
  assert.equal(second.state, 'finished');
  assert.equal(second.externalRunId, first.externalRunId);
  assert.equal(second.sessionVerified, true);
  assert.equal(methods.filter(method => method === 'thread/start').length, 1);
  assert.equal(methods.filter(method => method === 'thread/resume').length, 1);
});

test('standalone resume refuses a local thread assigned to a native project', async () => {
  const { runner, methods } = fixture({ standalone: true, extra: false, savedThread: nativeThread });
  const result = await runner.run({ ...job, nativeProjectId: undefined, resumeSessionId: nativeThread.id });
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'provider_scope_unverified');
  assert.ok(!methods.some(method => ['thread/start', 'thread/resume', 'turn/start'].includes(method)));
});

test('refuses to start a turn if scope, cwd or inherited tools cannot be verified', async () => {
  const badScope = fixture({ sticky: true });
  assert.equal((await badScope.runner.run(job)).reason, 'provider_scope_unverified');
  assert.ok(!badScope.methods.includes('thread/start'));
  const badDirectory = fixture({ extra: false, wrongDirectory: true });
  assert.equal((await badDirectory.runner.run(job)).reason, 'provider_scope_unverified');
  assert.ok(!badDirectory.methods.includes('turn/start'));
  assert.equal((await badDirectory.runner.run({ ...job, nativeProjectId: 'other-project' })).reason, 'provider_not_configured');
  const noninteractive = fixture({ extra: false, source: 'exec' });
  assert.equal((await noninteractive.runner.run(job)).reason, 'provider_scope_unverified');
  assert.ok(!noninteractive.methods.includes('turn/start'));
});

test('requires matching saved project, title and persistence to report a native link', async () => {
  for (const drift of [{ projectId: 'other-project' }, { name: 'Other title' }, { ephemeral: true }]) {
    const { runner } = fixture({ extra: false, savedThread: { ...nativeThread, ...drift } });
    const result = await runner.run(job);
    assert.equal(result.state, 'finished');
    assert.equal(result.nativeProjectLinked, false);
    assert.equal(result.nativeTitleVerified, !Object.hasOwn(drift, 'name'));
  }
});

test('interrupts exactly the active turn on cancellation and does not retry it', async () => {
  const { runner, methods } = fixture({ extra: false, completed: false });
  const cancellation = new AbortController();
  const result = await runner.run(job, { signal: cancellation.signal, onStarted: () => cancellation.abort() });
  assert.equal(result.state, 'cancelled');
  assert.equal(methods.filter(method => method === 'turn/start').length, 1);
  assert.equal(methods.filter(method => method === 'turn/interrupt').length, 1);
});
