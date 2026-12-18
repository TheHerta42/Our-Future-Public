import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { HubExecution } from './execution.mjs';
import { HubStore } from './store.mjs';

const projectId = 'scheduling';
const taskId = 'ledger';
const member = 'antigravity';

function fixture(t, options) {
  const directory = mkdtempSync(join(tmpdir(), 'our-future-scheduling-'));
  const filename = join(directory, 'hub.sqlite');
  let store;
  let execution;
  function reopen() {
    store?.close();
    store = new HubStore(filename);
    execution = new HubExecution(store, options);
  }
  reopen();
  t.after(() => {
    store.close();
    for (const file of [filename, `${filename}-wal`, `${filename}-shm`]) rmSync(file, { force: true });
    rmdirSync(directory);
  });
  store.registerProject({ projectId, title: 'Scheduling acceptance' });
  store.createTask({ projectId, taskId, title: 'Verify ledger totals', goal: 'Check the number and total of ledger entries' });

  const seed = {
    reopen,
    filename,
    get store() { return store; },
    get execution() { return execution; },
    queue(name, fields = {}) {
      return store.send(projectId, fields.taskId ?? taskId, 'user', {
        requestId: randomUUID(), sender: 'codex', kind: 'assignment', recipient: member,
        body: name, summary: name, ...fields,
      }).handoffId;
    },
    control(action, fields, targetTask = taskId) {
      return execution.control(projectId, targetTask, 'user', { action, requestId: randomUUID(), ...fields });
    },
    claim(assignee = member, fields = {}) {
      return execution.claimNext(projectId, assignee, { requestId: randomUUID(), ...fields });
    },
    finish(assignment, fields = {}) {
      return execution.finish(projectId, fields.member ?? member, {
        requestId: randomUUID(), result: { total: 30 }, ...assignment, ...fields,
      });
    },
    snapshot(id, bytes, inputVersion = 'v1', targetTask = taskId) {
      return store.publishEvidence({ projectId, taskId: targetTask, inputVersion, id, name: `${id}.json`, bytes, mediaType: 'application/json' });
    },
  };
  return seed;
}

test('unsubmitted Gemini turn can retry alone on its original account, a counted turn still requires reconciliation', t => {
  const hub = fixture(t);
  const {store,execution} = hub;
  store.db.exec("CREATE TABLE gemini_web_tasks(run TEXT,handoff TEXT,peer INTEGER,counted INTEGER,state TEXT)");
  const cloud = hub.queue('cloud',{recipient:'gemini'});
  const silver = hub.queue('silver',{recipient:'codex'});
  store.delegation.activeSlot = ()=>'chrome';
  const one = execution.reserveDispatch({members:['gemini']});
  execution.markStarted(one.runId, {provider:'gemini-hub-session'});
  const claimed = hub.claim('gemini', {runId:one.runId, handoffId:cloud});
  assert.ok(claimed.claimId);
  const peer = execution.reserveDispatch({members:['codex']});
  store.db.prepare("INSERT INTO gemini_web_tasks VALUES(?,?,1,0,'failed')").run(one.runId,cloud);
  assert.equal(execution.markDispatchFailed(one.runId, 'gemini_tasks_load_timeout', {uncertain:true}).state,'failed');
  assert.equal(hub.claim('codex', {runId:peer.runId,handoffId:silver}).handoffId, silver);
  assert.equal(execution.reserveDispatch({members:['gemini']}),null);
  const task = store.getTask(projectId,taskId);
  assert.equal(task.dispatch.notSent,true);
  assert.equal(task.dispatch.canRetry,true);
  store.delegation.activeSlot=()=>'edge';
  hub.control('retry_dispatch',{handoffId:cloud,expectedVersion:task.currentVersion,expectedRevision:task.revision});
  const two = execution.reserveDispatch({members:['gemini']});
  assert.equal(two.cloudSlot,'chrome');
  assert.equal(two.handoffId,cloud);
  assert.ok(hub.claim('gemini',{runId:two.runId,handoffId:cloud}).claimId);
  store.db.prepare("INSERT INTO gemini_web_tasks VALUES(?,?,1,1,'failed')").run(two.runId,cloud);
  execution.markDispatchFailed(two.runId,'possibly delivered',{uncertain:true});
  const last = store.getTask(projectId,taskId);
  assert.equal(last.dispatch.notSent,undefined);
  assert.equal(last.dispatch.canRecover,true);
});

