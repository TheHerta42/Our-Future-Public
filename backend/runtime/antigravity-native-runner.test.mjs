import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { ANTIGRAVITY_NATIVE_PROMPT, createAntigravityNativeRunner } from './antigravity-native-runner.mjs';

const TOKEN = randomUUID();
const privateBodyMarker = randomUUID();

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-native-runner-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspaceDir = join(directory, 'enrolled');
  const workDir = join(directory, 'runtime');
  await Promise.all([mkdir(workspaceDir), mkdir(workDir)]);
  return {
    recipient: 'antigravity', purpose: 'daily', nativeProjectId: 'fixture-native-project',
    projectId: 'test-project', taskId: 'test-task', handoffId: 'test-handoff',
    runId: 'test-run', inputVersion: 1, taskTitle: '测试事项', workspaceDir, workDir,
    mcpUrl: 'http://127.0.0.1:19875/mcp', mcpToken: TOKEN,
  };
}

test('native Gemini declines a pinned model before starting a potentially substituted model', async t => {
  const job = await workspace(t);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir });
  assert.equal(runner.probe().switchSupported, false);
  assert.deepEqual(runner.probe().candidates, []);
  assert.equal((await runner.run({ ...job, requestedModel: 'pro' })).reason, 'model_unavailable');
  assert.deepEqual(await readdir(job.workDir), []);
});

test('native Gemini cannot start a task requiring enforced task permissions', async t => {
  const job = await workspace(t);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, launchNative: assert.fail });
  assert.equal(runner.supportsTaskPermissions, false);
  const result = await runner.run({ ...job, taskPermissionsManaged: true });
  assert.equal(result.reason, 'provider_task_permissions_unsupported');
  assert.deepEqual(await readdir(job.workDir), []);
  assert.deepEqual(await readdir(job.workspaceDir), []);
});

test('native App relay sees only the scoped credential and cleans its transient files after the exact receipt', async t => {
  const job = await workspace(t);
  let forwarded;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded = { authorization: req.headers.authorization, path: req.url, request: JSON.parse(Buffer.concat(chunks)) };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: forwarded.request.id, result: { protocolVersion: '2025-06-18' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  job.mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, pollIntervalMs: 10 });
  let grantPath;
  const configPath = join(job.workspaceDir, '.agents', 'mcp_config.json');
  const promptPath = join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT);
  const result = await runner.run(job, {
    hasAcceptedReceipt(runId) {
      assert.equal(runId, job.runId);
      return !!forwarded;
    },
    async onStarted(metadata) {
      assert.equal(metadata.provider, 'antigravity-native');
      assert.equal(metadata.nativeProjectId, job.nativeProjectId);
      assert.equal(metadata.launchMode, 'native_app_manual');
      const [rawConfig, prompt] = await Promise.all([readFile(configPath, 'utf8'), readFile(promptPath, 'utf8')]);
      assert.match(prompt, /测试事项.+\n/s);
      assert.match(prompt, /test-run/);
      for (const text of [rawConfig, prompt]) assert.ok(!text.includes(TOKEN));
      const bridge = JSON.parse(rawConfig).mcpServers['our-future-hub'];
      assert.ok(bridge.enabledTools.includes('finish'));
      grantPath = bridge.args[1];
      assert.ok(!grantPath.startsWith(job.workspaceDir));
      const child = spawn(bridge.command, bridge.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const output = [];
      const errors = [];
      child.stdout.on('data', bytes => { output.push(bytes); });
      child.stderr.on('data', bytes => { errors.push(bytes); });
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
      assert.deepEqual(await once(child, 'close'), [0, null], Buffer.concat(errors).toString());
      assert.equal(JSON.parse(Buffer.concat(output)).result.protocolVersion, '2025-06-18');
      assert.equal(forwarded.authorization, `Bearer ${TOKEN}`);
      assert.equal(forwarded.path, '/mcp');
    },
  });
  assert.equal(result.state, 'finished');
  for (const path of [dirname(grantPath), configPath, promptPath, join(job.workspaceDir, '.agents')]) {
    await assert.rejects(stat(path), { code: 'ENOENT' });
  }
});

