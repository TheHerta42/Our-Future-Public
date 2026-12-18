import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubExecution } from './execution.mjs';
import { mcpResponse } from './rpc.mjs';
import { ASSISTANTS, HubStore } from './store.mjs';
import { DESKTOP_MEMBERS } from './desktop-members.mjs';
import { TaskPermissions } from './task-permissions.mjs';
import { WorkBuddyDeliveries } from './workbuddy-deliveries.mjs';
import { DEFAULT_ROLES, STAGES } from './workflow.mjs';

const projectId = 'workflow-acceptance';
const taskId = 'ledger-acceptance';
const inputVersion = 'v1';
const checks = ['row-count', 'total'];

function setup(t, executionOptions) {
  const directory = mkdtempSync(join(tmpdir(), 'our-future-workflow-test-'));
  const dbPath = join(directory, 'hub.sqlite');
  const store = new HubStore(dbPath);
  t.after(() => {
    store.close();
    for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(path, { force: true });
    rmdirSync(directory);
  });
  const execution = new HubExecution(store, executionOptions);
  store.registerProject({ projectId, title: 'Workflow acceptance' });
  store.createTask({ projectId, taskId, title: 'Verify two ledger entries', goal: 'Verify the row count and total.' });

  function publish(id, name, mediaType, bytes) {
    store.publishEvidence({ projectId, taskId, inputVersion, id, name, mediaType, bytes });
    return id;
  }
  const inputId = publish('ledger-input', 'ledger-v1.csv', 'text/csv', 'amount\r\n12\r\n18\r\n');

  function mcp(member, name, parameters) {
    const response = mcpResponse({
      jsonrpc: '2.0',
      id: randomUUID(),
      method: 'tools/call',
      params: { name, arguments: { projectId, ...parameters } },
    }, { member }, store, execution);
    if (response.result?.isError) {
      const error = JSON.parse(response.result.content[0].text);
      throw Object.assign(new Error(error.message), { code: error.code });
    }
    assert.ok(response.result, JSON.stringify(response.error));
    return response.result.structuredContent;
  }

  function snapshot(assignment, name, mimeType, content) {
    const { id: evidenceId, sha256 } = mcp(assignment.member, 'submit_evidence', {
      ...assignment.scope, inputVersion, requestId: randomUUID(), name, mimeType, text: content,
    });
    assert.ok(evidenceId, 'MCP must return an immutable evidence ID');
    assert.match(sha256, /^[a-f0-9]{64}$/);
    return evidenceId;
  }

  function start(parameters = {}, requestId = randomUUID()) {
    return execution.control(projectId, taskId, 'user', {
      action: 'start_workflow', expectedVersion: inputVersion, requestId, evidenceIds: [inputId], ...parameters,
    });
  }

  function control(action, fields = {}) {
    return execution.control(projectId, taskId, 'user', {
      action, requestId: randomUUID(), expectedVersion: inputVersion,
      expectedRevision: store.getTask(projectId, taskId).revision, ...fields,
    });
  }

  function claim(member, expectedStep, expectedHandoffId, runId) {
    const claimed = mcp(member, 'claim_next', {
      requestId: randomUUID(), ...(expectedHandoffId && { handoffId: expectedHandoffId }), ...(runId && { runId }),
    });
    assert.ok(claimed.claimId, `${member} should receive ${expectedStep ?? 'daily'} work`);
    if (expectedHandoffId) assert.equal(claimed.handoffId, expectedHandoffId);
    const scope = { handoffId: claimed.handoffId, claimId: claimed.claimId };
    const context = mcp(member, 'read_context', scope);
    assert.equal(context.step, expectedStep);
    assert.equal(context.inputVersion, inputVersion);
    return { member, scope, context };
  }

  function finish(assignment, fields, requestId = randomUUID(), member = assignment.member) {
    return mcp(member, 'finish', {
      ...assignment.scope, requestId, inputVersion, result: { note: 'Provider-free workflow acceptance' }, ...fields,
    });
  }

  function read(assignment, evidenceId) {
    return mcp(assignment.member, 'read_evidence', { ...assignment.scope, evidenceId });
  }

  function workflowAssignments() {
    return store.db.prepare(`SELECT step,recipient,status FROM handoffs WHERE project_id=? AND task_id=?
      AND purpose='workflow' ORDER BY rowid`).all(projectId, taskId);
  }

  function countRuns() {
    const { pull, providers } = store.db.prepare(`SELECT
      COUNT(*) FILTER(WHERE source='pull') AS pull,
      COUNT(*) FILTER(WHERE source<>'pull') AS providers FROM execution_runs`).get();
    return { pull, providers };
  }

  return { store, execution, inputId, start, control, claim, snapshot, finish, read, workflowAssignments, countRuns };
}

for (const member of DESKTOP_MEMBERS) test(member + ' can receive explicitly paired formal roles and must finish all six receipt gates', t => {
  const flow = setup(t);
  const roles = Object.fromEntries(STAGES.map(step => [step, member]));
  assert.throws(() => flow.start({ roles }), { code: 'WORKBUDDY_WORKFLOW_UNAVAILABLE' });
  const pairs = (p, id, actor) => p === projectId && id === taskId && actor === member;
  flow.store.canAssignWorkBuddyWorkflow = pairs;
  flow.store.workBuddyPaired = (p, actor) => p === projectId && actor === member;
  const other = DESKTOP_MEMBERS.find(actor => actor !== member);
  assert.throws(() => flow.store.requireProject(projectId, other), { code: 'FORBIDDEN' });
  assert.throws(() => flow.start({ roles: { ...roles, approve: other } }), { code: 'WORKBUDDY_WORKFLOW_UNAVAILABLE' });
  const registered = [];
  flow.store.registerWorkBuddyWorkflowHandoff = (p,id,handoffId,actor) => {
    assert.ok(pairs(p,id,actor));
    registered.push(handoffId);
  };
  flow.start({ roles });
  assert.deepEqual(flow.store.projectMembers(projectId).sort(), [...ASSISTANTS].sort());
  assert.throws(() => flow.execution.claimNext(projectId,member,{ requestId: randomUUID() }), { code: 'member_required' });
  assert.equal(flow.execution.reserveDispatch(), null);
  assert.equal(flow.execution.reserveDispatch({ members: [member] }), null);
  for (const step of STAGES) {
    const job = flow.store.transaction(() => flow.execution.reserveDispatchInTransaction({ members: [member] }));
    assert.equal(job.handoffId, registered.at(-1));
    assert.equal(job.step,step);
    const claim = flow.store.transaction(() => flow.execution.claimNextInTransaction(projectId,member,job));
    const fields = { draft: { requiredChecks: ['check-total'] }, review: { draftVersion: 'frozen-draft' },
      finalize: { draftVersion: 'frozen-draft' }, execute: { planVersion: 'frozen-finalize' },
      supervise: { planVersion: 'frozen-finalize',artifactVersion: 'frozen-execute',passedChecks: ['check-total'] },
      approve: { planVersion: 'frozen-finalize',artifactVersion: 'frozen-execute' } }[step];
    const id = 'frozen-' + step;
    flow.store.publishEvidence({ projectId,taskId,inputVersion,id,name:step+'.txt',mediaType:'text/plain',bytes:'实际提交的 '+step+' 快照' });
    const body = { ...claim,...fields,requestId:randomUUID(),inputVersion,result:{ body:step },evidenceIds:[id] };
    if (step === 'supervise') assert.throws(() => flow.execution.finish(projectId,member,{ ...body,passedChecks:[] }),{ code:'WORKFLOW_CHECKS_PENDING' });
    const receipt = flow.execution.finish(projectId,member,body);
    assert.equal(receipt.accepted,true);
    flow.execution.endRun(job.runId,'ended',null);
  }
  assert.equal(registered.length,6);
  assert.equal(flow.execution.workflow(projectId,taskId).status,'completed');
  flow.store.workBuddyPaired = () => false;
  assert.equal(flow.store.inbox(projectId, member, 'user', { taskId }).length, 6);
  assert.throws(() => flow.store.inbox(projectId, other, 'user', { taskId }), { code: 'INBOX_NOT_FOUND' });
});

