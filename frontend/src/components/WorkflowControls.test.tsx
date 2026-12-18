import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HubAdapterError, MockHubAdapter } from '../api/hubAdapter';
import { normalizeTask, normalizeWorkflowInfo } from '../api/normalize';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import { receiptDecisionDisplay } from '../lib/workflowPresentation';
import type { PublicTimelineEvent, WorkflowInfo } from '../types/hub';
import { WorkflowAdjustmentForm, WorkflowControlBar, workflowControlAnchor } from './WorkflowControls';
import { WorkflowRevisionPanel } from './WorkflowRevisions';
import { WorkflowProgress } from './WorkflowProgress';

const task = normalizeTask({ projectId: 'demo', taskId: 'work', mode: 'workflow', currentVersion: 'v2', revision: 4, status: 'active' })!;

it('等待桌面岗位时明确显示对应版本，旧 Hub 仅返回等待标志时沿用国内版', () => {
  const held = { ...workflow, status: 'held', heldForWorkBuddy: true };
  const props = { task, onControl: vi.fn(), onRefresh: vi.fn(), onAdjust: vi.fn() };
  const view = render(<WorkflowControlBar {...props} workflow={normalizeWorkflowInfo({ ...held, heldDesktopMember: 'workbuddy-intl' })!} />);
  expect(screen.getByText(/下一棒等待 WorkBuddy AI（国际版）/)).toBeInTheDocument();
  view.rerender(<WorkflowControlBar {...props} workflow={normalizeWorkflowInfo(held)!} />);
  expect(screen.getByText(/下一棒等待 WorkBuddy（国内版）/)).toBeInTheDocument();
});
const workflow: WorkflowInfo = {
  workflowId: 'round', inputVersion: 'v2', status: 'active', step: 'supervise', roles: DEFAULT_WORKFLOW_ROLES,
  currentHandoffId: 'supervise-1', currentHandoffStatus: 'claimed', currentHandoffStarted: true,
  nextStage: 'approve', returnTargets: ['execute'],
};
const message: PublicTimelineEvent = {
  eventId: '35', projectId: task.projectId, taskId: task.taskId, inputVersion: 'v2',
  eventType: 'message', status: 'info', summary: '核对空列表时的反馈。', sender: 'user', createdAt: '10:00',
};

