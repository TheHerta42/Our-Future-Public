import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { attachCodexThreadToProject, createCodexProjectLink, probeCodexModels } from './codex-project.mjs';
import { createCodexRunner } from './codex-runner.mjs';

const job = {
  projectId: 'test-project', taskId: 'test-task', handoffId: 'test-handoff',
  taskTitle: '原生新事项',
  runId: 'test-run', recipient: 'codex', inputVersion: 'v1', purpose: 'workflow',
  step: 'draft', mcpToken: 'synthetic-test-token-without-authority',
  mcpUrl: 'http://127.0.0.1:4318/mcp', workspaceDir: resolve('draft workspace'),
  workDir: resolve('scratch'),
};

function mockProcess(onInput) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const close = code => {
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code);
  };
  child.kill = () => { queueMicrotask(() => close(null)); };
  let prompt = '';
  child.stdin.setEncoding('utf8').on('data', text => { prompt += text; });
  child.stdin.on('end', () => onInput(prompt, child, close));
  return child;
}

test('Codex draft starts one scoped read-only turn and persists the observed thread metadata', async () => {
  const starts = [];
  const runner = createCodexRunner({
    executable: process.execPath, handoffId: job.handoffId,
    spawnProcess(executable, args, options) {
      assert.equal(executable, process.execPath);
      assert.equal(options.cwd, job.workspaceDir);
      assert.equal(options.env.OUR_FUTURE_RUN_MCP_TOKEN, job.mcpToken);
      assert.ok(!args.some(argument => argument.includes(job.mcpToken)));
      assert.deepEqual(args.slice(0, 6), ['--ask-for-approval', 'never', 'exec', '--json', '--sandbox', 'read-only']);
      assert.ok(args.includes('mcp_servers.our_future.required=true'));
      assert.ok(args.includes('mcp_servers.our_future.bearer_token_env_var="OUR_FUTURE_RUN_MCP_TOKEN"'));
      assert.ok(args.includes('mcp_servers.our_future.default_tools_approval_mode="approve"'));
      assert.ok(args.includes('mcp_servers.our_future.enabled_tools=["claim_next","read_context","read_evidence","submit_evidence","finish","list_reference_files","read_reference_file","read_project_file","apply_project_patch","edit_project_text","run_project_test","run_terminal_command","inspect_browser_page","write_external_file","report_tool_block","gemini_task_submit","gemini_task_status","gemini_task_fetch"]'));
      assert.ok(args.includes('mcp_servers.our_future.tool_timeout_sec=180'));
      assert.ok(!args.includes('--ephemeral'));
      return mockProcess((prompt, child, close) => {
        assert.equal(prompt.split('\n')[0], 'Our Future 事项："原生新事项"');
        assert.match(prompt, /test-handoff/);
        assert.match(prompt, /claim_next[\s\S]+read_context[\s\S]+submit_evidence[\s\S]+finish/);
        assert.match(prompt, /authorizeAutoFinalize=false/);
        assert.ok(!prompt.includes(job.mcpToken));
        child.stdout.write('{"type":"thread.started","thread_id":"fixture-thread"}\n');
        child.stdout.write('{"type":"turn.started"}\n{"type":"turn.started"}\n');
        child.stdout.write('{"type":"turn.completed"}\n');
        close(0);
      });
    },
  });

  assert.deepEqual(runner.members, ['codex']);
  assert.equal(runner.handoffId, job.handoffId);
  assert.equal(runner.usesProjectDirectory, true);
  assert.equal(runner.supports({ purpose: 'workflow', step: 'draft' }), true);
  assert.equal(runner.supports({ purpose: 'workflow', step: 'review' }), false);
  assert.equal(runner.supports({ purpose: 'daily' }), true);
  const result = await runner.run(job, { onStarted: metadata => { starts.push(metadata); } });
  const metadata = { provider: 'codex-cli', externalRunId: 'fixture-thread', cwd: job.workspaceDir };
  assert.deepEqual(starts, [metadata]);
  assert.deepEqual(result, { state: 'finished', ...metadata });
});

