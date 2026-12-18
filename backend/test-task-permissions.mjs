import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';
import { TaskPermissions } from './task-permissions.mjs';
import { ProjectOperations } from './project-operations.mjs';
import { HubError } from './store.mjs';

const operatorToken = 'test-exec-permission-operator';
const assistantTokens = { codex: 'test-exec-permission-codex', deepseek: 'test-exec-permission-deepseek' };
const projectId = 'permissions';

async function fixture(t, testLauncher, runner, integrationPaths) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'of-permission-workspace-')));
  const references = await realpath(await mkdtemp(join(tmpdir(), 'of-permission-reference-')));
  const storage = await realpath(await mkdtemp(join(tmpdir(), 'of-permission-db-')));
  const start = () => startHub({ filename: join(storage, 'hub.sqlite'), port: 0, operatorToken, assistantTokens,
    ...(integrationPaths && { integrations: { protectedPaths: integrationPaths(workspace, references) } }),
    localRuntime: { sandboxExecutable: process.env.OUR_FUTURE_TEST_SANDBOX_EXE, sandboxHome: process.env.OUR_FUTURE_TEST_SANDBOX_HOME },
    testLauncher, runner, autoDispatch: false, runRoot: join(storage, 'runs') });
  let hub = await start();
  t.after(async () => {
    await hub.close();
    await Promise.all([workspace, references, storage].map(path => rm(path, { recursive: true, force: true })));
  });
  function request(path, body, { method = body === undefined ? 'GET' : 'POST', token = operatorToken } = {}) {
    return fetch(`${hub.origin}${path}`, { method, headers: { Authorization: `Bearer ${token}`,
      ...(body !== undefined && { 'Content-Type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  }
  function api(path, body, options) { return request(`/api/v1${path}`, body, options); }
  function project(path, body, options) { return api(`/projects/${projectId}${path}`, body, options); }
  async function call(member, name, body) {
    const response = await request('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { projectId, ...body } } }, { token: assistantTokens[member] });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    return result.isError ? { error: JSON.parse(result.content[0].text).code } : result.structuredContent;
  }
  async function approvals() { return (await api('/system/approvals')).json(); }
  async function decide(action, scope, decision) {
    for (let attempt = 0; attempt < 150; attempt++) {
      const [row] = await approvals();
      if (row) {
        assert.equal(row.action, action);
        assert.equal(row.scope, scope);
        const response = await api(`/system/approvals/${row.id}`, { decision });
        assert.equal(response.status, 200, await response.text());
        return;
      }
      await delay(20);
    }
    assert.fail(`Missing approval for ${action}`);
  }
  const registered = await api('/workspaces', { name: 'Fixture workspace', directory: workspace });
  assert.equal(registered.status, 201, await registered.clone().text());
  const { workspaceId } = await registered.json();
  assert.equal((await api('/projects', { projectId, title: 'Permissions', workspaceId })).status, 201);
  return { workspace, references, project, call, approvals, decide, api, notices: () => hub.store.operatorNotices(0, 100), dispatch: () => hub.dispatch(),
    async restart() { await hub.close(); hub = await start(); } };
}

async function daily(project, call, taskId, member, executionPermissions) {
  const created = await project('/tasks', { taskId, title: taskId, executionPermissions });
  assert.equal(created.status, 201, await created.text());
  return assignment(project, call, taskId, member, `${taskId}-assignment`);
}

async function assignment(project, call, taskId, member, requestId) {
  const sent = await project(`/tasks/${taskId}/messages`, { requestId, kind: 'assignment', recipient: member,
    body: 'Apply scoped execution permissions', summary: 'Scoped assignment', visibility: 'public', expectedVersion: 'v1' });
  assert.equal(sent.status, 200, await sent.clone().text());
  const { handoffId } = await sent.json();
  const claimed = await call(member, 'claim_next', { requestId: `${requestId}-claim`, handoffId });
  assert.ok(claimed.claimId, JSON.stringify(claimed));
  const { claimId } = claimed;
  return { handoffId, claimId };
}

test('allow once, remember, scope change, restart, and revoke apply through the HTTP MCP entry point', { timeout: 40_000 }, async t => {
  const { references, project, call, decide, approvals, restart } = await fixture(t);
  const file = join(references, 'notes.txt');
  await writeFile(file, 'reference content');
  const scope = await daily(project, call, 'first', 'codex');
  const list = claim => call('codex', 'list_reference_files', { ...claim, path: references });
  const read = claim => call('codex', 'read_reference_file', { ...claim, path: file });
  let pending = list(scope);
  await decide('list', references, 'allow_once');
  assert.deepEqual((await pending).names, ['notes.txt']);
  pending = list(scope);
  await decide('list', references, 'allow_task');
  assert.deepEqual((await pending).names, ['notes.txt']);
  assert.deepEqual((await list(scope)).names, ['notes.txt']);
  assert.deepEqual(await approvals(), []);
  pending = read(scope);
  await decide('read', file, 'deny');
  assert.deepEqual(await pending, { error: 'EXECUTION_PERMISSION_DENIED' });
  const finish = claim => call('codex', 'finish', { ...claim, requestId: `finish-${claim.handoffId}`, inputVersion: 'v1',
    result: { body: 'Done' }, summary: 'Done' });
  assert.equal((await finish(scope)).accepted, true);
  await restart();
  const permissions = await (await project('/tasks/first/execution-permissions')).json();
  assert.equal(permissions.grants.length, 1);
  assert.equal(permissions.grants[0].access, 'list');
  const second = await daily(project, call, 'second', 'codex');
  pending = list(second);
  await decide('list', references, 'deny');
  assert.deepEqual(await pending, { error: 'EXECUTION_PERMISSION_DENIED' });
  // Finish the second task before claiming a newly queued task handoff.
  assert.equal((await finish(second)).accepted, true);
  const resumed = await assignment(project, call, 'first', 'codex', 'first-restart');
  assert.deepEqual((await list(resumed)).names, ['notes.txt']);
  const revoked = await project(`/tasks/first/execution-permissions/${permissions.grants[0].id}`, undefined, { method: 'DELETE' });
  assert.deepEqual((await revoked.json()).grants, []);
  pending = list(resumed);
  await decide('list', references, 'deny');
  assert.deepEqual(await pending, { error: 'EXECUTION_PERMISSION_DENIED' });
});

test('creation and handoff bind write and test permissions to the explicit executor', { timeout: 30_000 }, async t => {
  let launches = 0;
  const { workspace, references, project, call, approvals } = await fixture(t, async ({ file, authorize }) => {
    authorize();
    launches++;
    assert.equal(file, join(workspace, 'sample.test.mjs'));
    return { passed: true, exitCode: 0, output: 'test fixture passed' };
  });
  await writeFile(join(workspace, 'sample.test.mjs'), 'console.log("test");\n');
  await writeFile(join(workspace, 'code.mjs'), 'export const answer = 1;\n');
  await writeFile(join(references, 'notes.txt'), 'pre-approved');
  const [testCommand] = await (await project('/test-commands')).json();
  assert.equal(testCommand.id, 'sample.test.mjs');
  const draft = await daily(project, call, 'write', 'codex', { executor: 'deepseek', projectWrite: true, testIds: [testCommand.id],
    references: ['codex', 'deepseek'].map(member => ({ member, kind: 'directory', access: 'read', path: references })) });
  const exec = await assignment(project, call, 'write', 'deepseek', 'executor-assignment');
  const read = (member, scope) => call(member, 'read_project_file', { ...scope, path: 'code.mjs' });
  assert.equal((await read('codex', draft)).text, 'export const answer = 1;\n');
  assert.equal((await call('codex', 'read_reference_file', { ...draft, path: join(references, 'notes.txt') })).content, 'pre-approved');
  assert.deepEqual(await call('codex', 'read_project_file', { ...exec, path: 'code.mjs' }), { error: 'wrong_recipient' });
  const { sha256 } = await read('deepseek', exec);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  const changes = [{ path: 'code.mjs', baseSha256: sha256, content: 'export const answer = 42;\n' }];
  assert.deepEqual(await call('codex', 'apply_project_patch', { ...draft, changes, requestId: 'deny-patch' }),
    { error: 'EXECUTOR_REQUIRED' });
  assert.deepEqual(await call('codex', 'edit_project_text', { ...draft, path: 'code.mjs', oldText: '1', newText: '2',
    requestId: 'deny-edit' }), { error: 'EXECUTOR_REQUIRED' });
  assert.deepEqual(await call('codex', 'run_terminal_command', { ...draft, command: 'Get-Location', requestId: 'deny-terminal' }),
    { error: 'EXECUTOR_REQUIRED' });
  assert.deepEqual(await call('codex', 'write_external_file', { ...draft, path: join(references, 'output.txt'),
    content: 'preview', baseSha256: null, requestId: 'deny-outside' }), { error: 'EXECUTOR_REQUIRED' });
  const patch = await call('deepseek', 'apply_project_patch', { ...exec, changes, requestId: 'patch' });
  assert.equal(patch.files[0].path, 'code.mjs');
  assert.equal(await readFile(join(workspace, 'code.mjs'), 'utf8'), changes[0].content);
  for (const requestId of ['test-first', 'test-second', 'test-first']) {
    const result = await call('deepseek', 'run_project_test', { ...exec, testId: testCommand.id, requestId });
    assert.equal(result.passed, true, JSON.stringify(result));
  }
  assert.equal(launches, 2);
  const toolRecords = (await (await project('/tasks/write/timeline')).json()).filter(e => e.status === 'tool_operation');
  assert.equal(toolRecords.filter(e => e.summary.startsWith('应用项目补丁')).length, 1);
  assert.equal(toolRecords.filter(e => e.summary.startsWith('运行测试')).length, 2);
  assert.deepEqual(await approvals(), []);
  const first = await project('/tasks/write/execution-permissions', { executor: 'codex' });
  assert.equal(first.status, 409);
  const { code, current } = await first.json();
  assert.equal(code, 'EXECUTOR_PERMISSION_HANDOFF');
  assert.equal(current.projectWrite, true);
  assert.deepEqual(current.testIds, [testCommand.id]);
  const confirmed = await project('/tasks/write/execution-permissions', { executor: 'codex', executionPermissionHandoff: 'grant',
    executionPermissionConfirmation: current.confirmation });
  assert.equal(confirmed.status, 200, await confirmed.clone().text());
  const transferred = (await confirmed.json()).grants.filter(grant => ['test', 'project_write'].includes(grant.kind));
  assert.equal(transferred.length, 2);
  assert.ok(transferred.every(grant => grant.member === 'codex'));
  assert.deepEqual(await call('deepseek', 'run_project_test', { ...exec, testId: testCommand.id, requestId: 'deny-old-executor' }),
    { error: 'EXECUTOR_REQUIRED' });
  assert.equal((await read('codex', draft)).text, changes[0].content);
  const timeline = await (await project('/tasks/write/timeline')).json();
  assert.ok(timeline.some(event => event.summary.includes('code.mjs')));
  assert.equal(timeline.filter(event => event.summary.includes('sample.test.mjs')).length, 2);
});

test('project text edits match one literal excerpt, stay inside the directory and replay only under a valid claim', async t => {
  const { workspace, references, project, call, restart } = await fixture(t);
  const scope = await daily(project, call, 'excerpt', 'deepseek');
  const path = 'example.txt';
  const invoke = (requestId, fields = {}) => call('deepseek', 'edit_project_text', {
    ...scope, path, oldText: 'number 1', newText: 'number 1 plus $&', requestId, ...fields,
  });
  await writeFile(join(workspace, path), '\ufeffnumber 1\r\nabab\r\n');
  const { sha256 } = await call('deepseek', 'read_project_file', { ...scope, path });
  assert.equal((await invoke('ambiguous', { oldText: 'ab' })).error, 'PROJECT_EDIT_MATCH');
  assert.equal((await invoke('missing', { oldText: 'absent' })).error, 'PROJECT_EDIT_MATCH');
  assert.equal((await invoke('stale', { baseSha256: '0'.repeat(64) })).error, 'PROJECT_FILE_CHANGED');
  await writeFile(join(references, path), 'number 1');
  await symlink(references, join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const [id, outside] of [['relative', '../example.txt'], ['linked', 'alias/example.txt']]) {
    assert.equal((await invoke(id, { path: outside })).error, 'PROJECT_PATH_DENIED');
  }
  const results = await Promise.all([invoke('same', { baseSha256: sha256 }), invoke('same', { baseSha256: sha256 })]);
  assert.ok(results.every(result => result.files[0].path === path));
  assert.equal((await invoke('same', { newText: 'different' })).error, 'REQUEST_CONFLICT');
  assert.equal(await readFile(join(workspace, path), 'utf8'), '\ufeffnumber 1 plus $&\r\nabab\r\n');
  assert.equal((await invoke('same', { baseSha256: sha256 })).replayed, true);
  const applyPatch = ProjectOperations.prototype.applyPatch;
  const interrupted = t.mock.method(ProjectOperations.prototype, 'applyPatch', function (...args) {
    applyPatch.apply(this, args);
    throw new HubError(503, 'SIMULATED_INTERRUPTION', 'Simulated interruption after the filesystem commit');
  });
  const interruptedPayload = { oldText: 'abab', newText: 'abab!' };
  assert.equal((await invoke('interrupted', interruptedPayload)).error, 'SIMULATED_INTERRUPTION');
  interrupted.mock.restore();
  assert.ok((await invoke('interrupted', interruptedPayload)).files);
  assert.equal(await readFile(join(workspace, path), 'utf8'), '\ufeffnumber 1 plus $&\r\nabab!\r\n');
  assert.ok((await invoke('delete', { oldText: ' plus $&', newText: '' })).files);
  assert.equal(await readFile(join(workspace, path), 'utf8'), '\ufeffnumber 1\r\nabab!\r\n');
  assert.equal(await readFile(join(references, path), 'utf8'), 'number 1');
  await restart();
  assert.ok((await invoke('same', { baseSha256: sha256 })).error);
  assert.equal(await readFile(join(workspace, path), 'utf8'), '\ufeffnumber 1\r\nabab!\r\n');
});

test('a reference-only grant keeps normal workspace access; an explicit write grant remains restricted after revocation', async t => {
  const { workspace, references, project, call, decide, approvals, api } = await fixture(t);
  const scope = await daily(project, call, 'reference-only', 'codex', {
    executor: 'deepseek', references: [{ member: 'codex', kind: 'directory', access: 'list', path: references }],
    workspaceToolPolicy: 'ask',
  });
  const changes = [{ path: 'ordinary.txt', baseSha256: null, content: 'normal workspace' }];
  const patch = await call('codex', 'apply_project_patch', { ...scope, changes, requestId: 'normal-workspace' });
  assert.equal(patch.files[0].path, 'ordinary.txt');
  const command = 'Get-Location';
  const run = (member, claim, requestId) => call(member, 'run_terminal_command', { ...claim, command, requestId });
  const ordinary = run('codex', scope, 'ordinary-terminal');
  await decide('terminal_command', '工作目录 ' + workspace + '\n' + command, 'deny');
  assert.equal((await ordinary).error, 'LOCAL_OPERATION_NOT_APPROVED');

  const url = '/tasks/reference-only/execution-permissions';
  const config = await (await project(url, { projectWrite: true })).json();
  const exec = await assignment(project, call, 'reference-only', 'deepseek', 'exec-claim');
  assert.equal((await run('codex', scope, 'other-terminal')).error, 'EXECUTOR_REQUIRED');
  const executorCommand = run('deepseek', exec, 'executor-terminal');
  let prompt;
  for (let i = 0; i < 150 && !prompt; i++) {
    [prompt] = await approvals();
    if (!prompt) await delay(20);
  }
  assert.equal(prompt?.action, 'terminal_command');
  const write = config.grants.find(item => item.kind === 'project_write');
  assert.equal((await project(url + '/' + write.id, undefined, { method: 'DELETE' })).status, 200);
  const decision = await api('/system/approvals/' + prompt.id, { decision: 'allow_once' });
  assert.equal(decision.status, 403);
  assert.equal((await decision.json()).code, 'PROJECT_WRITE_GRANT_REQUIRED');
  assert.equal((await executorCommand).error, 'LOCAL_OPERATION_NOT_APPROVED');
  assert.equal((await run('deepseek', exec, 'revoked-terminal')).error, 'PROJECT_WRITE_GRANT_REQUIRED');
  assert.equal((await run('codex', scope, 'still-restricted')).error, 'EXECUTOR_REQUIRED');
  assert.deepEqual(await approvals(), []);
});

test('an unguarded runner cannot start an opted-in task, even after revocation', { timeout: 10_000 }, async t => {
  let runs = 0;
  const { references, project, dispatch } = await fixture(t, null, { members: ['antigravity'], supportsTaskPermissions: false,
    async run() { runs++; return { state: 'blocked', reason: 'mock_started' }; } });
  const taskId = 'guarded';
  const created = await project('/tasks', { taskId, title: 'Guarded', workflow: { roles: { draft: 'antigravity' } },
    executionPermissions: { references: [{ member: 'antigravity', kind: 'directory', access: 'list', path: references }] } });
  assert.equal(created.status, 201, await created.text());
  const path = `/tasks/${taskId}/execution-permissions`;
  const [{ id }] = (await (await project(path)).json()).grants;
  assert.equal((await project(`${path}/${id}`, undefined, { method: 'DELETE' })).status, 200);
  dispatch();
  for (let attempt = 0; attempt < 100; attempt++) {
    const task = await (await project(`/tasks/${taskId}`)).json();
    if (task.dispatch?.detail === 'provider_task_permissions_unsupported') break;
    assert.ok(attempt < 99, JSON.stringify(task.dispatch));
    await delay(10);
  }
  assert.equal(runs, 0);
});

test('a run can audit a rejected tool before claiming its handoff, without performing that call', { timeout: 15_000 }, async t => {
  const checked = Promise.withResolvers();
  const { project, dispatch, call } = await fixture(t, null, { members: ['deepseek'], async run(job) {
    const invoke = async (name, args) => {
      const response = await fetch(job.mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json',
        Authorization: 'Bearer ' + job.mcpToken }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, arguments: args } }) });
      const { result } = await response.json();
      return result.isError ? JSON.parse(result.content[0].text).code : result.structuredContent;
    };
    try {
      assert.equal(await invoke('unknown_before_claim', { projectId: 'forged', handoffId: 'forged' }), 'TOOL_FORBIDDEN');
      const { projectId, handoffId, runId } = job;
      assert.equal(await invoke('run_terminal_command', { projectId, handoffId, requestId: 'missing', command: 'Get-Location' }), 'INVALID_INPUT');
      const { claimId } = await invoke('claim_next', { projectId, handoffId, runId, requestId: 'claim' });
      assert.ok(claimId);
      assert.equal(await invoke('unknown_after_claim', {}), 'TOOL_FORBIDDEN');
      assert.equal(await invoke('unknown_with_fake_claim', { claimId: 'forged' }), 'TOOL_FORBIDDEN');
      checked.resolve(handoffId);
    } catch (error) { checked.reject(error); }
    return { state: 'blocked', reason: 'fixture_finished' };
  } });
  const saved = await project('/tasks', { taskId: 'audit', title: 'Audit rejection', workflow: { roles: { draft: 'deepseek' } } });
  assert.equal(saved.status, 201, await saved.text());
  dispatch();
  const handoffId = await checked.promise;
  // A normal member credential cannot attribute arbitrary calls to a handoff without a claim.
  assert.deepEqual(await call('deepseek', 'unknown_unbound', { handoffId }), { error: 'TOOL_FORBIDDEN' });
  const timeline = await (await project('/tasks/audit/timeline')).json();
  assert.deepEqual(timeline.filter(entry => entry.status === 'tool_blocked').map(entry => entry.summary.split(' ')[0]).sort(),
    ['run_terminal_command', 'unknown_after_claim', 'unknown_before_claim']);
});

test('a dispatched assistant must read the operator instruction before returning a decision to the inbox', { timeout: 15_000 }, async t => {
  const checked = Promise.withResolvers();
  const { project, dispatch } = await fixture(t, null, { members: ['deepseek'], async run(job) {
    async function invoke(name, extra) {
      const response = await fetch(job.mcpUrl, { method: 'POST', headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + job.mcpToken,
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name, arguments: { projectId, handoffId: job.handoffId, ...extra },
      } }) });
      const { result } = await response.json();
      return result.isError ? JSON.parse(result.content[0].text).code : result.structuredContent;
    }
    try {
      const { claimId } = await invoke('claim_next', { requestId: 'review-claim', runId: job.runId });
      assert.ok(claimId);
      const decision = { claimId, requestId: 'decision', inputVersion: 'v1', outcome: 'decision',
        summary: '确认剩余问题', result: { question: '需要选择新文件吗？' } };
      assert.equal(await invoke('finish', decision), 'READ_CONTEXT_FIRST');
      assert.equal((await invoke('read_context', { claimId })).body, '已选 B，请继续');
      const receipt = await invoke('finish', decision);
      assert.equal(receipt.accepted, true, JSON.stringify(receipt));
      const replay = await invoke('finish', decision);
      assert.equal(replay.receiptId, receipt.receiptId);
      assert.equal(replay.replayed, true);
      checked.resolve();
    } catch (error) { checked.reject(error); }
    return { state: 'finished' };
  } });
  const task = await project('/tasks', { taskId: 'read-before-decision', title: 'Read before asking' });
  assert.equal(task.status, 201);
  const sent = await project('/tasks/read-before-decision/messages', { requestId: 'send', kind: 'assignment',
    recipient: 'deepseek', body: '已选 B，请继续', summary: '继续执行', visibility: 'public', expectedVersion: 'v1' });
  assert.equal(sent.status, 200);
  await dispatch();
  await checked.promise;
});

