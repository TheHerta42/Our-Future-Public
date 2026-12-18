import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { startHub } from './server.mjs';

const operatorToken = 'test-batch-two-operator';
const assistantToken = 'test-batch-two-assistant';

test('withdraw from the original quick message revokes just its assignment and signals its runner', async t => {
  const started = Promise.withResolvers();
  const abort = Promise.withResolvers();
  const dir = await mkdtemp(join(tmpdir(), 'of-withdraw-'));
  const hub = await startHub({ filename: ':memory:', port: 0, runRoot: dir, operatorToken, autoDispatch: false,
    runner: { members: ['antigravity'], async run(job, { signal }) {
      const claim = hub.execution.claimNext(job.projectId, job.recipient, {
        runId: job.runId, handoffId: job.handoffId, requestId: 'claim',
      });
      started.resolve(claim);
      signal.addEventListener('abort', () => abort.resolve(), { once: true });
      await abort.promise;
      return { state: 'cancelled' };
    } },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const projectId = 'studio', taskId = 'audit';
  hub.store.registerProject({ projectId, title: '工作室' });
  hub.store.createTask({ projectId, taskId, title: '核对', goal: '核对' });
  const flow = hub.execution.control(projectId, taskId, 'user', { action: 'start_workflow', requestId: 'workflow' });
  const path = '/projects/studio/tasks/audit';
  function quick(recipient) {
    const snap = hub.store.getTask(projectId, taskId);
    return hub.store.send(projectId, taskId, 'user', { kind: 'quick_dispatch', recipient,
      requestId: recipient, text: '@助手 单独核对', expectedVersion: snap.currentVersion, expectedRevision: snap.revision });
  }
  const cat = quick('antigravity');
  const fish = quick('deepseek');
  const control = (handoffId, key) => call(hub, path + '/control', { method: 'POST', body: {
    action: 'withdraw_handoff', handoffId, expectedVersion: 'v1', requestId: key,
  } });
  const rows = () => hub.store.timeline(projectId, taskId);
  assert.deepEqual(rows().filter(row => row.canWithdraw).map(row => row.eventId), [cat.eventId, fish.eventId]);
  assert.equal((await control(flow.handoffId, 'deny-workflow')).status, 409);
  assert.equal((await control(fish.handoffId, 'withdraw-queued')).status, 200);
  assert.equal(hub.execution.claimNext(projectId, 'deepseek', { requestId: 'fish-claim', handoffId: fish.handoffId }), null);
  hub.dispatch();
  const claim = await started.promise;
  assert.equal(claim.handoffId, cat.handoffId);
  assert.equal((await control(cat.handoffId, 'withdraw-cat')).status, 200);
  await abort.promise;
  assert.equal((await (await control(cat.handoffId, 'withdraw-cat')).json()).replayed, true);
  assert.equal(hub.execution.finish(projectId, 'antigravity', { ...claim, requestId: 'late', outcome: 'decision',
    result: { body: 'late' } }).accepted, false);
  assert.equal(rows().find(row => row.eventId === cat.eventId).status, 'cancelled');
  assert.equal(hub.store.operatorNotices(0, 100).length, 0);
  assert.ok(!rows().some(row => row.canWithdraw));
  assert.equal(hub.execution.claimNext(projectId, 'codex', { requestId: 'draft-claim' }).handoffId, flow.handoffId);
  assert.equal(hub.execution.workflow(projectId, taskId).step, 'draft');
});

function call(hub, path, options = {}) {
  const { token = operatorToken, body, ...init } = options;
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(`${hub.origin}/api/v1${path}`, {
    ...init, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('project tags persist through reopen and old database rows start unclassified', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'of-batch2-tags-'));
  const filename = join(dir, 'hub.sqlite');
  let hub;
  t.after(async () => {
    await hub?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const old = new DatabaseSync(filename);
  old.exec(`CREATE TABLE projects (
    project_id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, workspace_label TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  INSERT INTO projects VALUES ('old-project','Old','','','2026-01-01','2026-01-01');`);
  old.close();
  hub = await startHub({ filename, port: 0, operatorToken });
  const readProject = async projectId => (await call(hub, `/projects/${projectId}`)).json();
  assert.deepEqual((await readProject('old-project')).tags, []);

  const created = await call(hub, '/projects', { method: 'POST', body: {
    projectId: 'batch2', title: 'Batch 2', tags: [' 财务核账 ', '日常', '', '财务核账'],
  } });
  assert.equal(created.status, 201);
  assert.deepEqual((await created.json()).tags, ['财务核账', '日常']);
  const tagPath = '/projects/batch2/tags';
  const writeTags = (tags, token) => call(hub, tagPath, { method: 'PATCH', token, body: { tags } });
  assert.equal((await writeTags(['unauthorized'], null)).status, 401);
  for (const tags of [null, [4], ['a'.repeat(81)]]) {
    const response = await writeTags(tags);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'INVALID_TAGS');
  }
  const missing = await call(hub, '/projects/missing/tags', { method: 'PATCH', body: { tags: [] } });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'PROJECT_NOT_FOUND');
  const patched = await writeTags(['重点', ' 日常 ']);
  assert.equal(patched.status, 200);
  assert.deepEqual((await patched.json()).tags, ['重点', '日常']);
  await hub.close();
  hub = await startHub({ filename, port: 0, operatorToken });
  const projects = await (await call(hub, '/projects')).json();
  assert.deepEqual(projects.find(project => project.projectId === 'batch2').tags, ['重点', '日常']);
  assert.deepEqual((await (await writeTags([])).json()).tags, []);
  assert.deepEqual((await readProject('batch2')).tags, []);
});

async function openEvents(hub, path, options = {}) {
  const response = await call(hub, path, { ...options, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  async function nextFrame() {
    while (true) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (frame.startsWith(':')) continue;
        const match = frame.match(/^id: (\d+)\nevent: ([\w-]+)\ndata: (.*)$/);
        assert.ok(match, `unexpected event frame: ${frame}`);
        const [, id, type, data] = match;
        return { id, type, event: JSON.parse(data) };
      }
      const { value, done } = await reader.read();
      assert.equal(done, false, 'stream closed before the next event');
      buffer += decoder.decode(value, { stream: true });
    }
  }
  return {
    close: () => reader.cancel(),
    nextFrame,
    async next() {
      const { id, type, event } = await nextFrame();
      assert.equal(type, 'timeline');
      assert.equal(id, event.eventId);
      return event;
    },
  };
}

test('同浏览器多个工作台同时订阅时保留请求空间，只轮换最早的流，支持按编号续接', async t => {
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken });
  const readers = [];
  t.after(async () => {
    await Promise.allSettled(readers.map(r => r.cancel()));
    await hub.close();
  });
  const path = '/system/notices';
  const open = async ua => {
    const response = await call(hub, path, {headers:{'User-Agent':ua, 'Sec-Fetch-Mode':'cors'}, signal:AbortSignal.timeout(5000)});
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    readers.push(reader);
    const cursor = await reader.read();
    assert.match(new TextDecoder().decode(cursor.value), /event: cursor/);
    return reader;
  };
  const other = await open('separate browser');
  const first = await open('same browser');
  for (let i=0; i<4; i++) await open('same browser');
  assert.equal((await first.read()).done, true);
  assert.equal((await call(hub, '/projects')).status, 200);
  const p='sse', taskId='one';
  hub.store.registerProject({projectId:p,title:'浏览器'});
  hub.store.createTask({projectId:p,taskId,title:'多标签页'});
  const {handoffId} = hub.store.send(p,taskId,'user',{kind:'assignment',requestId:'sse1',recipient:'antigravity',
    visibility:'public',body:'阅读',summary:'阅读'});
  const claim = hub.execution.claimNext(p,'antigravity',{requestId:'sse2',handoffId});
  hub.execution.finish(p,'antigravity',{requestId:'sse3',handoffId,claimId:claim.claimId,inputVersion:claim.inputVersion,
    outcome:'complete',result:{body:'好'}});
  assert.match(new TextDecoder().decode((await other.read()).value), /operator-notice/);
  const resumed = await openEvents(hub, path, {headers:{'User-Agent':'same browser','Last-Event-ID':'0'}});
  assert.equal((await resumed.nextFrame()).event.taskId,taskId);
  await resumed.close();
});