describe('正式工作流灵活控制', () => {
  it('按当前交办设置停点，回执后按实际下一阶段放行', async () => {
    const control = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    const show = (state: WorkflowInfo) => <WorkflowProgress task={task} workflow={state}
      controls={actions => <WorkflowControlBar task={task} workflow={state} actions={actions}
        onControl={control} onRefresh={refresh} onAdjust={vi.fn()} />}
      actions={<><button>中断工作流</button><button>切回日常</button></>} />;
    const { rerender } = render(show(workflow));
    expect(screen.getByText('完成后将交给Codex · 终审')).toBeVisible();
    expect(screen.getByText('完成后将交给Codex · 终审').closest('summary')).toContainElement(screen.getByRole('list', { name: '工作流阶段' }));
    const group = screen.getByRole('group', { name: '工作流操作' });
    for (const label of ['调整本棒', '完成后等我', '中断工作流', '切回日常']) {
      expect(group).toContainElement(screen.getByText(label));
    }
    fireEvent.click(screen.getByRole('button', { name: '完成后等我' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: 'set_workflow_hold', hold: true, workflowId: 'round', handoffId: 'supervise-1', expectedVersion: 'v2',
    }));
    rerender(show({ ...workflow, status: 'held', heldNextStage: 'approve' }));
    expect(screen.getByText('监督已完成 · 等你决定 · 放行后交给Codex')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '放行' }));
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: 'release_workflow_hold', workflowId: 'round', handoffId: 'supervise-1',
    })));
  });

  it('保留过期返工草稿，并要求在新阶段重新确认', async () => {
    const control = vi.fn().mockRejectedValueOnce(new HubAdapterError('CONFLICT', 'state changed', { status: 409 }));
    const refresh = vi.fn();
    const draft = { action: 'return_workflow_stage', target: 'execute', source: message,
      scope: 'demo', generation: 1, anchor: workflowControlAnchor(task, workflow) } as const;
    const props = { task, draft, events: [message], onControl: control, onRefresh: refresh, onClose: vi.fn(), onRetarget: vi.fn() };
    const { rerender } = render(<WorkflowAdjustmentForm {...props} workflow={workflow} />);
    fireEvent.change(screen.getByRole('textbox', { name: '补充说明（选填）' }), { target: { value: '保留阻塞说明' } });
    fireEvent.click(screen.getByRole('button', { name: '退回执行' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const latest: WorkflowInfo = { ...workflow, currentHandoffId: 'approve-1', step: 'approve', nextStage: null };
    rerender(<WorkflowAdjustmentForm {...props} workflow={latest} />);
    expect(screen.getByRole('textbox', { name: '补充说明（选填）' })).toHaveValue('保留阻塞说明');
    expect(screen.getByRole('button', { name: '退回执行' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '改用当前阶段' })).toBeEnabled();
  });

  it('演示停在交接处，放行幂等，复验与新成果一起推进', async () => {
    const adapter = new MockHubAdapter();
    const scope = { projectId: 'ledger-demo', taskId: 'check-totals' };
    const expectedVersion = (await adapter.listProjectTasks(scope.projectId)).find(item => item.taskId === scope.taskId)!.currentVersion;
    const get = async () => (await adapter.getWorkflow(scope.projectId, scope.taskId))!;
    const advance = () => adapter.advanceDemoWorkflow(scope.projectId, scope.taskId);
    await adapter.controlTask({ ...scope, action: 'start_workflow', expectedVersion, requestId: 'start', autoFinalize: true });
    for (let i = 0; i < 6; i++) advance();
    const supervising = await get();
    expect(supervising.step).toBe('supervise');
    await adapter.controlTask({ ...scope, action: 'set_workflow_hold', expectedVersion, requestId: 'hold',
      workflowId: supervising.workflowId, handoffId: supervising.currentHandoffId, hold: true });
    advance();
    advance();
    expect((await get()).status).toBe('held');
    const release = { ...scope, action: 'release_workflow_hold', expectedVersion, requestId: 'release',
      workflowId: supervising.workflowId, handoffId: supervising.currentHandoffId } as const;
    await adapter.controlTask(release);
    await adapter.controlTask(release);
    const approval = await get();
    expect(approval.step).toBe('approve');
    expect((await adapter.getPublicTimeline(scope.projectId, scope.taskId))
      .filter(event => event.eventType === 'handoff' && event.workflowStage === 'approve')).toHaveLength(1);
    const report = (await adapter.getPublicTimeline(scope.projectId, scope.taskId))
      .find(event => event.handoffId === supervising.currentHandoffId && event.eventType === 'receipt')!;
    expect(receiptDecisionDisplay(report.receiptPreview, report, undefined, approval)?.label).toBe('曾在交接处等待');
    await adapter.controlTask({ ...scope, action: 'return_workflow_stage', expectedVersion, requestId: 'return',
      workflowId: supervising.workflowId, handoffId: approval.currentHandoffId, step: 'execute',
      receiptId: (await get()).recentChatter?.at(-1)?.receiptId, note: '再核对一次' });
    expect((await get()).step).toBe('execute');
    for (let i = 0; i < 6; i++) advance();
    expect((await get()).status).toBe('completed');
    expect((await get()).artifactVersion).not.toBe(supervising.artifactVersion);

    const finished = await get();
    const idea = await adapter.sendPublicGroupMessage({
      ...scope, expectedVersion, requestId: 'revision-idea', kind: 'group', text: '下一轮一起补这个用例。',
    });
    await adapter.controlTask({ ...scope, workflowId: finished.workflowId, expectedVersion,
      action: 'defer_workflow_message', requestId: 'defer', messageEventId: idea.eventId });
    const deferred = (await get()).deferredMessages![0];
    const openEvidence = vi.fn();
    const completeTask = (await adapter.listProjectTasks(scope.projectId)).find(item => item.taskId === scope.taskId)!;
    render(<WorkflowRevisionPanel task={completeTask} workflow={await get()} onRefresh={vi.fn()}
      onControl={request => adapter.controlTask(request)} onOpenEvidence={openEvidence} />);
    fireEvent.click(screen.getByRole('button', { name: '查看本轮终审成果' }));
    expect(openEvidence).toHaveBeenCalledWith(finished.finalArtifact);
    fireEvent.click(screen.getByRole('button', { name: '基于此版修订' }));
    fireEvent.change(screen.getByRole('textbox', { name: '这次需要修订什么' }), { target: { value: '复查异常边界' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '下一轮一起补这个用例。' }));
    fireEvent.click(screen.getByRole('button', { name: '发起修订' }));
    await waitFor(async () => expect((await get()).workflowId).not.toBe(finished.workflowId));
    const revision = await get();
    expect(revision.step).toBe('draft');
    expect(revision.revisionHistory?.[0].artifact).toEqual(finished.finalArtifact);
    expect(revision.requirements?.[0].messageEventId).toBe(deferred.messageEventId);
    const initial = await adapter.getInboxHandoffDetail(scope.projectId, revision.roles.draft, revision.currentHandoffId!);
    expect(initial.evidence).toEqual([expect.objectContaining({
      id: finished.finalArtifact?.id, accessStatus: 'authorized', authorization: expect.objectContaining({ granted: true }),
    })]);
  });
});
