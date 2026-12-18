import assert from 'node:assert/strict';
import test from 'node:test';

import { HubExecution } from './execution.mjs';
import { HubStore } from './store.mjs';

function fixtures(t) {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  for (const projectId of ['project-a', 'project-b']) {
    store.registerProject({ projectId, title: projectId });
    store.createTask({ projectId, taskId: 'review', title: 'Review', goal: 'Check the evidence' });
  }
  return { store, execution };
}

test('completed tasks keep the handling assistant distinct from their initiator and pending operator decisions', (t) => {
  const { store, execution } = fixtures(t);
  function complete(taskId, recipient, outcome) {
    const { handoffId } = store.send('project-a', taskId, 'user', {
      kind: 'assignment', requestId: `send-${taskId}-${recipient}`, recipient, body: 'Review the goal',
    });
    const { claimId, inputVersion } = execution.claimNext('project-a', recipient, {
      requestId: `claim-${taskId}-${recipient}`, handoffId,
    });
    execution.finish('project-a', recipient, {
      requestId: `finish-${taskId}-${recipient}`, handoffId, claimId, inputVersion, outcome, result: 'Reviewed',
    });
  }
  complete('review', 'deepseek', 'complete');
  complete('review', 'codex', 'complete');
  assert.equal(store.requireTask('project-a', 'review', 'user').current_owner, 'codex');

  // Older databases recorded the initiator as owner after the final handoff.
  store.db.prepare("UPDATE tasks SET current_owner='user' WHERE project_id='project-a' AND task_id='review'").run();
  const task = store.getTask('project-a', 'review');
  assert.equal(task.status, 'completed');
  assert.equal(task.currentOwner, 'codex');
  assert.equal(task.initiator, 'user');
  assert.equal(task.resultRecipient, 'user');
  assert.throws(() => store.send('project-a', 'review', 'user', {
    kind: 'quick_dispatch', requestId: 'self-tidy', recipient: 'user', text: '整理',
    expectedVersion: task.currentVersion, expectedRevision: task.revision,
  }), { code: 'INVALID_REQUEST' });

  store.createTask({ projectId: 'project-a', taskId: 'decision', title: 'Needs operator input' });
  complete('decision', 'codex', 'decision');
  assert.equal(store.getTask('project-a', 'decision').status, 'needs_check');
  assert.equal(store.getTask('project-a', 'decision').currentOwner, 'user');
});

test('ordinary group sends preserve the flat receipt and never trigger dispatch or capture goals', (t) => {
  const { store, execution } = fixtures(t);
  const before = store.getTask('project-a', 'review');
  assert.ok(before.allowedActions.includes('send_message'));
  assert.ok(!before.allowedActions.includes('capture_goal'));
  assert.equal(before.supportsGoalCapture, false);
  assert.deepEqual(before.capturedGoals, []);

  const message = {
    kind: 'group', requestId: 'send-group-1', expectedVersion: before.currentVersion,
    expectedRevision: before.revision, text: '普通消息 @antigravity',
  };
  assert.throws(() => store.send('project-a', 'review', 'user', { ...message, captureToGoal: true }), {
    code: 'GOAL_CAPTURE_UNSUPPORTED',
  });
  assert.deepEqual(store.timeline('project-a', 'review'), []);
  assert.equal(store.getTask('project-a', 'review').revision, before.revision);

  const receipt = store.send('project-a', 'review', 'user', message);
  const replay = store.send('project-a', 'review', 'user', message);
  assert.equal(typeof receipt.eventId, 'string');
  assert.equal(replay.eventId, receipt.eventId);
  assert.equal(replay.replayed, true);
  const [event, ...extra] = store.timeline('project-a', 'review');
  assert.equal(event.eventId, receipt.eventId);
  assert.equal(event.eventType, 'message');
  assert.equal(event.sender, 'user');
  assert.equal(event.summary, message.text);
  assert.deepEqual(extra, []);
  assert.deepEqual(store.timeline('project-b', 'review'), []);
  assert.equal(execution.metrics('project-a', 'review').dispatchAttempts, 0);
  assert.deepEqual(store.getTask('project-a', 'review').capturedGoals, []);

  assert.throws(() => store.send('project-a', 'review', 'user', {
    ...message, requestId: 'send-group-stale',
  }), (failure) => failure.code === 'STALE_VERSION'
    && failure.current.revision === before.revision + 1
    && failure.current.allowedActions.includes('send_message'));
});