test('operator notices span tasks, skip history on open, and resume only new public notices', async t => {
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken,
    assistantTokens: { antigravity: assistantToken } });
  t.after(() => hub.close());
  const path = '/system/notices';
  const taskId = 'same-task';
  for (const projectId of ['first', 'second']) {
    hub.store.registerProject({ projectId, title: projectId, members: ['antigravity'] });
    hub.store.createTask({ projectId, taskId, title: `Task ${projectId}` });
  }
  const queue = (projectId, requestId, visibility = 'public') => hub.store.send(projectId, taskId, 'user', {
    kind: 'assignment', requestId, recipient: 'antigravity', visibility,
    body: 'directed content', ...(visibility === 'public' && { summary: 'check result' }),
  }).handoffId;
  const finish = (projectId, name, visibility, outcome) => {
    const handoffId = queue(projectId, `${name}-send`, visibility);
    const claim = hub.execution.claimNext(projectId, 'antigravity', { requestId: `${name}-claim`, handoffId });
    hub.execution.finish(projectId, 'antigravity', { requestId: `${name}-finish`, handoffId,
      claimId: claim.claimId, inputVersion: claim.inputVersion, outcome, result: { body: 'private receipt body' } });
  };

  assert.equal((await call(hub, path, { token: null })).status, 401);
  assert.equal((await call(hub, path, { token: assistantToken })).status, 401);
  assert.equal((await call(hub, `${path}?after=invalid`)).status, 400);
  finish('second', 'old');
  const initialCursor = String(hub.store.latestTimelineEventId());
  const stream = await openEvents(hub, path);
  assert.deepEqual(await stream.nextFrame(), { id: initialCursor, type: 'cursor', event: {} });
  finish('second', 'private', 'private');
  finish('first', 'new');
  const { id, type, event } = await stream.nextFrame();
  assert.equal(type, 'operator-notice');
  assert.deepEqual(event, { eventId: id, projectId: 'first', taskId, taskTitle: 'Task first',
    kind: 'done', summary: 'Antigravity工作完毕' });
  await stream.close();

  const handoffId = queue('second', 'waiting');
  const run = hub.execution.reserveDispatch({ handoffId, members: ['antigravity'] });
  hub.execution.markDispatchFailed(run.runId, 'provider_authentication_required');
  const resumed = await openEvents(hub, `${path}?after=0`, { headers: { 'Last-Event-ID': id } });
  const waiting = await resumed.nextFrame();
  assert.equal(waiting.type, 'operator-notice');
  assert.deepEqual(waiting.event, { eventId: waiting.id, projectId: 'second', taskId, taskTitle: 'Task second',
    kind: 'waiting_login', summary: 'Antigravity等待登录授权' });

  finish('first', 'decision', 'public', 'decision');
  const decision = await resumed.nextFrame();
  assert.deepEqual(decision.event, { eventId: decision.id, projectId: 'first', taskId, taskTitle: 'Task first',
    kind: 'needs_attention', summary: 'Antigravity等待裁决' });

  const runtimeHandoff = queue('second', 'uncertain');
  const runtime = hub.execution.reserveDispatch({ handoffId: runtimeHandoff, members: ['antigravity'] });
  hub.execution.markDispatchFailed(runtime.runId, 'connection lost', { uncertain: true });
  const attention = await resumed.nextFrame();
  assert.deepEqual(attention.event, { eventId: attention.id, projectId: 'second', taskId, taskTitle: 'Task second',
    kind: 'needs_attention', summary: 'Antigravity等待核对' });
  await resumed.close();
});

