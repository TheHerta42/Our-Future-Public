import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import type { WorkflowInfo } from './types/hub';
import { detectLeadingMention, HttpHubAdapter } from './api/hubAdapter';
import { ALL_ASSISTANTS, DEFAULT_WORKFLOW_ROLES, MEMBER_PROFILES, WORKFLOW_STAGES } from './constants/members';

function useEmptyHub(projectStatus = 200) {
  const get = vi.fn(async (url: string) => {
    if (url === '/api/v1/system/notices') {
      return new Response(null, { status: 404 });
    }
    const status = url === '/api/v1/projects' ? projectStatus : 200;
    const body = url === '/api/v1/health' ? { version: 'test' } : [];
    return Response.json(body, { status });
  });
  vi.stubGlobal('fetch', get);
  return get;
}

function stubWorkflowHub(workflow?: WorkflowInfo, members = ALL_ASSISTANTS,
  create?: (body: Record<string, unknown>) => Response) {
  const project = { projectId: 'example', title: '测试项目', activeMembers: members };
  const task = { projectId: project.projectId, taskId: 'task', title: '测试事项', mode: workflow ? 'workflow' : 'daily',
    currentVersion: 'v1', revision: 1, status: 'active', participants: ALL_ASSISTANTS, allowedActions: ['start_workflow', 'send_message'] };
  const path = '/api/v1/projects/example/tasks';
  const start = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/projects') return Response.json([project]);
    if (url === path && init?.method === 'POST' && create) return create(JSON.parse(String(init.body)));
    if (url === path) return Response.json([task]);
    if (url === path + '/task/workflow') return Response.json(workflow ?? null);
    if (url === path + '/task/messages') return Response.json({ eventId: 'message' });
    if (url === path + '/task/control') {
      start(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    if (url === '/api/v1/system/notices') return new Response(null, { status: 404 });
    return Response.json([]);
  });
  return start;
}

afterEach(() => vi.unstubAllGlobals());