test('旧事项的会话就绪进度按原批次计算，重启后只重试缺少回执的助手', t => {
  const hub = fixture(t);
  const id = 'legacy-launch';
  hub.store.createTask({projectId, taskId: id, title: '旧版会话', currentOwner: 'codex',
    launchMembers: ['codex', 'antigravity', 'deepseek']});
  const silver = hub.execution.reserveDispatch({members: ['codex']});
  hub.execution.markDispatchFailed(silver.runId, 'Runtime ended before confirming a receipt.');
  const read = () => hub.store.getTask(projectId, id);
  assert.deepEqual(read().dispatch.readiness, {received: 0, total: 3});
  for (const peer of ['antigravity', 'deepseek']) {
    const assignment = hub.claim(peer);
    assert.equal(assignment.taskId, id);
    assert.equal(hub.finish(assignment, {member: peer, result: {body: '已就绪'}}).accepted, true);
  }
  hub.reopen();
  const task = read();
  assert.deepEqual(task.dispatch.readiness, {received: 2, total: 3});
  assert.equal(task.dispatch.handoffId, silver.handoffId);
  assert.equal(task.dispatch.canRetry, true);
  hub.control('retry_dispatch', {handoffId: silver.handoffId, expectedVersion: task.currentVersion,
    expectedRevision: task.revision}, id);
  assert.equal(hub.execution.reserveDispatch({members: ['codex']}).handoffId, silver.handoffId);
  assert.equal(hub.execution.reserveDispatch({members: ['antigravity', 'deepseek']}), null);
});

test('daily questions remain independently actionable during workflow review and across restart', t => {
  const hub = fixture(t, { maximumAutomaticStarts: 0 });
  const workflow = hub.control('start_workflow', {});
  const draft = hub.claim('codex', { handoffId: workflow.handoffId });
  const daily = hub.store.send(projectId, taskId, 'user', { kind: 'quick_dispatch', requestId: 'tag-cat',
    expectedVersion: 'v1', expectedRevision: hub.store.getTask(projectId,taskId).revision,
    recipient: member, text: '@Antigravity 补充检查' });
  const second = hub.queue('Another independent daily question', { recipient: 'deepseek' });
  const fish = hub.claim('deepseek', { handoffId: second });
  const stageReceipt = hub.finish(draft, { member: 'codex', outcome: 'decision', result: { body: 'Which plan?' } });
  const cat = hub.claim(member, { handoffId: daily.handoffId });
  assert.equal(cat.handoffId, daily.handoffId);
  const catReceipt = hub.finish(cat, { outcome: 'decision', summary: 'Which source?', result: { body: 'Choose A or B.' } });
  const fishReceipt = hub.finish(fish, { member: 'deepseek', outcome: 'decision', summary: 'Need dates.' });
  hub.reopen();
  const read = () => hub.store.getTask(projectId, taskId);
  assert.deepEqual(read().pendingHandoffDecisions.map(row => row.receiptId), [catReceipt.receiptId, fishReceipt.receiptId]);
  assert.ok(read().allowedActions.includes('resolve_handoff_decision'));
  assert.equal(hub.store.getTask(projectId, taskId, 'antigravity').pendingHandoffDecisions, undefined);
  const request = { expectedVersion: 'v1', receiptId: catReceipt.receiptId, handoffId: daily.handoffId, resolution: 'continue',
    note: 'Use source B.', requestId: 'resolve-cat' };
  assert.throws(() => hub.control('resolve_handoff_decision', { ...request, handoffId: second }), { code: 'handoff_decision_unavailable' });
  assert.throws(() => hub.control('resolve_handoff_decision', { ...request, expectedVersion: 'old' }), { code: 'task_changed' });
  const reply = hub.control('resolve_handoff_decision', request);
  assert.deepEqual(read().pendingHandoffDecisions.map(row => row.receiptId), [fishReceipt.receiptId]);
  assert.equal(hub.control('resolve_handoff_decision', request).nextHandoffId, reply.nextHandoffId);
  assert.throws(() => hub.control('resolve_handoff_decision', { ...request, requestId: randomUUID() }), { code: 'handoff_decision_unavailable' });
  const pendingStage = () => hub.execution.workflowContext(hub.execution.workflow(projectId, taskId), { operator: true });
  assert.equal(pendingStage().waitingReceiptId, stageReceipt.receiptId);
  assert.equal(hub.control('resolve_handoff_decision', { expectedVersion: 'v1', receiptId: fishReceipt.receiptId,
    handoffId: second, resolution: 'close' }).nextHandoffId, null);
  const job = hub.execution.reserveDispatch({ handoffId: reply.nextHandoffId });
  assert.equal(job.recipient, member);
  const continued = hub.claim(member, { handoffId: reply.nextHandoffId, runId: job.runId });
  assert.deepEqual(hub.execution.readContext(projectId, member, continued).decisionReply, {
    receiptId: catReceipt.receiptId, question: { body: 'Choose A or B.' }, note: 'Use source B.',
  });
  assert.equal(pendingStage().waitingReceiptId, stageReceipt.receiptId);
  assert.equal(read().status, 'needs_check');
  assert.deepEqual(read().pendingHandoffDecisions, []);
  assert.equal(read().allowedActions.includes('resolve_handoff_decision'), false);
  const preview = id => JSON.parse(hub.store.db.prepare('SELECT preview FROM handoff_receipts WHERE handoff_id=?').get(id).preview);
  assert.equal(preview(second).decisionResolution, 'close');
  assert.equal(preview(daily.handoffId).decisionResolution, 'continue');
  assert.ok(!JSON.stringify(hub.store.timeline(projectId, taskId, 'user')).includes('Use source B.'));
});