test('quick dispatch stays explicit, replay-safe and scoped, with committed status events and SSE resume', async (t) => {
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken,
    assistantTokens: { antigravity: assistantToken } });
  t.after(() => hub.close());
  for (const projectId of ['batch2', 'other']) {
    hub.store.registerProject({ projectId, title: projectId, members: ['antigravity'] });
    hub.store.createTask({ projectId, taskId: 'audit', title: '审查', goal: '独立核验' });
  }
  const path = '/projects/batch2/tasks/audit';
  const events = `${path}/events`;
  const send = body => call(hub, `${path}/messages`, { method: 'POST', body });
  assert.equal((await call(hub, events, { token: null })).status, 401);
  assert.equal((await call(hub, events, { token: assistantToken })).status, 401);
  assert.equal((await call(hub, `${events}?after=invalid`)).status, 400);
  assert.equal((await call(hub, '/projects/batch2/tasks/missing/events')).status, 404);
  const timeline = await openEvents(hub, events);
  const initial = hub.store.getTask('batch2', 'audit');
  assert.ok(initial.allowedActions.includes('quick_dispatch'));
  const part = { text: '@Antigravity 核验', expectedVersion: initial.currentVersion, expectedRevision: initial.revision };
  const messageResponse = await send({ ...part, kind: 'group', requestId: 'group' });
  const group = await messageResponse.json();
  assert.equal(messageResponse.status, 200);
  assert.equal((await timeline.next()).eventId, group.eventId);
  assert.deepEqual(hub.store.inbox('batch2', 'antigravity'), []);
  assert.equal(hub.execution.metrics('batch2', 'audit').realStarts, 0);
  await timeline.close();

  const stale = { ...part, kind: 'quick_dispatch', requestId: 'quick', recipient: 'antigravity' };
  assert.equal((await send(stale)).status, 409);
  const quick = { ...stale, expectedRevision: initial.revision + 1 };
  assert.equal((await send({ ...quick, expectedRevision: undefined })).status, 428);
  assert.equal((await send({ ...quick, recipient: 'deepseek' })).status, 403);
  assert.equal((await call(hub, `${path}/handoffs`, { method: 'POST', body: quick })).status, 400);
  assert.equal(hub.store.timeline('batch2', 'audit').length, 1, 'failed writes never leak events');
  const sentResponse = await send(quick);
  assert.equal(sentResponse.status, 200);
  const sent = await sentResponse.json();
  const replay = await (await send(quick)).json();
  assert.equal(replay.eventId, sent.eventId);
  assert.equal(replay.handoffId, sent.handoffId);
  assert.equal(replay.replayed, true);
  assert.equal((await send({ ...quick, text: 'changed payload' })).status, 409);
  assert.equal(hub.store.inbox('batch2', 'antigravity').length, 1);

  const claim = hub.execution.claimNext('batch2', 'antigravity', { requestId: 'claim', handoffId: sent.handoffId });
  const resume = await openEvents(hub, `${events}?after=0`, { headers: { 'Last-Event-ID': group.eventId } });
  assert.equal((await resume.next()).eventId, sent.eventId);
  assert.equal((await resume.next()).handoffId, sent.handoffId);
  assert.equal((await resume.next()).summary, '收到');
  const working = await resume.next();
  assert.equal(working.activityPhase, 'working');
  assert.equal(working.summary, 'Antigravity正在工作');

  hub.execution.finish('batch2', 'antigravity', { requestId: 'finish', handoffId: sent.handoffId,
    claimId: claim.claimId, inputVersion: claim.inputVersion, result: { body: '定向回执正文' }, summary: '两项已核验' });
  const done = await resume.next();
  const receipt = await resume.next();
  assert.equal(done.activityPhase, 'done');
  assert.equal(done.summary, 'Antigravity工作完毕');
  assert.equal(receipt.eventType, 'receipt');
  assert.equal(receipt.summary, '两项已核验');
  assert.ok(!JSON.stringify([done, receipt]).includes('定向回执正文'));
  assert.deepEqual(hub.store.timeline('other', 'audit'), []);
  await resume.close();

  const privateSend = hub.store.send('batch2', 'audit', 'user', { kind: 'assignment', requestId: 'private',
    recipient: 'antigravity', body: '私下任务', visibility: 'private' });
  const privateClaim = hub.execution.claimNext('batch2', 'antigravity', { requestId: 'private-claim' });
  hub.execution.finish('batch2', 'antigravity', { requestId: 'private-finish', handoffId: privateSend.handoffId,
    claimId: privateClaim.claimId, inputVersion: privateClaim.inputVersion, result: { body: '私下结果' } });
  const snapshot = await (await call(hub, `${path}/timeline`)).json();
  assert.equal(snapshot.at(-1).eventId, receipt.eventId, 'private assignments never emit public status');
  assert.equal(hub.execution.metrics('batch2', 'audit').realStarts, 0);
});

