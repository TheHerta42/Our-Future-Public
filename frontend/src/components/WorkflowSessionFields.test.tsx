import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter } from '../api/hubAdapter';
import { normalizeTask, normalizeWorkflowInfo } from '../api/normalize';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import { sessionGroupsFor } from '../lib/workflowSessions';
import type { WorkflowLaunchOptions } from '../types/hub';
import { WorkflowModal } from './WorkflowModal';
import { WorkflowProgress } from './WorkflowProgress';

afterEach(() => vi.restoreAllMocks());

const task = normalizeTask({ projectId: 'star', taskId: 'cards', currentVersion: 'v1', mode: 'workflow' })!;
const roles = { ...DEFAULT_WORKFLOW_ROLES, execute: 'codex' as const };

it('Codex兼任初拟、定稿、执行及终审时，可只让部分岗位共享会话', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn();
  render(<WorkflowModal mode="arm" task={task} initialOptions={{ roles }}
    onConfirm={confirm} onClose={vi.fn()} />);
  expect(screen.getByRole('button', { name: '岗位独立' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(screen.getByRole('button', { name: '自定义分组' }));
  expect(screen.getByLabelText('执行会话')).toHaveValue('execute');
  expect(within(screen.getByLabelText('终审会话')).queryByRole('option', { name: '与评议同组' })).toBeNull();
  await user.selectOptions(screen.getByLabelText('执行会话'), 'finalize');
  await user.selectOptions(screen.getByLabelText('定稿会话'), 'draft');
  expect(screen.getByText('初拟 + 定稿 + 执行')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('执行会话'), 'execute');
  expect(screen.getByText('初拟 + 定稿')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '启用，等我下一条发言触发' }));
  expect(confirm.mock.calls[0][0]).toEqual({ roles, autoFinalize: true,
    sessionPolicy: 'custom', sessionGroups: { finalize: 'draft' } });
});

it('重跑改派后，新负责人不会取得上一位的分组和模型，其他岗位保留原设置', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn();
  render(<WorkflowModal mode="rerun" task={task} initialOptions={{
    roles, sessionPolicy: 'custom', sessionGroups: { finalize: 'draft', execute: 'draft' },
    stageModels: { draft: 'old', finalize: 'default' }, stageEfforts: { draft: 'high', execute: 'xhigh' },
  }} onConfirm={confirm} onClose={vi.fn()} />);
  expect(screen.getByText('初拟 + 定稿 + 执行')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('初拟负责人'), 'antigravity');
  expect(screen.getByText('定稿 + 执行')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '按此分工重跑' }));
  expect(confirm.mock.calls[0][0]).toEqual({ roles: { ...roles, draft: 'antigravity' }, autoFinalize: true,
    sessionPolicy: 'custom', sessionGroups: { execute: 'finalize' },
    stageModels: { finalize: 'default' }, stageEfforts: { execute: 'xhigh' } });
});

it('切换共享后不发送此前保存的分组，WorkBuddy 显示桌面端提示', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn();
  render(<WorkflowModal mode="edit" task={task} initialOptions={{
    roles: { ...roles, execute: 'workbuddy' }, sessionPolicy: 'custom', sessionGroups: { finalize: 'draft' },
  }} bridges={{ workbuddy: { canAssignWorkflow: true } }} onConfirm={confirm} onClose={vi.fn()} />);
  expect(screen.getByText(/WorkBuddy 的会话由桌面端管理/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: '共享会话' }));
  await user.click(screen.getByRole('button', { name: '保存岗位设置' }));
  expect(confirm.mock.calls[0][0].sessionPolicy).toBe('shared');
  expect(confirm.mock.calls[0][0]).not.toHaveProperty('sessionGroups');
});

it('读取历史配置只采纳有效岗名，同名组不跨助手，旧轮次仍显示共享', () => {
  const info = normalizeWorkflowInfo({ workflowId: 'old', roles, sessionPolicy: 'custom',
    sessionGroups: { finalize: 'draft', review: 'draft', approve: 'bad', bogus: 'draft' },
    stageModelOwners: { draft: 'codex', review: 'antigravity', finalize: 'codex', execute: 'deepseek' },
    stageModels: { finalize: 'planner', draft: {}, other: 'old', execute: 'old-owner-only' },
    stageEfforts: { finalize: 'high', review: 'high', draft: 'unknown', execute: 'medium' } })!;
  expect(info.sessionGroups).toEqual({ finalize: 'draft', review: 'draft' });
  expect(sessionGroupsFor(info.roles, info.sessionGroups)).toEqual({ finalize: 'draft' });
  expect(info.stageModels).toEqual({ finalize: 'planner' });
  expect(info.stageEfforts).toEqual({ finalize: 'high', review: 'high' });
  const view = render(<WorkflowProgress task={task} workflow={info} />);
  fireEvent.click(view.container.querySelector('summary')!);
  expect(screen.getByText('会话策略 · 自定义分组')).toBeVisible();
  expect(screen.getByText('与初拟同组 · planner · 思考强度高')).toBeVisible();
  view.rerender(<WorkflowProgress task={task} workflow={normalizeWorkflowInfo({ workflowId: 'old' })} />);
  expect(screen.getByText('会话策略 · 共享会话')).toBeVisible();
});

it('云端账号切换后只清除原账号的岗位模型', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn();
  const initialOptions: WorkflowLaunchOptions = {
    roles: { ...roles, review: 'gemini', supervise: 'gemini' },
    stageModels: { review: 'edge-only', supervise: 'edge-only', draft: 'planner' },
    stageEfforts: { draft: 'low' },
  };
  const dialog = (geminiSlot: 'chrome' | 'edge') => <WorkflowModal mode="rerun" task={{ ...task, geminiSlot }}
    initialOptions={initialOptions} onConfirm={confirm} onClose={vi.fn()} />;
  const view = render(dialog('edge'));
  view.rerender(dialog('chrome'));
  await user.click(screen.getByRole('button', { name: '按此分工重跑' }));
  expect(confirm.mock.calls[0][0]).toEqual({ roles: initialOptions.roles, autoFinalize: true, sessionPolicy: 'stage',
    stageModels: { draft: 'planner' }, stageEfforts: { draft: 'low' } });
});

it('新建和已有事项的 HTTP 请求均完整携带岗位设置', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json({ created: true }));
  const adapter = new HttpHubAdapter('http://localhost:4318');
  const workflow: WorkflowLaunchOptions = { roles, sessionPolicy: 'custom', sessionGroups: { finalize: 'draft' },
    stageModels: { finalize: 'default' }, stageEfforts: { approve: 'high' } };
  const scope = { projectId: task.projectId, taskId: task.taskId };
  await adapter.createTask({ ...scope, title: '社区文化节', goal: '完成游戏设计', workflow });
  await adapter.controlTask({ ...scope, action: 'start_workflow', requestId: 'rerun', expectedVersion: 'v1', ...workflow });
  const [create, start] = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(create.workflow).toEqual(workflow);
  expect(start).toEqual({ action: 'start_workflow', requestId: 'rerun', expectedVersion: 'v1', ...workflow });
});