for (const member of DESKTOP_MEMBERS) test('losing the future ' + member + ' pairing saves the original receipt for operator release', t => {
  const flow = setup(t);
  let paired = true;
  flow.store.workBuddyPaired = (p, actor) => p === projectId && (actor !== member || paired);
  flow.store.canAssignWorkBuddyWorkflow = (p, id, actor) => id === taskId && flow.store.workBuddyPaired(p,actor);
  flow.store.registerWorkBuddyWorkflowHandoff = () => assert.fail('No desktop work should be dispatched');
  const start = flow.start({ roles: { review: member } });
  const draft = flow.claim(DEFAULT_ROLES.draft,'draft',start.handoffId);
  const evidence = flow.snapshot(draft,'draft.txt','text/plain','已完成的草案');
  paired = false;
  const receipt = flow.finish(draft,{ evidenceIds:[evidence] });
  assert.equal(receipt.accepted,true);
  assert.equal(receipt.nextHandoffId,null);
  assert.equal(flow.execution.workflow(projectId,taskId).status,'held');
  const held = flow.execution.workflowContext(flow.execution.workflow(projectId,taskId), { operator: true });
  assert.equal(held.heldDesktopMember, member);
  const scope = { workflowId:start.workflowId,handoffId:start.handoffId,receiptId:receipt.receiptId };
  assert.throws(() => flow.control('release_workflow_hold',scope),{ code:'WORKBUDDY_WORKFLOW_UNAVAILABLE' });
  flow.control('reassign',{ step:'review',recipient:'antigravity' });
  const released = flow.control('release_workflow_hold',scope);
  assert.equal(flow.claim('antigravity','review',released.nextHandoffId).context.workflow.draftVersion,evidence);
});

test('international desktop positions and local execution grants are mutually exclusive', async t => {
  const flow = setup(t);
  const permissions = new TaskPermissions({ store: flow.store, execution: flow.execution, protectedPaths: [] });
  const member = 'workbuddy-intl';
  flow.store.workBuddyPaired = (p, actor) => p === projectId && actor === member;
  flow.store.canAssignWorkBuddyWorkflow = (p,id,actor) => id === taskId && flow.store.workBuddyPaired(p,actor);
  const workflow = { roles: { supervise: member } };
  await assert.rejects(permissions.prepareCreation(projectId, { taskId: 'permission-fixture', workflow,
    executionPermissions: { workspaceToolPolicy: 'ask' } }), { code: 'WORKBUDDY_WORKFLOW_MANAGED' });
  await assert.rejects(permissions.prepareCreation(projectId, { taskId: 'permission-fixture',
    executionPermissions: { executor: member, projectWrite: true } }), { code: 'WORKBUDDY_DAILY_MANAGED' });
  flow.start(workflow);
  await assert.rejects(permissions.append(projectId, taskId, { workspaceToolPolicy: 'ask' }), { code: 'WORKBUDDY_WORKFLOW_MANAGED' });
  assert.deepEqual(permissions.snapshot(projectId,taskId).grants, []);
});

function pairedDesktop(flow) {
  const { store, execution } = flow;
  new TaskPermissions({ store, execution, protectedPaths: [] });
  store.db.exec('CREATE TABLE workbuddy_pairings(project_id TEXT PRIMARY KEY)');
  const pair = () => store.db.prepare('INSERT INTO workbuddy_pairings VALUES (?)').run(projectId);
  const revoke = () => store.db.prepare('DELETE FROM workbuddy_pairings WHERE project_id=?').run(projectId);
  pair();
  const deliveries = new WorkBuddyDeliveries(store, execution);
  const device = 'fixture-desktop';
  store.workBuddyPaired = p => Boolean(store.db.prepare('SELECT 1 FROM workbuddy_pairings WHERE project_id=?').get(p));
  store.canAssignWorkBuddyWorkflow = (p, id) => deliveries.workflowAvailability(p, id, store.workBuddyPaired(p)).canAssignWorkflow;
  store.registerWorkBuddyWorkflowHandoff = (p, id, h) => deliveries.registerWorkflow(p, id, h, device);
  const lease = () => deliveries.lease(projectId, taskId, device).delivery;
  const act = (scope, action, fields) => deliveries.act(projectId, { ...scope, requestId: randomUUID(), ...fields }, device, action);
  return { pair, revoke, lease, act };
}

for (const recipient of ['codex', 'workbuddy']) {
  test('revoked formal desktop turn can be retargeted with a fresh handoff to ' + recipient, t => {
    const flow = setup(t);
    const desktop = pairedDesktop(flow);
    const turn = flow.start({ roles: { draft: 'workbuddy' } });
    const original = desktop.lease();
    desktop.act(original, 'transition', { state: 'sending' });
    desktop.revoke();
    assert.equal(flow.execution.getHandoff(projectId, original.handoffId).status, 'paused');
    assert.throws(() => desktop.act(original, 'reply', { text: 'stale reply' }), { code: 'BRIDGE_DELIVERY_CLOSED' });
    if (recipient === 'workbuddy') {
      assert.throws(() => flow.control('retarget_workflow', { ...turn, recipient }), { code: 'WORKBUDDY_WORKFLOW_UNAVAILABLE' });
      desktop.pair();
      assert.equal(desktop.lease(), null);
    }
    const changed = flow.control('retarget_workflow', { ...turn, recipient });
    assert.notEqual(changed.nextHandoffId, original.handoffId);
    const current = recipient === 'workbuddy' ? desktop.lease() : flow.claim(recipient, 'draft', changed.nextHandoffId).scope;
    assert.equal(current.handoffId, changed.nextHandoffId);
    assert.notEqual(current.claimId, original.claimId);
    assert.throws(() => desktop.act(original, 'transition', { state: 'awaiting_reply' }), { code: 'BRIDGE_DELIVERY_CLOSED' });
  });
}

for (const interrupted of [false, true]) {
  test('a sent desktop stage requires an operator stop confirmation before retargeting' + (interrupted ? ' after interrupt and resume' : ''), t => {
    const flow = setup(t);
    const desktop = pairedDesktop(flow);
    const turn = flow.start({ roles: { draft: 'workbuddy' } });
    const original = desktop.lease();
    for (const state of ['sending', 'awaiting_reply']) desktop.act(original, 'transition', { state });
    if (interrupted) {
      flow.control('interrupt');
      assert.throws(() => flow.control('reassign', { handoffId: original.handoffId, recipient: 'codex' }), { code: 'workflow_retarget_unavailable' });
      flow.control('resume');
    }
    const pending = flow.control('retarget_workflow', { ...turn, recipient: 'codex' });
    assert.equal(pending.adjustmentState, 'reconciling');
    assert.equal(pending.nextHandoffId, null);
    assert.equal(flow.workflowAssignments().length, 1);
    assert.throws(() => flow.control('recover', { handoffId: original.handoffId }), { code: 'evidence_pending' });
    const changed = flow.control('recover', { handoffId: original.handoffId, discardRunningClaim: true });
    assert.equal(flow.claim('codex', 'draft', changed.nextHandoffId).scope.handoffId, changed.nextHandoffId);
    assert.throws(() => desktop.act(original, 'reply', { text: 'stale reply' }), { code: 'BRIDGE_DELIVERY_CLOSED' });
  });
}

