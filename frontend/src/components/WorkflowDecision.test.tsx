import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HubAdapterError } from '../api/hubAdapter';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import type { TaskControlRequest, TaskSummary, WorkflowInfo } from '../types/hub';
import { WorkflowDecision } from './WorkflowDecision';

const pendingId = '00000000-0000-4000-8000-000000000001';
const task: TaskSummary = {
  projectId: 'project', taskId: 'task', title: '模型优化', goal: '', capturedGoals: [], supportsGoalCapture: false,
  mode: 'workflow', status: 'needs_check', initiator: 'user', currentOwner: 'antigravity', resultRecipient: 'user',
  participants: ['antigravity', 'deepseek'], currentVersion: 'v1', revision: 42, updatedAt: '',
  allowedActions: ['resume', 'return_to_execute'],
  workflowDecisionQueuedHandoffs: [{ handoffId: pendingId, summary: '@DeepSeek 阅读回执，重新执行计划' }],
};
const workflow: WorkflowInfo = {
  workflowId: 'workflow', step: 'supervise', status: 'needs_review', roles: DEFAULT_WORKFLOW_ROLES,
};

describe('工作流裁决', () => {
  it('在执行裁决卡直接换人并继续，授权确认沿用同一操作和裁决', async () => {
    const user = userEvent.setup();
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>()
      .mockRejectedValueOnce(new HubAdapterError('CONFLICT', '执行权限需要移交', { status: 409,
        serverCode: 'EXECUTOR_PERMISSION_HANDOFF', current: { member: 'codex', projectWrite: true, confirmation: 'grant-digest' } }))
      .mockResolvedValueOnce(undefined);
    render(<WorkflowDecision task={{ ...task, allowedActions: ['resume'] }}
      workflow={{ ...workflow, step: 'execute', waitingReceiptId: 'saved-receipt' }} members={['codex', 'deepseek']}
      onControl={onControl} onRefresh={vi.fn()} />);
    await user.selectOptions(screen.getByRole('combobox', { name: '下一棒负责人' }), 'codex');
    await user.click(screen.getByRole('button', { name: '改由Codex继续' }));
    expect(await screen.findByText('确认执行权限交接')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '授权并交接' }));
    expect(await screen.findByText(/已恢复执行/)).toBeInTheDocument();
    const [first, confirmed] = onControl.mock.calls.map(([request]) => request);
    expect(first).toMatchObject({ action: 'resume', recipient: 'codex', workflowId: 'workflow',
      receiptId: 'saved-receipt', expectedRevision: 42 });
    expect(confirmed).toEqual({ ...first, executionPermissionHandoff: 'grant', executionPermissionConfirmation: 'grant-digest' });
  });
  it('监督可直接将执行退回给另一个负责人，不合并原执行人的独立交办', async () => {
    const user = userEvent.setup();
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>().mockResolvedValue(undefined);
    render(<WorkflowDecision task={task} workflow={{ ...workflow, waitingReceiptId: 'saved-receipt' }}
      members={['codex', 'deepseek', 'antigravity']} onControl={onControl} onRefresh={vi.fn()} />);
    await user.selectOptions(screen.getByRole('combobox', { name: /合并待派交办/ }), pendingId);
    await user.selectOptions(screen.getByRole('combobox', { name: '下一棒负责人' }), 'codex');
    expect(screen.queryByRole('combobox', { name: /合并待派交办/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '退回给Codex执行' }));
    expect(onControl.mock.calls[0][0]).toMatchObject({ action: 'return_to_execute', recipient: 'codex',
      receiptId: 'saved-receipt', replaceHandoffId: undefined });
  });
  it.each([
    { button: '退回执行', action: 'return_to_execute', replacement: pendingId, result: '已退回执行' },
    { button: '继续', action: 'resume', replacement: undefined, result: '已恢复监督' },
  ])('$button 携带留言并按决定处理待派交办', async ({ button, action, replacement, result }) => {
    const user = userEvent.setup();
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>().mockResolvedValue(undefined);
    const onRefresh = vi.fn();
    render(<WorkflowDecision task={task} workflow={workflow} onControl={onControl} onRefresh={onRefresh} />);
    await user.type(screen.getByRole('textbox', { name: /留言/ }), ' 按监督报告补齐测试。 ');
    await user.selectOptions(screen.getByRole('combobox', { name: /合并待派交办/ }), pendingId);
    await user.click(screen.getByRole('button', { name: button }));
    expect(await screen.findByText(new RegExp(result))).toBeInTheDocument();
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'project', taskId: 'task', action, note: '按监督报告补齐测试。', replaceHandoffId: replacement,
      expectedRevision: 42, expectedVersion: 'v1', requestId: expect.any(String),
    }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('拒绝旧状态时刷新并使用最新版本重试，保留留言', async () => {
    const user = userEvent.setup();
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>()
      .mockRejectedValueOnce(new HubAdapterError('CONFLICT', '版本冲突', { status: 409 }))
      .mockResolvedValueOnce(undefined);
    const props = { task, workflow, onControl, onRefresh: vi.fn() };
    const { rerender } = render(<WorkflowDecision {...props} />);
    await user.type(screen.getByRole('textbox', { name: /留言/ }), '保留这条留言');
    await user.click(screen.getByRole('button', { name: '退回执行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('事项状态已变化');
    expect(props.onRefresh).toHaveBeenCalledOnce();
    rerender(<WorkflowDecision {...props} task={{ ...task, revision: 43 }} />);
    await user.click(screen.getByRole('button', { name: '退回执行' }));
    expect(await screen.findByText(/已退回执行/)).toBeInTheDocument();
    expect(onControl.mock.calls[1][0]).toMatchObject({ expectedRevision: 43, note: '保留这条留言' });
    expect(onControl.mock.calls[1][0].requestId).not.toBe(onControl.mock.calls[0][0].requestId);
  });

  it('只显示后端允许的动作，流程继续后关闭面板', () => {
    const props = { task: { ...task, allowedActions: ['resume'] }, workflow, onControl: async () => {}, onRefresh: () => {} };
    const { rerender } = render(<WorkflowDecision {...props} />);
    expect(screen.getByRole('button', { name: '继续' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '退回执行' })).not.toBeInTheDocument();
    rerender(<WorkflowDecision {...props} workflow={{ ...workflow, status: 'active' }} />);
    expect(screen.queryByRole('region', { name: '工作流裁决' })).not.toBeInTheDocument();
  });
});