test('an authentication failure exposes a scoped retry for the original queued handoff', (t) => {
  const { store, execution } = fixtures(t);
  const { handoffId } = store.send('project-a', 'review', 'user', {
    kind: 'assignment', requestId: 'assign-login-test', recipient: 'deepseek',
    summary: 'Login check', body: 'Private handoff text', visibility: 'public',
    expectedVersion: 'v1',
  });
  assert.equal(store.getTask('project-a', 'review').dispatch, undefined);
  const first = execution.reserveDispatch();
  assert.equal(first.handoffId, handoffId);
  execution.markDispatchFailed(first.runId, 'provider_authentication_required');

  const failed = store.getTask('project-a', 'review');
  assert.deepEqual(failed.dispatch, {
    state: 'authentication_required', handoffId, recipient: 'deepseek', runId: first.runId,
    detail: 'provider_authentication_required', attemptedAt: execution.runsFor('project-a', 'review')[0].createdAt,
    canRetry: true,
  });
  assert.ok(failed.allowedActions.includes('retry_dispatch'));
  assert.equal(store.timeline('project-a', 'review').at(-1).activityPhase, 'waiting');
  assert.equal(store.timeline('project-a', 'review').at(-1).status, 'waiting_login');
  assert.equal(store.handoff('project-a', 'deepseek', handoffId).status, 'queued');
  assert.equal(store.getTask('project-b', 'review').dispatch, undefined);
  assert.equal(store.getTask('project-a', 'review', 'deepseek').dispatch, undefined);
  assert.equal(execution.metrics('project-a', 'review').realStarts, 0);

  const retry = execution.control('project-a', 'review', 'user', {
    action: 'retry_dispatch', requestId: 'retry-login-test', handoffId,
    expectedVersion: failed.currentVersion, expectedRevision: failed.revision,
  });
  assert.equal(retry.handoffId, handoffId);
  assert.equal(store.getTask('project-a', 'review').dispatch, undefined);
  assert.ok(!store.getTask('project-a', 'review').allowedActions.includes('retry_dispatch'));
  const second = execution.reserveDispatch();
  assert.equal(second.handoffId, handoffId);
  assert.notEqual(second.runId, first.runId);
  execution.markDispatchFailed(second.runId, 'provider diagnostic text with machine-specific details');
  const latest = store.getTask('project-a', 'review').dispatch;
  assert.equal(latest.state, 'failed');
  assert.equal(latest.detail, 'dispatch_failed');
  assert.equal(latest.runId, second.runId);
  assert.doesNotMatch(JSON.stringify(store.timeline('project-a', 'review')), /machine-specific details/);
});

test('approval audit preserves the run, prompt status and bounded decision data', (t) => {
  const { store, execution } = fixtures(t);
  const { handoffId } = store.send('project-a', 'review', 'user', {
    kind: 'assignment', requestId: 'approval-audit', recipient: 'antigravity', body: 'Read the example ledger',
    expectedVersion: 'v1',
  });
  const { runId } = execution.reserveDispatch();
  execution.markStarted(runId, { provider: 'test-mcp-client' });
  execution.recordApproval(runId);
  execution.recordApprovalDecision(runId, { kind: 'permission', approvalCount: 1,
    reason: 'approval_prompt_failed', outcome: 'denied', hubTool: 'claim_next', promptShown: true,
    rawInput: 'should never be persisted' });
  execution.recordApprovalDecision(runId, { kind: 'permission', approvalCount: 2,
    reason: 'user_declined', outcome: 'denied', promptShown: false });
  execution.markDispatchFailed(runId, 'provider_approval_required', { awaitingApproval: true });
  const [run] = execution.runsFor('project-a', 'review');
  assert.equal(run.runId, runId);
  assert.equal(run.handoffId, handoffId);
  assert.ok(run.startedAt);
  assert.equal(run.state, 'waiting_approval');
  assert.equal(run.approvalCount, 1);
  assert.deepEqual(run.metadata, { provider: 'test-mcp-client', approvalDecision: {
    index: 1, kind: 'permission', outcome: 'denied', reason: 'approval_prompt_failed',
    promptShown: true, hubTool: 'claim_next',
  } });
});