test('legacy open daily decisions recover without freezing other assignments or reopening completed tasks', t => {
  const hub = fixture(t);
  const old = hub.queue('Question waiting on operator');
  const one = hub.finish(hub.claim(), { outcome: 'decision', summary: 'Which report?' });
  assert.equal(hub.store.getTask(projectId,taskId).status, 'needs_check');
  const other = hub.queue('Parallel assignment', { recipient: 'codex' });
  const completedTask = 'already-done';
  hub.store.createTask({ projectId, taskId: completedTask, title: 'Old task' });
  hub.queue('Old decision', { taskId: completedTask, recipient: 'deepseek' });
  hub.finish(hub.claim('deepseek'), { member: 'deepseek', outcome: 'decision' });
  hub.store.db.exec('DROP TABLE handoff_decisions');
  hub.store.db.prepare("UPDATE tasks SET status='completed' WHERE task_id=?").run(completedTask);
  hub.store.db.prepare("UPDATE tasks SET status='needs_review' WHERE task_id=?").run(taskId);
  hub.reopen();
  assert.deepEqual(hub.store.getTask(projectId, completedTask).pendingHandoffDecisions, []);
  assert.deepEqual(hub.store.getTask(projectId, taskId).pendingHandoffDecisions.map(row => row.receiptId), [one.receiptId]);
  assert.equal(hub.claim('codex').handoffId, other);
  assert.equal(hub.control('resolve_handoff_decision', { handoffId: old, receiptId: one.receiptId, expectedVersion: 'v1', resolution: 'close' }).nextHandoffId, null);
  hub.reopen();
  assert.deepEqual(hub.store.getTask(projectId, taskId).pendingHandoffDecisions, []);
});

test('closing a decision holds its dependents without blocking unrelated work', t => {
  const hub = fixture(t);
  const source = hub.queue('Ask accounting');
  const dependent = hub.queue('Publish accepted amount', { recipient: 'codex', dependencies: [source] });
  const independent = hub.queue('Check spelling', { recipient: 'deepseek' });
  const question = hub.finish(hub.claim(), { outcome: 'decision' });
  assert.equal(hub.claim('codex'), null);
  hub.control('resolve_handoff_decision', { handoffId: source, receiptId: question.receiptId, resolution: 'close', expectedVersion: 'v1' });
  assert.equal(hub.execution.getHandoff(projectId, dependent).status, 'waiting_rebind');
  assert.equal(hub.claim('codex'), null);
  assert.equal(hub.claim('deepseek').handoffId, independent);
});

