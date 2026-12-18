import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHub } from './server.mjs';
import { createWorkbenchApprovals } from './workbench.mjs';

const operatorToken = 'workbench-test-operator';
const members = ['codex', 'antigravity', 'deepseek'];

test('a task keeps one conversation per assistant across operator messages and never reuses it in a different task',
  { timeout: 10000 }, async t => {
    const folder = await mkdtemp(join(tmpdir(), 'of-task-sessions-'));
    const directory = await realpath(folder);
    const providers = { codex: 'codex-app-server', antigravity: 'antigravity-native', deepseek: 'deepseek-harness-acp' };
    const conversations = new Map();
    const busyProbes = new Map();
    const runners = Object.fromEntries(members.map(member => [member, {
      taskSessionProvider: providers[member],
      async run(job, hooks) {
        const externalRunId = job.resumeSessionId ?? randomUUID();
        if (!job.resumeSessionId) conversations.set(externalRunId, { taskId: job.taskId, member, turns: [] });
        const conversation = conversations.get(externalRunId);
        assert.equal(conversation.taskId, job.taskId);
        assert.equal(conversation.member, member);
        const probes = busyProbes.get(job.handoffId);
        if (probes?.length) {
          assert.equal(job.resumeSessionId, externalRunId);
          return { state: 'blocked', reason: 'provider_session_busy', sessionBusyOrigin: probes.shift() };
        }
        const identity = { provider: providers[member], externalRunId, cwd: job.workspaceDir, nativeProjectId: job.nativeProjectId };
        await hooks.onSession(identity);
        hooks.onStarted(identity);
        async function mcp(method, params) {
          const response = await fetch(job.mcpUrl, {
            method: 'POST', headers: { Authorization: `Bearer ${job.mcpToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: params?.name ?? method, method, params }),
          });
          assert.equal(response.status, 200);
          const { result } = await response.json();
          assert.ok(!result.isError, JSON.stringify(result));
          return result;
        }
        async function tool(name, args) {
          return (await mcp('tools/call', { name, arguments: args })).structuredContent;
        }
        const { projectId, handoffId, runId, inputVersion } = job;
        const { claimId } = await tool('claim_next', { projectId, handoffId, runId, requestId: `${runId}-claim` });
        const context = await tool('read_context', { projectId, handoffId, claimId });
        conversation.turns.push(context.body);
        const startupWithoutGoal = !job.resumeSessionId && context.mode === 'daily' && context.goal === '';
        if (startupWithoutGoal) {
          assert.match(context.body, /outcome\s*=\s*complete/);
          const { tools } = await mcp('tools/list');
          const outcome = tools.find(entry => entry.name === 'finish')?.inputSchema.properties.outcome;
          assert.ok(outcome?.enum?.includes('complete'));
          assert.ok(!outcome.enum.includes('done'));
          assert.ok(!outcome.enum.includes('blocked'));
        }
        await tool('finish', { projectId, handoffId, claimId, inputVersion, requestId: `${runId}-finish`,
          ...(startupWithoutGoal && { outcome: 'complete' }),
          result: { body: startupWithoutGoal ? '已就绪，等待后续要求。' : conversation.turns.join(' / ') } });
        return { state: 'finished', externalRunId };
      },
    }]));
    const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, autoDispatch: false,
      runRoot: join(folder, 'runs'), executionOptions: { maximumAutomaticStarts: 3 },
      integrations: { runners, adapters: Object.fromEntries(members.map(member => [member,
        async () => ({ state: 'linked', nativeProjectId: `${member}-workspace` })])),
        sessionLinks: { deepseek: async ({ sessionId, taskTitle }) => {
          assert.ok(conversations.has(sessionId));
          assert.equal(taskTitle, undefined);
          return { state: 'linked', nativeProjectId: 'deepseek-workspace' };
        } },
      },
    });
    t.after(async () => {
      await hub.close();
      await rm(folder, { recursive: true, force: true });
    });
    const call = async (path, body, expected, authorized = true) => {
      const response = await fetch(`${hub.origin}/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST', headers: {
          ...(authorized && { Authorization: `Bearer ${operatorToken}` }), 'Content-Type': 'application/json',
        }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    const project = '/projects/session-project';
    await call('/projects', { projectId: 'session-project', title: 'Session project', workspaceLabel: directory }, 201);
    const goal = 'Keep the first-round nonce sage-52';
    await call(`${project}/tasks`, { taskId: 'first', title: 'First', goal, launchMembers: members }, 201);
    await call(`${project}/tasks/first/sessions`, undefined, 401, false);
    const waitForEnd = async (taskId, count) => {
      for (let tries = 0; tries < 100; tries++) {
        hub.dispatch();
        const runs = hub.execution.runsFor('session-project', taskId);
        if (runs.length === count && runs.every(run => run.state === 'ended' ||
          (run.state === 'failed' && busyProbes.has(run.handoffId) && run.detail === 'provider_session_busy'))) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('The dispatched runs did not complete');
    };
    await waitForEnd('first', 3);
    const initial = await call(`${project}/tasks/first/sessions`, undefined, 200);
    assert.equal(initial.length, 3);
    assert.equal(new Set(initial.map(entry => entry.sessionId)).size, 3);

    // A pre-upgrade task has receipts and conversation metadata, but no binding row yet.
    hub.store.db.prepare("DELETE FROM execution_task_sessions WHERE member='codex'").run();
    let firstTaskRuns = 3;
    for (const member of members) {
      const task = await call(`${project}/tasks/first`, undefined, 200);
      const followup = { kind: 'quick_dispatch', recipient: member, requestId: `followup-${member}`,
        text: 'Recall the first-round nonce', expectedVersion: task.currentVersion, expectedRevision: task.revision };
      const sent = await call(`${project}/tasks/first/messages`, followup, 200);
      const replay = await call(`${project}/tasks/first/messages`, followup, 200);
      assert.equal(replay.handoffId, sent.handoffId);
      if (member === 'codex' || member === 'deepseek') {
        const attempts = member === 'deepseek' ? [
          ['acp_write_handle', 'acp_write_handle'],
          ['deepseek_desktop_bridge', 'deepseek_desktop_bridge'],
          ['private runner detail', undefined],
        ] : [[undefined, undefined], ['acp_write_handle', undefined]];
        busyProbes.set(sent.handoffId, attempts.map(([origin]) => origin));
        for (const [, expectedOrigin] of attempts) {
          await waitForEnd('first', ++firstTaskRuns);
          const waiting = await call(`${project}/tasks/first`, undefined, 200);
          assert.equal(waiting.dispatch?.state, 'needs_check');
          assert.equal(waiting.dispatch?.detail, 'provider_session_busy');
          assert.equal(waiting.dispatch?.handoffId, sent.handoffId);
          assert.equal(waiting.dispatch?.canRetry, false);
          assert.equal(waiting.dispatch?.canRecover, undefined);
          assert.equal(hub.execution.reserveDispatch({ handoffId: sent.handoffId, members: [member] }), null);
          assert.equal(hub.execution.metrics('session-project', 'first').memberStarts[member], 1);
          const runs = await call(`${project}/tasks/first/runs`, undefined, 200);
          const attempt = runs.at(-1);
          assert.equal(attempt.handoffId, sent.handoffId);
          assert.equal(attempt.startedAt, null);
          assert.equal(attempt.errorCode, 'provider_session_busy');
          assert.equal(attempt.metadata.sessionBusyOrigin, expectedOrigin);
          const stored = hub.store.db.prepare('SELECT metadata FROM execution_runs WHERE run_id=?').get(attempt.runId);
          assert.equal(JSON.parse(stored.metadata).sessionBusyOrigin, expectedOrigin);
          hub.store.db.prepare('UPDATE outbox SET updated_at=? WHERE handoff_id=?')
            .run(new Date(Date.now() - 121_000).toISOString(), sent.handoffId);
        }
      }
      await waitForEnd('first', ++firstTaskRuns);
    }
    const after = await call(`${project}/tasks/first/sessions`, undefined, 200);
    assert.deepEqual(after.map(s => s.sessionId), initial.map(s => s.sessionId));
    for (const conversation of conversations.values()) {
      assert.ok(conversation.turns[0].includes('sage-52'));
      assert.deepEqual(conversation.turns.slice(1), ['Recall the first-round nonce']);
    }

    await call(`${project}/tasks`, { taskId: 'second', title: 'Second', goal: 'Different task', launchMembers: members }, 201);
    await waitForEnd('second', 3);
    const second = await call(`${project}/tasks/second/sessions`, undefined, 200);
    assert.equal(second.length, 3);
    assert.ok(second.every(s => !initial.some(previous => previous.sessionId === s.sessionId)));

    await t.test('a no-goal daily launch confirms readiness and accepts a later dispatch in the same session', async () => {
      const taskId = 'ready-only';
      const taskPath = `${project}/tasks/${taskId}`;
      await call(`${project}/tasks`, { taskId, title: 'Ready only', launchMembers: ['deepseek'] }, 201);
      await waitForEnd(taskId, 1);
      const [startupRun] = hub.execution.runsFor('session-project', taskId);
      const handoffPath = `${project}/inboxes/deepseek/handoffs`;
      const startup = await call(`${handoffPath}/${startupRun.handoffId}`, undefined, 200);
      assert.equal(startup.status, 'completed');
      assert.equal(startup.receipt.body, '已就绪，等待后续要求。');
      const [session] = await call(`${taskPath}/sessions`, undefined, 200);
      assert.ok(session?.sessionId);

      const task = await call(taskPath, undefined, 200);
      assert.equal(task.status, 'completed');
      const sent = await call(`${taskPath}/messages`, { kind: 'quick_dispatch', recipient: 'deepseek',
        requestId: 'ready-only-followup', text: '@DeepSeek 请核对这条消息。',
        expectedVersion: task.currentVersion, expectedRevision: task.revision }, 200);
      await waitForEnd(taskId, 2);
      const reply = await call(`${handoffPath}/${sent.handoffId}`, undefined, 200);
      assert.equal(reply.status, 'completed');
      assert.match(reply.receipt.body, /请核对这条消息/);
      assert.deepEqual(await call(`${taskPath}/sessions`, undefined, 200), [session]);
      assert.deepEqual(conversations.get(session.sessionId).turns.slice(1), ['@DeepSeek 请核对这条消息。']);
    });
  });

test('association links a project once, only starts newly issued work in that directory, and resolves one-time approvals',
  { timeout: 5000 }, async t => {
    const folder = await mkdtemp(join(tmpdir(), 'of-workbench-'));
    const directory = await realpath(folder);
    const openings = [];
    const jobs = [];
    const pending = Promise.withResolvers();
    const complete = Promise.withResolvers();
    const runners = Object.fromEntries(members.map(member => [member, {
      async run(job, hooks) {
        jobs.push(job);
        const scoped = await hooks.requestApproval({ hubTool: 'read_context', verifiedHubTool: 'read_context', signal: hooks.signal });
        assert.equal(scoped, true);
        if (member === 'codex') {
          async function useTool(name, args) {
            const response = await fetch(job.mcpUrl, {
              method: 'POST', headers: { Authorization: `Bearer ${job.mcpToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }),
            });
            assert.equal(response.status, 200);
            const { result } = await response.json();
            assert.ok(!result.isError, JSON.stringify(result));
            return result.structuredContent;
          }
          const assignment = await useTool('claim_next', { projectId: job.projectId, requestId: 'test-claim' });
          const context = await useTool('read_context', {
            projectId: job.projectId, handoffId: job.handoffId, claimId: assignment.claimId,
          });
          assert.deepEqual(context.workspace, { registeredDirectory: directory, launchDirectory: directory });
          const approved = await hooks.requestApproval({ name: 'inspect', title: '读取目录摘要', option: '本次允许', hubTool: 'read_context',
            signal: hooks.signal, onPromptShown: pending.resolve });
          complete.resolve(approved);
        }
        return { state: 'blocked', reason: 'provider_not_configured' };
      },
    }]));
    const adapters = Object.fromEntries(members.map(member => [member, async ({ projectId, workspaceDir }) => {
      openings.push({ member, projectId, workspaceDir });
      return member === 'deepseek' ? { state: 'manual' } : { state: 'linked', nativeProjectId: `${member}-${projectId}` };
    }]));
    const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, autoDispatch: false,
      runRoot: join(folder, 'runs'), integrations: { runners, adapters } });
    t.after(async () => {
      await hub.close();
      await rm(folder, { recursive: true, force: true });
    });
    const request = (route, body, authorized = true) => fetch(`${hub.origin}/api/v1${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: {
        ...(authorized && { Authorization: `Bearer ${operatorToken}` }),
        'Content-Type': 'application/json',
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });

    const projectId = 'bound';
    const root = `/projects/${projectId}`;
    hub.store.registerProject({ projectId, title: 'Bound', workspaceLabel: directory });
    hub.store.createTask({ projectId, taskId: 'old', title: 'Old', goal: 'Keep prior queue' });
    hub.store.send(projectId, 'old', 'user', { kind: 'assignment', recipient: 'codex', requestId: 'old', body: 'Prior task' });
    const linked = await request(`${root}/connections`, {});
    assert.equal(linked.status, 200);
    assert.deepEqual((await linked.json()).apps.map(app => [app.member, app.state, app.runnable]), [
      ['codex', 'linked', true], ['antigravity', 'linked', true], ['deepseek', 'manual', true],
    ]);
    const confirmed = await request(`${root}/connections/deepseek/confirm`, {});
    assert.equal((await confirmed.json()).apps.at(-1).state, 'manual');
    await request(`${root}/connections`, {});
    assert.equal(openings.length, 5);
    assert.ok(openings.every(call => call.workspaceDir === directory));
    const newProject = await request('/projects', { projectId: 'new', title: 'New', workspaceLabel: directory });
    assert.equal(newProject.status, 201);
    assert.equal(openings.filter(call => call.projectId === 'new').length, 3);

    const task = { taskId: 'new-work', title: 'New work', goal: 'Verify the bound workspace', launchMembers: members };
    assert.equal((await request(`${root}/tasks`, task)).status, 201);
    assert.equal((await request(`${root}/tasks`, task)).status, 201);
    assert.equal(hub.store.db.prepare('SELECT count(*) AS total FROM handoffs WHERE project_id=? AND task_id=?')
      .get(projectId, task.taskId).total, 3);
    for (const member of members) hub.dispatch();
    await pending.promise;
    const denied = await request('/system/approvals', undefined, false);
    assert.equal(denied.status, 401);
    const rows = await (await request('/system/approvals')).json();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '读取目录摘要');
    assert.equal(rows[0].taskId, 'new-work');
    assert.equal(rows[0].projectTitle, 'Bound');
    assert.equal(rows[0].taskTitle, 'New work');
    const approvalPath = `/system/approvals/${rows[0].id}`;
    assert.equal((await request(approvalPath, { decision: 'allow_once' }, false)).status, 401);
    const firstDecision = await request(approvalPath, { decision: 'allow_once' });
    assert.equal(firstDecision.status, 200);
    assert.equal(await complete.promise, true);
    const repeatedDecision = await request(approvalPath, { decision: 'allow_once' });
    assert.equal(repeatedDecision.status, 200);
    assert.deepEqual(await repeatedDecision.json(), await firstDecision.json());
    assert.equal((await request(approvalPath, { decision: 'deny' })).status, 409);
    assert.deepEqual(await (await request('/system/approvals')).json(), []);
    assert.equal(hub.execution.runsFor(projectId, 'old').length, 0);
    assert.equal(hub.execution.runsFor(projectId, 'new-work').length, 3);
    assert.ok(jobs.every(job => job.workspaceDir === directory && job.taskId === 'new-work'));
  });

test('approval deadlines and cancellation take effect before a delayed timer can process them', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const approvals = createWorkbenchApprovals({ timeoutMs: 5000 });
  const job = { projectId: 'scoped', taskId: 'work', recipient: 'codex', runId: 'first' };
  const expired = approvals.request(job, { name: 'inspect' });
  const [first] = approvals.list();
  t.mock.timers.setTime(Date.parse(first.expiresAt));
  assert.throws(() => approvals.decide(first.id, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
  assert.equal(await expired, false);

  const controller = new AbortController();
  const cancelled = approvals.request({ ...job, runId: 'second' }, { name: 'inspect', signal: controller.signal });
  const [second] = approvals.list();
  controller.abort();
  assert.throws(() => approvals.decide(second.id, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
  assert.equal(await cancelled, false);

  const resultingPromptError = approvals.request(job, { name: 'inspect', onPromptShown: () => { throw Error('prompt failed'); } });
  await assert.rejects(resultingPromptError, /prompt failed/);
  assert.deepEqual(approvals.list(), []);
});

test('terminal and browser operations require a fresh decision for the displayed operation', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const approvals = createWorkbenchApprovals();
  const job = { projectId: 'scoped', taskId: 'work', member: 'deepseek', runId: 'first' };
  const command = { ...job, action: 'terminal_command', scope: '工作目录 D:/repo\n命令 node --version' };
  const page = { ...job, action: 'browser_page', scope: '工作目录 D:/repo\n地址 http://localhost:4000/\n视口 1200 × 800' };
  const external = { ...job, action: 'external_write', scope: '外部文件 D:/notes/file.txt\n原 SHA256 ' + 'c'.repeat(64) + '\n完整内容\n第一行\n最后一行' };
  const terminal = approvals.requestOperation(command);
  const browser = approvals.requestOperation(page);
  const write = approvals.requestOperation(external);
  const [commandPrompt, pagePrompt, externalPrompt] = approvals.list();
  assert.deepEqual([commandPrompt.scope, pagePrompt.scope, externalPrompt.scope], [command.scope, page.scope, external.scope]);
  assert.equal(commandPrompt.rememberable, false);
  assert.equal(pagePrompt.rememberable, false);
  assert.throws(() => approvals.decide(commandPrompt.id, 'allow_task'), { code: 'INVALID_DECISION' });
  assert.throws(() => approvals.decide(externalPrompt.id, 'allow_task'), { code: 'INVALID_DECISION' });
  approvals.decide(commandPrompt.id, 'allow_once');
  approvals.decide(pagePrompt.id, 'deny');
  approvals.decide(externalPrompt.id, 'allow_once');
  assert.deepEqual(await Promise.all([terminal, browser, write]), [true, false, true]);

  const repeated = approvals.requestOperation(command);
  const [fresh] = approvals.list();
  assert.notEqual(fresh.id, commandPrompt.id);
  assert.equal(Date.parse(fresh.expiresAt) - Date.now(), 90_000);
  t.mock.timers.setTime(Date.parse(fresh.expiresAt));
  assert.throws(() => approvals.decide(fresh.id, 'allow_once'), { code: 'APPROVAL_EXPIRED' });
  assert.equal(await repeated, false);
  const controller = new AbortController();
  const cancelled = approvals.requestOperation({ ...page, signal: controller.signal });
  controller.abort();
  assert.equal(await cancelled, false);
  assert.deepEqual(approvals.list(), []);
});

test('the operator authorizes only the current registered project directory and links its native workspace', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'of-workbench-grant-'));
  const directory = await realpath(folder);
  const approvals = [];
  const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, integrations: {
    runners: {},
    adapters: { deepseek: async ({ workspaceDir }) => approvals.includes(workspaceDir)
      ? { state: 'linked', nativeProjectId: 'native-workspace' }
      : { state: 'authorization_required' } },
    directoryGrants: { deepseek: async ({ workspaceDir }) => {
      approvals.push(workspaceDir);
      return { state: 'granted', directory: workspaceDir };
    } },
  } });
  t.after(async () => {
    await hub.close();
    await rm(folder, { recursive: true, force: true });
  });
  const post = (path, body, authenticated = true) => fetch(`${hub.origin}/api/v1${path}`, {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      ...(authenticated && { Authorization: `Bearer ${operatorToken}` }),
    }, body: JSON.stringify(body),
  });
  assert.equal((await post('/projects', { projectId: 'grant-check', title: 'Grant check', workspaceLabel: directory })).status, 201);
  const root = '/projects/grant-check/connections';
  const refresh = await post(root, {});
  assert.equal((await refresh.json()).apps.find(app => app.member === 'deepseek').state, 'authorization_required');
  const grantPath = `${root}/deepseek/authorize-directory`;
  assert.equal((await post(grantPath, { expectedDirectory: directory }, false)).status, 401);
  assert.equal((await post(grantPath, { expectedDirectory: join(directory, 'forged') })).status, 409);
  assert.deepEqual(approvals, []);
  const approved = await post(grantPath, { expectedDirectory: directory });
  assert.equal(approved.status, 200);
  const deepseek = (await approved.json()).apps.find(app => app.member === 'deepseek');
  assert.equal(deepseek.state, 'linked');
  assert.equal(deepseek.nativeProjectId, 'native-workspace');
  assert.deepEqual(approvals, [directory]);
});

test('native workflows wait for an already-bound directory grant without waking older handoffs', { timeout: 5000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'of-workbench-authorization-queue-'));
  const directory = await realpath(folder);
  const dispatched = Promise.withResolvers();
  let authorized = false;
  const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, autoDispatch: false,
    runRoot: join(folder, 'runs'), integrations: {
      runners: { antigravity: { async run(job) {
        dispatched.resolve(job);
        return { state: 'blocked', reason: 'test_completed' };
      } } },
      adapters: { antigravity: async () => authorized
        ? { state: 'linked', nativeProjectId: 'verified-native-project' } : { state: 'authorization_required' } },
      directoryGrants: { antigravity: async ({ workspaceDir }) => {
        assert.equal(workspaceDir, directory);
        authorized = true;
        return { state: 'granted', directory };
      } },
      nativeRequiredMembers: ['antigravity'],
    } });
  t.after(async () => {
    await hub.close();
    await rm(folder, { recursive: true, force: true });
  });
  async function post(route, body, status = 200) {
    const response = await fetch(`${hub.origin}/api/v1${route}`, { method: 'POST', headers: {
      Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const projectId = 'waiting-for-authorization';
  const project = `/projects/${projectId}`;
  const workflow = { roles: { draft: 'antigravity' } };
  await post('/projects', { projectId, title: 'Await directory authorization' }, 201);
  await post(`${project}/tasks`, { taskId: 'before-directory', title: 'Older unbound workflow', workflow }, 201);
  const unconfirmed = await post(`${project}/connections`, { directory });
  assert.deepEqual(unconfirmed.apps.find(app => app.member === 'antigravity').state, 'authorization_required');
  await post(`${project}/tasks`, { taskId: 'after-directory', title: 'Use the assigned directory when authorized', workflow }, 201);
  hub.dispatch();
  assert.equal(hub.execution.runsFor(projectId, 'before-directory').length, 0);
  assert.equal(hub.execution.runsFor(projectId, 'after-directory').length, 0);
  const confirmed = await post(`${project}/connections/antigravity/authorize-directory`, { expectedDirectory: directory });
  assert.equal(confirmed.apps.find(app => app.member === 'antigravity').runnable, true);
  hub.dispatch();
  const job = await dispatched.promise;
  assert.deepEqual([job.taskId, job.step, job.workspaceDir, job.nativeProjectId],
    ['after-directory', 'draft', directory, 'verified-native-project']);
  assert.equal(hub.execution.runsFor(projectId, 'before-directory').length, 0);
});

test('rechecking requires a native identifier and corrects an obsolete association', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'of-workbench-native-'));
  let nativeProjectId;
  const codex = Object.assign(async () => ({ state: 'linked', nativeProjectId }), { shouldRefresh: () => true });
  const hub = await startHub({ filename: ':memory:', operatorToken, port: 0, integrations: {
    runners: { codex: {} }, adapters: { codex }, nativeRequiredMembers: ['codex'],
  } });
  t.after(async () => {
    await hub.close();
    await rm(folder, { recursive: true, force: true });
  });
  const post = async (path, body = {}) => {
    const response = await fetch(`${hub.origin}/api/v1${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, `unexpected HTTP ${response.status}`);
    return response.json();
  };
  await post('/projects', { projectId: 'native-check', title: 'Native', workspaceLabel: folder });
  const root = '/projects/native-check/connections';
  const check = async (path, state, id, runnable) => {
    const { apps } = await post(path);
    assert.deepEqual(apps.map(app => [app.member, app.state, app.nativeProjectId, app.runnable])[0], ['codex', state, id, runnable]);
  };
  await check(`${root}/codex/confirm`, 'manual', null, false);
  nativeProjectId = 'desktop-project';
  await check(`${root}/codex/confirm`, 'linked', nativeProjectId, true);
  nativeProjectId = 'corrected-project';
  await check(root, 'linked', nativeProjectId, true);
  await check(root, 'linked', nativeProjectId, true);
  assert.equal(hub.store.db.prepare('SELECT count(*) AS count FROM project_app_connections WHERE project_id=?').get('native-check').count, 3);
});

test('the workbench exposes recovery for a stopped, unconfirmed attempt without reissuing the handoff', async t => {
  const hub = await startHub({ filename: ':memory:', operatorToken, port: 0 });
  t.after(() => hub.close());
  const projectId = 'recover-check';
  const taskId = 'check';
  hub.store.registerProject({ projectId, title: 'Recovery' });
  hub.store.createTask({ projectId, taskId, title: 'Check', goal: 'Verify recovered dispatch' });
  const issued = hub.store.send(projectId, taskId, 'user', {
    requestId: 'first-handoff', kind: 'assignment', recipient: 'antigravity', body: 'Check', expectedVersion: 'v1',
  });
  const run = hub.execution.reserveDispatch();
  hub.execution.markStarted(run.runId);
  hub.execution.markDispatchEnded(run.runId, { state: 'interrupted', reason: 'provider_timeout' });
  assert.deepEqual(hub.execution.recoverInterrupted(), [{ runId: run.runId, state: 'reconciling' }]);
  const base = `${hub.origin}/api/v1/projects/${projectId}/tasks/${taskId}`;
  const headers = { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' };
  const task = await (await fetch(base, { headers })).json();
  assert.equal(task.dispatch.state, 'needs_check');
  assert.equal(task.dispatch.detail, 'provider_timeout');
  assert.equal(task.dispatch.canRecover, true);
  assert.ok(task.allowedActions.includes('recover'));
  const post = (requestId, discardRunningClaim) => fetch(`${base}/control`, {
    method: 'POST', headers, body: JSON.stringify({ action: 'recover', requestId, discardRunningClaim,
      handoffId: issued.handoffId, expectedVersion: task.currentVersion, expectedRevision: task.revision }),
  });
  assert.equal((await post('confirm-required', false)).status, 409);
  const recovered = await post('confirm-and-requeue', true);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).handoffId, issued.handoffId);
  assert.equal(hub.execution.reserveDispatch()?.handoffId, issued.handoffId);
});
