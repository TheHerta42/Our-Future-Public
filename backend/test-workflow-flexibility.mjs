import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';

const projectId = 'ledger-demo';
const projectPath = `/api/v1/projects/${projectId}`;
const taskPath = `${projectPath}/tasks/check-totals`;
const version = 'v1';
const checks = ['row-count', 'total'];
const auth = {
  user: 'workflow-flexibility-operator',
  codex: 'workflow-flexibility-codex',
  antigravity: 'workflow-flexibility-antigravity',
  deepseek: 'workflow-flexibility-deepseek',
};
const original = { count: 2, total: 30 };
const staleControl = error => error.status === 409;

async function fixture(t, options = {}) {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'our-future-flexibility-'));
  let hub;
  async function restart(whileStopped) {
    await hub?.close();
    if (whileStopped) {
      const db = new DatabaseSync(join(directory, 'hub.sqlite'));
      try { whileStopped(db); } finally { db.close(); }
    }
    hub = await startHub({
      filename: join(directory, 'hub.sqlite'), runRoot: join(directory, 'runs'), port: 0,
      operatorToken: auth.user, assistantTokens: { codex: auth.codex, antigravity: auth.antigravity, deepseek: auth.deepseek },
      demo: !hub, autoDispatch: false, ...options,
    });
  }
  t.after(async () => {
    try {
      await hub?.close();
    } finally {
      assert.equal(dirname(directory), temporaryRoot);
      await rm(directory, { recursive: true, force: true });
    }
  });
  await restart();

  async function request(path, body, credential = auth.user) {
    const response = await fetch(hub.origin + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) {
      throw Object.assign(new Error(`${path}: ${result.message}`), result, { status: response.status });
    }
    return result;
  }

  async function rpc(member, name, args, credential = auth[member]) {
    const { result, error } = await request('/mcp', {
      jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: { name, arguments: { projectId, ...args } },
    }, credential);
    assert.ifError(error);
    if (result.isError) {
      const details = JSON.parse(result.content[0].text);
      throw Object.assign(new Error(`${name}: ${details.message}`), details);
    }
    return result.structuredContent;
  }

  const workflow = () => request(`${taskPath}/workflow`);
  const timeline = () => request(`${taskPath}/timeline`);
  const control = (action, fields = {}) => request(`${taskPath}/control`, {
    action, expectedVersion: version, requestId: randomUUID(), ...fields,
  });
  const target = async () => {
    const { workflowId, currentHandoffId } = await workflow();
    assert.ok(workflowId && currentHandoffId, 'The workflow snapshot identifies the current assignment');
    return { workflowId, handoffId: currentHandoffId };
  };
  const task = () => request(taskPath);
  const message = (text, fields = {}) => request(`${taskPath}/messages`, {
    kind: 'group', requestId: randomUUID(), text, ...fields,
  });
  const quickDispatch = async (text, recipient) => {
    const { revision } = await task();
    return message(text, {
      kind: 'quick_dispatch', recipient, expectedVersion: version, expectedRevision: revision,
    });
  };
  const inbox = member => request(`${taskPath}/inboxes/${member}`);
  const handoff = (member, handoffId) => request(`${taskPath}/inboxes/${member}/handoffs/${handoffId}`);
  const history = ({ member, scope }) => request(`${projectPath}/inboxes/${member}/handoffs/${scope.handoffId}/receipts`);
  const evidence = id => request(`${projectPath}/evidence/${id}`);
  const linkWorkspace = directory => request(`${projectPath}/connections`, { directory });
  const permissions = () => request(`${taskPath}/execution-permissions`);
  async function grantProjectWrite() {
    const permissions = await request(`${taskPath}/execution-permissions`, { projectWrite: true });
    assert.ok(permissions.grants.some(grant => grant.member === 'deepseek' && grant.kind === 'project_write'));
  }
  const start = (fields = {}) => control('start_workflow', { evidenceIds: ['ledger-v1'], ...fields });
  const tryClaim = (member, handoffId, run, reportedModel) => rpc(member, 'claim_next', {
    requestId: randomUUID(), ...(handoffId && { handoffId }), ...(run && { runId: run.runId }),
    ...(reportedModel && { reportedModel }),
  }, run?.mcpToken);
  async function claim(member, step, handoffId, run, reportedModel) {
    const claimed = await tryClaim(member, handoffId, run, reportedModel);
    assert.ok(claimed.claimId, `${member} should get ${step ?? 'daily'} (${handoffId})`);
    const scope = { handoffId: claimed.handoffId, claimId: claimed.claimId };
    const context = await rpc(member, 'read_context', scope, run?.mcpToken);
    assert.equal(context.step, step);
    assert.equal(context.inputVersion, version);
    return { member, scope, context, run };
  }

  const claimCall = ({ member, scope, run }, name, fields, requestId = randomUUID()) => rpc(member, name, {
    ...scope, inputVersion: version, requestId, ...fields,
  }, run?.mcpToken);
  const finish = (assignment, fields, requestId) => claimCall(assignment, 'finish', { result: {}, ...fields }, requestId);
  async function snapshot(assignment, name, content) {
    const { id, sha256 } = await claimCall(assignment, 'submit_evidence', { name, mimeType: 'text/plain', text: content });
    assert.match(sha256, /^[0-9a-f]{64}$/);
    return id;
  }
  async function read({ member, scope, run }, evidenceId) {
    const result = await rpc(member, 'read_evidence', { ...scope, evidenceId }, run?.mcpToken);
    return result.text;
  }
  return {
    directory, restart, workflow, timeline, control, target, task, message, quickDispatch, inbox, handoff, history, evidence,
    start, claim, tryClaim, claimCall, snapshot, finish, read, linkWorkspace, grantProjectWrite, permissions, rpc,
    dispatch: () => hub.dispatch(),
  };
}

async function toExecution(flow, { fast = false } = {}) {
  const started = await flow.start({ autoFinalize: fast });
  const drafter = await flow.claim('codex', 'draft', started.handoffId);
  const draftId = await flow.snapshot(drafter, 'draft.txt', 'Count and sum the two ledger entries.');
  const drafted = await flow.finish(drafter, { evidenceIds: [draftId], requiredChecks: checks,
    ...(fast && { authorizeAutoFinalize: true }) });
  const reviewer = await flow.claim('antigravity', 'review', drafted.nextHandoffId);
  const reviewId = await flow.snapshot(reviewer, 'review.txt', 'The draft check can run on both rows.');
  const reviewed = await flow.finish(reviewer, {
    draftVersion: draftId, outcome: fast ? 'no_objections' : 'complete', evidenceIds: [reviewId],
  });
  if (fast) return { draftId, reviewId, planId: draftId, handoffId: reviewed.nextHandoffId };
  const finalizer = await flow.claim('codex', 'finalize', reviewed.nextHandoffId);
  const planId = await flow.snapshot(finalizer, 'plan.txt', 'Report a count and a total using both rows.');
  const finalized = await flow.finish(finalizer, { draftVersion: draftId, evidenceIds: [planId] });
  return { draftId, reviewId, planId, handoffId: finalized.nextHandoffId };
}

