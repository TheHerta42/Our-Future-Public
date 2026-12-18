import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import { receiptTransitionLabel } from '../lib/workflowPresentation';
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

  it('等待拍板、恢复、完成或换版时分别如实标注', () => {
    const { rerender, container } = render(<WorkflowProgress task={task} workflow={{ ...workflow, status: 'needs_review' }} />);
    expect(screen.getByText('等用户拍板')).toBeVisible();
    expect(screen.queryByText('Codex')).toBeNull();
    rerender(<WorkflowProgress task={task} workflow={workflow} />);
    expect(screen.queryByText('等用户拍板')).toBeNull();
    expect(container.querySelector('[aria-current="step"]')).toHaveTextContent('执行');
    rerender(<WorkflowProgress task={task} workflow={{ ...workflow, status: 'completed', step: null }} />);
    expect(container.querySelector('[aria-current="step"]')).toBeNull();
    expect(screen.getByText('已完成')).toBeVisible();
    rerender(<WorkflowProgress task={{ ...task, currentVersion: 'v3' }} workflow={workflow} />);
    expect(screen.getByText('进度待同步')).toBeVisible();
    expect(container.querySelector('.workflow-progress-summary')).toBeNull();
    expect(container.querySelector('[aria-current="step"]')).toBeNull();
    rerender(<WorkflowProgress task={{ ...task, mode: 'daily' }} workflow={workflow} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('回执根据 Hub 实际流转标注退回、暂停或跳过定稿', () => {
    expect(receiptTransitionLabel({ stage: 'supervise', outcome: 'return',
      transition: { action: 'return', nextStage: 'execute', nextMember: 'deepseek', status: 'active' } })).toBe('退回执行 · DeepSeek');
    expect(receiptTransitionLabel({ stage: 'supervise', outcome: 'return',
      transition: { action: 'return', nextStage: 'execute', nextMember: null, status: 'needs_review' } })).toBe('等用户拍板');
    expect(receiptTransitionLabel({ stage: 'review', outcome: 'no_objections',
      transition: { action: 'advance', nextStage: 'execute', nextMember: 'codex', status: 'active' } })).toBe('交给执行 · Codex');
    expect(receiptTransitionLabel({ stage: 'execute', outcome: 'complete' })).toBe('已提交回执');
  });
});
