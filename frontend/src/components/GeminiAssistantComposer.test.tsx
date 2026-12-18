import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../App';
import { MockHubAdapter } from '../api/hubAdapter';
import { normalizeWorkbenchApprovals } from '../api/normalize';

afterEach(cleanup);

it('新建事项的负责人和六个岗位均可选Gemini，账号随事项提交', async () => {
  const user = userEvent.setup();
  const adapter = new MockHubAdapter();
  const projects = await adapter.listProjects();
  vi.spyOn(adapter,'listProjects').mockResolvedValue(projects.map(project => ({
    ...project, activeMembers:['codex','antigravity','deepseek','gemini'],
  })));
  const create = vi.spyOn(adapter,'createTask');
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await user.click(await screen.findByRole('button',{name:'新建事项'}));
  const form = within(screen.getByTestId('create-task-form'));
  await user.type(form.getByRole('textbox',{name:'新事项名称'}),'云端验收');
  await user.selectOptions(form.getByLabelText('当前负责人'),'gemini');
  await user.click(form.getByText('模型与执行权限'));
  await user.selectOptions(form.getByLabelText('Gemini账号'),'chrome');
  await user.selectOptions(form.getByLabelText('创建后打开'),'workflow');
  await user.click(form.getByRole('button',{name:'创建事项'}));
  await waitFor(()=>expect(create).toHaveBeenCalledWith(expect.objectContaining({currentOwner:'gemini', geminiSlot:'chrome'})));
  expect(create.mock.calls[0][0]).not.toHaveProperty('workflow');
  const modal=within(await screen.findByTestId('workflow-launch-modal'));
  const roles=modal.getAllByRole('combobox',{name:/负责人$/});
  expect(roles).toHaveLength(6);
  for (const role of roles) {
    await user.selectOptions(role,'gemini');
    expect(role).toHaveValue('gemini');
  }
}, 20_000);

it('日常事项从 @ 入口把指定文件和账号交给云端助手', async () => {
  const base = new MockHubAdapter();
  const originalList = base.listProjectTasks.bind(base);
  const assign = vi.fn(async () => 'cloud-turn');
  const list = vi.fn(async () => []);
  const group = vi.spyOn(base, 'sendPublicGroupMessage');
  const adapter = Object.assign(base, { geminiAssistant: {list, assign},
    listProjectTasks: async (project: string) => (await originalList(project)).map(task => ({...task, mode:'daily' as const})) });
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button',{name:'Gemini · 指定文件交办'}));
  await user.selectOptions(screen.getByRole('combobox',{name:'账号'}),'chrome');
  await user.type(screen.getByRole('textbox',{name:'交办内容'}),'同步标题');
  const file=screen.getByRole('textbox',{name:'项目文件路径'});
  await user.type(file,'notes.txt{Enter}README.md{Enter}');
  expect(assign).not.toHaveBeenCalled();
  expect(screen.getByRole('button',{name:'notes.txt 允许修改'})).toHaveAttribute('aria-pressed','false');
  await user.click(screen.getByRole('button',{name:'README.md 允许修改'}));
  expect(screen.getByText(/仅可写回 1 个/)).toBeInTheDocument();
  await user.click(screen.getByRole('button',{name:'发送给Gemini'}));
  await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.any(String),expect.any(String),expect.objectContaining({
    slot:'chrome',prompt:'同步标题',projectFiles:['notes.txt'],writeFiles:['README.md'],expectedVersion:expect.any(String),
  })));
  expect(group).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button',{name:'返回对话'}));
  expect(screen.getByRole('textbox',{name:'在公开群发言'})).toBeInTheDocument();
});

it('两个账号的敏感外发审批均进入顶栏', () => {
  const items = ['gemini-edge','gemini-chrome'].map(member => ({member,id:member,projectId:'p',taskId:'t',
    expiresAt:new Date(Date.now()+10000).toISOString()}));
  expect(normalizeWorkbenchApprovals(items)?.map(item => item.member)).toEqual(['gemini-edge','gemini-chrome']);
});