test('native runner rejects an unenrolled workspace and never replaces an existing App MCP configuration', async t => {
  const job = await workspace(t);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir });
  const hooks = { hasAcceptedReceipt: () => false, onStarted: () => assert.fail('Unexpected native start') };
  assert.equal((await runner.run({ ...job, workspaceDir: job.workDir }, hooks)).reason, 'provider_workspace_required');
  const agents = join(job.workspaceDir, '.agents');
  await mkdir(agents);
  const config = join(agents, 'mcp_config.json');
  await writeFile(config, '{"mcpServers":{}}');
  assert.equal((await runner.run(job, hooks)).reason, 'provider_native_mcp_config_conflict');
  assert.equal(await readFile(config, 'utf8'), '{"mcpServers":{}}');
});

test('shared App runner isolates credentials by workspace and rejects unauthorized directories before staging', async t => {
  const first = await workspace(t);
  const second = await workspace(t);
  const approved = new Set(await Promise.all([first.workspaceDir, second.workspaceDir].map(path => realpath(path))));
  const grantDirectory = join(dirname(first.workspaceDir), 'run-grants');
  const grants = new Map();
  const runner = createAntigravityNativeRunner({
    grantDirectory,
    hasDirectoryGrant: ({ workspaceDir }) => approved.has(workspaceDir),
    async launchNative({ workspaceDir, runId }) {
      const { mcpServers } = JSON.parse(await readFile(join(workspaceDir, '.agents', 'mcp_config.json'), 'utf8'));
      const path = mcpServers['our-future-hub'].args[1];
      grants.set(workspaceDir, path);
      assert.equal(JSON.parse(await readFile(path, 'utf8')).runId, runId);
      assert.equal(dirname(path), await realpath(grantDirectory));
      return { state: 'started', nativeProjectLinked: true, externalRunId: 'test-conversation' };
    },
  });
  const hooks = { hasAcceptedReceipt: () => true };
  const blocked = await runner.run({ ...first, workspaceDir: dirname(first.workspaceDir) }, hooks);
  assert.equal(blocked.reason, 'provider_workspace_required');
  for (const run of [first, second, { ...first, runId: 'test-run-repeat' }]) {
    assert.equal((await runner.run(run, hooks)).nativeProjectLinked, true);
    assert.deepEqual(await readdir(grantDirectory), []);
    await assert.rejects(stat(join(run.workspaceDir, '.agents')), { code: 'ENOENT' });
  }
  assert.equal(new Set(grants.values()).size, 2);
});

test('cancelling a waiting App run removes the temporary credential, config and prompt', async t => {
  const job = await workspace(t);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir });
  const controller = new AbortController();
  const config = join(job.workspaceDir, '.agents', 'mcp_config.json');
  let grant;
  const result = await runner.run(job, {
    signal: controller.signal,
    hasAcceptedReceipt: () => false,
    async onStarted() {
      grant = JSON.parse(await readFile(config, 'utf8')).mcpServers['our-future-hub'].args[1];
      controller.abort();
    },
  });
  assert.equal(result.state, 'cancelled');
  for (const path of [grant, config, join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT)]) {
    await assert.rejects(stat(path), { code: 'ENOENT' });
  }
});

test('the configured sidecar receives one scoped launch after MCP preparation and reports its verified conversation', async t => {
  const job = await workspace(t);
  const mcpServerName = 'our-future-hub-test-workspace';
  const configPath = join(job.workspaceDir, '.agents', 'mcp_config.json');
  const promptPath = join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT);
  let grantPath;
  let prepared = false;
  let launches = 0;
  let receiptChecks = 0;
  const runner = createAntigravityNativeRunner({
    workspaceDir: job.workspaceDir,
    mcpServerName,
    pollIntervalMs: 5,
    async launchNative({ projectId, nativeProjectId, runId, title, prompt, signal }) {
      launches += 1;
      assert.equal(prepared, true);
      assert.equal(projectId, job.projectId);
      assert.equal(nativeProjectId, job.nativeProjectId);
      assert.equal(runId, job.runId);
      assert.equal(title, job.taskTitle);
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted, false);
      assert.match(prompt, /test-run/);
      assert.ok(prompt.includes(`仅使用名为 ${mcpServerName} 的 MCP 工具。`));
      assert.ok(!prompt.includes('名为 our-future-hub 的 MCP 工具。'));
      assert.ok(!prompt.includes(TOKEN));
      await assert.rejects(stat(promptPath), { code: 'ENOENT' });
      const { mcpServers } = JSON.parse(await readFile(configPath, 'utf8'));
      assert.deepEqual(Object.keys(mcpServers), [mcpServerName]);
      grantPath = mcpServers[mcpServerName].args[1];
      assert.equal(JSON.parse(await readFile(grantPath, 'utf8')).token, TOKEN);
      return { state: 'started', externalRunId: 'fixture-conversation', nativeProjectLinked: true };
    },
  });
  const result = await runner.run(job, {
    onStarted({ launchMode }) {
      assert.equal(launchMode, 'native_app_sidecar');
      prepared = true;
    },
    hasAcceptedReceipt(runId) {
      assert.equal(launches, 1);
      assert.equal(runId, job.runId);
      receiptChecks += 1;
      return receiptChecks === 2;
    },
  });
  assert.deepEqual(result, {
    state: 'finished',
    provider: 'antigravity-native',
    externalRunId: 'fixture-conversation',
    nativeProjectId: job.nativeProjectId,
    nativeProjectLinked: true,
  });
  assert.equal(launches, 1);
  assert.equal(receiptChecks, 2);
  await assert.rejects(stat(grantPath), { code: 'ENOENT' });
  await assert.rejects(stat(configPath), { code: 'ENOENT' });
});