async function deliver(flow, executor, planId, result = original, fields = {}) {
  const artifactId = await flow.snapshot(executor, 'result.txt', JSON.stringify(result));
  const receipt = await flow.finish(executor, { planVersion: planId, evidenceIds: [artifactId], ...fields });
  assert.equal(receipt.accepted, true);
  return { artifactId, receipt };
}

async function supervise(flow, checker, planId, artifactId, fields = {}) {
  const report = 'Supervision report: count and total checked independently.';
  const reportId = await flow.snapshot(checker, 'supervision.txt', report);
  const receipt = await flow.finish(checker, {
    planVersion: planId, artifactVersion: artifactId, passedChecks: checks, evidenceIds: [reportId], ...fields,
  });
  assert.equal(receipt.accepted, true);
  return { report, reportId, receipt };
}

async function approve(flow, handoffId, planId, artifactId, expected = original) {
  const approver = await flow.claim('codex', 'approve', handoffId);
  assert.equal(approver.context.workflow.artifactVersion, artifactId);
  assert.equal(approver.context.workflow.supervisedArtifactVersion, artifactId);
  assert.deepEqual(JSON.parse(await flow.read(approver, artifactId)), expected);
  const approved = await flow.finish(approver, { planVersion: planId, artifactVersion: artifactId });
  assert.equal(approved.accepted, true);
  assert.equal((await flow.workflow()).status, 'completed');
}

async function toSupervision(flow, options) {
  const { handoffId, planId } = await toExecution(flow, options);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const { artifactId, receipt } = await deliver(flow, executor, planId);
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  return { planId, artifactId, checker };
}

function stageHandoffs(events, step) {
  return events.filter(event => event.eventType === 'handoff' && event.workflowStage === step);
}

test('a daily answer and an interrupt preserve the formal decision until the operator atomically changes its owner', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const former = await flow.claim('deepseek', 'execute', handoffId);
  const proof = await flow.snapshot(former, 'progress.txt', 'Partial result');
  const decision = await flow.finish(former, { outcome: 'decision', planVersion: planId, summary: 'Formal decision', evidenceIds: [proof] });
  await flow.control('interrupt');
  assert.equal((await flow.control('resume')).status, 'needs_review');
  const ordinary = await flow.quickDispatch('Independently tell me the current status.', 'codex');
  const responder = await flow.claim('codex', null, ordinary.handoffId);
  await flow.finish(responder, { summary: 'Daily answer', result: { body: 'The implementation has a pending decision.' } });
  assert.equal((await flow.task()).status, 'needs_check');
  assert.equal((await flow.task()).latestOutcome, 'Formal decision');
  const pending = await flow.workflow();
  assert.equal(pending.currentHandoffId, handoffId);
  assert.equal(pending.roles.execute, 'deepseek');
  await flow.linkWorkspace(flow.directory);
  await flow.grantProjectWrite();
  const params = { workflowId: pending.workflowId, receiptId: decision.receiptId, recipient: 'codex',
    requestId: randomUUID(), expectedRevision: (await flow.task()).revision };
  await assert.rejects(flow.control('resume', { ...params, receiptId: 'stale' }), { code: 'workflow_decision_changed' });
  let confirmation;
  await assert.rejects(flow.control('resume', params), error => {
    assert.equal(error.code, 'EXECUTOR_PERMISSION_HANDOFF');
    confirmation = error.current.confirmation;
    return true;
  });
  assert.equal((await flow.workflow()).roles.execute, 'deepseek');
  const confirmed = { ...params, executionPermissionHandoff: 'grant', executionPermissionConfirmation: confirmation };
  const next = await flow.control('resume', confirmed);
  assert.equal((await flow.control('resume', confirmed)).nextHandoffId, next.nextHandoffId);
  assert.equal((await flow.workflow()).roles.execute, 'codex');
  assert.ok((await flow.permissions()).grants.some(grant => grant.member === 'codex' && grant.kind === 'project_write'));
  const executor = await flow.claim('codex', 'execute', next.nextHandoffId);
  assert.equal(await flow.read(executor, proof), 'Partial result');
  assert.equal((await flow.history(responder)).length, 1);
  assert.equal((await flow.history(former)).length, 1);
  assert.equal(stageHandoffs(await flow.timeline(), 'execute').length, 2);
});

test('startup restores an unresolved orphan decision without replaying daily assignments or resolved decisions', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const decision = await flow.finish(executor, { outcome: 'decision', planVersion: planId, summary: 'Formal question' });
  const ordinary = await flow.quickDispatch('Reply outside this workflow', 'codex');
  const side = await flow.claim('codex', null, ordinary.handoffId);
  await flow.finish(side, { summary: 'Already completed separately' });
  const before = await flow.timeline();
  await flow.restart(db => {
    db.prepare("UPDATE execution_workflows SET status='active' WHERE project_id=? AND task_id=?").run(projectId, 'check-totals');
    db.prepare("UPDATE tasks SET status='completed' WHERE project_id=? AND task_id=?").run(projectId, 'check-totals');
  });
  assert.equal((await flow.task()).status, 'needs_check');
  assert.equal((await flow.workflow()).waitingReceiptId, decision.receiptId);
  const revision = (await flow.task()).revision;
  await flow.restart();
  assert.equal((await flow.task()).revision, revision);
  assert.deepEqual(await flow.timeline(), before);
  const resumed = await flow.control('resume', { receiptId: decision.receiptId, recipient: 'codex', expectedRevision: revision });
  await flow.restart();
  assert.equal((await flow.workflow()).status, 'active');
  assert.equal((await flow.workflow()).currentHandoffId, resumed.nextHandoffId);
  assert.equal((await flow.history(side)).length, 1);
});

test('a supervision decision can send execution to a newly selected member with the same plan and supervisor evidence', async t => {
  const flow = await fixture(t);
  const { checker, planId, artifactId } = await toSupervision(flow);
  const report = await flow.snapshot(checker, 'report.txt', 'The implementation requires another check.');
  const held = await flow.finish(checker, { outcome: 'decision', evidenceIds: [report], planVersion: planId, artifactVersion: artifactId });
  const state = await flow.workflow();
  const result = await flow.control('return_to_execute', { recipient: 'codex', workflowId: state.workflowId,
    receiptId: held.receiptId, expectedRevision: (await flow.task()).revision });
  const executor = await flow.claim('codex', 'execute', result.nextHandoffId);
  assert.equal(executor.context.workflow.planVersion, planId);
  assert.equal(executor.context.workflow.roles.execute, 'codex');
  assert.equal(await flow.read(executor, report), 'The implementation requires another check.');
});