test('Codex draft refuses out-of-scope work and does not record a failed launch', async () => {
  let spawnCalls = 0;
  const runner = createCodexRunner({
    executable: process.execPath, handoffId: job.handoffId,
    spawnProcess() {
      spawnCalls++;
      return mockProcess((_, child, close) => {
        child.stderr.write('not logged in; synthetic unreported diagnostic\n');
        close(1);
      });
    },
  });
  assert.equal((await runner.run({ ...job, handoffId: 'other-handoff' })).state, 'blocked');
  assert.equal((await runner.run({ ...job, step: 'finalize' })).state, 'blocked');
  await assert.rejects(runner.run({ ...job, mcpUrl: 'https://example.invalid/mcp' }), /loopback/);
  assert.equal(spawnCalls, 0);
  const result = await runner.run(job, { onStarted: () => assert.fail('No turn started') });
  assert.equal(result.reason, 'provider_authentication_required');
  assert.equal(result.state, 'blocked');
  assert.equal(spawnCalls, 1);
});

test('Codex CLI supplies the pinned model as an exec option', async () => {
  const model = 'fixture-model';
  const runner = createCodexRunner({ executable: process.execPath, spawnProcess(_executable, args) {
    assert.equal(args[args.indexOf('--model') + 1], model);
    return mockProcess((_input, child, close) => {
      child.stdout.write('{"type":"thread.started","thread_id":"fixture"}\n{"type":"turn.started"}\n{"type":"turn.completed"}\n');
      close(0);
    });
  } });
  assert.equal((await runner.run({ ...job, requestedModel: model })).state, 'finished');
});

test('Codex CLI classifies explicit provider errors without treating ordinary assistant text as a limit', async () => {
  for (const [event, reason] of [
    [{ type: 'turn.failed', error: { message: "You've hit your usage limit" } }, 'provider_quota_exhausted'],
    [{ type: 'error', message: 'HTTP 429: Too Many Requests' }, 'provider_rate_limited'],
    [{ type: 'item.completed', item: { text: 'too many requests' } }, 'provider_connection_lost'],
  ]) {
    const runner = createCodexRunner({ executable: process.execPath, spawnProcess: () => mockProcess((_input, child, close) => {
      child.stdout.write(JSON.stringify(event) + '\n');
      close(1);
    }) });
    assert.equal((await runner.run(job)).reason, reason);
  }
});

test('Codex model discovery reads all visible catalog pages in the configured account, without creating a thread', async () => {
  const calls = [];
  const codexHome = resolve('fixture account');
  const probe = (authorized, clientConfig = true, modelProvider) => probeCodexModels({ executable: process.execPath, codexHome, clientConfig,
    spawnProcess(_exe, _args, options) {
      assert.equal(options.env.CODEX_HOME, codexHome);
      assert.equal(options.cwd, job.workspaceDir);
      const child = new EventEmitter();
      for (const stream of ['stdin', 'stdout', 'stderr']) child[stream] = new PassThrough();
      child.kill = () => child.stdin.end();
      const input = createInterface({ input: child.stdin });
      input.on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (!id) return;
        calls.push(method);
        let result;
        switch (method) {
          case 'initialize': result = {}; break;
          case 'account/read': result = { account: authorized ? { type: 'chatgpt' } : null, requiresOpenaiAuth: true }; break;
          case 'model/list':
            result = params.cursor ? { data: [{ model: 'second' }, { model: 'first' }] }
              : { data: [{ model: 'first', isDefault: true }, { model: 'hidden', hidden: true }, { model: 'invalid id' }], nextCursor: 'next' };
            break;
          case 'config/read': result = { config: { model: 'second', model_provider: modelProvider } }; break;
          default: assert.fail(method);
        }
        child.stdout.write(JSON.stringify({ id, result }) + '\n');
      });
      input.on('close', () => child.emit('close', 0));
      return child;
    } }, { workspaceDir: job.workspaceDir });
  assert.deepEqual(await probe(true), { authStatus: 'ready', probed: true, candidates: ['first', 'second'], defaultModel: 'second', switchSupported: true });
  assert.deepEqual(calls.splice(0), ['initialize', 'account/read', 'config/read', 'model/list', 'model/list']);
  assert.equal((await probe(true, false)).defaultModel, 'first');
  calls.length = 0;
  assert.equal((await probe(true, false, 'custom')).switchSupported, false);
  assert.equal(calls.splice(0).includes('model/list'), false);
  assert.equal((await probe(false)).authStatus, 'login_required');
  assert.deepEqual(calls, ['initialize', 'account/read']);
});

