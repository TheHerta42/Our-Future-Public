import { describe, expect, it } from 'vitest';
import { normalizeExecutionRun, normalizeInboxEntry, normalizeTask, normalizeTimelineEvent } from '../api/normalize';
import type { PublicTimelineEvent, TaskSummary, WorkflowInfo } from '../types/hub';
import {
  adoptLateDraft,
  confirmRequirement,
  createRequirementState,
  editRequirementDraft,
  isAcknowledgementMessage,
  isToolRecord,
  isWorkflowInterrupted,
  markTidyRequested,
  mergeTimelineEvents,
  nativeRunAwaitingClaim,
  receiveTidyDraft,
  statusRailLabel,
} from './optimizations';

function event(patch: Partial<PublicTimelineEvent>): PublicTimelineEvent {
  return {
    eventId: patch.eventId ?? 'e1',
    projectId: 'p',
    taskId: 't',
    eventType: 'message',
    sender: 'user',
    summary: '',
    status: 'info',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

describe('群聊状态合并', () => {
  it('保留 Hub 公开的终止说明', () => {
    for (const status of ['reconciling', 'failed']) {
      const item = normalizeTimelineEvent(event({ eventType: 'status', activityPhase: 'waiting',
        sender: 'antigravity', summary: 'Antigravity 报告本轮因错误终止。' }))!;
      const received = normalizeTimelineEvent({ ...item, status })!;
      expect(statusRailLabel(mergeTimelineEvents([received])[0])).toBe(item.summary);
    }
  });

  it('按同一交接的新尝试区分失败、重排、复核和回执，其他交接独立', () => {
    const update = (id: string, status: PublicTimelineEvent['status'], activityPhase: PublicTimelineEvent['activityPhase']) =>
      event({ eventId: id, eventType: 'status', handoffId: 'h1', sender: 'antigravity', status, activityPhase });
    const failed = { ...update('488', 'failed', 'waiting'), summary: '派办受阻', activityDetail: '运行结束，尚未收到有效回执' };
    const other = { ...failed, handoffId: 'h2', eventId: '486' };
    const requeued = update('530', 'dispatch_requeued', 'waiting');
    const claimed = update('535', 'claimed', 'reviewing');
    const done = update('540', 'completed', 'done');
    for (const [events, label] of [
      [[requeued], '已重新排队，等待Antigravity领取'],
      [[requeued, claimed], 'Antigravity正在复核'],
      [[claimed], 'Antigravity正在复核'],
      [[claimed, done], 'Antigravity已提交回执'],
    ] as const) {
      const rows = mergeTimelineEvents([other, failed, ...events]);
      const current = rows.filter(row => row.handoffId === 'h1' && !row.historicalDispatch);
      expect(current).toHaveLength(1);
      expect(statusRailLabel(current[0])).toBe(label);
      expect(current[0].activityDetail).toBeUndefined();
      expect(rows.find(row => row.historicalDispatch)).toMatchObject({ eventId: '488', handoffId: 'h1', activityDetail: failed.activityDetail });
      expect(rows.find(row => row.handoffId === 'h2')?.historicalDispatch).toBeUndefined();
    }
    const acknowledged = mergeTimelineEvents([failed], new Map([[failed.eventId, failed.createdAt]]));
    expect(acknowledged.map(row => row.historicalDispatch ?? row.status)).toEqual([true, 'dispatch_requeued']);
    const lateFailure = mergeTimelineEvents([claimed, failed]);
    expect(lateFailure[0].activityPhase).toBe('reviewing');
    expect(lateFailure[1].historicalDispatch).toBe(true);
  });

  it('DeepSeek的原生上下文读数只包含可验证的计数', () => {
    const run = { runId: 'r1', handoffId: 'h', recipient: 'deepseek', source: 'automatic' };
    const metric = { pressureTokens: 524918, contextWindow: 1048576 };
    expect(normalizeExecutionRun({ ...run, metadata: { contextAtDispatch: { ...metric, secret: crypto.randomUUID() } } })?.metadata)
      .toEqual({ contextAtDispatch: metric });
    for (const sample of [{}, { ...metric, pressureTokens: -1 }, { ...metric, contextWindow: 0 }]) {
      expect(normalizeExecutionRun({ ...run, metadata: { contextAtDispatch: sample } })?.metadata?.contextAtDispatch).toBeUndefined();
    }
    expect(normalizeExecutionRun({ ...run, recipient: 'codex', metadata: { contextAtDispatch: metric } })?.metadata?.contextAtDispatch).toBeUndefined();
  });

  it('仅将同事项同版本的已启动原生运行和待领交办匹配', () => {
    const task = normalizeTask({ projectId: 'p', taskId: 't', currentVersion: 'v1' })!;
    const run = normalizeExecutionRun({ runId: 'r1', handoffId: 'h1', recipient: 'antigravity',
      source: 'automatic', state: 'running', provider: 'antigravity-native' })!;
    const entry = normalizeInboxEntry({ projectId: 'p', taskId: 't', handoffId: 'h1', recipient: 'antigravity',
      inputVersion: 'v1', kind: 'assignment', status: 'queued' })!;
    expect(nativeRunAwaitingClaim(task, [run], [entry])).toBe(run);
    for (const changed of [{ ...entry, status: 'claimed' as const }, { ...entry, handoffId: 'h2' },
      { ...entry, inputVersion: 'v2' }, { ...entry, taskId: 'other' }]) {
      expect(nativeRunAwaitingClaim(task, [run], [changed])).toBeUndefined();
    }
    for (const changed of [{ ...run, state: 'reconciling' }, { ...run, endedAt: 'ended' }, { ...run, provider: 'acp' }]) {
      expect(nativeRunAwaitingClaim(task, [changed], [entry])).toBeUndefined();
    }
    expect(nativeRunAwaitingClaim(task, [run], null)).toBeUndefined();
  });

  it('同一交接的晚到 working 事件不得把已提交状态回退，且在原位置替换', () => {
    const merged = mergeTimelineEvents([
      event({ eventId: 'm1', eventType: 'message', summary: '@Antigravity 请核对' }),
      event({
        eventId: 's-working',
        eventType: 'status',
        handoffId: 'h1',
        sender: 'antigravity',
        activityPhase: 'working',
        summary: 'Antigravity正在工作',
        status: 'claimed',
      }),
      event({
        eventId: 's-done',
        eventType: 'status',
        handoffId: 'h1',
        sender: 'antigravity',
        activityPhase: 'done',
        summary: 'Antigravity工作完毕',
        status: 'completed',
      }),
      event({
        eventId: 's-late',
        eventType: 'status',
        handoffId: 'h1',
        sender: 'antigravity',
        activityPhase: 'working',
        summary: 'Antigravity正在工作',
        status: 'claimed',
      }),
    ]);

    const status = merged.filter((item) => item.eventType === 'status');
    expect(status).toHaveLength(1);
    expect(status[0].eventId).toBe('s-working');
    expect(status[0].activityPhase).toBe('done');
    expect(statusRailLabel(status[0])).toBe('Antigravity已提交回执');
  });

  it('不同交接各自保留一条真实状态，互不覆盖', () => {
    const merged = mergeTimelineEvents([
      event({
        eventId: 's1',
        eventType: 'status',
        handoffId: 'h1',
        sender: 'antigravity',
        activityPhase: 'done',
        summary: 'Antigravity工作完毕',
        status: 'completed',
      }),
      event({
        eventId: 's2',
        eventType: 'status',
        handoffId: 'h2',
        sender: 'antigravity',
        activityPhase: 'working',
        summary: 'Antigravity正在工作',
        status: 'claimed',
      }),
    ]);
    expect(merged.map((item) => item.handoffId)).toEqual(['h1', 'h2']);
  });

  it('工具受阻保留在事项记录，群聊显示同一交办的最新状态', () => {
    const blocked = event({ eventId: 'b1', eventType: 'status', handoffId: 'h1', sender: 'deepseek',
      status: 'tool_blocked', summary: '访问外部网页已被阻止。' });
    const receipt = event({ eventId: 's2', eventType: 'status', handoffId: 'h1', status: 'completed', activityPhase: 'done' });
    const result = mergeTimelineEvents([blocked, receipt]);
    expect(isToolRecord(blocked)).toBe(true);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ eventId: 's2', activityPhase: 'done' });
  });

  it('跨轮次的所有工具记录可查，重派和最终状态仍在群聊', () => {
    const blocked = event({ eventId: '101', eventType: 'status', handoffId: 'h1', sender: 'deepseek', status: 'tool_blocked', summary: '工具甲被拒绝' });
    const second = { ...blocked, eventId: '102', summary: '工具乙被拒绝' };
    const other = { ...second, eventId: '103', handoffId: 'h2' };
    const retry = { ...blocked, eventId: '104', status: 'dispatch_requeued' as const, activityPhase: 'waiting' as const };
    const third = { ...blocked, eventId: '105' };
    const done = { ...blocked, eventId: '106', status: 'completed' as const, activityPhase: 'done' as const };
    const events = [blocked, second, other, retry, third, done];
    expect(events.filter(isToolRecord).map(row => row.eventId)).toEqual(['101', '102', '103', '105']);
    expect(mergeTimelineEvents(events).map(row => row.status)).toEqual(['completed']);
  });

  it('旧 Hub 工具文本必须有真实交办、助手、消息类型和普通状态', () => {
    const common = event({ handoffId: 'h1', sender: 'deepseek' });
    const summaries = ['应用项目补丁，修改 1 个文件：main.ts', '运行测试 验证，未通过',
      '工作区终端执行完毕，退出码 0', '工作区终端执行完毕，退出码 1。详细输出已返回本次交办。',
      '已保存网页截图 页面截图-800x600.png', '已按本次审批写入工作区外的文件 demo.txt'];
    for (const summary of summaries) {
      expect(isToolRecord(normalizeTimelineEvent({ ...common, summary })!)).toBe(true);
      for (const exception of [{ sender: 'user' }, { eventType: 'receipt' }, { status: 'queued' },
        { eventType: 'unknown' }, { handoffId: undefined }, { summary: '请复核。' + summary }]) {
        expect(isToolRecord(normalizeTimelineEvent({ ...common, summary, ...exception })!)).toBe(false);
      }
    }
    expect(isToolRecord(normalizeTimelineEvent({ ...common, status: 'tool_operation', summary: '新工具结果' })!)).toBe(true);
  });

  it('仅修正旧终端裸退出码的错误标签，真正的权限和其他拒绝按原文保留', () => {
    const common = event({ eventType: 'status', sender: 'deepseek', handoffId: 'h1', activityPhase: 'waiting',
      status: 'tool_blocked', summary: 'run_terminal_command 受阻 · 工作区终端返回退出码 1。详细输出已返回本次交办。' });
    expect(normalizeTimelineEvent(common)).toMatchObject({ status: 'tool_operation', eventType: 'message',
      summary: '工作区终端执行完毕，退出码 1。详细输出已返回本次交办。', activityPhase: undefined });
    for (const variant of [{ summary: common.summary + ' 沙箱拒绝了访问。' },
      { summary: common.summary.replace('run_terminal_command', 'another_tool') },
      { sender: 'user' }, { handoffId: undefined }, { eventType: 'receipt' }]) {
      expect(normalizeTimelineEvent({ ...common, ...variant })?.status).toBe('tool_blocked');
    }
  });

  it('收到拍板后原交办的等待提示结束，另一条交办仍在等待', () => {
    const waiting = event({ eventId: 's1', eventType: 'status', sender: 'codex', handoffId: 'h1',
      activityPhase: 'waiting', activityDetail: '等待操作者确认' });
    const other = { ...waiting, eventId: 's2', handoffId: 'h2' };
    const receipt = event({ eventId: 'r1', eventType: 'receipt', handoffId: 'h1', receiptPreview: {
      memberId: 'codex', stage: 'draft', outcome: 'decision', handoffMessage: '请选择', decisionResolution: 'continue',
    } });
    const [answered, unanswered] = mergeTimelineEvents([waiting, other, receipt]);
    expect(statusRailLabel(answered)).toBe('Codex已提交回执');
    expect(answered.activityDetail).toBeUndefined();
    expect(statusRailLabel(unanswered)).toBe('Codex正在等你确认');
  });

  it('过滤独立「收到」气泡但保留带实质内容的成员发言', () => {
    expect(
      isAcknowledgementMessage(event({ sender: 'antigravity', summary: '收到' })),
    ).toBe(true);
    expect(
      isAcknowledgementMessage(
        event({ sender: 'antigravity', summary: '收到，我查到两条重复记录。' }),
      ),
    ).toBe(false);
    expect(
      isAcknowledgementMessage(
        event({ sender: 'antigravity', summary: '回执：合计 30。' }),
      ),
    ).toBe(false);
    expect(
      isAcknowledgementMessage(event({ sender: 'user', summary: '收到你的回执' })),
    ).toBe(false);
  });


});