for (const fast of [false, true]) {
  test(`default workflow runs with no operator interruption (fast path: ${fast})`, async t => {
    const flow = await fixture(t);
    const { planId, artifactId, checker } = await toSupervision(flow, { fast });
    const { receipt } = await supervise(flow, checker, planId, artifactId);
    await approve(flow, receipt.nextHandoffId, planId, artifactId);
    const stages = (await flow.timeline()).filter(event => event.workflowStage).map(event => event.workflowStage);
    assert.deepEqual(stages, fast
      ? ['draft', 'review', 'execute', 'supervise', 'approve']
      : ['draft', 'review', 'finalize', 'execute', 'supervise', 'approve']);
  });
}

test('armed supervision holds a persisted receipt across restart and releases only one approval', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const target = await flow.target();
  assert.equal(target.handoffId, checker.scope.handoffId);
  await flow.control('set_workflow_hold', { ...target, hold: true });
  assert.equal((await flow.workflow()).holdAfterHandoffId, target.handoffId);
  const { receipt, reportId } = await supervise(flow, checker, planId, artifactId);
  assert.equal(receipt.nextHandoffId, null);
  assert.equal((await flow.workflow()).status, 'held');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  assert.equal(stageHandoffs(await flow.timeline(), 'approve').length, 0);

  await flow.restart();
  const held = await flow.workflow();
  assert.equal(held.status, 'held');
  assert.equal(held.heldNextStage, 'approve');
  assert.equal(held.currentHandoffId, target.handoffId);
  const checkerDetail = await flow.handoff('antigravity', target.handoffId);
  assert.equal(checkerDetail.receipt.receiptId, receipt.receiptId);
  assert.deepEqual(checkerDetail.receipt.evidenceIds, [reportId]);
  assert.equal((await flow.tryClaim('codex')).assignment, null);

  const release = { ...target, requestId: 'same-release-request' };
  const responses = await Promise.all([
    flow.control('release_workflow_hold', release),
    flow.control('release_workflow_hold', release),
  ]);
  assert.ok(responses[0].nextHandoffId);
  assert.equal(responses[1].nextHandoffId, responses[0].nextHandoffId);
  assert.equal(responses.filter(result => result.replayed === true).length, 1);
  await assert.rejects(flow.control('release_workflow_hold', target), staleControl);
  assert.equal(stageHandoffs(await flow.timeline(), 'approve').length, 1);
  await approve(flow, responses[0].nextHandoffId, planId, artifactId);
});

test('review with authorized fast finalization still honors its delivery hold', async t => {
  const flow = await fixture(t);
  const started = await flow.start({ autoFinalize: true });
  const drafter = await flow.claim('codex', 'draft', started.handoffId);
  const draftId = await flow.snapshot(drafter, 'authorized-draft.txt', 'Use the agreed ledger source.');
  const drafted = await flow.finish(drafter, { evidenceIds: [draftId], requiredChecks: checks, authorizeAutoFinalize: true });
  const review = await flow.claim('antigravity', 'review', drafted.nextHandoffId);
  const target = await flow.target();
  await flow.control('set_workflow_hold', { ...target, hold: true });
  const reviewed = await flow.finish(review, { draftVersion: draftId, outcome: 'no_objections' });
  assert.equal(reviewed.nextHandoffId, null);
  const held = await flow.workflow();
  assert.equal(held.status, 'held');
  assert.equal(held.heldNextStage, 'execute');
  assert.equal(held.planVersion, draftId);
  assert.equal((await flow.tryClaim('deepseek')).assignment, null);
  const released = await flow.control('release_workflow_hold', { ...target, receiptId: reviewed.receiptId });
  const executor = await flow.claim('deepseek', 'execute', released.nextHandoffId);
  assert.equal(executor.context.workflow.planVersion, draftId);
  assert.equal(stageHandoffs(await flow.timeline(), 'finalize').length, 0);
});

test('canceling an armed hold preserves normal advancement and stale adjustment cannot win', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const target = await flow.target();
  await flow.control('set_workflow_hold', { ...target, hold: true });
  await flow.control('set_workflow_hold', { ...target, hold: false });
  const { receipt } = await supervise(flow, checker, planId, artifactId);
  assert.ok(receipt.nextHandoffId);
  await assert.rejects(flow.control('return_workflow_stage', {
    ...target, step: 'execute', note: 'The stale window still has the operator draft.',
  }), staleControl);
  assert.equal((await flow.workflow()).step, 'approve');
  assert.equal(stageHandoffs(await flow.timeline(), 'execute').length, 1);
  await approve(flow, receipt.nextHandoffId, planId, artifactId);
});

for (const outcome of ['decision', 'return']) {
  test(`an armed hold preserves an assistant's ${outcome} receipt`, async t => {
    const flow = await fixture(t);
    const { planId, artifactId, checker } = await toSupervision(flow);
    await flow.control('set_workflow_hold', { ...await flow.target(), hold: true });
    const { receipt } = await supervise(flow, checker, planId, artifactId, {
      outcome, ...(outcome === 'return' && { returnTo: 'execute' }),
    });
    const state = await flow.workflow();
    assert.equal(state.status, outcome === 'decision' ? 'needs_review' : 'active');
    assert.equal(state.step, outcome === 'decision' ? 'supervise' : 'execute');
    assert.equal(Boolean(receipt.nextHandoffId), outcome === 'return');
    assert.equal(stageHandoffs(await flow.timeline(), 'approve').length, 0);
  });
}

