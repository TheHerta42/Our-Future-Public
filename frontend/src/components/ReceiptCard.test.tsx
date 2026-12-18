import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import type { InboxHandoffDetail, ReceiptDetail, TaskSummary, WorkflowInfo } from '../types/hub';
import { ReceiptCard } from './ReceiptCard';

const detail: InboxHandoffDetail = {
  projectId: 'p', taskId: 't', handoffId: 'envelope', sender: 'user', recipient: 'antigravity', sequence: 2,
  kind: 'assignment', body: '请复查空列表。', inputVersion: 'v2', status: 'completed', createdAt: '', evidence: [],
};
const receipt: ReceiptDetail = {
  receiptId: 'latest', memberId: 'antigravity', stage: 'supervise', outcome: 'return', verifiedVersion: 'v2',
  handoffMessage: '空列表通过了；重复切换还会串数据。', body: '## 复核记录\n\n- **快速切换**仍然失败。',
  result: { body: '## 复核记录\n\n- **快速切换**仍然失败。', patch: '--- old\n+++ new\n@@ -1 +1 @@\n-old\n+fixed' },
  submittedAt: '', deliverTo: 'user', checkStats: { passed: 1, total: 3 }, transition: {
    action: 'return', nextStage: 'execute', nextMember: 'deepseek', status: 'needs_review',
  },
  checks: [{ id: '空列表', status: 'passed' }, { id: '切换事项', status: 'failed', reason: '旧请求覆盖了结果' }, { id: '离线', status: 'pending' }],
  rawMetadata: { draftVersion: 'technical-only' },
};
const task: TaskSummary = {
  projectId: 'p', taskId: 't', title: '收件箱', goal: '', capturedGoals: [], supportsGoalCapture: false,
  mode: 'workflow', status: 'needs_check', initiator: 'user', currentOwner: 'user', resultRecipient: 'user',
  participants: ['antigravity'], currentVersion: 'v2', revision: 3, updatedAt: '', allowedActions: ['resume'],
};
const workflow: WorkflowInfo = {
  workflowId: 'flow', step: 'execute', status: 'needs_review', roles: DEFAULT_WORKFLOW_ROLES,
  inputVersion: 'v2', waitingHandoffId: 'envelope', waitingReceiptId: 'latest',
};

describe('邮箱回执', () => {
  it('先显示公开摘要，按需打开 Markdown、补丁、实际验收结果及技术档案', async () => {
    const user = userEvent.setup();
    const { container } = render(<ReceiptCard detail={detail} receipt={receipt} onOpenEvidence={vi.fn()} />);
    expect(screen.getByText('空列表通过了；重复切换还会串数据。')).toBeVisible();
    expect(screen.getByText('1/3 项通过')).toBeVisible();
    expect(screen.getByText('复核记录')).not.toBeVisible();
    expect(screen.queryByText(/technical-only/)).toBeNull();
    await user.click(screen.getByText('成果与验收'));
    expect(screen.getByRole('heading', { name: '复核记录' })).toBeVisible();
    expect(container.querySelector('.diff-add')).toHaveTextContent('+fixed');
    expect(container.querySelector('[data-status="failed"]')).toHaveTextContent('未通过旧请求覆盖了结果');
    expect(container.querySelector('[data-status="pending"]')).toHaveTextContent('待核验');
    await user.click(screen.getByRole('button', { name: '技术详情' }));
    expect(screen.getByLabelText('原始回执 JSON')).toHaveTextContent('technical-only');
  });

  it('连续退回后只给当前等待的真实回执打开裁决入口', async () => {
    const onDecide = vi.fn();
    const base = { detail, task, workflow, onOpenDecision: onDecide, onOpenEvidence: vi.fn() };
    const { rerender } = render(<ReceiptCard {...base} receipt={{ ...receipt, receiptId: 'older' }} />);
    expect(screen.queryByRole('button', { name: /拍板/ })).toBeNull();
    expect(screen.getByText('曾请求拍板')).toBeVisible();
    rerender(<ReceiptCard {...base} receipt={receipt} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /拍板/ }));
    expect(onDecide).toHaveBeenCalledOnce();
    rerender(<ReceiptCard {...base} receipt={receipt} workflow={{ ...workflow, inputVersion: 'old' }} />);
    expect(screen.queryByRole('button', { name: /拍板/ })).toBeNull();
  });

  it('日常交办只打开匹配的拍板项，已处理的回执显示其实际决定', async () => {
    const onDecide = vi.fn();
    const question: ReceiptDetail = { ...receipt, outcome: 'decision', stage: null, transition: undefined };
    const daily: TaskSummary = { ...task, mode: 'daily', allowedActions: ['resolve_handoff_decision'],
      pendingHandoffDecisions: [
        { handoffId: 'other', receiptId: 'other', member: 'codex', summary: '另一条问题' },
        { handoffId: detail.handoffId, receiptId: 'latest', member: 'antigravity', summary: '待确认' },
      ] };
    const props = { detail, task: daily, onOpenEvidence: vi.fn(), onOpenDecision: onDecide };
    const { rerender } = render(<ReceiptCard {...props} receipt={question} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /拍板/ }));
    expect(onDecide).toHaveBeenCalledWith('latest');
    rerender(<ReceiptCard {...props} receipt={{ ...question, decisionResolution: 'close' }} />);
    expect(screen.getByText('已拍板 · 已关闭')).toBeVisible();
    expect(screen.queryByRole('button', { name: /拍板/ })).toBeNull();
  });

  it('早期记录不会把定向正文提升为公开摘要，嵌入的 HTML 始终作为可读字符', async () => {
    const oldReceipt = { body: '<img src=x onerror=alert(1)>', deliverTo: 'user' as const, submittedAt: '', verifiedVersion: 'v2' };
    const { container } = render(<ReceiptCard detail={detail} receipt={oldReceipt} onOpenEvidence={vi.fn()} />);
    expect(screen.getByText(/早期回执/)).toBeVisible();
    expect(screen.getByText(oldReceipt.body)).not.toBeVisible();
    await userEvent.setup().click(screen.getByText('成果与验收'));
    expect(screen.getByText(oldReceipt.body)).toBeVisible();
    expect(container.querySelector('img')).toBeNull();
  });
});