test('a scoped runner reserves only its selected handoff and receives the registered project directory', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'of-batch2-codex-routing-'));
  const started = Promise.withResolvers();
  const runner = {
    members: ['codex'],
    usesProjectDirectory: true,
    async run(job) {
      started.resolve(job);
      return { state: 'blocked', reason: 'provider_not_configured' };
    },
  };
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken,
    runner, autoDispatch: false, runRoot: join(directory, 'runs') });
  t.after(async () => {
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  });
  hub.store.registerProject({ projectId: 'scoped', title: 'Scoped', workspaceLabel: directory });
  hub.store.createTask({ projectId: 'scoped', taskId: 'draft', title: 'Draft', goal: 'Describe acceptance' });
  const earlier = hub.store.send('scoped', 'draft', 'user', { kind: 'assignment', requestId: 'earlier',
    body: 'An earlier assignment', recipient: 'codex' });
  const selected = hub.store.send('scoped', 'draft', 'user', { kind: 'assignment', requestId: 'selected',
    body: 'Only this assignment', recipient: 'codex' });
  runner.handoffId = selected.handoffId;
  hub.dispatch();
  const job = await started.promise;
  assert.equal(job.handoffId, selected.handoffId);
  assert.equal(job.workspaceDir, directory);
  assert.equal(job.workDir, join(directory, 'runs', job.runId));
  assert.deepEqual(hub.execution.runsFor('scoped', 'draft').map(run => run.handoffId), [selected.handoffId]);
  assert.equal(hub.store.handoff('scoped', 'codex', earlier.handoffId).status, 'queued');
});