test('active execution returns to finalization only after the writer acknowledges a checkpoint', async t => {
  const flow = await fixture(t);
  const workspace = join(flow.directory, 'workspace');
  await mkdir(workspace);
  await flow.linkWorkspace(workspace);
  const { draftId, reviewId, planId, handoffId } = await toExecution(flow);
  await flow.grantProjectWrite();
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const path = 'ledger-progress.txt';
  const partialPath = join(workspace, path);
  await writeFile(partialPath, 'Starting the ledger check.');
  const progress = 'The ledger rows have been parsed. The calculation rule needs revision.';
  const originalFile = await flow.rpc('deepseek', 'read_project_file', { ...executor.scope, path });
  await flow.rpc('deepseek', 'apply_project_patch', {
    ...executor.scope, requestId: 'write-partial', changes: [{ path, baseSha256: originalFile.sha256, content: progress }],
  });
  const partialId = await flow.snapshot(executor, 'progress.txt', await readFile(partialPath, 'utf8'));
  await flow.claimCall(executor, 'checkpoint', { evidenceIds: [partialId], progress: { note: progress } });

  const sibling = await flow.quickDispatch('@Antigravity 独立核对表格标题', 'antigravity');
  const side = await flow.claim('antigravity', null, sibling.handoffId);
  const request = {
    ...await flow.target(), requestId: 'return-execution-to-finalize',
    step: 'finalize', note: 'Change the calculation rule before continuing.',
  };
  const stopped = await flow.control('return_workflow_stage', request);
  assert.equal(stopped.status, 'stopping');
  assert.equal(stopped.nextHandoffId ?? null, null);
  assert.equal((await flow.workflow()).pendingAdjustment.targetStep, 'finalize');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  assert.equal((await flow.finish(side, { outcome: 'complete' })).accepted, true);
  await assert.rejects(flow.rpc('deepseek', 'apply_project_patch', {
    ...executor.scope, requestId: 'must-not-write-after-return',
    changes: [{ path, baseSha256: originalFile.sha256, content: 'Unsafe stale write.' }],
  }), { code: 'EXECUTION_CLAIM_CLOSED' });
  assert.equal(await readFile(partialPath, 'utf8'), progress);

  const late = await flow.finish(executor, { planVersion: planId, evidenceIds: [partialId] });
  assert.equal(late.accepted, false);
  assert.equal(late.status, 'historical');
  assert.equal((await flow.workflow()).status, 'stopping');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  await flow.claimCall(executor, 'checkpoint', {
    pauseAck: true, progress: { note: progress }, evidenceIds: [partialId],
  });

  const resumed = await flow.workflow();
  assert.equal(resumed.step, 'finalize');
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.planVersion, null);
  assert.equal(resumed.artifactVersion, null);
  assert.equal((await flow.control('return_workflow_stage', request)).replayed, true);
  const finalizer = await flow.claim('codex', 'finalize', resumed.currentHandoffId);
  assert.match(JSON.stringify(finalizer.context), /Change the calculation rule/);
  assert.equal(await flow.read(finalizer, partialId), await readFile(partialPath, 'utf8'));
  for (const id of [draftId, reviewId, planId]) assert.ok(await flow.read(finalizer, id));
  assert.equal((await flow.history(executor)).find(item => item.receiptId === late.receiptId)?.accepted, false);

  const revisedPlan = await flow.snapshot(finalizer, 'new-plan.txt', 'Continue from parsed rows and calculate the two required values.');
  const finalized = await flow.finish(finalizer, { draftVersion: draftId, evidenceIds: [revisedPlan] });
  const next = await flow.claim('deepseek', 'execute', finalized.nextHandoffId);
  assert.equal(next.context.workflow.planVersion, revisedPlan);
  assert.equal(await flow.read(next, partialId), progress);
  assert.equal((await flow.inbox('antigravity')).find(item => item.handoffId === sibling.handoffId)?.status, 'completed');
  const { artifactId, receipt } = await deliver(flow, next, revisedPlan);
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  const checked = await supervise(flow, checker, revisedPlan, artifactId);
  await approve(flow, checked.receipt.nextHandoffId, revisedPlan, artifactId);
});

test('a held supervision report and an operator message return to execution and require fresh supervision', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const target = await flow.target();
  await flow.control('set_workflow_hold', { ...target, hold: true });
  const { report, reportId, receipt } = await supervise(flow, checker, planId, artifactId);
  const originalText = '保留表格，再补上逐笔金额与计算说明。';
  const ordinary = await flow.message(`这里可以请 @Antigravity 看看现有报告。`);
  assert.equal(ordinary.handoffId, undefined);
  assert.equal((await flow.workflow()).status, 'held');
  const source = await flow.message(originalText);
  const returned = await flow.control('return_workflow_stage', {
    ...target, step: 'execute', receiptId: receipt.receiptId, messageEventId: source.eventId, note: '修改后重新监督。',
  });
  const executor = await flow.claim('deepseek', 'execute', returned.nextHandoffId);
  assert.equal(executor.context.workflow.planVersion, planId);
  assert.equal(executor.context.workflow.artifactVersion, null);
  assert.equal(executor.context.workflow.supervisedArtifactVersion, null);
  assert.match(await flow.read(executor, planId), /Report a count/);
  assert.deepEqual(JSON.parse(await flow.read(executor, artifactId)), original);
  assert.equal(await flow.read(executor, reportId), report);
  assert.equal(executor.context.requirements.find(requirement => requirement.messageEventId === source.eventId)?.text, originalText);
  const oldReceipt = (await flow.history(checker)).find(item => item.receiptId === receipt.receiptId);
  assert.equal(oldReceipt?.accepted, true);
  const revised = { ...original, amounts: [12, 18] };
  const currentFile = join(flow.directory, 'ledger-result.json');
  await writeFile(currentFile, JSON.stringify(revised));
  const changed = await deliver(flow, executor, planId, JSON.parse(await readFile(currentFile, 'utf8')));
  assert.notEqual(changed.artifactId, artifactId);
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  const supervisor = await flow.claim('antigravity', 'supervise', changed.receipt.nextHandoffId);
  assert.equal(supervisor.context.workflow.artifactVersion, changed.artifactId);
  const reviewed = await supervise(flow, supervisor, planId, changed.artifactId);
  await approve(flow, reviewed.receipt.nextHandoffId, planId, changed.artifactId, revised);
});

test('using an operator message with a selected report grants the next assignee the directed report', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const target = await flow.target();
  await flow.control('set_workflow_hold', { ...target, hold: true });
  const privateReport = 'Directed report: sampled rows and local validation notes.';
  const { report, reportId, receipt } = await supervise(flow, checker, planId, artifactId, {
    result: { body: privateReport },
  });
  const source = await flow.message('终审时请复查监督抽样。');
  await flow.control('add_workflow_requirement', {
    ...target, delivery: 'next_handoff', messageEventId: source.eventId, receiptId: receipt.receiptId,
  });
  const released = await flow.control('release_workflow_hold', { ...target, receiptId: receipt.receiptId });
  const approver = await flow.claim('codex', 'approve', released.nextHandoffId);
  const linked = approver.context.requirements.find(item => item.messageEventId === source.eventId);
  assert.equal(linked?.sourceReport?.receiptId, receipt.receiptId);
  assert.equal(linked.sourceReport.result.body, privateReport);
  assert.equal(await flow.read(approver, reportId), report);
  assert.ok(!JSON.stringify(await flow.timeline()).includes(privateReport));
});

test('explicit return can reuse a message already acted on by its previous assignee', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const note = '每个金额都要附原始行号。';
  const source = await flow.message(note);
  await flow.control('add_workflow_requirement', {
    ...await flow.target(), delivery: 'next_handoff', messageEventId: source.eventId,
  });
  const { artifactId, receipt } = await deliver(flow, executor, planId);
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  const requirement = checker.context.requirements.find(item => item.messageEventId === source.eventId);
  assert.ok(requirement);
  const target = await flow.target();
  await flow.control('set_workflow_hold', { ...target, hold: true });
  const checked = await supervise(flow, checker, planId, artifactId, {
    result: { workflowRequirementIds: [requirement.requirementId] },
  });
  assert.equal((await flow.workflow()).requirements.find(item => item.messageEventId === source.eventId)?.status, 'included');
  const returned = await flow.control('return_workflow_stage', {
    ...target, step: 'execute', messageEventId: source.eventId, receiptId: checked.receipt.receiptId,
  });
  const resumed = await flow.claim('deepseek', 'execute', returned.nextHandoffId);
  const reused = resumed.context.requirements.find(item => item.requirementId === requirement.requirementId);
  assert.equal(reused?.text, note);
  assert.equal(reused?.status, 'delivered');
  const oldInbox = await flow.handoff('antigravity', checker.scope.handoffId);
  assert.equal(oldInbox.requirements.find(item => item.requirementId === requirement.requirementId)?.status, 'included');
});

