import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import type { WorkflowInfo } from '../types/hub';
import { WorkflowProgress } from './WorkflowProgress';

const task = normalizeTask({ projectId: 'studio', taskId: 'build', mode: 'workflow', currentVersion: 'v2', status: 'active' })!;
const workflow: WorkflowInfo = {
  workflowId: 'round-2', inputVersion: 'v2', status: 'active', step: 'execute',
  roles: { ...DEFAULT_WORKFLOW_ROLES, execute: 'codex' },
  recentChatter: [
    { stage: 'review', memberId: 'antigravity', memberName: 'Antigravity', outcome: 'no_objections', message: '评议时确认了范围。', at: '10:00' },
    { stage: 'supervise', memberId: 'antigravity', memberName: 'Antigravity', outcome: 'return', message: '版本 2.1 仍有一个空列表。请补一次检验。', at: '10:05' },
  ],
};

describe('工作流进度', () => {
  it('收起时显示六个阶段与接手人，展开分工后可查看最近回执', () => {
    render(<WorkflowProgress task={task} workflow={workflow} />);
    const strip = screen.getByRole('region', { name: '六步工作流进度' });
    const steps = within(strip).getByRole('list', { name: '工作流阶段' });
    expect(within(steps).getAllByRole('listitem')).toHaveLength(6);
    expect(within(steps).getByText('执行')).toHaveAttribute('aria-current', 'step');
    expect(within(strip).getByText('Codex')).toBeVisible();
    expect(strip.querySelector('details')?.open).toBe(false);
    const latest = strip.querySelector('.workflow-progress-summary');
    expect(latest).not.toBeVisible();
    fireEvent.click(strip.querySelector('summary')!);
    expect(latest).toBeVisible();
    expect(latest).toHaveTextContent('Antigravity：版本 2.1 仍有一个空列表。');
    expect(within(strip).getByText('退回意见')).toBeVisible();
    expect(strip).not.toHaveTextContent(/请补一次检验|评议时确认了范围/);
  });
});