describe('「整理我的需求」版本保护', () => {
  it('直接编辑并确认后，基于旧稿返回的整理稿只进入晚到备查', () => {
    let state = createRequirementState('初始目标');
    state = markTidyRequested(state, 'ev-tidy');
    state = editRequirementDraft(state, '操作者改后的目标');
    state = confirmRequirement(state, '操作者改后的目标');

    state = receiveTidyDraft(state, '负责人基于旧稿整理的目标');

    expect(state.confirmedText).toBe('操作者改后的目标');
    expect(state.confirmedRevision).toBe(state.revision);
    expect(state.lateDraft?.text).toBe('负责人基于旧稿整理的目标');
    expect(state.draftText).toBe('操作者改后的目标');
  });

  it('没有确认动作时，负责人整理稿作为未确认草稿等待操作者确认', () => {
    let state = createRequirementState('初始目标');
    state = markTidyRequested(state, 'ev-tidy');
    state = receiveTidyDraft(state, '负责人整理的目标');
    expect(state.draftText).toBe('负责人整理的目标');
    expect(state.confirmedText).toBeNull();
    expect(state.lateDraft).toBeNull();

    state = confirmRequirement(state, state.draftText);
    expect(state.confirmedText).toBe('负责人整理的目标');
  });

  it('操作者显式采用晚到整理稿后仍需再次确认', () => {
    let state = createRequirementState('初始目标');
    state = markTidyRequested(state, 'ev-tidy');
    state = editRequirementDraft(state, '我的版本');
    state = confirmRequirement(state, '我的版本');
    state = receiveTidyDraft(state, '晚到版本');
    state = adoptLateDraft(state);
    expect(state.draftText).toBe('晚到版本');
    expect(state.confirmedText).toBe('我的版本');
  });
});

describe('工作流中断判定', () => {
  const task = { status: 'queued' } as TaskSummary;
  it('Hub 返回 interrupted 或事项 paused 时进入待操作者指示', () => {
    expect(
      isWorkflowInterrupted({ workflowId: 'w', step: 'draft', status: 'interrupted', roles: {} } as WorkflowInfo, task),
    ).toBe(true);
    expect(isWorkflowInterrupted(null, { ...task, status: 'paused' })).toBe(true);
    expect(isWorkflowInterrupted(null, task)).toBe(false);
  });
});