function planToExecution(flow, { fast = false, executor = 'deepseek' } = {}) {
  const draft = flow.claim('codex', 'draft');
  const draftId = flow.snapshot(draft, 'draft.md', 'text/markdown', 'Verify both rows and sum their amounts.');
  const drafted = flow.finish(draft, { evidenceIds: [draftId], requiredChecks: checks, ...(fast && { authorizeAutoFinalize: true }) });

  const review = flow.claim('antigravity', 'review', drafted.nextHandoffId);
  assert.equal(review.context.workflow.draftVersion, draftId);
  assert.match(flow.read(review, draftId).text, /Verify both rows/);
  const reviewed = flow.finish(review, { draftVersion: draftId, outcome: fast ? 'no_objections' : 'complete' });
  if (fast) return { draftId, review, execution: flow.claim(executor, 'execute', reviewed.nextHandoffId), planId: draftId };

  const finalizer = flow.claim('codex', 'finalize', reviewed.nextHandoffId);
  const planId = flow.snapshot(finalizer, 'plan.md', 'text/markdown', 'Report the two amounts, the count, and their sum.');
  const finalized = flow.finish(finalizer, { draftVersion: draftId, evidenceIds: [planId] });
  return { draftId, review, execution: flow.claim(executor, 'execute', finalized.nextHandoffId), planId };
}

function publishResult(flow, assignment, result, planId, supervisor = 'antigravity') {
  const artifactId = flow.snapshot(assignment, 'summary.json', 'application/json', JSON.stringify(result));
  const receipt = flow.finish(assignment, { planVersion: planId, evidenceIds: [artifactId] });
  return { artifactId, supervision: flow.claim(supervisor, 'supervise', receipt.nextHandoffId) };
}

function calculateLedger(flow, assignment) {
  const [header, ...rows] = flow.read(assignment, flow.inputId).text.trim().split(/\r?\n/);
  assert.equal(header, 'amount');
  return { count: rows.length, total: rows.reduce((sum, amount) => sum + Number(amount), 0) };
}

function reviewAndApprove(flow, supervision, planId, artifactId) {
  const approvedChecks = flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks });
  const approver = flow.claim('codex', 'approve', approvedChecks.nextHandoffId);
  assert.equal(approver.context.workflow.artifactVersion, artifactId);
  assert.deepEqual(JSON.parse(flow.read(approver, artifactId).text), { count: 2, total: 30 });
  const completed = flow.finish(approver, { planVersion: planId, artifactVersion: artifactId });
  assert.equal(completed.accepted, true);
  assert.equal(completed.nextHandoffId, null);
  assert.equal(flow.store.getTask(projectId, taskId).status, 'completed');
}

function holdForDecision(flow, assignment, planId, artifactId, text) {
  const reportId = flow.snapshot(assignment, 'decision.md', 'text/markdown', text);
  const receipt = flow.finish(assignment, {
    planVersion: planId, artifactVersion: artifactId, outcome: 'decision', evidenceIds: [reportId],
  });
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.nextHandoffId, null);
  assert.equal(flow.store.getTask(projectId, taskId).status, 'needs_check');
  return reportId;
}

test('a private side question survives completed workflow stages and continues only its own handoff', t => {
  const flow = setup(t);
  const side = flow.store.send(projectId, taskId, 'user', {
    requestId: 'private-question', kind: 'assignment', visibility: 'private', recipient: 'antigravity', body: 'Review the private report.',
  });
  const cat = flow.claim('antigravity', null, side.handoffId);
  flow.start();
  const ref = flow.snapshot(cat, 'question.txt', 'text/plain', 'Private working material.');
  const asked = flow.finish(cat, { outcome: 'decision', result: { question: 'Include the private adjustment?' }, evidenceIds: [ref] });
  const { execution, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, execution, { count: 2, total: 30 }, planId);
  const inspected = flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks });
  flow.finish(flow.claim('codex', 'approve', inspected.nextHandoffId), { planVersion: planId, artifactVersion: artifactId });
  assert.equal(flow.execution.workflow(projectId, taskId).status, 'completed');
  const task = flow.store.getTask(projectId, taskId);
  assert.equal(task.status, 'needs_check');
  assert.equal(task.pendingHandoffDecisions[0].summary, 'Include the private adjustment?');
  const next = flow.control('resolve_handoff_decision', { handoffId: side.handoffId, receiptId: asked.receiptId, resolution: 'continue', note: 'Yes.' });
  const continued = flow.claim('antigravity', null, next.nextHandoffId);
  assert.deepEqual(continued.context.decisionReply.question, { question: 'Include the private adjustment?' });
  assert.deepEqual(continued.context.decisionReply.evidence.map(e => e.id), [ref]);
  assert.equal(flow.read(continued, ref).text, 'Private working material.');
  flow.finish(continued, { outcome: 'complete' });
  assert.equal(flow.store.getTask(projectId, taskId).status, 'completed');
  assert.equal(flow.execution.workflow(projectId, taskId).status, 'completed');
  assert.doesNotMatch(JSON.stringify(flow.store.timeline(projectId,taskId)), /private adjustment|Private working material|Yes\./);
});

test('next member receives three accepted public handoffs; inbox and timeline share the full public message', t => {
  const flow = setup(t);
  flow.start();
  const { execution, planId } = planToExecution(flow);
  assert.deepEqual(execution.context.workflow.recentChatter.map(item => item.stage), ['draft', 'review', 'finalize']);
  const artifact = flow.snapshot(execution, 'patch.diff', 'text/x-diff', '+updated');
  const publicText = '改动已验证。' + '甲'.repeat(650);
  const fields = { summary: publicText, planVersion: planId, evidenceIds: [artifact], result: { body: '仅限收件人的复核详情' } };
  const finish = flow.finish(execution, fields, 'finish-public');
  assert.equal(flow.finish(execution, fields, 'finish-public').receiptId, finish.receiptId);
  const supervisor = flow.claim('antigravity', 'supervise', finish.nextHandoffId);
  const chatter = supervisor.context.workflow.recentChatter;
  assert.deepEqual(chatter.map(item => item.stage), ['review', 'finalize', 'execute']);
  assert.equal(chatter.at(-1).message.length, 600);
  assert.equal(chatter.at(-1).receiptId, finish.receiptId);
  assert.equal(chatter.at(-1).memberName, 'DeepSeek');
  assert.doesNotMatch(JSON.stringify(chatter), /仅限收件人/);
  const events = flow.store.timeline(projectId, taskId).filter(event => event.eventType === 'receipt' && event.handoffId === finish.handoffId);
  assert.equal(events.length, 1);
  assert.equal(events[0].summary, publicText);
  assert.equal(events[0].receiptPreview.handoffMessage, publicText);
  assert.deepEqual(events[0].receiptPreview.transition, { action: 'advance', status: 'active', nextStage: 'supervise', nextMember: 'antigravity' });
  const detail = flow.store.handoff(projectId, 'deepseek', finish.handoffId);
  assert.equal(detail.receipt.body, fields.result.body);
  assert.equal(detail.receipt.handoffMessage, publicText);
  assert.deepEqual(detail.receipt.evidence.map(ref => ref.id), [artifact]);
  assert.doesNotMatch(JSON.stringify(events), /仅限收件人/);
  assert.deepEqual(flow.store.inbox(projectId, 'deepseek').find(entry => entry.handoffId === finish.handoffId).receiptPreview, events[0].receiptPreview);
});