test('adopting a message is idempotent and merges only the matching unclaimed quick dispatch', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const claimedQuick = await flow.quickDispatch('@codex 已在办的单独问题', 'codex');
  const unrelated = await flow.claim('codex', null, claimedQuick.handoffId);
  const target = await flow.target();
  await assert.rejects(flow.control('add_workflow_requirement', {
    ...target, delivery: 'next_handoff', messageEventId: claimedQuick.eventId, replaceHandoffId: claimedQuick.handoffId,
  }), staleControl);

  const sourceText = '@Antigravity 监督时同时核对金额小数位。';
  const source = await flow.quickDispatch(sourceText, 'antigravity');
  const requirement = {
    ...target, delivery: 'next_handoff', messageEventId: source.eventId, replaceHandoffId: source.handoffId,
  };
  assert.equal((await flow.inbox('antigravity')).find(item => item.handoffId === source.handoffId)?.status, 'queued');
  await flow.control('add_workflow_requirement', requirement);
  await flow.control('add_workflow_requirement', requirement);
  const secondary = await flow.message('检查时附上独立复核说明。');
  const privateNote = 'This note is only for the operator and assigned reviewer.';
  await flow.control('add_workflow_requirement', {
    ...target, delivery: 'next_handoff', messageEventId: secondary.eventId, note: privateNote,
  });
  const forMessage = async () => (await flow.workflow()).requirements.filter(item => item.messageEventId === source.eventId);
  const [registered] = await forMessage();
  assert.equal(registered?.status, 'registered');
  assert.equal((await forMessage()).length, 1);
  assert.equal((await flow.tryClaim('antigravity', source.handoffId)).assignment, null);
  const { artifactId, receipt } = await deliver(flow, executor, planId);
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  const delivered = (await forMessage())[0];
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.handoffId, checker.scope.handoffId);
  assert.equal(checker.context.requirements.find(item => item.requirementId === registered.requirementId)?.text, sourceText);
  assert.equal(checker.context.requirements.find(item => item.messageEventId === secondary.eventId)?.note, privateNote);
  const checked = await supervise(flow, checker, planId, artifactId, {
    result: { workflowRequirementIds: [registered.requirementId] },
  });
  assert.equal((await forMessage())[0].status, 'included');
  assert.equal((await flow.workflow()).requirements.find(item => item.messageEventId === secondary.eventId)?.status, 'delivered');
  const timeline = await flow.timeline();
  assert.ok(!JSON.stringify(timeline).includes(privateNote));
  const event = timeline.find(row => row.eventId === source.eventId);
  assert.equal(event.workflowRequirement.status, 'included');
  assert.equal(event.workflowRequirement.handoffId, checker.scope.handoffId);
  assert.equal((await flow.finish(unrelated, { outcome: 'complete' })).accepted, true);
  await approve(flow, checked.receipt.nextHandoffId, planId, artifactId);
});

test('a merged message waits for operator release if the actual receiving assistant changes', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const text = '@Antigravity 下一棒核对金额的小数位。';
  const source = await flow.quickDispatch(text, 'antigravity');
  const target = await flow.target();
  const merged = await flow.control('add_workflow_requirement', {
    ...target, delivery: 'next_handoff', messageEventId: source.eventId, replaceHandoffId: source.handoffId,
  });
  const returned = await flow.finish(executor, { planVersion: planId, outcome: 'return', returnTo: 'finalize',
    result: { body: 'The plan needs to address the verification example.' } });
  assert.equal(returned.accepted, true);
  assert.equal(returned.outcome, 'return');
  assert.equal(returned.nextHandoffId, null);
  const held = await flow.workflow();
  assert.equal(held.status, 'held');
  assert.equal(held.heldRecipientChanged, true);
  assert.equal(held.heldNextStage, 'finalize');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  assert.equal((await flow.tryClaim('antigravity')).assignment, null);
  const earlier = (await flow.timeline()).find(event => event.eventId === source.eventId);
  assert.equal(earlier.workflowRequirement.status, 'registered');
  const release = await flow.control('release_workflow_hold', { ...target, receiptId: returned.receiptId });
  const finalizer = await flow.claim('codex', 'finalize', release.nextHandoffId);
  const requirement = finalizer.context.requirements.find(item => item.requirementId === merged.requirement.requirementId);
  assert.equal(requirement?.text, text);
  assert.equal(requirement.recipient, 'codex');
  assert.equal((await flow.tryClaim('antigravity')).assignment, null);
});

test('explicit pause and resume delivers the message to a fresh claim in the same workflow stage', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const source = await flow.message('执行中补充：请在汇总中保留两条原始记录。');
  const partial = await flow.snapshot(executor, 'paused-progress.txt', 'The rows have already been read.');
  const queued = await flow.control('add_workflow_requirement', {
    ...await flow.target(), delivery: 'pause_and_resume', messageEventId: source.eventId,
  });
  assert.equal(queued.status, 'stopping');
  assert.equal((await flow.workflow()).pendingAdjustment.targetStep, 'execute');
  assert.equal((await flow.tryClaim('deepseek')).assignment, null);
  await flow.claimCall(executor, 'checkpoint', {
    pauseAck: true, evidenceIds: [partial], progress: { note: 'Both rows already read.' },
  });

  const state = await flow.workflow();
  assert.equal(state.status, 'active');
  assert.equal(state.step, 'execute');
  const resumed = await flow.claim('deepseek', 'execute', state.currentHandoffId);
  assert.notEqual(resumed.scope.claimId, executor.scope.claimId);
  assert.equal(resumed.context.workflow.planVersion, planId);
  assert.equal(await flow.read(resumed, partial), 'The rows have already been read.');
  const requirement = resumed.context.requirements.find(item => item.messageEventId === source.eventId);
  assert.equal(requirement?.text, '执行中补充：请在汇总中保留两条原始记录。');
  assert.equal(requirement?.status, 'delivered');
  const { artifactId, receipt } = await deliver(flow, resumed, planId, original, {
    result: { workflowRequirementIds: [requirement.requirementId] },
  });
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  assert.equal((await flow.workflow()).requirements.find(item => item.requirementId === requirement.requirementId)?.status, 'included');
  const checked = await supervise(flow, checker, planId, artifactId);
  await approve(flow, checked.receipt.nextHandoffId, planId, artifactId);
});

