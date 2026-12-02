import assert from 'node:assert/strict';
import test from 'node:test';
import { HubExecution } from './execution.mjs';
import { HubStore } from './store.mjs';
import { TaskPermissions } from './task-permissions.mjs';

for (const { reason, message } of [
  { reason: 'native_agent_terminated', message: '报错终止' },
  { reason: 'native_turn_ended_without_receipt', message: '本轮已结束' },
  { reason: 'provider_native_receipt_timeout', message: '等待回执超时' },
]) {
  test(`a native run without a claim publishes ${reason} for its original handoff`, t => {
    const store = new HubStore(':memory:');
    t.after(() => store.close());
    const execution = new HubExecution(store);
    const projectId = 'project';
    const taskId = 'task';
    store.registerProject({ projectId, title: 'Project' });
    store.createTask({ projectId, taskId, title: 'Task' });
    const { handoffId } = store.send(projectId, taskId, 'user', {
      kind: 'assignment', recipient: 'antigravity', requestId: 'send',
      summary: 'Check', body: 'Check the task',
    });
    const { runId } = execution.reserveDispatch({ handoffId });
    execution.markStarted(runId, { provider: 'antigravity-native' });
    const cursor = store.latestTimelineEventId();
    const result = execution.markDispatchEnded(runId, { state: 'interrupted', reason });
    assert.equal(result.state, 'reconciling');
    const { dispatch } = store.getTask(projectId, taskId);
    assert.equal(dispatch.handoffId, handoffId);
    assert.equal(dispatch.runId, runId);
    assert.equal(dispatch.detail, reason);
    assert.equal(dispatch.canRetry, false);
    assert.equal(dispatch.canRecover, true);
    const notices = store.operatorNotices(cursor, 10);
    assert.equal(notices.length, 1);
    assert.ok(notices[0].summary.includes(message));
    assert.equal(notices[0].kind, 'needs_attention');
    assert.equal(execution.reserveDispatch({ handoffId }), null);
    execution.recoverInterrupted();
    assert.deepEqual(store.operatorNotices(cursor, 10), notices);
    execution.control(projectId, taskId, 'user', { action: 'recover', requestId: 'recover', handoffId,
      expectedVersion: store.getTask(projectId, taskId).inputVersion, discardRunningClaim: true });
    assert.equal(store.timeline(projectId, taskId).at(-1).status, 'dispatch_requeued');
    assert.equal(store.operatorNotices(cursor, 10).length, 0);
  });
}

test('one tool notice per handoff attempt preserves distinct reasons and permits a new alert after a retry', t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  const permissions = new TaskPermissions({ store, execution, protectedPaths: [] });
  store.registerProject({ projectId: 'p', title: 'Project' });
  store.createTask({ projectId: 'p', taskId: 't', title: 'Task' });
  const send = requestId => store.send('p', 't', 'user', { requestId, kind: 'assignment',
    recipient: 'deepseek', summary: 'Task', body: 'Check result' }).handoffId;
  const handoffId = send('one');
  const item = execution.getHandoff('p', handoffId);
  const block = (target, reason) => permissions.recordToolBlock(target, 'deepseek', 'run_terminal_command', reason).eventId;
  const cursor = store.latestTimelineEventId();
  const first = block(item, 'Timeout');
  assert.equal(block(item, 'Timeout'), first);
  const second = block(item, 'Missing argument');
  assert.notEqual(second, first);
  assert.deepEqual(store.operatorNotices(cursor, 20).map(n => [n.eventId, n.status]), [[first, 'tool_blocked']]);
  assert.equal(store.operatorNotices(Number(first), 20).length, 0);
  const independent = block(execution.getHandoff('p', send('two')), 'Timeout');
  assert.deepEqual(store.operatorNotices(Number(first), 20).map(n => n.eventId), [independent]);
  const { runId } = execution.reserveDispatch({ handoffId });
  execution.markDispatchFailed(runId, 'test_failure');
  execution.control('p', 't', 'user', { action: 'retry_dispatch', handoffId, requestId: 'retry',
    expectedVersion: store.getTask('p', 't').inputVersion });
  assert.equal(store.timeline('p', 't').at(-1).status, 'dispatch_requeued');
  const third = block(item, 'Timeout');
  assert.notEqual(third, first);
  assert.deepEqual(store.operatorNotices(cursor, 20).map(n => n.eventId), [independent, third]);
  assert.deepEqual(store.timeline('p', 't').filter(e => e.handoffId === handoffId && e.status === 'tool_blocked').map(e => e.eventId),
    [first, second, third]);
  const claim = execution.claimNext('p', 'deepseek', { requestId: 'claim', handoffId });
  execution.finish('p', 'deepseek', { requestId: 'finish', handoffId, claimId: claim.claimId, inputVersion: claim.inputVersion,
    result: { body: 'Done' } });
  assert.deepEqual(store.operatorNotices(cursor, 20).filter(n => n.status === 'tool_blocked').map(n => n.eventId), [independent]);
});