describe('首次打开协作控制台', () => {
  it('从同源 Hub 读取项目，并显示空列表的创建入口', async () => {
    const get = useEmptyHub();
    render(<App disablePersistence />);
    expect(await screen.findByTestId('no-projects-state')).toHaveTextContent('新建一个合作项目');
    expect(get.mock.calls.map(([url]) => url)).toContain('/api/v1/projects');
  });

  it('当 Hub 需要验证时显示会话提示', async () => {
    useEmptyHub(401);
    render(<App disablePersistence />);
    expect(await screen.findByTestId('auth-required-banner')).toBeVisible();
    expect(screen.queryByTestId('no-projects-state')).toBeNull();
  });

  it('能用界面上显示的服务名称派发任务', () => {
    for (const member of ALL_ASSISTANTS) {
      expect(detectLeadingMention('@' + MEMBER_PROFILES[member].name)).toBe(member);
    }
    expect(detectLeadingMention('@unknown')).toBeNull();
  });

  it('已有活动轮时报告岗位冲突，重复提交成功的请求时接受原交接回执', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(Response.json({ created: false }))
      .mockResolvedValueOnce(Response.json({ created: false, replayed: true, handoffId: 'first-handoff' }));
    vi.stubGlobal('fetch', get);
    const adapter = new HttpHubAdapter();
    const request = { projectId: 'example', taskId: 'task', expectedVersion: 'v1', requestId: 'request',
      action: 'start_workflow' as const, roles: DEFAULT_WORKFLOW_ROLES };
    await expect(adapter.controlTask(request)).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    await expect(adapter.controlTask(request)).resolves.toBeUndefined();
  });

  it('发送首条消息才启动工作流，并使用确认后的六个岗位和快通设置', async () => {
    const user = userEvent.setup();
    const start = stubWorkflowHub();
    render(<App disablePersistence />);
    await user.click(await screen.findByRole('button', { name: '启动六步工作流' }));
    expect(within(await screen.findByRole('dialog')).getAllByRole('combobox')).toHaveLength(6);
    await user.keyboard('{Escape}');
    expect(start).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: '启动工作流' }));
    const dialog = within(await screen.findByRole('dialog'));
    const roles = { draft: 'deepseek', review: 'codex', finalize: 'antigravity',
      execute: 'codex', supervise: 'deepseek', approve: 'antigravity' } as const;
    for (const { id, label } of WORKFLOW_STAGES) {
      const select = dialog.getByRole('combobox', { name: label + '负责人' });
      expect(select).toHaveValue(DEFAULT_WORKFLOW_ROLES[id]);
      await user.selectOptions(select, roles[id]);
    }
    await user.click(dialog.getByRole('checkbox', { name: /启用快通/ }));
    await user.click(dialog.getByRole('button', { name: '启用，等我下一条发言触发' }));

    await user.click(screen.getByRole('button', { name: '修改岗位' }));
    const draft = within(await screen.findByRole('dialog'));
    expect(draft.getByLabelText('执行负责人')).toHaveValue(roles.execute);
    expect(draft.getByRole('checkbox', { name: /启用快通/ })).not.toBeChecked();
    await user.selectOptions(draft.getByLabelText('初拟负责人'), 'codex');
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: '修改岗位' }));
    const edit = within(await screen.findByRole('dialog'));
    expect(edit.getByLabelText('初拟负责人')).toHaveValue(roles.draft);
    await user.selectOptions(edit.getByLabelText('执行负责人'), 'antigravity');
    await user.click(edit.getByRole('button', { name: '保存岗位设置' }));
    expect(start).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText('在公开群发言'), '开始本轮');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({
      action: 'start_workflow', roles: { ...roles, execute: 'antigravity' }, autoFinalize: false,
    })));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('重跑前可沿用上一轮岗位，再单独修改本轮负责人', async () => {
    const user = userEvent.setup();
    const roles = { ...DEFAULT_WORKFLOW_ROLES, execute: 'antigravity' } as const;
    const start = stubWorkflowHub({
      workflowId: 'round', inputVersion: 'v1', status: 'interrupted', step: 'execute',
      roles, waitingInput: '保留本轮补充', autoFinalizeEnabled: false,
    });
    render(<App disablePersistence />);
    await user.click(await screen.findByRole('button', { name: '用补充内容重跑新一轮' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByLabelText('执行负责人')).toHaveValue(roles.execute);
    expect(dialog.getByRole('checkbox', { name: /启用快通/ })).not.toBeChecked();
    await user.selectOptions(dialog.getByLabelText('执行负责人'), 'codex');
    expect(start).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: '按此分工重跑' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({
      action: 'start_workflow', roles: { ...roles, execute: 'codex' },
      autoFinalize: false, operatorInput: '保留本轮补充',
    })));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('新建工作流事项的岗位独立于执行权限，重试沿用已提交的岗位', async () => {
    const user = userEvent.setup();
    const create = vi.fn((body: Record<string, unknown>) => Response.json({ ...body, projectId: 'example' }))
      .mockImplementationOnce(() => { throw new Error('响应未收到'); });
    stubWorkflowHub(undefined, ['codex', 'deepseek'], create);
    render(<App disablePersistence />);
    await screen.findByRole('heading', { name: '测试事项' });
    await user.click(screen.getByRole('button', { name: '新建事项' }));
    const form = within(screen.getByTestId('create-task-form'));
    await user.type(form.getByRole('textbox', { name: '新事项名称' }), '岗位测试');
    await user.selectOptions(form.getByLabelText('起始模式'), 'workflow');
    const roles = within(form.getByRole('group', { name: '六步岗位负责人' }));
    const fields = roles.getAllByRole('combobox');
    expect(fields).toHaveLength(6);
    for (const [index, field] of fields.entries()) {
      expect(within(field).getAllByRole('option').map(option => option.getAttribute('value'))).toEqual(['codex', 'deepseek']);
      await user.selectOptions(field, index % 2 === 0 ? 'deepseek' : 'codex');
    }
    const expectedRoles = Object.fromEntries(WORKFLOW_STAGES.map(({ id }, index) =>
      [id, index % 2 === 0 ? 'deepseek' : 'codex']));
    await user.click(form.getByRole('button', { name: '创建并启动六步工作流' }));
    const retry = await form.findByRole('button', { name: '重试创建（同编号）' });
    expect(create.mock.calls[0][0]).toMatchObject({ currentOwner: 'deepseek', workflow: { roles: expectedRoles } });
    for (const [index, field] of fields.entries()) {
      expect(field).toBeDisabled();
      expect(field).toHaveValue(expectedRoles[WORKFLOW_STAGES[index].id]);
    }
    await user.click(retry);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
  });
});