test('restart during an unconfirmed pull adjustment preserves the pending stop until operator reconciliation', async t => {
  const flow = await fixture(t);
  const { draftId, planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const evidenceId = await flow.snapshot(executor, 'saved.txt', 'Saved progress before the connection dropped.');
  await flow.claimCall(executor, 'checkpoint', { evidenceIds: [evidenceId], progress: { note: 'Parsed two rows.' } });
  const target = await flow.target();
  await flow.control('return_workflow_stage', { ...target, step: 'finalize', note: 'Verify the interrupted work first.' });
  await flow.restart();

  const afterRestart = await flow.workflow();
  assert.equal(afterRestart.status, 'stopping');
  assert.equal(afterRestart.pendingAdjustment.state, 'reconciling');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  await assert.rejects(flow.control('recover', { handoffId }), staleControl);
  const recovered = await flow.control('recover', { handoffId, discardRunningClaim: true });
  const resumed = await flow.workflow();
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.step, 'finalize');
  assert.equal(resumed.currentHandoffId, recovered.nextHandoffId);
  const finalizer = await flow.claim('codex', 'finalize', resumed.currentHandoffId);
  assert.equal(finalizer.context.workflow.draftVersion, draftId);
  assert.equal(await flow.read(finalizer, evidenceId), 'Saved progress before the connection dropped.');
  assert.match(finalizer.context.body, /Verify the interrupted work first/);
  const late = await flow.finish(executor, { planVersion: planId, evidenceIds: [evidenceId] });
  assert.equal(late.status, 'historical');
  assert.equal(late.accepted, false);
  assert.equal((await flow.workflow()).currentHandoffId, resumed.currentHandoffId);
});

test('changing a running supervisor waits for a safe checkpoint and gives the new owner the current evidence', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const note = 'Continue with the checked count and verify the remaining total.';
  const progress = 'The two ledger rows are correct; the total is still being checked.';
  const evidenceId = await flow.snapshot(checker, 'supervision-progress.txt', progress);
  const target = await flow.target();
  const result = await flow.control('retarget_workflow', { ...target, recipient: 'codex', note });
  assert.equal(result.status, 'stopping');
  const stopping = await flow.workflow();
  assert.equal(stopping.pendingAdjustment.action, 'retarget');
  assert.equal(stopping.roles.supervise, 'antigravity');
  assert.equal((await flow.tryClaim('codex')).assignment, null);
  const late = await flow.finish(checker, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks });
  assert.equal(late.status, 'historical');
  assert.equal(late.accepted, false);
  await flow.claimCall(checker, 'checkpoint', { pauseAck: true, evidenceIds: [evidenceId], progress: { note: progress } });

  const resumed = await flow.workflow();
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.step, 'supervise');
  assert.equal(resumed.roles.supervise, 'codex');
  assert.equal(resumed.roles.execute, 'deepseek');
  assert.notEqual(resumed.currentHandoffId, target.handoffId);
  const supervisor = await flow.claim('codex', 'supervise', resumed.currentHandoffId);
  assert.equal(await flow.read(supervisor, evidenceId), progress);
  assert.ok(JSON.stringify(supervisor.context).includes(note));
  assert.equal(supervisor.context.workflow.artifactVersion, artifactId);
  const checked = await supervise(flow, supervisor, planId, artifactId);
  await approve(flow, checked.receipt.nextHandoffId, planId, artifactId);
});

test('changing a queued executor checks model availability and transfers write access only after approval', async t => {
  const requestedModel = 'fixture-codex-model';
  const runner = {
    members: ['codex'],
    async probe() {
      return { probed: true, switchSupported: true, candidates: [requestedModel] };
    },
  };
  const flow = await fixture(t, { runner });
  const workspace = join(flow.directory, 'workspace');
  await mkdir(workspace);
  await flow.linkWorkspace(workspace);
  const path = 'ledger-result.txt';
  const file = join(workspace, path);
  await writeFile(file, 'Initial contents.');
  const { planId, handoffId } = await toExecution(flow);
  await flow.grantProjectWrite();
  const target = await flow.target();
  assert.equal(target.handoffId, handoffId);
  const update = { ...target, recipient: 'codex', requestedModel, note: 'Complete this execution using the selected model.' };
  await assert.rejects(flow.control('retarget_workflow', { ...update, requestedModel: 'unavailable-model' }), { code: 'model_unavailable' });
  let confirmation;
  await assert.rejects(flow.control('retarget_workflow', update), error => {
    assert.equal(error.code, 'EXECUTOR_PERMISSION_HANDOFF');
    assert.equal(error.current.projectWrite, true);
    confirmation = error.current.confirmation;
    return Boolean(confirmation);
  });
  assert.equal((await flow.workflow()).roles.execute, 'deepseek');
  assert.equal((await flow.permissions()).executor, 'deepseek');
  const changed = await flow.control('retarget_workflow', {
    ...update, executionPermissionHandoff: 'grant', executionPermissionConfirmation: confirmation,
  });
  const { executor, grants } = await flow.permissions();
  assert.equal(executor, 'codex');
  assert.deepEqual(grants.filter(grant => grant.kind === 'project_write').map(grant => grant.member), ['codex']);
  assert.equal((await flow.task()).memberModels?.codex, undefined);
  assert.equal((await flow.tryClaim('deepseek', handoffId)).assignment, null);
  await assert.rejects(flow.tryClaim('codex', changed.nextHandoffId), { code: 'model_unconfirmed' });
  const replacement = await flow.claim('codex', 'execute', changed.nextHandoffId, undefined, requestedModel);
  assert.equal(replacement.context.requestedModel, requestedModel);
  assert.equal(replacement.context.workflow.planVersion, planId);
  const snapshot = await flow.rpc('codex', 'read_project_file', { ...replacement.scope, path });
  await flow.rpc('codex', 'apply_project_patch', {
    ...replacement.scope, requestId: 'replacement-write',
    changes: [{ path, baseSha256: snapshot.sha256, content: 'Completed by the replacement executor.' }],
  });
  assert.match(await readFile(file, 'utf8'), /replacement executor/);
});