test('the runner rejects unsafe or unrelated workspace MCP server names before staging files', async t => {
  const { workspaceDir } = await workspace(t);
  for (const mcpServerName of ['other-server', 'our-future-hub-', 'our-future-hub-/other', 'our-future-hub\n',
    'our-future-hub-UPPER', 'our-future-hub-' + 'x'.repeat(64), null]) {
    assert.throws(() => createAntigravityNativeRunner({ workspaceDir, mcpServerName }), /MCP server name/);
  }
  assert.deepEqual(await readdir(workspaceDir), []);
});

test('a scoped native Stop before claim reaches the runner; a simultaneous Hub receipt wins', async t => {
  for (const [terminationReason, expected, accepted] of [
    ['ERROR', 'native_agent_terminated', false],
    ['NO_TOOL_CALL', 'native_turn_ended_without_receipt', false],
    ['ERROR', undefined, true],
  ]) {
    const job = { ...await workspace(t), runId: randomUUID() };
    const externalRunId = randomUUID();
    let checks = 0;
    const runner = createAntigravityNativeRunner({
      workspaceDir: job.workspaceDir, pollIntervalMs: 5, timeoutMs: 3000,
      async launchNative({ prompt, workspaceDir }) {
        const hooks = JSON.parse(await readFile(join(workspaceDir, '.agents', 'hooks.json'), 'utf8'));
        const [{ command }] = hooks['our-future-turn-status'].Stop;
        assert.ok(!command.includes(TOKEN) && !command.includes(prompt));
        const child = spawn(command, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const closed = once(child, 'close');
        const output = [];
        child.stdout.on('data', bytes => output.push(bytes));
        child.stdin.end(JSON.stringify({ hookEventName: 'Stop', fullyIdle: true, terminationReason,
          workspacePaths: [workspaceDir], conversationId: externalRunId, lastUserInput: prompt, error: 'private client detail' }));
        assert.equal((await closed)[0], 0);
        assert.deepEqual(JSON.parse(Buffer.concat(output)), { decision: 'stop' });
        return { state: 'started', nativeProjectLinked: true, externalRunId };
      },
    });
    const result = await runner.run(job, { hasAcceptedReceipt: () => ++checks > 1 && accepted });
    assert.equal(result.state, accepted ? 'finished' : 'interrupted');
    assert.equal(result.reason, expected);
    assert.equal(result.externalRunId, externalRunId);
    assert.deepEqual(await readdir(job.workDir), []);
    assert.deepEqual(await readdir(job.workspaceDir), []);
  }
});

test('existing workspace hooks are preserved and do not prevent the normal Hub receipt', async t => {
  const job = await workspace(t);
  const dir = join(job.workspaceDir, '.agents');
  const file = join(dir, 'hooks.json');
  const existingHooks = JSON.stringify({ custom: { Stop: [] } });
  await mkdir(dir);
  await writeFile(file, existingHooks);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, async launchNative() {
    assert.equal(await readFile(file, 'utf8'), existingHooks);
    return { state: 'started', nativeProjectLinked: true, externalRunId: randomUUID() };
  } });
  assert.equal((await runner.run(job, { hasAcceptedReceipt: () => true })).state, 'finished');
  assert.equal(await readFile(file, 'utf8'), existingHooks);
  assert.deepEqual(await readdir(job.workDir), []);
});

