import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ALL_ASSISTANTS } from '../constants/members';
import { emptyPermissionDraft, TaskPermissionFields } from './TaskExecutionPermissions';

describe('事项执行权限', () => {
  it('工作流权限跟随当前执行岗位，日常事项仍可在权限里指定执行者', async () => {
    const user = userEvent.setup();
    const loadTests = vi.fn(async () => []);
    const props = { api: { loadTests }, projectId: 'project', members: ALL_ASSISTANTS, draft: emptyPermissionDraft(), onChange: vi.fn() };
    const { rerender } = render(<TaskPermissionFields {...props} executor="codex" />);
    await user.click(screen.getByText('执行权限'));
    expect(await screen.findByText('执行者 Codex')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '执行者' })).not.toBeInTheDocument();
    rerender(<TaskPermissionFields {...props} executor="deepseek" />);
    expect(screen.getByText('执行者 DeepSeek')).toBeVisible();
    rerender(<TaskPermissionFields {...props} executor="deepseek" chooseExecutor />);
    expect(screen.getByRole('combobox', { name: '执行者' })).toHaveValue('deepseek');
  });
});
