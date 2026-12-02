import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { DEFAULT_WORKFLOW_ROLES, getMemberProfile } from '../constants/members';
import type { WorkflowInfo } from '../types/hub';
import { WorkflowControlBar } from './WorkflowControls';
import { WorkflowProgress } from './WorkflowProgress';

const task = normalizeTask({ projectId: 'demo', taskId: 'work', mode: 'workflow', currentVersion: 'v2', revision: 4, status: 'active' })!;
const workflow: WorkflowInfo = {
  workflowId: 'round', inputVersion: 'v2', status: 'active', step: 'supervise', roles: DEFAULT_WORKFLOW_ROLES,
  currentHandoffId: 'supervise-1', currentHandoffStatus: 'claimed', currentHandoffStarted: true,
  nextStage: 'approve', returnTargets: ['execute'],
};
const approver = getMemberProfile(DEFAULT_WORKFLOW_ROLES.approve).name;

describe('工作流进度与操作', () => {
  it('按当前交办设置停点，回执后按实际下一阶段放行', async () => {
    const control = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn();
    const show = (state: WorkflowInfo) => <WorkflowProgress task={task} workflow={state}
      controls={actions => <WorkflowControlBar task={task} workflow={state} actions={actions}
        onControl={control} onRefresh={refresh} onAdjust={vi.fn()} />}
      actions={<><button>中断工作流</button><button>切回日常</button></>} />;
    const { rerender } = render(show(workflow));
    expect(screen.getByText(`完成后将交给${approver} · 终审`)).toBeVisible();
    expect(screen.getByText(`完成后将交给${approver} · 终审`).closest('summary')).toContainElement(screen.getByRole('list', { name: '工作流阶段' }));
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
    expect(screen.getByText(`监督已完成 · 等你决定 · 放行后交给${approver}`)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '放行' }));
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: 'release_workflow_hold', workflowId: 'round', handoffId: 'supervise-1',
    })));
  });
});