test('consultation is scoped to its own handoff and an operator can adopt the private answer for the next stage', async t => {
  const flow = await fixture(t);
  const workspace = join(flow.directory, 'workspace');
  await mkdir(workspace);
  await flow.linkWorkspace(workspace);
  await writeFile(join(workspace, 'notes.txt'), 'project notes');
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const target = await flow.target();
  const question = 'Can the total be validated by summing the source rows independently?';
  const privateAnswer = 'Make a separate sum and compare it with the reported result.';
  const requested = await flow.control('request_workflow_assistance', {
    ...target, recipient: 'codex', question, mode: 'continue', evidenceIds: [planId],
  });
  assert.ok(requested.assistanceId);
  assert.ok(requested.helperHandoffId);
  const helper = await flow.claim('codex', null, requested.helperHandoffId);
  assert.ok(helper.context.body.includes(question));
  assert.ok((await flow.read(helper, planId)).includes('both rows'));
  assert.equal((await flow.rpc('codex', 'read_project_file', { ...helper.scope, path: 'notes.txt' })).text, 'project notes');
  await assert.rejects(flow.rpc('codex', 'edit_project_text', {
    ...helper.scope, requestId: 'helper-excerpt', path: 'notes.txt', oldText: 'notes', newText: 'changed',
  }), { code: 'EXECUTOR_REQUIRED' });
  await assert.rejects(flow.rpc('codex', 'run_terminal_command', {
    ...helper.scope, requestId: 'helper-terminal', command: 'Get-Location',
  }), { code: 'EXECUTOR_REQUIRED' });
  await assert.rejects(flow.rpc('codex', 'inspect_browser_page', {
    ...helper.scope, requestId: 'helper-browser', path: 'index.html',
  }), { code: 'EXECUTOR_REQUIRED' });
  await assert.rejects(flow.rpc('codex', 'apply_project_patch', {
    ...helper.scope, requestId: 'helper-must-not-write-project',
    changes: [{ path: 'ledger-result.txt', baseSha256: '0'.repeat(64), content: 'unexpected' }],
  }), { code: 'EXECUTOR_REQUIRED' });
  const active = await flow.workflow();
  assert.equal(active.status, 'active');
  assert.equal(active.step, 'execute');
  assert.equal(active.roles.execute, 'deepseek');
  assert.equal(active.currentHandoffId, handoffId);
  const answered = await flow.finish(helper, { outcome: 'complete', result: { body: privateAnswer } });
  assert.equal(answered.accepted, true);
  const context = await flow.rpc(executor.member, 'read_context', executor.scope);
  assert.equal(context.assistanceReplies.find(reply => reply.assistanceId === requested.assistanceId)?.answer, privateAnswer);
  assert.ok(!JSON.stringify(await flow.timeline()).includes(privateAnswer));

  const adopted = {
    ...target, assistanceId: requested.assistanceId, receiptId: answered.receiptId,
    delivery: 'next_handoff', requestId: 'adopt-helper-answer', note: 'Run it during supervision.',
  };
  await flow.control('adopt_workflow_assistance', adopted);
  assert.equal((await flow.control('adopt_workflow_assistance', adopted)).replayed, true);
  const { artifactId, receipt } = await deliver(flow, executor, planId);
  const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
  const requirement = checker.context.requirements.find(item => item.text === privateAnswer);
  assert.equal(requirement?.note, adopted.note);
  const review = await supervise(flow, checker, planId, artifactId, {
    result: { workflowRequirementIds: [requirement.requirementId] },
  });
  const assistance = (await flow.workflow()).assistance.find(entry => entry.assistanceId === requested.assistanceId);
  assert.equal(assistance.answer, privateAnswer);
  assert.equal(assistance.receiptId, answered.receiptId);
  assert.ok(assistance.adopted);
  assert.ok(!JSON.stringify(await flow.timeline()).includes(privateAnswer));
  await approve(flow, review.receipt.nextHandoffId, planId, artifactId);
});

for (const answerFirst of [false, true]) {
  test(`waiting for consultation requires both answer and a stopped writer (answer first: ${answerFirst})`, async t => {
    const flow = await fixture(t);
    const { planId, handoffId } = await toExecution(flow);
    const executor = await flow.claim('deepseek', 'execute', handoffId);
    const work = 'The data rows are ready and the verification condition is unresolved.';
    const progressId = await flow.snapshot(executor, 'consultation-progress.txt', work);
    const target = await flow.target();
    const expectedAnswer = 'Verify the sum with the uncapped values.';
    const requested = await flow.control('request_workflow_assistance', {
      ...target, recipient: 'antigravity', question: 'How should the calculation be verified?', mode: 'wait',
    });
    const helper = await flow.claim('antigravity', null, requested.helperHandoffId);
    const answer = () => flow.finish(helper, { outcome: 'complete', result: { body: expectedAnswer } });
    const checkpoint = () => flow.claimCall(executor, 'checkpoint', {
      pauseAck: true, evidenceIds: [progressId], progress: { note: work },
    });
    if (answerFirst) await answer();
    else await checkpoint();
    assert.equal((await flow.tryClaim('deepseek')).assignment, null);
    assert.equal((await flow.workflow()).roles.execute, 'deepseek');
    if (answerFirst) await checkpoint();
    else await answer();

    const state = await flow.workflow();
    assert.equal(state.status, 'active');
    assert.equal(state.step, 'execute');
    assert.equal(state.roles.execute, 'deepseek');
    assert.ok(state.currentHandoffId);
    const resumed = await flow.claim('deepseek', 'execute', state.currentHandoffId);
    assert.notEqual(resumed.scope.claimId, executor.scope.claimId);
    assert.equal(resumed.context.workflow.planVersion, planId);
    assert.equal(await flow.read(resumed, progressId), work);
    assert.equal(resumed.context.assistanceReplies.find(reply => reply.assistanceId === requested.assistanceId)?.answer, expectedAnswer);
    const { artifactId, receipt } = await deliver(flow, resumed, planId);
    const checker = await flow.claim('antigravity', 'supervise', receipt.nextHandoffId);
    const checked = await supervise(flow, checker, planId, artifactId);
    await approve(flow, checked.receipt.nextHandoffId, planId, artifactId);
  });
}

test('a disconnected helper can be skipped without stopping a separate daily assignment or losing a late answer', async t => {
  const flow = await fixture(t);
  const { planId, handoffId } = await toExecution(flow);
  const executor = await flow.claim('deepseek', 'execute', handoffId);
  const requested = await flow.control('request_workflow_assistance', {
    ...await flow.target(), recipient: 'antigravity', question: 'Can this unresolved concern be checked independently?', mode: 'wait',
  });
  const helper = await flow.claim('antigravity', null, requested.helperHandoffId);
  await flow.claimCall(executor, 'checkpoint', { pauseAck: true, progress: { note: 'Paused safely.' } });
  await flow.restart();
  const queued = await flow.workflow();
  const waiting = queued.assistance.find(item => item.assistanceId === requested.assistanceId);
  assert.equal(waiting.status, 'check');
  assert.equal((await flow.tryClaim('deepseek')).assignment, null);
  const daily = await flow.quickDispatch('@codex Check the ledger title independently.', 'codex');
  const side = await flow.claim('codex', null, daily.handoffId);
  assert.equal((await flow.finish(side, { outcome: 'complete' })).accepted, true);

  const abandonWait = { ...await flow.target(), assistanceId: requested.assistanceId, requestId: 'stop-consultation-wait' };
  await flow.control('stop_waiting_for_workflow_assistance', abandonWait);
  assert.equal((await flow.control('stop_waiting_for_workflow_assistance', abandonWait)).replayed, true);
  const current = await flow.workflow();
  const resumed = await flow.claim('deepseek', 'execute', current.currentHandoffId);
  assert.equal(resumed.context.workflow.planVersion, planId);
  const answer = 'The independently checked concern is resolved.';
  assert.equal((await flow.finish(helper, { outcome: 'complete', result: { body: answer } })).accepted, true);
  const historical = (await flow.workflow()).assistance.find(item => item.assistanceId === requested.assistanceId);
  assert.equal(historical.stoppedWaiting, true);
  assert.equal(historical.answer, answer);
  assert.equal((await flow.workflow()).currentHandoffId, resumed.scope.handoffId);
});