test('Codex draft stops the provider process when cancelled', async () => {
  const abort = new AbortController();
  const runner = createCodexRunner({
    executable: process.execPath,
    spawnProcess: () => mockProcess((_, child) => {
      child.stdout.write('{"type":"thread.started","thread_id":"fixture-thread"}\n');
      child.stdout.write('{"type":"turn.started"}\n');
    }),
  });
  const result = await runner.run(job, { signal: abort.signal, onStarted: () => abort.abort() });
  assert.equal(result.state, 'cancelled');
  assert.equal(result.reason, 'provider_cancelled');
  assert.equal(result.externalRunId, 'fixture-thread');
});

test('Codex daily tasks use the associated project directory and ask for a decision if work needs more access', async () => {
  let launches = 0;
  const runner = createCodexRunner({
    executable: process.execPath,
    attachThread: async () => { throw new Error('fixture App Server is unavailable'); },
    spawnProcess(_executable, args, options) {
      launches += 1;
      assert.equal(options.cwd, job.workspaceDir);
      assert.equal(args[args.indexOf('--cd') + 1], job.workspaceDir);
      assert.ok(args.includes('read-only'));
      return mockProcess((prompt, child, close) => {
        assert.match(prompt, /日常交办/);
        assert.match(prompt, /outcome="decision"/);
        assert.doesNotMatch(prompt, /authorizeAutoFinalize/);
        child.stdout.write('{"type":"thread.started","thread_id":"daily-thread"}\n');
        child.stdout.write('{"type":"turn.started"}\n{"type":"turn.completed"}\n');
        close(0);
      });
    },
  });
  const daily = { ...job, purpose: 'daily', step: null };
  assert.equal((await runner.run({ ...daily, workspaceDir: null })).reason, 'provider_workspace_required');
  assert.equal(launches, 0);
  const result = await runner.run({ ...daily, nativeProjectId: 'fixture-project' });
  assert.equal(result.state, 'finished');
  assert.equal(result.externalRunId, 'daily-thread');
  assert.equal(result.nativeProjectLinked, false);
  assert.equal(result.nativeProjectLinkReason, 'native_project_membership_unverified');
});

test('Codex App Server attaches only a thread recorded in the native project directory', async () => {
  const calls = [];
  const options = {
    executable: process.execPath, cwd: job.workspaceDir, threadId: 'daily-thread', projectId: 'fixture-project',
    taskTitle: job.taskTitle,
  };
  let threadDirectory = job.workDir;
  options.spawnProcess = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let threadProject = null;
    const lines = createInterface({ input: child.stdin });
    lines.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (!id) return;
      calls.push(method);
      let result = {};
      if (method === 'project/read') {
        result = { project: { id: options.projectId, roots: [{ path: options.cwd }] } };
      } else if (method === 'thread/read') {
        result = { thread: { id: options.threadId, cwd: threadDirectory, projectId: threadProject } };
      } else if (method === 'thread/metadata/update') {
        assert.deepEqual(params, { threadId: options.threadId, projectId: options.projectId });
        threadProject = params.projectId;
      } else if (method === 'thread/name/set') {
        assert.deepEqual(params, { threadId: options.threadId, name: options.taskTitle });
        child.stdout.write(JSON.stringify({ id, error: { code: -32601 } }) + '\n');
        return;
      }
      child.stdout.write(JSON.stringify({ id, result }) + '\n');
    });
    lines.on('close', () => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', 0);
    });
    return child;
  };
  assert.equal(await attachCodexThreadToProject(options), false);
  assert.deepEqual(calls.splice(0), ['initialize', 'project/read', 'thread/read']);
  threadDirectory = job.workspaceDir;
  assert.equal(await attachCodexThreadToProject(options), true);
  assert.deepEqual(calls, ['initialize', 'project/read', 'thread/read', 'thread/metadata/update', 'thread/read', 'thread/name/set']);
});