test('private, stale and prior workflow handoffs cannot enter the new relay, including legacy reads', t => {
  const flow = setup(t);
  const first = flow.start();
  // Emulate a directed workflow handoff in old data.
  flow.store.db.prepare('UPDATE handoffs SET visible=0 WHERE handoff_id=?').run(first.handoffId);
  const draft = flow.claim('codex', 'draft');
  const draftId = flow.snapshot(draft, 'initial.md', 'text/markdown', '内容');
  flow.finish(draft, { summary: '私信内的交接摘要', evidenceIds: [draftId] });
  const review = flow.claim('antigravity', 'review');
  assert.deepEqual(review.context.workflow.recentChatter, []);
  assert.ok(!flow.store.timeline(projectId, taskId).some(event => event.summary.includes('私信内')));
  flow.control('interrupt');
  assert.equal(flow.finish(review, { draftVersion: draftId, summary: '过期回执' }).accepted, false);
  flow.start({}, 'new-round');
  const fresh = flow.claim('codex', 'draft');
  assert.deepEqual(fresh.context.workflow.recentChatter, []);
  const snapshot = flow.snapshot(fresh, 'new.md', 'text/markdown', '新一轮');
  const receipt = flow.finish(fresh, { summary: '已补上缺项。', evidenceIds: [snapshot] });
  // Simulate the stored representation before this feature and recover only this round's public summary.
  flow.store.db.prepare("UPDATE execution_workflows SET metadata=json_remove(metadata,'$.recentChatter')").run();
  flow.store.db.prepare('UPDATE handoff_receipts SET preview=NULL WHERE handoff_id=?').run(receipt.handoffId);
  const next = flow.claim('antigravity', 'review');
  assert.deepEqual(next.context.workflow.recentChatter.map(item => item.message), ['已补上缺项。']);
  assert.equal(flow.store.handoff(projectId, 'codex', receipt.handoffId).receipt.handoffMessage, '已补上缺项。');
  flow.store.publishEvidence({ projectId, taskId, inputVersion: 'v2', id: 'input2', name: 'input2.txt', mediaType: 'text/plain', bytes: 'v2' });
  flow.control('replace_version', { inputVersion: 'v2', evidenceIds: ['input2'] });
  assert.deepEqual(flow.execution.workflowContext(flow.execution.workflow(projectId, taskId)).recentChatter, []);
});

test('final reviewer can report a new failure after supervision passed; pending, failed, and passed stay distinct', t => {
  const flow = setup(t);
  flow.start();
  const { execution, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, execution, calculateLedger(flow, execution), planId);
  assert.throws(() => flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks,
    checkResults: [{ id: checks[0], status: 'pending', reason: '仍要复核重复数据' }] }), /未通过或待核验/);
  assert.equal(flow.execution.receiptHistory(projectId, supervision.scope.handoffId).length, 0);
  const supervised = flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks });
  const approver = flow.claim('codex', 'approve', supervised.nextHandoffId);
  const fields = { planVersion: planId, artifactVersion: artifactId,
    checkResults: [{ id: checks[0], status: 'failed', reason: '重复记录被多算了一次' }, { id: checks[1], status: 'pending' }] };
  assert.throws(() => flow.finish(approver, fields), /未通过或待核验/);
  const returned = flow.finish(approver, { ...fields, outcome: 'return', returnTo: 'execute', summary: '收到' });
  const detail = flow.store.handoff(projectId, 'codex', returned.handoffId).receipt;
  assert.equal(detail.handoffMessage, '本轮终审已退回修改，具体原因请看回执。');
  assert.deepEqual(detail.checkStats, { passed: 0, total: 2 });
  assert.deepEqual(detail.checks, [{ id: checks[0], status: 'failed', reason: '重复记录被多算了一次' }, { id: checks[1], status: 'pending' }]);
  assert.equal(detail.transition.nextMember, 'deepseek');
  const rework = flow.claim('deepseek', 'execute', returned.nextHandoffId);
  const corrected = publishResult(flow, rework, calculateLedger(flow, rework), planId);
  const partial = flow.finish(corrected.supervision, { planVersion: planId, artifactVersion: corrected.artifactId,
    outcome: 'return', returnTo: 'execute', checkResults: [
      { id: checks[0], status: 'passed', reason: '这次行数对齐' }, { id: checks[1], status: 'failed', reason: '总计仍有偏差' }] });
  assert.deepEqual(flow.store.handoff(projectId, 'antigravity', partial.handoffId).receipt.checkStats, { passed: 1, total: 2 });
});

test('six persisted workflow stages plus an in-flight daily claim, 0 provider runs and 1 workflow instance', t => {
  const flow = setup(t);
  const daily = flow.store.send(projectId, taskId, 'user', {
    requestId: 'create-daily-handoff', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'deepseek', body: 'Count the lines of the CSV.', evidenceIds: [flow.inputId],
  });
  const existingClaim = flow.claim('deepseek', null, daily.handoffId);
  const settings = { roles: { execute: 'antigravity', supervise: 'deepseek' } };
  const first = flow.start(settings, 'start-workflow');
  const replayed = flow.start(settings, 'start-workflow');
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.handoffId, first.handoffId);
  const repeated = flow.start(settings, 'start-workflow-again');
  assert.equal(repeated.created, false);
  assert.equal(repeated.workflowId, first.workflowId);
  assert.equal(flow.store.db.prepare('SELECT COUNT(*) AS count FROM execution_workflows').get().count, 1);
  assert.deepEqual(flow.workflowAssignments().map(item => item.step), ['draft']);
  assert.equal(flow.finish(existingClaim, { result: { count: 2 } }).accepted, true);

  const { execution: executor, planId } = planToExecution(flow, { executor: 'antigravity' });
  assert.equal(executor.context.workflow.planVersion, planId);
  const { supervision, artifactId } = publishResult(flow, executor, calculateLedger(flow, executor), planId, 'deepseek');
  assert.equal(supervision.context.workflow.planVersion, planId);
  reviewAndApprove(flow, supervision, planId, artifactId);

  assert.deepEqual(flow.workflowAssignments().map(item => [item.step, item.recipient, item.status]), [
    ['draft', 'codex', 'completed'], ['review', 'antigravity', 'completed'], ['finalize', 'codex', 'completed'],
    ['execute', 'antigravity', 'completed'], ['supervise', 'deepseek', 'completed'], ['approve', 'codex', 'completed'],
  ]);
  assert.deepEqual(flow.countRuns(), { pull: 7, providers: 0 });
  assert.deepEqual(flow.store.timeline(projectId, taskId)
    .filter(event => event.eventType === 'handoff').map(event => [event.workflowStage, event.recipient]), [
    ['draft', 'codex'], ['review', 'antigravity'], ['finalize', 'codex'],
    ['execute', 'antigravity'], ['supervise', 'deepseek'], ['approve', 'codex'],
  ]);
  assert.deepEqual(flow.store.timeline(projectId, taskId)
    .filter(event => event.eventType === 'status').map(event => event.activityPhase), [
    'working', 'done', 'reviewing', 'done', 'working', 'done',
    'working', 'done', 'reviewing', 'done', 'reviewing', 'done',
  ]);
  assert.deepEqual(flow.store.operatorNotices(0, 20).map(({ kind, summary }) => [kind, summary]), [
    ['done', 'Codex工作完毕'],
  ]);
});

test('a follow-up on a completed workflow waits for its original Codex session', t => {
  const flow = setup(t);
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, executor, calculateLedger(flow, executor), planId);
  reviewAndApprove(flow, supervision, planId, artifactId);

  const task = flow.store.getTask(projectId, taskId);
  const { handoffId } = flow.store.send(projectId, taskId, 'user', {
    kind: 'quick_dispatch', recipient: 'codex', requestId: randomUUID(), text: 'Explain the approved result.',
    expectedVersion: task.currentVersion, expectedRevision: task.revision,
  });
  assert.equal(flow.store.getTask(projectId, taskId).status, 'completed');
  const reserved = flow.execution.reserveDispatch({ handoffId });
  assert.equal(flow.execution.deferBusySession(reserved.runId), true);
  assert.equal(flow.store.getTask(projectId, taskId).dispatch.detail, 'provider_session_busy');
  assert.equal(flow.execution.reserveDispatch({ handoffId }), null);

  flow.store.db.prepare('UPDATE outbox SET updated_at=? WHERE handoff_id=?')
    .run(new Date(Date.now() - 121_000).toISOString(), handoffId);
  const resumed = flow.execution.reserveDispatch({ handoffId });
  const followup = flow.claim('codex', null, handoffId, resumed.runId);
  assert.equal(flow.finish(followup).accepted, true);
  assert.equal(flow.execution.workflow(projectId, taskId).status, 'completed');
  assert.equal(flow.workflowAssignments().length, 6);
});

