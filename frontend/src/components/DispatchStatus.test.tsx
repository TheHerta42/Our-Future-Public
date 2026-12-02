import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { DispatchStatus } from './DispatchStatus';

const dispatch = { handoffId: 'handoff', state: 'needs_check', attemptedAt: '', canRetry: false } as const;

describe('原生派发状态', () => {
  it.each([
    ['native_agent_terminated', 'Antigravity 报告本轮因错误终止，工作台未收到有效回执。'],
    ['native_turn_ended_without_receipt', 'Antigravity 的本轮运行已结束，工作台未收到有效回执。'],
    ['provider_native_receipt_timeout', '等待 Antigravity 回执已超时。请打开该事项的原会话，核对本轮是否已经停止。'],
    ['provider_connection_lost', '助手与工作台的连接已中断。请核对原会话和已有改动后再决定是否重新派发。'],
  ])('显示原生状态 %s，等待操作者处理', (detail, message) => {
    const task = normalizeTask({ projectId: 'project', taskId: 'task',
      dispatch: { ...dispatch, recipient: 'antigravity', detail } })!;
    const control = vi.fn();
    render(<DispatchStatus task={task} onControl={control} onRefresh={vi.fn()} />);
    expect(screen.getByText(message)).toBeVisible();
    expect(control).not.toHaveBeenCalled();
  });
});
