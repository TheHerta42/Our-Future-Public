import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { MockHubAdapter } from '../api/hubAdapter';

afterEach(cleanup);

it('keeps a rejected draft available and preserves newer edits while a retry is being saved', async () => {
  const adapter = new MockHubAdapter();
  const original = adapter.updateTaskGoal.bind(adapter);
  let allowSave!: () => void;
  const gate = new Promise<void>(resolve => { allowSave = resolve; });
  vi.spyOn(adapter, 'updateTaskGoal')
    .mockRejectedValueOnce(new Error('连接中断'))
    .mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
  const user = userEvent.setup();
  render(<App adapterOverride={adapter} disableAutoHubProbe />);
  await screen.findByRole('heading', { name: '核对两笔金额' });
  await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
  const panel = within(await screen.findByTestId('captured-goals-panel'));
  const editor = panel.getByLabelText('整理我的需求草稿');
  const button = panel.getByRole('button', { name: '确认这是我的目标' });
  await user.clear(editor);
  await user.type(editor, '已提交的版本');
  await user.click(button);
  expect(await panel.findByRole('alert')).toHaveTextContent('目标保存失败，草稿已保留。连接中断');
  expect(panel.queryByText('已确认目标')).not.toBeInTheDocument();
  expect(editor).toHaveValue('已提交的版本');

  await user.click(button);
  expect(button).toBeDisabled();
  await user.clear(editor);
  await user.type(editor, '正在修改的新草稿');
  await act(async () => { allowSave(); });
  await waitFor(() => expect(button).toBeEnabled());
  expect(panel.queryByRole('alert')).not.toBeInTheDocument();
  expect(panel.getByText('已确认目标')).toBeInTheDocument();
  expect(editor).toHaveValue('正在修改的新草稿');
  expect((await adapter.listProjectTasks('ledger-demo')).find(task => task.taskId === 'check-totals')?.goal)
    .toBe('已提交的版本');
});