test('a definite sidecar block stops without a manual launch or a receipt check', async t => {
  const job = await workspace(t);
  let launches = 0;
  const runner = createAntigravityNativeRunner({
    workspaceDir: job.workspaceDir,
    launchNative() {
      launches += 1;
      return { state: 'blocked', reason: 'native_sidecar_unavailable' };
    },
  });
  const result = await runner.run(job, { hasAcceptedReceipt: () => assert.fail('Unexpected receipt check') });
  assert.deepEqual(result, { state: 'blocked', reason: 'native_sidecar_unavailable', provider: 'antigravity-native' });
  assert.equal(launches, 1);
  await assert.rejects(stat(join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT)), { code: 'ENOENT' });
  await assert.rejects(stat(join(job.workspaceDir, '.agents')), { code: 'ENOENT' });
});

test('native runner binds a continuation to the verified conversation and the next run credential', async t => {
  const original = await workspace(t);
  const job = { ...original, runId: 'follow-up-run', resumeSessionId: randomUUID() };
  const expected = job.resumeSessionId;
  const grantFile = join(job.workDir, 'current-grant.json');
  const manualRunner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir });
  const noReceiptCheck = () => assert.fail('An unverified conversation must never reach receipt polling');
  assert.equal((await manualRunner.run(job, { hasAcceptedReceipt: noReceiptCheck })).reason, 'native_sidecar_resume_unavailable');
  let linkedSession;
  let reportedId = expected;
  const runner = createAntigravityNativeRunner({
    workspaceDir: job.workspaceDir, grantFile,
    async launchNative({ runId, resumeSessionId, prompt }) {
      assert.equal(resumeSessionId, expected);
      assert.equal(runId, job.runId);
      assert.match(prompt, /follow-up-run/);
      assert.equal(JSON.parse(await readFile(grantFile, 'utf8')).runId, job.runId);
      return { state: 'started', externalRunId: reportedId, nativeProjectLinked: true };
    },
  });
  assert.equal(runner.taskSessionProvider, 'antigravity-native');
  const resumed = await runner.run(job, {
    onSession(metadata) {
      linkedSession = metadata;
    },
    hasAcceptedReceipt(runId) {
      assert.equal(runId, job.runId);
      assert.equal(linkedSession.externalRunId, expected);
      assert.equal(linkedSession.provider, runner.taskSessionProvider);
      return true;
    },
  });
  assert.equal(resumed.externalRunId, expected);
  assert.equal(resumed.state, 'finished');
  await assert.rejects(stat(grantFile), { code: 'ENOENT' });
  reportedId = randomUUID();
  const wrong = await runner.run(job, {
    hasAcceptedReceipt: noReceiptCheck,
    onSession: () => assert.fail('A different conversation must not overwrite the session'),
  });
  assert.deepEqual(wrong, { state: 'interrupted', reason: 'native_sidecar_conversation_mismatch', provider: 'antigravity-native' });
  await assert.rejects(stat(grantFile), { code: 'ENOENT' });
});

test('an uncertain launch can recover its exact receipt and never infers native project membership', async t => {
  const job = await workspace(t);
  const configPath = join(job.workspaceDir, '.agents', 'mcp_config.json');
  let launches = 0;
  let receiptChecks = 0;
  const runner = createAntigravityNativeRunner({
    workspaceDir: job.workspaceDir,
    pollIntervalMs: 5,
    launchNative() {
      launches += 1;
      return { state: 'uncertain', externalRunId: 'unverified-conversation', reason: 'native_sidecar_confirmation_missing' };
    },
  });
  const result = await runner.run(job, {
    async hasAcceptedReceipt(runId) {
      assert.equal(runId, job.runId);
      assert.equal(launches, 1);
      assert.ok((await stat(configPath)).isFile());
      await assert.rejects(stat(join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT)), { code: 'ENOENT' });
      receiptChecks += 1;
      return receiptChecks === 2;
    },
  });
  assert.deepEqual(result, { state: 'finished', provider: 'antigravity-native', externalRunId: 'unverified-conversation' });
  await assert.rejects(stat(configPath), { code: 'ENOENT' });
});

test('an ambiguous launch timeout preserves uncertainty and makes no replacement launch', async t => {
  const job = await workspace(t);
  let launches = 0;
  const runner = createAntigravityNativeRunner({
    workspaceDir: job.workspaceDir,
    timeoutMs: 20,
    pollIntervalMs: 5,
    async launchNative() {
      launches += 1;
      throw new Error('Unconfirmed sidecar response');
    },
  });
  const result = await runner.run(job, { hasAcceptedReceipt: () => false });
  assert.deepEqual(result, { state: 'interrupted', reason: 'provider_native_launch_uncertain', provider: 'antigravity-native' });
  assert.equal(launches, 1);
  await assert.rejects(stat(join(job.workDir, ANTIGRAVITY_NATIVE_PROMPT)), { code: 'ENOENT' });
  await assert.rejects(stat(join(job.workspaceDir, '.agents')), { code: 'ENOENT' });
});

