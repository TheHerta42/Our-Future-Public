import { describe, expect, it } from 'vitest';
import { normalizeExecutionRun, normalizeInboxEntry, normalizeTask, normalizeTimelineEvent } from '../api/normalize';
import type { PublicTimelineEvent } from '../types/hub';
import { isToolRecord, mergeTimelineEvents, nativeRunAwaitingClaim, statusRailLabel } from './optimizations';

function event(patch: Partial<PublicTimelineEvent>): PublicTimelineEvent {
  return {
    eventId: patch.eventId ?? 'e1',
    projectId: 'p',
    taskId: 't',
    eventType: 'message',
    sender: 'user',
    summary: '',
    status: 'info',
    createdAt: new Date(0).toISOString(),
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

  it('移出有归属的工具记录，并保留用户发言和交办状态', () => {
    const summary = '工作区终端执行完毕，退出码 0';
    const log = normalizeTimelineEvent(event({ eventId: '1', sender: 'deepseek', handoffId: 'h1', summary }))!;
    const block = event({ eventId: '2', eventType: 'status', sender: 'deepseek', handoffId: 'h1', status: 'tool_blocked' });
    const message = normalizeTimelineEvent(event({ eventId: '3', sender: 'user', handoffId: 'h1', summary }))!;
    const failed = event({ eventId: '4', eventType: 'status', sender: 'deepseek', handoffId: 'h1', status: 'failed' });
    const entries = [log, block, message, failed];
    expect(entries.filter(isToolRecord).map(item => item.eventId)).toEqual(['1', '2']);
    expect(mergeTimelineEvents(entries).map(item => item.eventId)).toEqual(['3', '4']);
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
});