test('Codex strict desktop association only reads the granted directory and desktop-owned project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'our-future-codex-desktop-')));
  let db;
  t.after(async () => {
    db?.close();
    await rm(root, { recursive: true, force: true });
  });
  const codexHome = join(root, 'codex-home');
  const workspaceDir = join(root, 'workspace');
  const subdirectory = join(workspaceDir, 'child');
  const sibling = join(root, 'sibling');
  const alias = join(root, 'workspace-alias');
  await mkdir(codexHome);
  await mkdir(subdirectory, { recursive: true });
  await mkdir(sibling);
  await symlink(workspaceDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  db = new DatabaseSync(join(codexHome, '.codex-global-state.sqlite'));
  db.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key))');
  const set = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?, ?)');
  const setProjects = projects => set.run('global', 'local-projects', JSON.stringify(projects));
  const setMappings = mappings => set.run('global', 'app-server-project-id-by-legacy-project-id-by-host', JSON.stringify(mappings));

  const enrollment = { projectId: 'hub-project', workspaceDir };
  const nativeId = 'app-server-project';
  const desktopProject = { id: 'desktop-project', rootPaths: [workspaceDir] };
  const outgoing = [];
  let returnedRoot = workspaceDir;
  let returnedId = nativeId;
  const link = createCodexProjectLink({
    executable: process.execPath, desktop: {
      codexHome,
      isDirectoryAuthorized: async candidate => candidate.projectId === enrollment.projectId && candidate.workspaceDir === workspaceDir,
    },
    spawnProcess(executable, args, options) {
      assert.equal(executable, process.execPath);
      assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
      assert.equal(options.cwd, workspaceDir);
      assert.equal(options.env.CODEX_HOME, codexHome);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.stdin.end();
      const input = createInterface({ input: child.stdin });
      input.on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (!id) return;
        outgoing.push(method);
        let result = {};
        if (method === 'project/read') {
          assert.deepEqual(params, { projectId: nativeId });
          result = { project: { id: returnedId, roots: [{ path: returnedRoot }] } };
        } else {
          assert.equal(method, 'initialize');
        }
        child.stdout.write(JSON.stringify({ id, result }) + '\n');
      });
      input.on('close', () => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', 0);
      });
      return child;
    },
  });

  for (const path of [root, subdirectory, sibling, alias]) {
    assert.equal((await link({ ...enrollment, workspaceDir: path })).state, 'authorization_required');
  }
  assert.equal((await link({ ...enrollment, projectId: 'other-project' })).state, 'authorization_required');
  assert.equal((await link(enrollment)).state, 'manual');
  setProjects({ [desktopProject.id]: desktopProject });
  setMappings({ 'remote:fixture': { [desktopProject.id]: 'remote-native-id' } });
  assert.equal((await link(enrollment)).state, 'manual');
  setMappings({ ['local:' + codexHome]: { [desktopProject.id]: nativeId } });

  const duplicate = { id: 'duplicate', rootPaths: [alias] };
  setProjects({ [desktopProject.id]: desktopProject, [duplicate.id]: duplicate });
  assert.equal((await link(enrollment)).state, 'manual');
  setProjects({ [desktopProject.id]: { ...desktopProject, rootPaths: [workspaceDir, sibling] } });
  assert.equal((await link(enrollment)).state, 'manual');
  assert.deepEqual(outgoing, []);

  setProjects({ [desktopProject.id]: desktopProject });
  assert.equal((await link(enrollment)).nativeProjectId, nativeId);
  assert.equal(link.shouldRefresh({ nativeProjectId: 'orphan-project' }), true);
  returnedRoot = sibling;
  assert.equal((await link(enrollment)).state, 'manual');
  returnedRoot = workspaceDir;
  returnedId = 'orphan-project';
  assert.equal((await link(enrollment)).state, 'manual');
  assert.deepEqual(outgoing, Array.from({ length: 3 }, () => ['initialize', 'project/read']).flat());
});