test('a long terminal command requires a bound run and one approval for its exact workspace command', async t => {
  const checked = Promise.withResolvers();
  const { project, call, dispatch, decide, approvals, workspace, references } = await fixture(t, null, {
    members: ['deepseek'],
    async run(job) {
      async function invoke(name, args) {
        const response = await fetch(job.mcpUrl, { method: 'POST', headers: {
          'Content-Type': 'application/json', Authorization: 'Bearer ' + job.mcpToken,
        }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
        const { result } = await response.json();
        return result.isError ? JSON.parse(result.content[0].text).code : result.structuredContent;
      }
      try {
        const { projectId, handoffId, runId } = job;
        const { claimId } = await invoke('claim_next', { projectId, handoffId, runId, requestId: 'claim-long' });
        const command = 'Get-Location';
        const args = { projectId, handoffId, claimId, command, longRunning: true, requestId: 'long' };
        assert.deepEqual(await call('deepseek', 'run_terminal_command', args), { error: 'RUN_SCOPE' });
        assert.equal(await invoke('run_terminal_command', { ...args, writeDirectory: references }), 'LONG_COMMAND_SCOPE');
        const pending = invoke('run_terminal_command', args);
        const poll = invoke('run_terminal_command', args);
        await decide('terminal_command', '工作目录 ' + workspace + '\n仅此次命令，最长 10 分钟\n' + command, 'deny');
        assert.deepEqual(await Promise.all([pending, poll]), ['LOCAL_OPERATION_NOT_APPROVED', 'LOCAL_OPERATION_NOT_APPROVED']);
        assert.equal(await invoke('run_terminal_command', args), 'LOCAL_OPERATION_NOT_APPROVED');
        assert.deepEqual(await approvals(), []);
        checked.resolve();
      } catch (error) { checked.reject(error); }
      return { state: 'finished' };
    },
  });
  const created = await project('/tasks', { taskId: 'long', title: 'Long command', workflow: { roles: { draft: 'deepseek' } } });
  assert.equal(created.status, 201, await created.text());
  await dispatch();
  await checked.promise;
});

test('the ACL broker failure code survives an MCP response and replay', async t => {
  const { project, call, notices } = await fixture(t);
  const claim = await daily(project, call, 'acl-error', 'deepseek');
  const directory = t.mock.method(TaskPermissions.prototype, 'requireDirectory', async () => {
    throw Object.assign(new Error('Workspace sandbox ACL unavailable'), { code: 'WORKSPACE_SANDBOX_ACL_UNAVAILABLE' });
  });
  const args = { ...claim, requestId: 'acl-test', command: 'Get-Location' };
  const expected = { error: 'WORKSPACE_SANDBOX_ACL_UNAVAILABLE' };
  assert.deepEqual(await call('deepseek', 'run_terminal_command', args), expected);
  directory.mock.restore();
  assert.deepEqual(await call('deepseek', 'run_terminal_command', args), expected);
  assert.ok(notices().some(notice => notice.summary.includes('Workspace sandbox ACL unavailable')));
});

test('workspace operations, external write consent, retries and durable block notices through MCP', { timeout: 60_000 }, async t => {
  const { workspace, references, project, call, api, notices, approvals, restart } = await fixture(t);
  const claim = await daily(project, call, 'workspace-mode', 'deepseek');
  const invoke = (name, args) => call('deepseek', name, { ...claim, ...args });
  const file = 'notes.txt';
  await invoke('apply_project_patch', { requestId: 'inside', changes: [{ path: file, baseSha256: null, content: 'inside' }] });
  assert.equal((await invoke('read_project_file', { path: file })).text, 'inside');
  assert.ok((await invoke('list_reference_files', { path: workspace })).names.includes(file));
  assert.deepEqual(await approvals(), []);
  const path = join(references, 'outside.txt');
  const payload = { requestId: 'first-request', path, content: 'approved line\nsecond line', baseSha256: null };
  async function decision(value, expected) {
    for (let i = 0; i < 350; i++) {
      const [row] = await approvals();
      if (row) {
        assert.equal(row.action, 'external_write');
        assert.ok(row.scope.includes(path) && row.scope.includes(expected));
        assert.equal(row.rememberable, false);
        assert.equal((await api('/system/approvals/' + row.id, { decision: 'allow_task' })).status, 400);
        assert.equal((await api('/system/approvals/' + row.id, { decision: value })).status, 200);
        return;
      }
      await delay(30);
    }
    assert.fail('Expected visible external write approval');
  }
  const denied = invoke('write_external_file', payload);
  await decision('deny', 'approved line');
  assert.deepEqual(await denied, { error: 'LOCAL_OPERATION_NOT_APPROVED' });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.ok(notices().some(x => x.kind === 'needs_attention' && x.summary.includes('write_external_file')));
  const newRequest = { ...payload, requestId: 'second-request' };
  const accepted = invoke('write_external_file', newRequest);
  const retried = invoke('write_external_file', newRequest);
  await decision('allow_once', 'approved line');
  assert.equal((await accepted).path, path);
  assert.ok((await retried).changed);
  assert.equal(await readFile(path, 'utf8'), payload.content);
  assert.ok((await invoke('write_external_file', newRequest)).replayed);
  assert.deepEqual(await approvals(), []);
  const routed = invoke('apply_project_patch', { requestId: 'outside-relative', changes: [
    { path, baseSha256: (await accepted).sha256, content: 'changed after second approval' },
  ] });
  await decision('allow_once', 'changed after second approval');
  assert.ok((await routed).changed);
  assert.equal(await readFile(path, 'utf8'), 'changed after second approval');
  await symlink(references, join(workspace, 'linked-export'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = invoke('apply_project_patch', { requestId: 'linked-write', changes: [{
    path: 'linked-export/outside.txt', baseSha256: (await routed).sha256, content: 'unapproved alias write',
  }] });
  await decision('deny', 'unapproved alias write');
  assert.equal((await linked).error, 'LOCAL_OPERATION_NOT_APPROVED');
  assert.equal(await readFile(path, 'utf8'), 'changed after second approval');
  await invoke('report_tool_block', { tool: 'network_search', reason: '此工作区没有开放公网搜索。', requestId: 'blocked' });
  await restart();
  assert.deepEqual(notices().filter(x => x.status === 'tool_blocked').map(x => x.summary.split(' ')[0]), ['write_external_file']);
  const saved = await project('/tasks/workspace-mode/execution-permissions', { workspaceToolPolicy: 'ask' });
  assert.equal((await saved.json()).workspaceToolPolicy, 'ask');
  const timeline = await (await project('/tasks/workspace-mode/timeline')).json();
  assert.ok(timeline.some(x => x.status === 'tool_blocked' && x.summary.includes('network_search')));
});

test('real sandbox runs an ordinary command and widens writes only for the approved command and directory',
  { timeout: 120_000, skip: process.platform !== 'win32' || !process.env.OUR_FUTURE_TEST_SANDBOX_EXE }, async t => {
    const { workspace, references, project, call, approvals, api } = await fixture(t);
    const claim = await daily(project, call, 'native-terminal', 'deepseek');
    const command = (requestId, command, extra) => call('deepseek', 'run_terminal_command', { ...claim, requestId, command, ...extra });
    const local = await command('local', "Set-Content -LiteralPath example.txt -Value 'project'; Get-Content example.txt");
    assert.equal(local.exitCode, 0, JSON.stringify((await (await project('/tasks/native-terminal/timeline')).json()).map(x => x.summary)) + JSON.stringify(local));
    assert.match(await readFile(join(workspace, 'example.txt'), 'utf8'), /project/);
    assert.equal((await command('ordinary-failure', 'exit 7')).failureCode, 'COMMAND_FAILED');
    const toolLog = await (await project('/tasks/native-terminal/timeline')).json();
    assert.deepEqual(toolLog.filter(e => e.status === 'tool_operation').map(e => e.summary.match(/退出码 (\d+)/)?.[1]), ['0', '7']);
    assert.ok(!toolLog.some(e => e.status === 'tool_blocked'));
    const bash = await command('local-bash', 'printf bash-ok > bash.txt && cat bash.txt', { shell: 'bash' });
    assert.equal(bash.exitCode, 0, JSON.stringify(bash));
    assert.match(bash.stdout, /bash-ok/);
    assert.equal(await readFile(join(workspace, 'bash.txt'), 'utf8'), 'bash-ok');
    const outside = join(references, 'export.txt');
    const exportCommand = "Set-Content -ErrorAction Stop -LiteralPath '" + outside.replaceAll("'", "''") + "' -Value 'exported'";
    const blocked = await command('unapproved', exportCommand);
    assert.equal(blocked.failureCode, 'WORKSPACE_PERMISSION_DENIED', JSON.stringify(blocked));
    await assert.rejects(readFile(outside), { code: 'ENOENT' });
    const pending = command('outside-approved', exportCommand, { writeDirectory: references });
    let row;
    for (let i = 0; i < 200 && !row; i++) { [row] = await approvals(); if (!row) await delay(30); }
    assert.equal(row?.action, 'terminal_command');
    assert.ok(row.scope.includes(references) && row.scope.includes(exportCommand));
    await assert.rejects(readFile(outside), { code: 'ENOENT' });
    assert.equal((await api('/system/approvals/' + row.id, { decision: 'allow_once' })).status, 200);
    assert.equal((await pending).exitCode, 0);
    assert.match(await readFile(outside, 'utf8'), /exported/);
    const destination = outside.replaceAll('\\', '/').replaceAll("'", "'\\''");
    const bashExport = "printf approved-bash > '" + destination + "'";
    const extra = { shell: 'bash', writeDirectory: references };
    const pendingBash = command('outside-approved-bash', bashExport, extra);
    let bashRow;
    for (let i = 0; i < 200 && !bashRow; i++) { [bashRow] = await approvals(); if (!bashRow) await delay(30); }
    assert.ok(bashRow?.scope.includes('Git Bash') && bashRow.scope.includes(bashExport) && bashRow.scope.includes(references));
    assert.match(await readFile(outside, 'utf8'), /exported/);
    assert.equal((await api('/system/approvals/' + bashRow.id, { decision: 'allow_once' })).status, 200);
    assert.equal((await pendingBash).exitCode, 0);
    assert.equal(await readFile(outside, 'utf8'), 'approved-bash');
    assert.deepEqual(await approvals(), []);
  });

test('workspace-relative browser interaction stores an accessible PNG without an approval prompt', { timeout: 60_000 }, async t => {
  const { workspace, project, call, approvals } = await fixture(t);
  const claim = await daily(project, call, 'preview-local', 'codex');
  await writeFile(join(workspace, 'index.html'), '<title>Local preview</title><button onclick="this.textContent=\'clicked\'">before</button>');
  const screenshot = await call('codex', 'inspect_browser_page', { ...claim, requestId: 'capture', path: 'index.html',
    width: 1024, height: 768, steps: [{ action: 'click', selector: 'button' }] });
  assert.ok(screenshot.evidenceId, JSON.stringify((await (await project('/tasks/preview-local/timeline')).json()).map(row => row.summary)));
  assert.match(screenshot.text, /clicked/);
  assert.equal(screenshot.path, 'index.html');
  const image = await call('codex', 'read_evidence', { ...claim, evidenceId: screenshot.evidenceId });
  const png = Buffer.from(image.base64, 'base64');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 768]);
  assert.deepEqual(await approvals(), []);
});

test('workspace PDF previews pin a page, store one PNG and honor workspace policy', { timeout: 45_000 }, async t => {
  const binary = process.env.OUR_FUTURE_PDF_PYTHON ?? process.env.CODEX_PRIMARY_RUNTIME_PYTHON ??
    (process.platform === 'win32' ? 'python.exe' : 'python3');
  const py = ['-I', '-B', '-c'];
  const init = 'try:\n import pymupdf as pdf\nexcept ImportError:\n import fitz as pdf\n';
  try { execFileSync(binary, [...py, init], { windowsHide: true, stdio: 'ignore' }); }
  catch { return t.skip('Local PDF reader not installed'); }
  const data = execFileSync(binary, [...py, init + `
import sys
doc = pdf.open()
for text in ['FIRST', 'SECOND']:
    page = doc.new_page(width=210, height=420)
    page.insert_text((18, 50), text)
sys.stdout.buffer.write(doc.tobytes())`], { windowsHide: true });
  const path = '校样.PDF';
  const { workspace, project, call, approvals, decide } = await fixture(t, undefined, undefined,
    work => [join(work, 'private.pdf')]);
  await writeFile(join(workspace, path), data);
  await writeFile(join(workspace, 'private.pdf'), data);
  const claim = await daily(project, call, 'preview-pdf', 'codex');
  const inspect = (requestId, args = {}) => call('codex', 'inspect_browser_page', {
    ...claim, requestId, path, width: 640, height: 480, ...args,
  });
  const first = await inspect('page-one');
  assert.equal(first.text, 'FIRST', JSON.stringify(first));
  assert.equal(first.pdfPage, 1);
  assert.equal(first.sourceSha256, createHash('sha256').update(data).digest('hex'));
  const second = await inspect('page-two', { pdfPage: 2 });
  assert.deepEqual([second.pdfPage, second.pdfPages, second.text], [2, 2, 'SECOND']);
  assert.equal(second.name, 'PDF-第2页-640x480.png');
  assert.notEqual(first.sha256, second.sha256);
  const evidence = await call('codex', 'read_evidence', { ...claim, evidenceId: second.evidenceId });
  const png = Buffer.from(evidence.base64, 'base64');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [640, 480]);
  assert.equal((await inspect('page-two', { pdfPage: 2 })).evidenceId, second.evidenceId);
  assert.equal((await inspect('page-two', { pdfPage: 1 })).error, 'REQUEST_CONFLICT');
  assert.equal((await inspect('invalid', { pdfPage: 0 })).error, 'INVALID_PDF_PREVIEW');
  assert.equal((await inspect('beyond', { pdfPage: 3 })).error, 'PDF_PAGE_MISSING');
  assert.equal((await inspect('other', { path: 'index.html', pdfPage: 1 })).error, 'INVALID_PDF_PREVIEW');
  assert.equal((await inspect('loopback', { path: undefined, url: 'http://127.0.0.1:9/test.pdf', pdfPage: 1 })).error, 'INVALID_PDF_PREVIEW');
  assert.equal((await inspect('interactive', { steps: [{ action: 'click', selector: 'a' }] })).error, 'INVALID_PDF_PREVIEW');
  assert.equal((await inspect('private', { path: 'private.pdf' })).error, 'REFERENCE_SCOPE_FORBIDDEN');
  assert.equal((await inspect('outside', { path: '../outside.pdf' })).error, 'INVALID_WORKSPACE_PREVIEW');
  assert.deepEqual(await approvals(), []);
  const ask = await daily(project, call, 'ask-pdf', 'deepseek', { workspaceToolPolicy: 'ask' });
  assert.equal((await call('deepseek', 'read_evidence', { ...ask, evidenceId: second.evidenceId })).error, 'FORBIDDEN');
  const pending = call('deepseek', 'inspect_browser_page', { ...ask, requestId: 'ask-page', path, pdfPage: 2 });
  const scope = '工作目录 ' + workspace + '\n' + path + '\nPDF 第 2 页\n1024 × 768';
  await decide('browser_page', scope, 'deny');
  assert.equal((await pending).error, 'LOCAL_OPERATION_NOT_APPROVED');
  const allowed = call('deepseek', 'inspect_browser_page', { ...ask, requestId: 'confirm-page', path, pdfPage: 2 });
  await decide('browser_page', scope, 'allow_once');
  const inspected = await allowed;
  assert.equal(inspected.text, 'SECOND');
  assert.notEqual(inspected.evidenceId, second.evidenceId);
  assert.deepEqual(await approvals(), []);
  assert.deepEqual(await readFile(join(workspace, path)), data);
});

test('configured provider data stays private in project tools, reference reads and external write requests', async t => {
  const filename = 'provider-config.txt';
  const { workspace, references, project, call, approvals } = await fixture(t, undefined, undefined,
    (work, outside) => [join(work, filename), join(outside, filename)]);
  await writeFile(join(workspace, filename), 'mock state');
  const claim = await daily(project, call, 'private-provider-files', 'deepseek');
  const invoke = (name, args) => call('deepseek', name, { ...claim, ...args });
  assert.equal((await invoke('read_project_file', { path: filename })).error, 'PROJECT_PATH_DENIED');
  assert.equal((await invoke('read_reference_file', { path: join(workspace, filename) })).error, 'REFERENCE_SCOPE_FORBIDDEN');
  assert.ok(!(await invoke('list_reference_files', { path: workspace })).names.includes(filename));
  assert.equal((await invoke('apply_project_patch', { requestId: 'protected-patch',
    changes: [{ path: filename, baseSha256: null, content: 'change' }] })).error, 'PROJECT_PATH_DENIED');
  assert.equal((await invoke('write_external_file', { requestId: 'protected-export', path: join(references, filename),
    baseSha256: null, content: 'change' })).error, 'REFERENCE_SCOPE_FORBIDDEN');
  assert.ok((await invoke('run_terminal_command', { requestId: 'protected-dir', command: 'Get-Location', writeDirectory: references })).error);
  assert.deepEqual(await approvals(), []);
  assert.equal(await readFile(join(workspace, filename), 'utf8'), 'mock state');
});
