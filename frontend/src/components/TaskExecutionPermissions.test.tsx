import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HubAdapterError } from '../api/hubAdapter';
import type { AssistantMemberId, ExecutionPermissionsSnapshot, TaskSummary } from '../types/hub';
import {
  createExecutionPermissions, emptyPermissionDraft, TASK_PERMISSIONS_UNSUPPORTED_REASON,
  TaskPermissionEditor, TaskPermissionFields,
} from './TaskExecutionPermissions';

const members: AssistantMemberId[] = ['codex', 'antigravity', 'deepseek'];
const workflowTask: TaskSummary = {
  projectId: 'project', taskId: 'task', title: '更换执行者', goal: '', capturedGoals: [],
  supportsGoalCapture: true, mode: 'workflow', status: 'in_progress', initiator: 'user',
  currentOwner: 'deepseek', resultRecipient: 'user', participants: members,
  currentVersion: 'v1', revision: 12, allowedActions: ['reassign'], updatedAt: '2026-11-30T00:00:00.000Z',
};

describe('事项执行权限', () => {
  it('默认折叠，展开后可为助手分别勾选列名与读取权限，并选择测试', async () => {
    const user = userEvent.setup();
    const loadTests = vi.fn(async () => [{ id: 'tests', label: 'npm test' }]);
    const directory = 'D:\\参考资料';
    const file = 'D:\\参考资料\\说明.pdf';
    const pickReference = vi.fn(async (kind: 'directory' | 'file') => ({
      cancelled: false,
      path: kind === 'directory' ? directory : file,
      source: 'desktop_app' as const,
    }));
    const submit = vi.fn();

    function CreationForm() {
      const [draft, setDraft] = useState(emptyPermissionDraft);
      return <form onSubmit={event => {
        event.preventDefault();
        submit(createExecutionPermissions(draft, members, 'deepseek', false));
      }}>
        <TaskPermissionFields api={{ loadTests, pickReference }} projectId="project" members={members}
          executor="deepseek" draft={draft} onChange={setDraft} />
        <button type="submit">创建事项</button>
      </form>;
    }

    render(<CreationForm />);
    const summary = screen.getByText('执行权限');
    expect(summary.closest('button')).toHaveAttribute('aria-expanded', 'false');
    expect(loadTests).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '创建事项' }));
    expect(submit).toHaveBeenCalledWith(undefined);

    await user.click(summary);
    expect(await screen.findByRole('checkbox', { name: 'npm test' })).toBeEnabled();
    expect(loadTests).toHaveBeenCalledWith('project', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const policy = screen.getByRole('combobox', { name: '终端与项目网页预览' });
    expect(policy).toHaveValue('workspace');
    await user.selectOptions(policy, 'ask');
    await user.click(screen.getByRole('button', { name: '完成设置' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: '创建事项' }));
    expect(submit).toHaveBeenLastCalledWith({ workspaceToolPolicy: 'ask' });
    await user.click(summary);
    const nextPolicy = screen.getByRole('combobox', { name: '终端与项目网页预览' });
    expect(nextPolicy).toHaveValue('ask');
    await user.selectOptions(nextPolicy, 'workspace');
    await user.click(screen.getByRole('button', { name: '添加参考资料' }));
    const dirFields = within(screen.getByRole('group', { name: '参考资料 1' }));
    await user.click(dirFields.getByRole('button', { name: '选择目录' }));
    expect(dirFields.getByLabelText('绝对路径')).toHaveValue(directory);
    await user.click(dirFields.getByRole('checkbox', { name: '只列文件名' }));
    await user.click(dirFields.getByRole('checkbox', { name: 'Antigravity' }));
    await user.click(dirFields.getByRole('checkbox', { name: 'DeepSeek' }));

    await user.click(screen.getByRole('button', { name: '添加参考资料' }));
    const fileFields = within(screen.getByRole('group', { name: '参考资料 2' }));
    await user.selectOptions(fileFields.getByLabelText('范围类型'), 'file');
    await user.click(fileFields.getByRole('button', { name: '选择文件' }));
    expect(fileFields.getByLabelText('绝对路径')).toHaveValue(file);
    expect(fileFields.queryByRole('checkbox', { name: '只列文件名' })).toBeNull();
    await user.click(fileFields.getByRole('checkbox', { name: '允许读取内容' }));
    await user.click(fileFields.getByRole('checkbox', { name: 'Antigravity' }));
    await user.click(screen.getByRole('checkbox', { name: '允许执行者修改项目文件' }));
    await user.click(screen.getByRole('checkbox', { name: 'npm test' }));
    await user.click(screen.getByRole('button', { name: '完成设置' }));
    await user.click(screen.getByRole('button', { name: '创建事项' }));

    expect(submit).toHaveBeenLastCalledWith({
      references: [
        { kind: 'directory', path: directory, access: 'list', member: 'antigravity' },
        { kind: 'directory', path: directory, access: 'list', member: 'deepseek' },
        { kind: 'file', path: file, access: 'read', member: 'antigravity' },
      ],
      projectWrite: true,
      testIds: ['tests'],
    });
  });

  it('工作流权限跟随当前执行岗位，日常事项仍可在权限里指定执行者', async () => {
    const user = userEvent.setup();
    const loadTests = vi.fn(async () => []);
    const props = { api: { loadTests }, projectId: 'project', members, draft: emptyPermissionDraft(), onChange: vi.fn() };
    const { rerender } = render(<TaskPermissionFields {...props} executor="codex" />);
    await user.click(screen.getByText('执行权限'));
    expect(await screen.findByText(/Antigravity当前的 Antigravity 通道暂不支持/)).toBeVisible();
    expect(screen.getByText('执行者 Codex')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '执行者' })).not.toBeInTheDocument();
    rerender(<TaskPermissionFields {...props} executor="deepseek" />);
    expect(screen.getByText('执行者 DeepSeek')).toBeVisible();
    rerender(<TaskPermissionFields {...props} executor="deepseek" chooseExecutor />);
    expect(screen.getByRole('combobox', { name: '执行者' })).toHaveValue('deepseek');
  });

  it('原有事项可单独切换工作区工具策略并查看绑定目录', async () => {
    const user = userEvent.setup();
    let snapshot: ExecutionPermissionsSnapshot = { executor: 'deepseek', grants: [] };
    const api = {
      loadTests: vi.fn(async () => []), load: vi.fn(async () => snapshot),
      add: vi.fn(async (_project: string, _task: string, update: { workspaceToolPolicy?: 'ask' | 'workspace' }) =>
        (snapshot = { ...snapshot, ...update })), revoke: vi.fn(async () => snapshot),
    };
    render(<TaskPermissionEditor task={workflowTask} members={members} api={api} disabled={false}
      directory="D:/bound-project" onRefresh={vi.fn()} refreshKey="initial" />);
    await user.click(screen.getByText('执行权限'));
    const policy = await screen.findByLabelText('终端与项目网页预览');
    expect(policy).toHaveValue('workspace');
    expect(screen.getByText('D:/bound-project')).toBeVisible();
    expect(screen.queryByText(/日常交办和六个正式岗位/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '查看权限说明' }));
    expect(screen.getByText(/日常交办和六个正式岗位/)).toBeVisible();
    expect(screen.getByText(/使用终端还需项目写入授权/)).toHaveTextContent('其他正式岗位可读取源码和预览项目网页');
    expect(screen.getByText(/咨询交办只供助手阅读资料/)).toBeVisible();
    expect(screen.getByText(/终端可只读访问项目外的普通本机文件/)).toBeVisible();
    expect(screen.getByText(/逐次批准完整命令和额外可写目录/)).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name:'权限说明' })).toBeNull();
    expect(screen.getByRole('dialog', { name:'事项执行权限' })).toBeVisible();
    await user.selectOptions(policy, 'ask');
    expect(api.add).toHaveBeenLastCalledWith('project', 'task', { workspaceToolPolicy: 'ask' });
    expect(policy).toHaveValue('ask');
    await user.selectOptions(policy, 'workspace');
    expect(api.add).toHaveBeenLastCalledWith('project', 'task', { workspaceToolPolicy: 'workspace' });
    expect(policy).toHaveValue('workspace');
  });

  it('更换工作流执行者时先显示项目写权限和测试范围，再提交已确认的授权', async () => {
    const user = userEvent.setup();
    const snapshot: ExecutionPermissionsSnapshot = { executor: 'deepseek', grants: [] };
    const api = {
      loadTests: vi.fn(async () => []), load: vi.fn(async () => snapshot),
      add: vi.fn(async () => snapshot), revoke: vi.fn(async () => snapshot),
    };
    const onRefresh = vi.fn();
    const control = vi.fn().mockRejectedValueOnce(new HubAdapterError('CONFLICT', '确认执行权限交接', {
      status: 409, serverCode: 'EXECUTOR_PERMISSION_HANDOFF',
      current: { member: 'codex', projectWrite: true, testIds: ['tests'],
        tests: [{ id: 'tests', label: 'npm test' }], confirmation: 'reviewed-grant-scope' },
    })).mockResolvedValueOnce(undefined);
    render(<TaskPermissionEditor task={workflowTask} members={members} api={api} disabled={false}
      onControl={control} onRefresh={onRefresh} refreshKey="initial" />);
    expect(api.load).not.toHaveBeenCalled();

    await user.click(screen.getByText('执行权限'));
    await user.selectOptions(await screen.findByLabelText('指定执行者'), 'codex');
    await user.click(screen.getByRole('button', { name: '更新执行者' }));
    const preview = within(await screen.findByRole('group', { name: '确认执行权限交接' }));
    expect(preview.getByText('Codex将接手执行。是否授予以下事项权限？')).toBeVisible();
    expect(preview.getByText('修改当前项目文件')).toBeVisible();
    expect(preview.getByText('npm test')).toBeVisible();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project', taskId: 'task', action: 'reassign', step: 'execute', recipient: 'codex',
      expectedVersion: 'v1', expectedRevision: 12,
    }));
    expect(control.mock.calls[0][0].executionPermissionConfirmation).toBeUndefined();

    await user.click(preview.getByRole('button', { name: '授权并交接' }));
    expect(control).toHaveBeenCalledTimes(2);
    expect(control).toHaveBeenLastCalledWith({
      ...control.mock.calls[0][0], executionPermissionHandoff: 'grant', executionPermissionConfirmation: 'reviewed-grant-scope',
    });
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('把受不兼容通道阻塞的原交办改派给支持事项权限的助手', async () => {
    const user = userEvent.setup();
    const snapshot: ExecutionPermissionsSnapshot = { executor: 'deepseek', grants: [] };
    const api = {
      loadTests: vi.fn(async () => []), load: vi.fn(async () => snapshot),
      add: vi.fn(async () => snapshot), revoke: vi.fn(async () => snapshot),
    };
    const control = vi.fn(async () => {});
    const task: TaskSummary = { ...workflowTask, currentOwner: 'antigravity', dispatch: {
      state: 'failed', handoffId: 'blocked-review', detail: TASK_PERMISSIONS_UNSUPPORTED_REASON,
      attemptedAt: '2026-11-30T00:00:00.000Z', canRetry: false,
    } };
    render(<TaskPermissionEditor task={task} members={members} api={api} disabled={false}
      onControl={control} onRefresh={vi.fn()} refreshKey="initial" />);
    await user.click(screen.getByText('执行权限'));
    const replacement = await screen.findByRole('combobox', { name: '受阻交办的新助手' });
    expect(within(replacement).queryByRole('option', { name: 'Antigravity' })).toBeNull();
    await user.selectOptions(replacement, 'codex');
    await user.click(screen.getByRole('button', { name: '改派这条交办' }));
    expect(control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'project', taskId: 'task', action: 'reassign', handoffId: 'blocked-review', recipient: 'codex',
      expectedVersion: 'v1', expectedRevision: 12,
    }));
  });
});

it('取消独立的权限设置不改变新事项，填写参考路径按回车不创建事项', async () => {
  const user = userEvent.setup();
  const update = vi.fn();
  const submit = vi.fn();
  render(<form onSubmit={event => { event.preventDefault(); submit(); }}>
    <TaskPermissionFields projectId="p" members={['codex']} api={{loadTests:async()=>[]}}
      executor="codex" draft={emptyPermissionDraft()} onChange={update} />
    <button>创建事项</button>
  </form>);
  await user.click(screen.getByText('执行权限'));
  await user.click(screen.getByRole('button',{name:'添加参考资料'}));
  await user.type(screen.getByLabelText('绝对路径'),'D:/demo{Enter}');
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(update).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});