test('new dependencies on a continued decision wait for the actual answer', t => {
  const hub = fixture(t);
  const source = hub.queue('Ask for the number');
  const question = hub.finish(hub.claim(), { outcome: 'decision' });
  const reply = hub.control('resolve_handoff_decision', { handoffId: source, receiptId: question.receiptId,
    resolution: 'continue', expectedVersion: 'v1', note: 'Count all rows.' });
  const dependent = hub.queue('Publish the number', { recipient: 'codex', dependencies: [source] });
  assert.equal(hub.claim('codex'), null);
  const continued = hub.claim();
  assert.equal(continued.handoffId, reply.nextHandoffId);
  hub.finish(continued);
  assert.equal(hub.claim('codex').handoffId, dependent);
});

test('two independent SQLite clients claim one assignment only once', async t => {
  const hub = fixture(t);
  const handoffId = hub.queue('One assignment');
  const workers = Array.from({ length: 2 }, () => new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { randomUUID } = require('node:crypto');
    (async () => {
      const { HubStore } = await import(workerData.storeUrl);
      const { HubExecution } = await import(workerData.executionUrl);
      const store = new HubStore(workerData.filename);
      const execution = new HubExecution(store);
      parentPort.postMessage('ready');
      parentPort.once('message', () => {
        const result = execution.claimNext(workerData.projectId, workerData.member, { requestId: randomUUID() });
        store.close();
        parentPort.postMessage(result);
      });
    })().catch(error => { throw error; });
  `, { eval: true, workerData: {
    storeUrl: new URL('./store.mjs', import.meta.url).href,
    executionUrl: new URL('./execution.mjs', import.meta.url).href,
    filename: hub.filename, projectId, member,
  } }));
  t.after(() => Promise.all(workers.map(worker => worker.terminate())));
  function message(worker) {
    return new Promise((resolve, reject) => {
      const received = data => { worker.off('error', reject); resolve(data); };
      worker.once('error', reject);
      worker.once('message', received);
    });
  }
  await Promise.all(workers.map(message));
  const replies = workers.map(message);
  for (const worker of workers) worker.postMessage('claim');
  const claims = (await Promise.all(replies)).filter(Boolean);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].handoffId, handoffId);
  assert.equal(hub.execution.metrics(projectId, taskId).effectiveClaims, 1);
});

test('waiting for a busy original session survives restart and preserves a single unspent start', t => {
  const hub = fixture(t, { maximumAutomaticStarts: 0 });
  const handoffId = hub.queue('Resume in the original session', { recipient: 'deepseek' });
  assert.equal(hub.execution.reserveDispatch({ handoffId }), null);
  const task = hub.store.getTask(projectId, taskId);
  hub.control('start_once', { handoffId, expectedVersion: task.currentVersion, expectedRevision: task.revision });
  const first = hub.execution.reserveDispatch({ handoffId });
  assert.equal(hub.execution.deferBusySession(first.runId), true);
  assert.equal(hub.execution.deferBusySession(first.runId), false);

  hub.reopen();
  assert.deepEqual(hub.execution.recoverInterrupted(), []);
  assert.equal(hub.execution.reserveDispatch({ handoffId }), null);
  assert.equal(hub.claim('deepseek', { handoffId }), null);
  hub.store.db.prepare('UPDATE outbox SET updated_at=? WHERE handoff_id=?')
    .run(new Date(Date.now() - 121_000).toISOString(), handoffId);
  const resumed = hub.execution.reserveDispatch({ handoffId });
  assert.equal(resumed.handoffId, handoffId);
  assert.equal(hub.execution.reserveDispatch({ handoffId }), null);
  hub.execution.markStarted(resumed.runId);
  assert.equal(hub.execution.deferBusySession(resumed.runId), false);
  assert.equal(hub.execution.runsFor(projectId, taskId).at(-1).metadata.operatorStartOnce, true);
});

test('repeated busy replies stop dispatching and an explicit retry retains the unused one-time start', t => {
  const hub = fixture(t, { maximumAutomaticStarts: 0 });
  const handoffId = hub.queue('Keep my original session', { recipient: 'deepseek' });
  const reserve = () => hub.execution.reserveDispatch({ handoffId });
  assert.equal(reserve(), null);
  const task = hub.store.getTask(projectId, taskId);
  hub.control('start_once', { handoffId, expectedVersion: task.currentVersion, expectedRevision: task.revision });
  for (let i = 0; i < 5; i++) {
    const job = reserve();
    assert.ok(job);
    assert.equal(hub.execution.deferBusySession(job.runId), true);
    hub.store.db.prepare("UPDATE outbox SET updated_at='2000-01-01T00:00:00Z' WHERE handoff_id=?").run(handoffId);
  }
  hub.reopen();
  assert.equal(reserve(), null);
  const held = hub.store.getTask(projectId, taskId);
  assert.equal(held.dispatch.busyAttempts, 5);
  assert.equal(held.dispatch.canRetry, true);
  assert.ok(hub.store.operatorNotices(0, 20).some(e => e.summary.includes('原会话持续占用')));
  hub.control('retry_dispatch', { handoffId, expectedVersion: held.currentVersion, expectedRevision: held.revision });
  const retried = reserve();
  assert.equal(retried.handoffId, handoffId);
  assert.equal(reserve(), null);
  assert.equal(hub.execution.deferBusySession(retried.runId), true);
  assert.equal(hub.store.getTask(projectId, taskId).dispatch.busyAttempts, 1);
});

test('late startup and unconfirmed recovery cannot double-dispatch or charge the same handoff twice', t => {
  const hub = fixture(t, { maximumAutomaticStarts: 1 });
  const handoffId = hub.queue('Deliver once', { recipient: 'deepseek' });
  const reserve = () => hub.execution.reserveDispatch({ handoffId });
  const job = reserve();
  hub.store.db.prepare("UPDATE outbox SET updated_at='2000-01-01T00:00:00Z' WHERE handoff_id=?").run(handoffId);
  const overdue = hub.store.getTask(projectId, taskId).dispatch;
  assert.equal(overdue.detail, 'dispatch_start_unconfirmed');
  assert.equal(overdue.canRetry, false);
  assert.equal(overdue.canRecover, undefined);
  assert.equal(reserve(), null);
  hub.execution.markStarted(job.runId);
  hub.execution.markDispatchFailed(job.runId, 'provider_connection_lost', { uncertain: true });
  const review = hub.store.getTask(projectId, taskId);
  assert.equal(review.dispatch.startConfirmed, true);
  assert.equal(reserve(), null);
  hub.control('recover', { handoffId, discardRunningClaim: true, expectedVersion: review.currentVersion, expectedRevision: review.revision });
  const retried = reserve();
  assert.equal(retried.handoffId, handoffId);
  const runs = hub.execution.runsFor(projectId, taskId);
  assert.ok(runs[0].unconfirmedAt);
  assert.equal(runs[1].queuedAt, runs[0].endedAt);
  assert.equal(reserve(), null);
});

test('urgent work recovers a journaled result after restart, then resumes the earlier checkpoint before its dependent', t => {
  const hub = fixture(t);
  const firstId = hub.queue('First assignment');
  const secondId = hub.queue('Dependent assignment', { dependencies: [firstId] });
  const first = hub.claim();
  assert.equal(first.handoffId, firstId);
  hub.execution.checkpoint(projectId, member, { ...first, requestId: randomUUID(), progress: { count: 2 } });

  const urgentId = hub.queue('Urgent assignment');
  hub.control('prioritize', { handoffId: urgentId, preemptHandoffId: firstId });
  assert.equal(hub.claim(), null);
  const paused = hub.execution.checkpoint(projectId, member, { ...first, requestId: randomUUID(), pauseAck: true, progress: { count: 2 } });
  assert.equal(paused.status, 'paused');
  const urgent = hub.claim();
  assert.equal(urgent.handoffId, urgentId);

  const evidence = hub.snapshot('result-urgent', '{"total":15}');
  hub.execution.checkpoint(projectId, member, { ...urgent, requestId: randomUUID(), completion: {
    result: { total: 15 }, evidenceIds: [evidence.id], evidenceDigests: { [evidence.id]: evidence.sha256 },
  } });
  hub.reopen();
  assert.deepEqual(hub.execution.recoverInterrupted(), [{ runId: urgent.runId, state: 'ended', recovered: true }]);
  assert.deepEqual(hub.execution.recoverInterrupted(), []);
  assert.equal(hub.store.handoff(projectId, member, urgentId).receipt.result.total, 15);

  const resumed = hub.claim();
  assert.equal(resumed.handoffId, firstId);
  assert.notEqual(resumed.claimId, first.claimId);
  assert.equal(hub.execution.readContext(projectId, member, resumed).checkpoint.progress.count, 2);
  assert.equal(hub.finish(resumed).accepted, true);
  assert.equal(hub.claim().handoffId, secondId);
  assert.equal(hub.execution.metrics(projectId, taskId).acceptedReceipts, 2);
});

test('replacing the input revokes old claims and holds dependents until they are rebound to the new review', t => {
  const hub = fixture(t);
  hub.snapshot('ledger-v1', '{"amounts":[12,18]}');
  hub.snapshot('ledger-v2', '{"amounts":[12,19]}', 'v2');
  const reviewId = hub.queue('Review totals', { evidenceIds: ['ledger-v1'] });
  const dependentId = hub.queue('Confirm review', { recipient: 'codex', dependencies: [reviewId] });
  const oldReview = hub.claim();
  assert.equal(oldReview.handoffId, reviewId);
  const read = hub.store.getTask(projectId, taskId);
  const versionChange = hub.control('replace_version', { expectedVersion: read.currentVersion,
    expectedRevision: read.revision, newVersion: 'v2', evidenceIds: ['ledger-v2'] });
  const replacements = new Map(versionChange.replacements.map(item => [item.previousHandoffId, item.handoffId]));
  assert.equal(hub.claim('codex'), null);
  const requestId = randomUUID();
  assert.equal(hub.finish(oldReview, { requestId }).status, 'historical');
  assert.equal(hub.finish(oldReview, { requestId }).status, 'historical');
  assert.equal(hub.execution.receiptHistory(projectId, reviewId).length, 1);

  const review = hub.claim();
  assert.equal(review.handoffId, replacements.get(reviewId));
  assert.equal(review.inputVersion, 'v2');
  assert.equal(hub.execution.readContext(projectId, member, review).evidence[0].id, 'ledger-v2');
  assert.equal(hub.finish(review, { result: { total: 31 } }).accepted, true);
  assert.equal(hub.claim('codex'), null);
  hub.control('rebind_dependencies', { handoffId: replacements.get(dependentId), dependencies: [review.handoffId] });
  assert.equal(hub.claim('codex').handoffId, replacements.get(dependentId));
  assert.equal(hub.execution.metrics(projectId, taskId).acceptedReceipts, 1);
});

test('restart leaves unverified or damaged snapshots awaiting reconciliation and never restarts them automatically', t => {
  const hub = fixture(t);
  const handoffId = hub.queue('Check an output');
  const reservation = hub.execution.reserveDispatch({ handoffId, members: [member] });
  hub.execution.markStarted(reservation.runId, { provider: 'acceptance-fixture' });
  const claim = hub.claim(member, { handoffId, runId: reservation.runId });
  const evidence = hub.snapshot('result-damaged', '{"total":30}');
  hub.execution.checkpoint(projectId, member, { ...claim, requestId: randomUUID(), completion: {
    result: { total: 30 }, evidenceIds: [evidence.id], evidenceDigests: { [evidence.id]: evidence.sha256 },
  } });
  hub.store.db.prepare('UPDATE evidence SET bytes=? WHERE project_id=? AND evidence_id=?')
    .run(Buffer.from('{"total":31}'), projectId, evidence.id);
  hub.reopen();
  assert.deepEqual(hub.execution.recoverInterrupted(), [{ runId: reservation.runId, state: 'reconciling' }]);
  const review = () => hub.store.db.prepare(`SELECT t.revision,t.updated_at,h.updated_at AS handoff_time,
    o.updated_at AS queue_time FROM tasks t JOIN handoffs h USING(project_id,task_id)
    JOIN outbox o USING(handoff_id) WHERE h.handoff_id=?`).get(handoffId);
  const original = review();
  hub.reopen();
  assert.deepEqual(hub.execution.recoverInterrupted(), [{ runId: reservation.runId, state: 'reconciling' }]);
  assert.deepEqual(review(), original, 'leaving an unresolved record alone must not change its revision or timestamps');
  assert.equal(hub.execution.reserveDispatch({ handoffId, members: [member] }), null);
  assert.equal(hub.store.handoff(projectId, member, handoffId).receipt, undefined);
  assert.equal(hub.execution.metrics(projectId, taskId).acceptedReceipts, 0);
});

test('a confirmed provider cancellation settles a requested pause and revokes that claim', t => {
  const hub = fixture(t);
  const handoffId = hub.queue('Pause this model run');
  const reservation = hub.execution.reserveDispatch({ handoffId, members: [member] });
  hub.execution.markStarted(reservation.runId, { provider: 'acceptance-fixture' });
  const claim = hub.claim(member, { handoffId, runId: reservation.runId });
  hub.execution.checkpoint(projectId, member, { ...claim, requestId: randomUUID(), progress: { count: 2 } });
  assert.equal(hub.control('pause', { handoffId }).status, 'pause_requested');
  assert.deepEqual(hub.execution.markDispatchEnded(reservation.runId, { state: 'cancelled' }), {
    runId: reservation.runId, state: 'paused',
  });
  assert.equal(hub.finish(claim).status, 'historical');
  assert.equal(hub.control('resume', { handoffId }).status, 'queued');
  const next = hub.claim();
  assert.notEqual(next.claimId, claim.claimId);
  assert.deepEqual(hub.execution.readContext(projectId, member, next).checkpoint.progress, { count: 2 });
});

test('an operation request ID cannot replay its result on another task in the same project', t => {
  const hub = fixture(t);
  hub.store.createTask({ projectId, taskId: 'another', title: 'Verify another ledger', goal: 'Check the second ledger' });
  const request = { action: 'start_workflow', requestId: randomUUID() };
  const started = hub.execution.control(projectId, taskId, 'user', request);
  assert.equal(hub.execution.control(projectId, taskId, 'user', request).workflowId, started.workflowId);
  assert.throws(() => hub.execution.control(projectId, 'another', 'user', request), { code: 'REQUEST_CONFLICT' });
  assert.equal(hub.execution.metrics(projectId, 'another').workflowInstances, 0);
});

test('a second return from the same review step pauses before the next assignment', t => {
  const hub = fixture(t);
  hub.control('start_workflow', { autoFinalize: true });
  const draft = hub.claim('codex');
  hub.snapshot('draft-snapshot', '{"check":"total"}');
  hub.finish(draft, { member: 'codex', evidenceIds: ['draft-snapshot'], authorizeAutoFinalize: true });
  const review = hub.claim(member);
  hub.finish(review, { outcome: 'no_objections', draftVersion: 'draft-snapshot' });
  for (const attempt of [1, 2]) {
    const execute = hub.claim('deepseek');
    const artifactVersion = `artifact-attempt-${attempt}`;
    hub.snapshot(artifactVersion, '{}');
    hub.finish(execute, { member: 'deepseek', evidenceIds: [artifactVersion], planVersion: 'draft-snapshot' });
    const supervise = hub.claim(member);
    const returned = hub.finish(supervise, { outcome: 'return', returnTo: 'execute', artifactVersion, planVersion: 'draft-snapshot' });
    if (attempt === 1) assert.ok(returned.nextHandoffId);
    else assert.equal(returned.nextHandoffId, null);
  }
  assert.equal(hub.execution.workflow(projectId, taskId).status, 'needs_review');
  assert.equal(hub.claim('deepseek'), null);
});