test('one retained App stdio process refreshes the grant across two consecutive native runs', async t => {
  const job = await workspace(t);
  const grantFile = join(job.workDir, 'current-grant.json');
  const configPath = join(job.workspaceDir, '.agents', 'mcp_config.json');
  const second = { ...job, runId: 'retry-run', mcpToken: 'second-ephemeral-grant_456' };
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    calls.push({ request, authorization: req.headers.authorization, sessionId: req.headers['mcp-session-id'] });
    res.setHeader('Content-Type', 'application/json');
    if (request.params?.arguments?.requestId === 'fixture-http-error') {
      res.writeHead(401);
      res.end(JSON.stringify({ secret: privateBodyMarker }));
      return;
    }
    res.setHeader('Mcp-Session-Id', 'fixture-session');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  job.mcpUrl = second.mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, grantFile });
  let child;
  let output;
  let stderr = '';
  let nextId = 0;
  let launchConfig;

  async function rpc(method, params) {
    nextId += 1;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }) + '\n');
    const reply = JSON.parse((await output.next()).value);
    assert.equal(reply.id, nextId);
    return reply;
  }

  function claim(run, requestId = 'fixture-claim') {
    const { projectId, handoffId, runId } = run;
    return rpc('tools/call', { name: 'claim_next', arguments: { projectId, handoffId, runId, requestId } });
  }

  assert.equal((await runner.run(job, {
    hasAcceptedReceipt: () => true,
    async onStarted() {
      launchConfig = JSON.parse(await readFile(configPath, 'utf8')).mcpServers['our-future-hub'];
      assert.equal(launchConfig.args[1].toLowerCase(), grantFile.toLowerCase());
      child = spawn(launchConfig.command, launchConfig.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      t.after(() => child.kill());
      child.stderr.setEncoding('utf8').on('data', bytes => { stderr += bytes; });
      output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
      assert.ok((await rpc('initialize')).result);
      assert.ok((await claim(job)).result);
      assert.equal(calls[1].authorization, `Bearer ${TOKEN}`);
    },
  })).state, 'finished');
  await assert.rejects(stat(grantFile), { code: 'ENOENT' });
  assert.match((await rpc('ping')).error.message, /\(ping, grant\)/);

  assert.equal((await runner.run(second, {
    hasAcceptedReceipt: () => true,
    async onStarted() {
      assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')).mcpServers['our-future-hub'], launchConfig);
      for (const run of [job, { ...second, projectId: 'wrong-project' }, { ...second, handoffId: 'wrong-handoff' }]) {
        assert.match((await claim(run)).error.message, /\(tools\/call, scope\)/);
      }
      assert.equal(calls.length, 2);
      assert.ok((await claim(second)).result);
      assert.equal(calls[2].authorization, `Bearer ${second.mcpToken}`);
      assert.equal(calls[2].sessionId, undefined);
      const error = (await claim(second, 'fixture-http-error')).error;
      assert.match(error.message, /\(tools\/call, HTTP 401\)/);
      assert.ok(![error.message, stderr].some(output =>
        [TOKEN, second.mcpToken, 'retry-run', privateBodyMarker].some(secret => output.includes(secret))));
    },
  })).state, 'finished');

  await assert.rejects(stat(grantFile), { code: 'ENOENT' });
  const exited = once(child, 'close');
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

test('a stable native grant collision preserves its owner and never arms the configured workspace', async t => {
  const job = await workspace(t);
  const grantFile = join(job.workDir, 'current-grant.json');
  await writeFile(grantFile, 'existing grant from another process', { flag: 'wx' });
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, grantFile });
  const result = await runner.run(job, {
    onStarted: () => assert.fail('Unexpected native start'),
    hasAcceptedReceipt: () => assert.fail('Unexpected receipt check'),
  });
  assert.equal(result.reason, 'provider_native_mcp_grant_conflict');
  assert.equal(await readFile(grantFile, 'utf8'), 'existing grant from another process');
  await assert.rejects(stat(join(job.workspaceDir, '.agents')), { code: 'ENOENT' });
});
