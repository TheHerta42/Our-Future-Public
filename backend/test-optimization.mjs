import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startHub } from './server.mjs';

const assistantTokens = {
  codex: 'opt-codex-token-0001',
  antigravity: 'opt-antigravity-token-0002',
  deepseek: 'opt-deepseek-token-0003',
};

test('收件箱按事项隔离、操作者收件箱、工作流中断与晚到回执', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-optimization-'));
  let hub;
  t.after(async () => {
    try {
      await hub?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  hub = await startHub({
    filename: join(directory, 'hub.sqlite'),
    port: 0,
    operatorToken: 'opt-operator-token-9000',
    assistantTokens,
    frontendDir: null,
    demo: false,
  });
  const { store, execution } = hub;

  store.registerProject({
    projectId: 'opt-project',
    title: '优化验收项目',
    members: ['codex', 'antigravity', 'deepseek'],
  });
  const first = store.createTask({
    projectId: 'opt-project',
    taskId: 'task-one',
    title: '事项一',
    goal: '核对事项一的金额',
    initiator: 'user',
    currentOwner: 'antigravity',
  });
  store.createTask({
    projectId: 'opt-project',
    taskId: 'task-two',
    title: '事项二',
    goal: '与事项一无瓜的独立任务',
    initiator: 'user',
    currentOwner: 'antigravity',
  });

  const dispatched = store.send('opt-project', 'task-one', 'user', {
    requestId: 'opt-dispatch-1',
    kind: 'quick_dispatch',
    recipient: 'antigravity',
    text: '@Antigravity 请核对事项一的金额',
    expectedVersion: first.currentVersion,
    expectedRevision: first.revision,
  });
  const claim = execution.claimNext('opt-project', 'antigravity', {
    requestId: 'opt-claim-1',
    handoffId: dispatched.handoffId,
  });
  execution.finish('opt-project', 'antigravity', {
    requestId: 'opt-finish-1',
    handoffId: claim.handoffId,
    claimId: claim.claimId,
    inputVersion: claim.inputVersion,
    result: { total: 30 },
    summary: '合计 30。',
  });

  await t.test('成员收件箱按 (projectId, taskId, recipient) 隔离', () => {
    assert.equal(
      store.inbox('opt-project', 'antigravity', 'user', { taskId: 'task-one' }).length,
      1,
    );
    assert.equal(
      store.inbox('opt-project', 'antigravity', 'user', { taskId: 'task-two' }).length,
      0,
    );
  });

  await t.test('操作者「我的收件箱」只汇总待核对的回执', () => {
    const operatorEntries = store.inbox('opt-project', 'user', 'user', {
      taskId: 'task-one',
    });
    assert.equal(operatorEntries.length, 1);
    assert.equal(operatorEntries[0].recipient, 'user');
    assert.equal(operatorEntries[0].handoffId, dispatched.handoffId);
    assert.equal(operatorEntries[0].assignedTo, 'antigravity');
    assert.equal(operatorEntries[0].deliverTo, 'user');

    const detail = store.handoff('opt-project', 'user', dispatched.handoffId, 'user', {
      taskId: 'task-one',
    });
    assert.equal(detail.recipient, 'user');
    assert.equal(operatorEntries[0].submittedAt, detail.receipt.submittedAt);
    assert.equal(detail.receipt?.verifiedVersion, 'v1');
    assert.match(detail.receipt?.body ?? '', /30/);

    assert.throws(
      () => store.handoff('opt-project', 'user', dispatched.handoffId, 'user', { taskId: 'task-two' }),
      { status: 404 },
    );
    assert.equal(
      store.inbox('opt-project', 'user', 'user', { taskId: 'task-two' }).length,
      0,
    );

    // 成员之间互发的回执不能进入操作者队列，也不允许操作者收件箱越权打开。
    const memberTask = store.getTask('opt-project', 'task-one', 'user');
    const memberDispatch = store.send('opt-project', 'task-one', 'codex', {
      requestId: 'opt-member-dispatch-1',
      kind: 'assignment',
      sender: 'codex',
      recipient: 'antigravity',
      summary: '成员之间核对同一份表',
      body: '请Antigravity再独立核对一次，回执交回Codex。',
      expectedVersion: memberTask.currentVersion,
      expectedRevision: memberTask.revision,
    });
    const memberClaim = execution.claimNext('opt-project', 'antigravity', {
      requestId: 'opt-member-claim-1',
      handoffId: memberDispatch.handoffId,
    });
    execution.finish('opt-project', 'antigravity', {
      requestId: 'opt-member-finish-1',
      handoffId: memberClaim.handoffId,
      claimId: memberClaim.claimId,
      inputVersion: memberClaim.inputVersion,
      result: { note: '成员间回执' },
      summary: '成员间回执：仅供Codex。',
    });
    const directedReturn = store.inbox('opt-project', 'codex', 'user', { taskId: 'task-one' })
      .find(entry => entry.handoffId === memberDispatch.handoffId);
    assert.equal(directedReturn.assignedTo, 'antigravity');
    assert.equal(directedReturn.deliverTo, 'codex');
    assert.equal(store.handoff('opt-project', 'codex', memberDispatch.handoffId, 'user').receipt.deliverTo, 'codex');
    assert.ok(!store.inbox('opt-project', 'codex', 'codex').some(entry => entry.handoffId === memberDispatch.handoffId));
    assert.throws(() => store.handoff('opt-project', 'deepseek', memberDispatch.handoffId, 'deepseek'), { status: 404 });
    assert.equal(
      store.inbox('opt-project', 'user', 'user', { taskId: 'task-one' }).length,
      1,
    );
    assert.throws(
      () => store.handoff('opt-project', 'user', memberDispatch.handoffId, 'user', { taskId: 'task-one' }),
      { status: 404 },
    );
  });

  await t.test('中断后晚到回执只作追溯，不推进步骤也不自动定稿；可开始新一轮', () => {
    const roundTask = store.createTask({
      projectId: 'opt-project',
      taskId: 'task-workflow',
      title: '工作流事项',
      goal: '跑一轮工作流并中断',
      initiator: 'user',
      currentOwner: 'codex',
    });
    const started = execution.control('opt-project', 'task-workflow', 'user', {
      action: 'start_workflow',
      requestId: 'opt-start-1',
      expectedVersion: roundTask.currentVersion,
      expectedRevision: roundTask.revision,
      autoFinalize: true,
    });
    assert.equal(started.created, true);
    const roundClaim = execution.claimNext('opt-project', 'codex', {
      requestId: 'opt-claim-2',
      handoffId: started.handoffId,
    });
    const beforeInterrupt = store.getTask('opt-project', 'task-workflow', 'user');
    const interrupted = execution.control('opt-project', 'task-workflow', 'user', {
      action: 'interrupt',
      requestId: 'opt-interrupt-1',
      expectedVersion: beforeInterrupt.currentVersion,
      expectedRevision: beforeInterrupt.revision,
    });
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(execution.workflow('opt-project', 'task-workflow').status, 'interrupted');
    assert.equal(
      execution.workflowContext(execution.workflow('opt-project', 'task-workflow')).waitingInput,
      undefined,
    );

    // 进入「待操作者指示」后再提交补充要求并持久化
    const afterFirstInterrupt = store.getTask('opt-project', 'task-workflow', 'user');
    execution.control('opt-project', 'task-workflow', 'user', {
      action: 'interrupt',
      requestId: 'opt-interrupt-supplement-1',
      expectedVersion: afterFirstInterrupt.currentVersion,
      expectedRevision: afterFirstInterrupt.revision,
      operatorInput: '补充：请按 31 的新口径核对，并保留原始票据说明。',
    });
    assert.equal(
      execution.workflowContext(execution.workflow('opt-project', 'task-workflow')).waitingInput,
      '补充：请按 31 的新口径核对，并保留原始票据说明。',
    );

    const late = execution.finish('opt-project', 'codex', {
      requestId: 'opt-finish-2',
      handoffId: roundClaim.handoffId,
      claimId: roundClaim.claimId,
      inputVersion: roundClaim.inputVersion,
      result: { ok: true },
      summary: '中断后晚到的回执。',
    });
    assert.equal(late.accepted, false);
    assert.equal(late.status, 'historical');
    assert.equal(execution.workflow('opt-project', 'task-workflow').status, 'interrupted');
    assert.equal(
      JSON.parse(execution.workflow('opt-project', 'task-workflow').metadata).autoFinalizeReceipt,
      undefined,
    );

    const afterInterrupt = store.getTask('opt-project', 'task-workflow', 'user');
    assert.equal(afterInterrupt.status, 'paused');
    assert.equal(afterInterrupt.mode, 'workflow');

    const resumed = execution.control('opt-project', 'task-workflow', 'user', {
      action: 'resume',
      requestId: 'opt-resume-1',
      expectedVersion: afterInterrupt.currentVersion,
      expectedRevision: afterInterrupt.revision,
    });
    assert.equal(resumed.status, 'active');
    assert.equal(execution.workflow('opt-project', 'task-workflow').status, 'active');

    const beforeSecondInterrupt = store.getTask('opt-project', 'task-workflow', 'user');
    execution.control('opt-project', 'task-workflow', 'user', {
      action: 'interrupt',
      requestId: 'opt-interrupt-2',
      expectedVersion: beforeSecondInterrupt.currentVersion,
      expectedRevision: beforeSecondInterrupt.revision,
    });
    const afterSecondInterrupt = store.getTask('opt-project', 'task-workflow', 'user');

    const restarted = execution.control('opt-project', 'task-workflow', 'user', {
      action: 'start_workflow',
      requestId: 'opt-start-2',
      expectedVersion: afterSecondInterrupt.currentVersion,
      expectedRevision: afterSecondInterrupt.revision,
    });
    assert.equal(restarted.created, true);
    assert.equal(restarted.restarted, true);
    assert.equal(execution.workflow('opt-project', 'task-workflow').status, 'active');
    assert.equal(
      execution.workflowContext(execution.workflow('opt-project', 'task-workflow')).operatorInput,
      '补充：请按 31 的新口径核对，并保留原始票据说明。',
    );
    const firstHandoff = execution.getHandoff('opt-project', restarted.handoffId);
    assert.match(firstHandoff.body, /补充：请按 31 的新口径核对，并保留原始票据说明。/);
    assert.equal(execution.getHandoff('opt-project', started.handoffId).status, 'superseded');
    assert.throws(() => execution.control('opt-project', 'task-workflow', 'user', {
      action: 'resume', requestId: 'opt-previous-round-resume', handoffId: started.handoffId,
    }), { status: 409 });
  });

  await t.test('首次启动已暂停的日常事项时保留操作者暂停', () => {
    store.createTask({
      projectId: 'opt-project', taskId: 'task-paused-workflow',
      title: '已暂停的事项', initiator: 'user', currentOwner: 'codex',
    });
    execution.control('opt-project', 'task-paused-workflow', 'user', {
      action: 'pause', requestId: 'opt-pause-before-start',
    });
    const started = execution.control('opt-project', 'task-paused-workflow', 'user', {
      action: 'start_workflow', requestId: 'opt-start-after-pause',
    });
    assert.equal(started.created, true);
    assert.equal(store.getTask('opt-project', 'task-paused-workflow').status, 'paused');
    assert.equal(execution.getHandoff('opt-project', started.handoffId).status, 'queued');
  });

  await t.test('一轮结束后从日常发言再启用，Hub 创建第二轮', () => {
    const second = store.createTask({
      projectId: 'opt-project',
      taskId: 'task-second-round',
      title: '第二轮事项',
      goal: '完成一轮后从日常重新启用',
      initiator: 'user',
      currentOwner: 'codex',
    });
    const firstRound = execution.control('opt-project', 'task-second-round', 'user', {
      action: 'start_workflow',
      requestId: 'opt-round1-start',
      expectedVersion: second.currentVersion,
      expectedRevision: second.revision,
    });
    // 模拟第一轮已经结束：交接关闭、工作流 completed
    store.db.prepare(`UPDATE handoffs SET status='completed' WHERE project_id=? AND task_id=?`)
      .run('opt-project', 'task-second-round');
    store.db.prepare(`UPDATE execution_workflows SET status='completed' WHERE project_id=? AND task_id=?`)
      .run('opt-project', 'task-second-round');
    store.db.prepare(`UPDATE tasks SET status='completed' WHERE project_id=? AND task_id=?`)
      .run('opt-project', 'task-second-round');

    const completedTask = store.getTask('opt-project', 'task-second-round', 'user');
    store.send('opt-project', 'task-second-round', 'user', {
      requestId: 'opt-daily-between-rounds',
      kind: 'group',
      text: '日常发言：补充下一轮要求。',
      expectedVersion: completedTask.currentVersion,
      expectedRevision: completedTask.revision,
    });
    const afterDaily = store.getTask('opt-project', 'task-second-round', 'user');
    const secondRound = execution.control('opt-project', 'task-second-round', 'user', {
      action: 'start_workflow',
      requestId: 'opt-round2-start',
      expectedVersion: afterDaily.currentVersion,
      expectedRevision: afterDaily.revision,
      operatorInput: '第二轮按补充后的口径执行。',
    });
    assert.equal(secondRound.created, true);
    assert.equal(secondRound.restarted, true);
    assert.notEqual(secondRound.workflowId, firstRound.workflowId);
    assert.equal(execution.workflow('opt-project', 'task-second-round').status, 'active');
    const firstHandoff = execution.getHandoff('opt-project', secondRound.handoffId);
    assert.match(firstHandoff.body, /第二轮按补充后的口径执行。/);
  });

  await t.test('真实 Hub 证据链按材料给出不同结论，正文只列文件名时无具体说明', () => {
    const evidenceTask = store.createTask({
      projectId: 'opt-project',
      taskId: 'task-evidence',
      title: '证据链事项',
      goal: '验证证据链说明',
      initiator: 'user',
      currentOwner: 'antigravity',
    });
    for (const [id, name, text] of [
      ['ev-a', 'a.csv', 'amount\n30'],
      ['ev-b', 'b.csv', 'date\n2026-11-29'],
    ]) {
      store.publishEvidence({
        projectId: 'opt-project', taskId: 'task-evidence', inputVersion: 'v1',
        id, name, mediaType: 'text/csv', bytes: Buffer.from(text, 'utf8'),
      });
    }
    const described = store.send('opt-project', 'task-evidence', 'user', {
      requestId: 'opt-evidence-described',
      kind: 'assignment',
      recipient: 'antigravity',
      body: '第一份 a.csv 用于核对金额合计 30。\n第二份 b.csv 用于核对票据日期。',
      summary: '两份材料各支持一个结论',
      evidenceIds: ['ev-a', 'ev-b'],
      expectedVersion: evidenceTask.currentVersion,
      expectedRevision: evidenceTask.revision,
    });
    const describedDetail = store.handoff('opt-project', 'antigravity', described.handoffId);
    assert.match(describedDetail.evidence[0].summary, /金额合计 30/);
    assert.match(describedDetail.evidence[1].summary, /票据日期/);

    const latest = store.getTask('opt-project', 'task-evidence', 'user');
    const opaque = store.send('opt-project', 'task-evidence', 'user', {
      requestId: 'opt-evidence-opaque',
      kind: 'assignment',
      recipient: 'antigravity',
      body: '请按附件核对，具体用途见线下说明。',
      summary: '只有附件没有说明',
      evidenceIds: ['ev-a'],
      expectedVersion: latest.currentVersion,
      expectedRevision: latest.revision,
    });
    const opaqueDetail = store.handoff('opt-project', 'antigravity', opaque.handoffId);
    assert.equal(opaqueDetail.evidence[0].summary, undefined);

    const latestAgain = store.getTask('opt-project', 'task-evidence', 'user');
    const onlyName = store.send('opt-project', 'task-evidence', 'user', {
      requestId: 'opt-evidence-only-name',
      kind: 'assignment',
      recipient: 'antigravity',
      body: '见 a.csv。',
      summary: '正文只有文件名',
      evidenceIds: ['ev-a'],
      expectedVersion: latestAgain.currentVersion,
      expectedRevision: latestAgain.revision,
    });
    const onlyNameDetail = store.handoff('opt-project', 'antigravity', onlyName.handoffId);
    assert.equal(onlyNameDetail.evidence[0].summary, undefined);
  });

  await t.test('操作者确认的需求版本写回事项目标并递增修订号', () => {
    const before = store.getTask('opt-project', 'task-one', 'user');
    const updated = store.updateGoal('opt-project', 'task-one', 'user', {
      goal: '操作者确认后的新目标：核对金额并给出合计。',
    });
    assert.equal(updated.goal, '操作者确认后的新目标：核对金额并给出合计。');
    assert.ok(updated.revision > before.revision);
    assert.throws(
      () => store.updateGoal('opt-project', 'task-one', 'antigravity', { goal: '越权改写' }),
      { status: 403 },
    );
  });
});