test('missing check returns the artifact, a stale receipt stays historical, and the replacement completes', t => {
  const flow = setup(t);
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const { total } = calculateLedger(flow, executor);
  const original = publishResult(flow, executor, { total }, planId);
  assert.throws(() => flow.finish(original.supervision, {
    planVersion: planId, artifactVersion: original.artifactId, passedChecks: ['total'],
  }), { code: 'WORKFLOW_CHECKS_PENDING' });
  assert.equal(flow.workflowAssignments().some(item => item.step === 'approve'), false);

  const returnFields = {
    planVersion: planId, artifactVersion: original.artifactId, outcome: 'return', returnTo: 'execute',
    result: { reason: 'The result lacks the row count.' },
  };
  const returned = flow.finish(original.supervision, returnFields, 'return-missing-count');
  const replayed = flow.finish(original.supervision, returnFields, 'return-missing-count');
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.receiptId, returned.receiptId);
  assert.equal(replayed.nextHandoffId, returned.nextHandoffId);
  const retry = flow.claim('deepseek', 'execute', returned.nextHandoffId);
  const replacement = publishResult(flow, retry, calculateLedger(flow, retry), planId);
  const stale = flow.finish(original.supervision, {
    planVersion: planId, artifactVersion: original.artifactId, passedChecks: checks,
  });
  assert.equal(stale.status, 'historical');
  assert.equal(stale.accepted, false);
  assert.throws(() => flow.finish(replacement.supervision, {
    planVersion: planId, artifactVersion: replacement.artifactId, passedChecks: checks,
  }, randomUUID(), 'codex'), { code: 'wrong_recipient' });
  reviewAndApprove(flow, replacement.supervision, planId, replacement.artifactId);

  assert.deepEqual(flow.workflowAssignments().map(item => item.step), [
    'draft', 'review', 'finalize', 'execute', 'supervise', 'execute', 'supervise', 'approve',
  ]);
  assert.equal(flow.store.db.prepare('SELECT COUNT(*) AS count FROM execution_receipt_history WHERE accepted=0').get().count, 1);
  assert.deepEqual(flow.countRuns(), { pull: 8, providers: 0 });
});

test('authorized no-objections review records finalization with 5 claims and 0 provider runs', t => {
  const flow = setup(t);
  flow.start({ autoFinalize: true });
  const { execution: executor, planId, review } = planToExecution(flow, { fast: true });
  assert.equal(executor.context.workflow.planVersion, planId);
  assert.deepEqual(executor.context.workflow.requiredChecks, checks);
  const { authorization, review: recordedReview, fromReceiptId, finalizedAt } = executor.context.workflow.autoFinalizeReceipt;
  assert.equal(authorization.member, 'codex');
  assert.equal(authorization.draftVersion, planId);
  assert.equal(recordedReview.handoffId, review.scope.handoffId);
  assert.equal(recordedReview.outcome, 'no_objections');
  assert.ok(fromReceiptId && finalizedAt);
  const { supervision, artifactId } = publishResult(flow, executor, calculateLedger(flow, executor), planId);
  reviewAndApprove(flow, supervision, planId, artifactId);

  assert.deepEqual(flow.workflowAssignments().map(item => item.step), ['draft', 'review', 'execute', 'supervise', 'approve']);
  assert.deepEqual(flow.countRuns(), { pull: 5, providers: 0 });
});

test('repeated workflow returns raise one actionable notice when automatic progression stops', t => {
  const flow = setup(t);
  flow.start();
  const { execution, planId } = planToExecution(flow);
  const first = publishResult(flow, execution, { total: 30 }, planId);
  const sendBack = ({ artifactId, supervision }) => flow.finish(supervision, {
    planVersion: planId, artifactVersion: artifactId, outcome: 'return', returnTo: 'execute',
    result: { reason: 'Add the number of source rows to the result.' },
  });
  const returned = sendBack(first);
  assert.ok(returned.nextHandoffId);
  assert.deepEqual(flow.store.operatorNotices(0, 20), []);
  const retry = flow.claim('deepseek', 'execute', returned.nextHandoffId);
  const held = sendBack(publishResult(flow, retry, { total: 30 }, planId));
  assert.equal(held.nextHandoffId, null);
  const heldReceipt = flow.store.handoff(projectId, 'antigravity', held.handoffId).receipt;
  assert.match(heldReceipt.handoffMessage, /需要用户决定/);
  assert.deepEqual(heldReceipt.transition, { action: 'return', nextStage: 'execute', nextMember: 'user', status: 'needs_review' });
  const state = flow.execution.workflowContext(flow.execution.workflow(projectId, taskId), { operator: true });
  assert.equal(state.waitingReceiptId, heldReceipt.receiptId);
  assert.equal(flow.store.getTask(projectId, taskId).status, 'needs_check');
  assert.deepEqual(flow.store.operatorNotices(0, 20).map(({ kind, summary }) => [kind, summary]), [
    ['needs_attention', 'Antigravity等待人工处理'],
  ]);
});

test('operator resume forwards the newest accepted supervision report and note to the held stage', t => {
  const flow = setup(t);
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, executor, { total: 30 }, planId);
  const earlierReport = holdForDecision(flow, supervision, planId, artifactId, 'Request the original count check.');

  const firstResume = flow.control('resume');
  const firstRecheck = flow.claim('antigravity', 'supervise', firstResume.nextHandoffId);
  const original = flow.store.timeline(projectId, taskId).find(event => event.eventType === 'receipt'
    && event.handoffId === supervision.scope.handoffId);
  assert.equal(original.receiptPreview.decisionResolution, 'continue');
  assert.equal(flow.read(firstRecheck, earlierReport).text, 'Request the original count check.');
  const latestReport = holdForDecision(flow, firstRecheck, planId, artifactId, 'Count still requires a second check.');
  const note = 'Use the latest report and rerun the row-count check.';
  const resumed = flow.control('resume', { note });
  const recheck = flow.claim('antigravity', 'supervise', resumed.nextHandoffId);

  assert.ok(recheck.context.body.includes(note));
  assert.equal(flow.read(recheck, latestReport).text, 'Count still requires a second check.');
  assert.equal(recheck.context.evidence.some(evidence => evidence.id === earlierReport), false);
  assert.equal(recheck.context.workflow.planVersion, planId);
  assert.equal(recheck.context.workflow.artifactVersion, artifactId);
  assert.deepEqual(flow.workflowAssignments().slice(-3).map(({ step, recipient }) => [step, recipient]), [
    ['supervise', 'antigravity'], ['supervise', 'antigravity'], ['supervise', 'antigravity'],
  ]);
});