test('deferred discussion stays out of the current round and can be selected for an auditable revision', async t => {
  const flow = await fixture(t);
  const { planId, artifactId, checker } = await toSupervision(flow);
  const sourceText = '留到下轮：在汇总中增加逐笔金额。';
  const source = await flow.message(sourceText);
  const workflowId = (await flow.workflow()).workflowId;
  const deferred = { workflowId, messageEventId: source.eventId, note: '按实际金额列出。' };
  const first = await flow.control('defer_workflow_message', deferred);
  assert.equal(first.created, true);
  assert.ok(first.deferredMessageId);
  const duplicate = await flow.control('defer_workflow_message', deferred);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.deferredMessageId, first.deferredMessageId);
  const other = await flow.message('另外研究其他报表。');
  await flow.control('defer_workflow_message', { workflowId, messageEventId: other.eventId });
  const supervision = await flow.workflow();
  assert.equal(supervision.step, 'supervise');
  assert.equal(supervision.status, 'active');
  assert.equal(supervision.requirements.length, 0);
  assert.equal(supervision.deferredMessages.length, 2);

  const { receipt } = await supervise(flow, checker, planId, artifactId);
  await approve(flow, receipt.nextHandoffId, planId, artifactId);
  assert.equal((await flow.workflow()).finalArtifact.id, artifactId);

  const note = '根据旧成果补充逐笔金额。';
  const revision = {
    workflowId, artifactVersion: artifactId, note, requestId: 'open-revision',
    deferredMessageIds: [first.deferredMessageId],
  };
  const opened = await flow.control('revise_completed_workflow', revision);
  const replayed = await flow.control('revise_completed_workflow', revision);
  assert.equal(replayed.replayed, true);
  assert.equal(opened.workflowId, replayed.workflowId);
  assert.notEqual(opened.workflowId, workflowId);
  assert.equal(opened.baseArtifactVersion, artifactId);
  const revised = await flow.workflow();
  assert.equal(revised.step, 'draft');
  assert.equal(revised.revisionHistory.length, 1);
  assert.equal(revised.revisionHistory[0].workflowId, workflowId);
  assert.equal(revised.revisionHistory[0].revisionWorkflowId, opened.workflowId);
  assert.equal(revised.revisionHistory[0].artifact.id, artifactId);
  assert.deepEqual(JSON.parse((await flow.evidence(artifactId)).contentPreview), original);
  const drafter = await flow.claim('codex', 'draft', opened.handoffId);
  assert.deepEqual(JSON.parse(await flow.read(drafter, artifactId)), original);
  assert.ok(drafter.context.body.includes(note));
  assert.equal(drafter.context.requirements.length, 1);
  assert.equal(drafter.context.requirements[0].text, sourceText);
  assert.equal(drafter.context.requirements[0].note, deferred.note);
  const nextDraft = await flow.snapshot(drafter, 'revision-draft.txt', 'Include both amounts from the source material.');
  const draftReceipt = await flow.finish(drafter, {
    evidenceIds: [nextDraft], requiredChecks: checks,
    result: { workflowRequirementIds: [drafter.context.requirements[0].requirementId] },
  });
  const reviewer = await flow.claim('antigravity', 'review', draftReceipt.nextHandoffId);
  const review = await flow.finish(reviewer, { draftVersion: nextDraft });
  const finalizer = await flow.claim('codex', 'finalize', review.nextHandoffId);
  const nextPlan = await flow.snapshot(finalizer, 'revision-plan.txt', 'Record 12 and 18 as separate amounts.');
  const finalized = await flow.finish(finalizer, { draftVersion: nextDraft, evidenceIds: [nextPlan] });
  const newExecutor = await flow.claim('deepseek', 'execute', finalized.nextHandoffId);
  const newResult = { ...original, amounts: [12, 18] };
  const nextResult = await deliver(flow, newExecutor, nextPlan, newResult);
  const newChecker = await flow.claim('antigravity', 'supervise', nextResult.receipt.nextHandoffId);
  const check = await supervise(flow, newChecker, nextPlan, nextResult.artifactId);
  await approve(flow, check.receipt.nextHandoffId, nextPlan, nextResult.artifactId, newResult);
  const completed = await flow.workflow();
  assert.equal(completed.finalArtifact.id, nextResult.artifactId);
  assert.equal(completed.revisionHistory[0].artifactVersion, artifactId);
  assert.deepEqual(JSON.parse((await flow.evidence(artifactId)).contentPreview), original);
  assert.deepEqual(JSON.parse((await flow.evidence(nextResult.artifactId)).contentPreview), newResult);
});

async function until(read, matches) {
  const deadline = Date.now() + 3000;
  let current = await read();
  while (!matches(current) && Date.now() < deadline) {
    await delay(25);
    current = await read();
  }
  assert.ok(matches(current), JSON.stringify(current));
  return current;
}

for (const stopConfirmed of [true, false]) {
  test(`managed writer waits for confirmed exit before handoff (runner confirmation: ${stopConfirmed})`, { timeout: 10000 }, async t => {
    const ready = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const runtimeEnded = Promise.withResolvers();
    let flow;
    const runner = {
      members: ['deepseek'],
      async run(job, hooks) {
        try {
          hooks.onStarted({ provider: 'local-workflow-acceptance' });
          const executor = await flow.claim('deepseek', 'execute', job.handoffId, job);
          await writeFile(join(job.workDir, 'partial.txt'), 'Local fixture wrote this file before it stopped.');
          hooks.signal.addEventListener('abort', aborted.resolve, { once: true });
          if (hooks.signal.aborted) aborted.resolve();
          ready.resolve(executor);
          await runtimeEnded.promise;
          return { state: 'cancelled', ...(stopConfirmed && { stopConfirmed }) };
        } catch (error) {
          ready.reject(error);
          return { state: 'unknown', reason: 'Local acceptance fixture failed.' };
        }
      },
    };
    t.after(() => runtimeEnded.resolve());
    flow = await fixture(t, { runner });
    await toExecution(flow);
    flow.dispatch();
    const executor = await ready.promise;
    const target = await flow.target();
    const result = await flow.control('return_workflow_stage', { ...target, step: 'finalize', note: 'A newer plan is needed.' });
    assert.equal(result.status, 'stopping');
    await aborted.promise;
    assert.equal((await flow.tryClaim('codex')).assignment, null);
    assert.match(await readFile(join(executor.run.workDir, 'partial.txt'), 'utf8'), /wrote this file/);
    runtimeEnded.resolve();
    if (!stopConfirmed) {
      await until(flow.workflow, state => state.pendingAdjustment?.state === 'reconciling');
      assert.equal((await flow.tryClaim('codex')).assignment, null);
      await flow.control('recover', { handoffId: target.handoffId, discardRunningClaim: true });
    }
    const finalization = await until(flow.workflow, state => state.step === 'finalize' && state.status === 'active');
    assert.equal(stageHandoffs(await flow.timeline(), 'finalize').length, 2);
    await flow.claim('codex', 'finalize', finalization.currentHandoffId);
  });
}
