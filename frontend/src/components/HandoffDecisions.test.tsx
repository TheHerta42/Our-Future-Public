import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { getTaskStatusLabel } from '../constants/members';
import type { PendingHandoffDecision, TaskControlRequest } from '../types/hub';
import { HandoffDecisions } from './HandoffDecisions';

const codex: PendingHandoffDecision = { handoffId: 'h1', receiptId: 'r1', member: 'codex', summary: '用定稿执行吗？' };
const cat: PendingHandoffDecision = { handoffId: 'h2', receiptId: 'r2', member: 'antigravity', summary: '需要我也执行吗？' };
const task = normalizeTask({
  projectId: 'p', taskId: 't', mode: 'workflow', status: 'active', currentVersion: 'v3',
  allowedActions: ['resolve_handoff_decision'], pendingHandoffDecisions: [codex, cat],
})!;

it('仅当事项确有待答复的回执时才显示等你拍板，区分正在处理和其他待核对情况', () => {
  const decision = normalizeTask({ ...task, status:'awaiting_decisions' })!;
  expect(getTaskStatusLabel(decision)).toBe('等你拍板');
  expect(getTaskStatusLabel({ ...decision, pendingHandoffDecisions: [] })).toBe('待核对状态');
  expect(getTaskStatusLabel({ ...decision, status:'in_progress' })).toBe('处理中');
});

it('分别处理多条交办，各自保留留言和回执；先结束误派仍能继续另一条', async () => {
  const user = userEvent.setup();
  const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>().mockResolvedValue(undefined);
  const props = { task, onControl, onRefresh: vi.fn(), onOpenReceipt: vi.fn() };
  const { rerender } = render(<HandoffDecisions {...props} />);
  expect(screen.getByText('交办待拍板（2）')).toBeVisible();
  await user.click(screen.getByText('Codex'));
  await user.type(screen.getByRole('textbox', { name: /给Codex/ }), '用第三版');
  await user.click(screen.getByText('Antigravity'));
  await user.click(screen.getAllByRole('button', { name: '查看这条回执' })[1]);
  expect(props.onOpenReceipt).toHaveBeenCalledWith(cat);
  await user.click(screen.getAllByRole('button', { name: '结束这条交办' })[1]);
  expect(onControl).toHaveBeenCalledWith(expect.objectContaining({
    action: 'resolve_handoff_decision', handoffId: cat.handoffId, receiptId: cat.receiptId,
    expectedVersion: 'v3', resolution: 'close', note: undefined,
  }));
  rerender(<HandoffDecisions {...props} task={{ ...task, pendingHandoffDecisions: [codex] }} />);
  expect(screen.getByText('交办待拍板（1）')).toBeVisible();
  expect(screen.queryByText('Antigravity')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: /给Codex/ })).toHaveValue('用第三版');
  await user.click(screen.getByRole('button', { name: '交给Codex继续' }));
  expect(onControl).toHaveBeenCalledWith(expect.objectContaining({
    action: 'resolve_handoff_decision', handoffId: codex.handoffId, receiptId: codex.receiptId,
    expectedVersion: 'v3', resolution: 'continue', note: '用第三版',
  }));
  expect(onControl).toHaveBeenCalledTimes(2);
  rerender(<HandoffDecisions {...props} task={{ ...task, pendingHandoffDecisions: [] }} />);
  expect(screen.queryByRole('region', { name: '待拍板的交办' })).not.toBeInTheDocument();
});

it('同一条拍板回执在响应丢失后重试沿用原请求编号', async () => {
  const user = userEvent.setup();
  const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>()
    .mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce(undefined);
  render(<HandoffDecisions task={task} onControl={onControl} onRefresh={vi.fn()} onOpenReceipt={vi.fn()} />);
  await user.click(screen.getByText('Codex'));
  await user.click(screen.getByRole('button', { name: '交给Codex继续' }));
  expect(screen.getByRole('alert')).toHaveTextContent('连接中断');
  await user.click(screen.getByRole('button', { name: '交给Codex继续' }));
  expect(onControl.mock.calls[1][0]).toEqual(onControl.mock.calls[0][0]);
});