test('operator returns held supervision to execution and replaces only the selected daily assignment', t => {
  const flow = setup(t);
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const artifactIds = [
    flow.snapshot(executor, 'summary.json', 'application/json', JSON.stringify({ total: 30 })),
    flow.snapshot(executor, 'verification.md', 'text/markdown', 'The row-count check was skipped.'),
  ];
  const finished = flow.finish(executor, { planVersion: planId, evidenceIds: artifactIds });
  const supervision = flow.claim('antigravity', 'supervise', finished.nextHandoffId);
  const reportText = 'Add the missing row count and run the full check.';
  const reportId = holdForDecision(flow, supervision, planId, artifactIds[0], reportText);
  const priorReceipts = flow.store.db.prepare(`SELECT history.receipt_id,history.handoff_id,history.outcome,
    history.accepted,history.body,delivered.body AS delivered_body FROM execution_receipt_history history
    JOIN handoff_receipts delivered USING(handoff_id) ORDER BY history.rowid`);
  const receiptHistory = priorReceipts.all();

  const dailyText = 'Keep the revised summary in JSON.';
  const dailyEvidenceId = 'requested-format';
  flow.store.publishEvidence({ projectId, taskId, inputVersion, id: dailyEvidenceId, name: 'format.md',
    mediaType: 'text/markdown', bytes: 'Use fields count and total.' });
  const selected = flow.store.send(projectId, taskId, 'user', {
    requestId: 'daily-execution-followup', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'deepseek', body: dailyText, evidenceIds: [dailyEvidenceId],
  });
  const untouched = flow.store.send(projectId, taskId, 'user', {
    requestId: 'daily-codex-followup', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'codex', body: 'Review the wording of the future summary.',
  });
  const snapshot = flow.store.getTask(projectId, taskId);
  assert.ok(snapshot.allowedActions.includes('return_to_execute'));
  assert.deepEqual(snapshot.workflowDecisionQueuedHandoffs, [{ handoffId: selected.handoffId, summary: dailyText }]);
  assert.throws(() => flow.control('return_to_execute', {
    expectedRevision: snapshot.revision - 1, replaceHandoffId: selected.handoffId,
  }), { code: 'task_changed' });
  assert.throws(() => flow.control('return_to_execute', { replaceHandoffId: untouched.handoffId }), {
    code: 'replacement_handoff_unavailable',
  });
  assert.equal(flow.store.getTask(projectId, taskId).status, 'needs_check');
  assert.deepEqual(priorReceipts.all(), receiptHistory);

  const note = 'Apply the fixes and rerun the checks.';
  const returnRequest = {
    requestId: 'return-held-supervision', expectedRevision: snapshot.revision, replaceHandoffId: selected.handoffId, note,
  };
  const returned = flow.control('return_to_execute', returnRequest);
  assert.equal(returned.step, 'execute');
  assert.equal(returned.replacedHandoffId, selected.handoffId);
  assert.equal(flow.store.handoff(projectId, 'antigravity', supervision.scope.handoffId).receipt.decisionResolution, 'return_to_execute');
  assert.equal(flow.store.getTask(projectId, taskId).allowedActions.includes('return_to_execute'), false);
  const replayed = flow.control('return_to_execute', returnRequest);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.nextHandoffId, returned.nextHandoffId);
  const dispatch = flow.store.db.prepare(`SELECT h.status,o.state FROM handoffs h JOIN outbox o USING(handoff_id) WHERE handoff_id=?`);
  assert.deepEqual({ ...dispatch.get(selected.handoffId) }, { status: 'superseded', state: 'cancelled' });
  assert.deepEqual({ ...dispatch.get(untouched.handoffId) }, { status: 'queued', state: 'queued' });

  const retry = flow.claim('deepseek', 'execute', returned.nextHandoffId);
  assert.equal(retry.context.workflow.planVersion, planId);
  assert.ok(retry.context.body.includes(dailyText));
  assert.ok(retry.context.body.includes(note));
  const evidenceIds = new Set(retry.context.evidence.map(evidence => evidence.id));
  for (const evidenceId of [flow.inputId, planId, ...artifactIds, reportId, dailyEvidenceId]) {
    assert.ok(evidenceIds.has(evidenceId), `The replacement must include evidence ${evidenceId}`);
  }
  assert.equal(flow.read(retry, reportId).text, reportText);
  assert.deepEqual(priorReceipts.all(), receiptHistory);
  assert.deepEqual(flow.workflowAssignments().slice(-3).map(({ step }) => step), ['execute', 'supervise', 'execute']);
});

test('legacy decisions recover from accepted controls, even when the next question is still pending', t => {
  const flow = setup(t);
  const started = flow.start();
  const initial = flow.claim('codex', 'draft', started.handoffId);
  const old = flow.finish(initial, { outcome: 'decision', summary: '第一条问题' });
  const continued = flow.control('resume');
  const second = flow.claim('codex', 'draft', continued.nextHandoffId);
  const current = flow.finish(second, { outcome: 'decision', summary: '第二条问题' });
  const originalPreview = () => flow.store.handoff(projectId, 'codex', old.handoffId).receipt;

  flow.store.db.prepare('UPDATE handoff_receipts SET preview=NULL WHERE handoff_id=?').run(old.handoffId);
  new HubExecution(flow.store);
  assert.equal(originalPreview().decisionResolution, 'continue');
  assert.equal(originalPreview().handoffMessage, '第一条问题');
  assert.equal(flow.store.handoff(projectId, 'codex', current.handoffId).receipt.decisionResolution, undefined);

  flow.store.db.prepare('UPDATE handoff_receipts SET preview=NULL WHERE handoff_id=?').run(old.handoffId);
  flow.store.db.prepare("DELETE FROM operations WHERE kind='control:resume'").run();
  new HubExecution(flow.store);
  assert.equal(originalPreview().decisionResolution, undefined);
});

test('operator can return a held final approval to the execution owner without replacing a daily assignment', t => {
  const flow = setup(t);
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, executor, calculateLedger(flow, executor), planId);
  const reviewed = flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks });
  const approver = flow.claim('codex', 'approve', reviewed.nextHandoffId);
  assert.throws(() => flow.control('return_to_execute'), { code: 'WORKFLOW_RETURN_NOT_AVAILABLE' });
  const reportId = holdForDecision(flow, approver, planId, artifactId, 'The source amounts need a second reconciliation.');

  const returned = flow.control('return_to_execute');
  const retry = flow.claim('deepseek', 'execute', returned.nextHandoffId);
  assert.equal(retry.context.workflow.planVersion, planId);
  assert.equal(flow.read(retry, reportId).text, 'The source amounts need a second reconciliation.');
  assert.deepEqual(flow.workflowAssignments().slice(-3).map(({ step }) => step), ['supervise', 'approve', 'execute']);
});

test('explicit workflow decisions can dispatch at the automatic start cap without consuming it', t => {
  const flow = setup(t, { maximumAutomaticStarts: 1 });
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);
  const { supervision, artifactId } = publishResult(flow, executor, { total: 30 }, planId);
  holdForDecision(flow, supervision, planId, artifactId, 'Check the row count.');

  function reserveAndClaim(handoffId, member, step) {
    const job = flow.execution.reserveDispatch({ handoffId });
    assert.equal(job?.handoffId, handoffId, 'The scheduler should reserve this exact handoff');
    flow.execution.markStarted(job.runId, { provider: 'budget-fixture' });
    return { runId: job.runId, assignment: flow.claim(member, step, handoffId, job.runId) };
  }

  const firstResume = reserveAndClaim(flow.control('resume').nextHandoffId, 'antigravity', 'supervise');
  const ordinary = flow.store.send(projectId, taskId, 'user', {
    requestId: 'ordinary-automatic-work', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'codex', body: 'Review the original ledger format.',
  });
  const regular = reserveAndClaim(ordinary.handoffId, 'codex', null);
  assert.equal(flow.finish(regular.assignment, {}).accepted, true);
  flow.execution.markDispatchEnded(regular.runId, { state: 'completed' });
  holdForDecision(flow, firstResume.assignment, planId, artifactId, 'The count still needs checking.');
  flow.execution.markDispatchEnded(firstResume.runId, { state: 'completed' });

  const secondResume = reserveAndClaim(flow.control('resume').nextHandoffId, 'antigravity', 'supervise');
  holdForDecision(flow, secondResume.assignment, planId, artifactId, 'Return the incomplete result.');
  flow.execution.markDispatchEnded(secondResume.runId, { state: 'completed' });

  reserveAndClaim(flow.control('return_to_execute').nextHandoffId, 'deepseek', 'execute');
  const overBudget = flow.store.send(projectId, taskId, 'user', {
    requestId: 'ordinary-over-budget', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'codex', body: 'Review the future revised ledger.',
  });
  assert.equal(flow.execution.reserveDispatch({ handoffId: overBudget.handoffId }), null);
  assert.equal(flow.store.getTask(projectId, taskId).dispatch?.detail, 'dispatch_budget_paused');
});

function budgetPausedSupervision(t) {
  const flow = setup(t, { maximumAutomaticStarts: 1 });
  flow.start();
  const { execution: executor, planId } = planToExecution(flow);

  const ordinary = flow.store.send(projectId, taskId, 'user', {
    requestId: 'consume-automatic-start', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'codex', body: 'Review the original ledger format.',
  });
  const regular = flow.execution.reserveDispatch({ handoffId: ordinary.handoffId });
  assert.equal(regular?.handoffId, ordinary.handoffId);
  flow.execution.markStarted(regular.runId, { provider: 'budget-fixture' });
  const assigned = flow.claim('codex', null, ordinary.handoffId, regular.runId);
  assert.equal(flow.finish(assigned, {}).accepted, true);
  flow.execution.markDispatchEnded(regular.runId, { state: 'completed' });

  const artifactId = flow.snapshot(executor, 'summary.json', 'application/json', JSON.stringify({ count: 2, total: 30 }));
  const { nextHandoffId: handoffId } = flow.finish(executor, { planVersion: planId, evidenceIds: [artifactId] });
  assert.ok(handoffId);
  assert.equal(flow.execution.reserveDispatch({ handoffId }), null);
  return { flow, handoffId, planId, artifactId };
}

test('one-time operator start consumes a single attempt and leaves the next workflow step subject to the cap', t => {
  const { flow, handoffId, planId, artifactId } = budgetPausedSupervision(t);
  const paused = flow.store.getTask(projectId, taskId);
  assert.equal(paused.dispatch?.handoffId, handoffId);
  assert.equal(paused.dispatch?.detail, 'dispatch_budget_paused');
  assert.equal(paused.dispatch?.canStartOnce, true);
  assert.ok(paused.allowedActions.includes('start_once'));
  assert.throws(() => flow.control('start_once', { handoffId, expectedRevision: paused.revision - 1 }), { code: 'task_changed' });

  const request = { requestId: 'approve-exact-attempt', expectedRevision: paused.revision, handoffId };
  const queued = flow.control('start_once', request);
  assert.equal(queued.handoffId, handoffId);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.automatic, true);
  assert.equal(queued.startOnceAfterAttempts, 0);

  const sibling = flow.store.send(projectId, taskId, 'user', {
    requestId: 'ordinary-sibling-during-permit', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'codex', body: 'Review the ledger presentation after verification.',
  });
  const siblingState = () => flow.store.db.prepare('SELECT state,attempts FROM outbox WHERE handoff_id=?').get(sibling.handoffId);
  assert.equal(flow.execution.reserveDispatch({ handoffId: sibling.handoffId }), null);
  assert.deepEqual({ ...siblingState() }, { state: 'queued', attempts: 0 });

  const first = flow.execution.reserveDispatch({ handoffId });
  assert.equal(first?.handoffId, handoffId);
  assert.equal(flow.execution.reserveDispatch({ handoffId }), null);
  flow.execution.markDispatchFailed(first.runId, 'provider_authentication_required');
  assert.equal(flow.control('start_once', request).replayed, true);
  flow.control('retry_dispatch', { handoffId });
  assert.equal(flow.execution.reserveDispatch({ handoffId }), null, 'Retry cannot reuse a consumed one-time grant');
  assert.equal(flow.store.getTask(projectId, taskId).dispatch?.detail, 'dispatch_budget_paused');

  const grantedAgain = flow.control('start_once', { handoffId });
  assert.equal(grantedAgain.startOnceAfterAttempts, 1);
  const second = flow.execution.reserveDispatch({ handoffId });
  assert.equal(second?.handoffId, handoffId);
  assert.notEqual(second.runId, first.runId);
  flow.execution.markStarted(second.runId, { provider: 'budget-fixture' });
  const reserved = flow.store.db.prepare('SELECT source,metadata FROM execution_runs WHERE run_id=?').get(second.runId);
  assert.equal(reserved.source, 'automatic');
  assert.equal(JSON.parse(reserved.metadata).operatorStartOnce, true);
  assert.equal(flow.execution.reserveDispatch({ handoffId: sibling.handoffId }), null);
  assert.deepEqual({ ...siblingState() }, { state: 'queued', attempts: 0 });
  const supervisor = flow.claim('antigravity', 'supervise', handoffId, second.runId);
  const { nextHandoffId } = flow.finish(supervisor, {
    planVersion: planId, artifactVersion: artifactId, passedChecks: checks,
  });
  flow.execution.markDispatchEnded(second.runId, { state: 'completed' });

  assert.ok(nextHandoffId);
  assert.equal(flow.execution.reserveDispatch({ handoffId: nextHandoffId }), null);
  const nextIssue = flow.store.getTask(projectId, taskId).dispatch;
  assert.equal(nextIssue?.handoffId, nextHandoffId);
  assert.equal(nextIssue?.detail, 'dispatch_budget_paused');
});

test('operator can start a legacy budget retry while an intentionally manual assignment stays excluded', t => {
  const { flow, handoffId } = budgetPausedSupervision(t);
  const retried = flow.control('retry_dispatch', { handoffId });
  assert.equal(retried.status, 'queued');
  assert.equal(retried.automatic, false);
  assert.equal(flow.execution.reserveDispatch({ handoffId }), null);

  const manual = flow.store.transaction(() => flow.store.sendInTransaction(projectId, taskId, 'user', {
    requestId: 'manual-only-check', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'antigravity', body: 'Check another ledger only when manually claimed.', automatic: false,
  }));
  const legacy = flow.store.getTask(projectId, taskId);
  assert.equal(legacy.dispatch?.handoffId, handoffId);
  assert.equal(legacy.dispatch?.canStartOnce, true);
  assert.equal(legacy.dispatch?.canRetry, false);
  assert.ok(legacy.allowedActions.includes('start_once'));
  assert.throws(() => flow.control('start_once', { handoffId: manual.handoffId }), { status: 409 });
  assert.equal(flow.execution.reserveDispatch({ handoffId: manual.handoffId }), null);

  const queued = flow.control('start_once', { handoffId });
  assert.equal(queued.handoffId, handoffId);
  assert.equal(queued.startOnceAfterAttempts, 0);
  const job = flow.execution.reserveDispatch({ handoffId });
  assert.equal(job?.handoffId, handoffId);
  assert.equal(flow.execution.reserveDispatch({ handoffId: manual.handoffId }), null);
  assert.equal(flow.execution.runsFor(projectId, taskId).filter(run => run.handoffId === manual.handoffId).length, 0);
});

function addBudgetFixtureAssignment(flow, requestId, assignedTask = taskId, recipient = 'codex') {
  return flow.store.send(projectId, assignedTask, 'user', {
    requestId, expectedVersion: inputVersion, kind: 'assignment', recipient,
    body: 'Check the source amounts against the ledger.',
  }).handoffId;
}

function finishBudgetFixtureRun(flow, run) {
  flow.execution.markStarted(run.runId, { provider: 'budget-fixture' });
  const claim = flow.execution.claimNext(projectId, run.recipient, {
    handoffId: run.handoffId, runId: run.runId, requestId: randomUUID(),
  });
  assert.ok(claim?.claimId);
  const receipt = flow.execution.finish(projectId, run.recipient, {
    handoffId: run.handoffId, claimId: claim.claimId, inputVersion, requestId: randomUUID(), result: { checked: true },
  });
  assert.equal(receipt.accepted, true);
  flow.execution.markDispatchEnded(run.runId, { state: 'completed' });
}

test('renewing automatic allowance requeues only this task and keeps the cap, prior runs, and receipts', t => {
  const { flow, handoffId: legacyId, planId, artifactId } = budgetPausedSupervision(t);
  assert.equal(flow.control('retry_dispatch', { handoffId: legacyId }).automatic, false);
  const pausedId = addBudgetFixtureAssignment(flow, 'also-budget-paused');
  assert.equal(flow.execution.reserveDispatch({ handoffId: pausedId }), null);

  const otherTask = 'separate-ledger';
  flow.store.createTask({ projectId, taskId: otherTask, title: 'Separate ledger', goal: 'Check a different ledger.' });
  const otherUsedSlot = addBudgetFixtureAssignment(flow, 'other-ledger-charge', otherTask, 'deepseek');
  const otherRun = flow.execution.reserveDispatch({ handoffId: otherUsedSlot });
  assert.equal(otherRun?.handoffId, otherUsedSlot);
  finishBudgetFixtureRun(flow, otherRun);
  const otherPausedId = addBudgetFixtureAssignment(flow, 'other-ledger-paused', otherTask, 'deepseek');
  assert.equal(flow.execution.reserveDispatch({ handoffId: otherPausedId }), null);

  const manual = flow.store.transaction(() => flow.store.sendInTransaction(projectId, taskId, 'user', {
    requestId: 'still-manual', expectedVersion: inputVersion, kind: 'assignment',
    recipient: 'deepseek', body: 'Do this check only after manually claiming it.', automatic: false,
  }));
  const previousRuns = flow.store.db.prepare('SELECT * FROM execution_runs ORDER BY rowid');
  const previousReceipts = flow.store.db.prepare('SELECT * FROM execution_receipt_history ORDER BY rowid');
  const deliveredReceipts = flow.store.db.prepare('SELECT * FROM handoff_receipts ORDER BY rowid');
  const savedRuns = previousRuns.all();
  const savedReceipts = previousReceipts.all();
  const savedDeliveries = deliveredReceipts.all();
  const savedOtherTask = flow.store.getTask(projectId, otherTask);
  const paused = flow.store.getTask(projectId, taskId);
  assert.ok(paused.allowedActions.includes('reset_automatic_budget'));
  assert.throws(() => flow.control('reset_automatic_budget', { expectedRevision: paused.revision - 1 }), { code: 'task_changed' });
  const request = { requestId: 'start-new-ledger-budget', expectedRevision: paused.revision };
  const first = flow.control('reset_automatic_budget', request);
  assert.equal(first.taskId, taskId);
  assert.equal(first.automaticStartLimit, 1);
  assert.ok(first.automaticBudgetGeneration);
  assert.deepEqual(new Set(first.requeuedHandoffIds), new Set([legacyId, pausedId]));
  assert.deepEqual(previousRuns.all(), savedRuns);
  assert.deepEqual(previousReceipts.all(), savedReceipts);
  assert.deepEqual(deliveredReceipts.all(), savedDeliveries);
  assert.deepEqual(flow.store.getTask(projectId, otherTask), savedOtherTask);
  assert.equal(flow.execution.reserveDispatch({ handoffId: otherPausedId }), null);
  assert.equal(flow.store.getTask(projectId, otherTask).dispatch?.detail, 'dispatch_budget_paused');
  flow.execution.control(projectId, otherTask, 'user', {
    action: 'retry_dispatch', requestId: 'keep-other-task-cap', handoffId: otherPausedId, expectedVersion: inputVersion,
  });
  const otherProbe = addBudgetFixtureAssignment(flow, 'other-ledger-still-capped', otherTask, 'deepseek');
  assert.equal(flow.execution.reserveDispatch({ handoffId: otherProbe }), null);
  assert.equal(flow.store.getTask(projectId, otherTask).dispatch?.handoffId, otherProbe);
  assert.equal(flow.execution.reserveDispatch({ handoffId: manual.handoffId }), null);

  const resumed = flow.execution.reserveDispatch({ handoffId: legacyId });
  assert.equal(resumed?.handoffId, legacyId);
  flow.execution.markStarted(resumed.runId, { provider: 'budget-fixture' });
  const supervision = flow.claim('antigravity', 'supervise', legacyId, resumed.runId);
  assert.equal(flow.finish(supervision, { planVersion: planId, artifactVersion: artifactId, passedChecks: checks }).accepted, true);
  flow.execution.markDispatchEnded(resumed.runId, { state: 'completed' });
  assert.equal(flow.execution.reserveDispatch({ handoffId: pausedId }), null);
  assert.equal(flow.store.getTask(projectId, taskId).dispatch?.detail, 'dispatch_budget_paused');

  const replay = flow.control('reset_automatic_budget', request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.automaticBudgetGeneration, first.automaticBudgetGeneration);
  assert.equal(flow.execution.reserveDispatch({ handoffId: pausedId }), null, 'Replaying the reset must not refill the spent allowance');
  const second = flow.control('reset_automatic_budget');
  assert.ok(second.automaticBudgetGeneration);
  assert.notEqual(second.automaticBudgetGeneration, first.automaticBudgetGeneration);
  assert.deepEqual(second.requeuedHandoffIds, [pausedId]);
  assert.equal(flow.execution.reserveDispatch({ handoffId: pausedId })?.handoffId, pausedId);
});

test('renewing allowance preserves a pending one-time start and a genuine supervision decision', t => {
  const { flow, handoffId, planId, artifactId } = budgetPausedSupervision(t);
  flow.control('start_once', { handoffId });
  const renewed = flow.control('reset_automatic_budget');
  assert.deepEqual(renewed.requeuedHandoffIds, []);

  const oneTime = flow.execution.reserveDispatch({ handoffId });
  assert.equal(oneTime?.handoffId, handoffId);
  flow.execution.markStarted(oneTime.runId, { provider: 'budget-fixture' });
  const supervisor = flow.claim('antigravity', 'supervise', handoffId, oneTime.runId);
  const ordinaryId = addBudgetFixtureAssignment(flow, 'ordinary-after-one-time-start');
  const ordinary = flow.execution.reserveDispatch({ handoffId: ordinaryId });
  assert.equal(ordinary?.handoffId, ordinaryId, 'The one-time start must not consume the renewed cap');
  finishBudgetFixtureRun(flow, ordinary);

  holdForDecision(flow, supervisor, planId, artifactId, 'An operator must decide how to proceed.');
  flow.execution.markDispatchEnded(oneTime.runId, { state: 'completed' });
  const held = flow.execution.workflow(projectId, taskId);
  const assignments = flow.workflowAssignments();
  const pending = addBudgetFixtureAssignment(flow, 'queued-during-review');
  const afterDecision = flow.control('reset_automatic_budget');
  assert.ok(afterDecision.automaticBudgetGeneration);
  assert.notEqual(afterDecision.automaticBudgetGeneration, renewed.automaticBudgetGeneration);
  assert.deepEqual(afterDecision.requeuedHandoffIds, []);
  assert.equal(flow.store.getTask(projectId, taskId).status, 'needs_check');
  assert.deepEqual(flow.execution.workflow(projectId, taskId), held);
  assert.deepEqual(flow.workflowAssignments(), assignments);
  assert.equal(flow.execution.reserveDispatch({ handoffId: pending }), null);
});

test('a provider started late after an allowance reset stays in its reserved generation', t => {
  const flow = setup(t, { maximumAutomaticStarts: 1 });
  const oldId = addBudgetFixtureAssignment(flow, 'reservation-before-renewal');
  const oldRun = flow.execution.reserveDispatch({ handoffId: oldId });
  assert.equal(oldRun?.handoffId, oldId);
  flow.control('reset_automatic_budget');
  finishBudgetFixtureRun(flow, oldRun);

  const newId = addBudgetFixtureAssignment(flow, 'reservation-after-renewal');
  const newRun = flow.execution.reserveDispatch({ handoffId: newId });
  assert.equal(newRun?.handoffId, newId);
  finishBudgetFixtureRun(flow, newRun);
  const cappedId = addBudgetFixtureAssignment(flow, 'next-reservation-exceeds-cap');
  assert.equal(flow.execution.reserveDispatch({ handoffId: cappedId }), null);
  assert.equal(flow.store.getTask(projectId, taskId).dispatch?.detail, 'dispatch_budget_paused');
});
