import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import App from '../App';
import { HubAdapterError, MockHubAdapter } from '../api/hubAdapter';
import { WORKFLOW_STAGES } from '../constants/members';

it('同一个项目只提供通过本机核对的 WorkBuddy 版本', async () => {
  const adapter = new MockHubAdapter();
  const pair = (localVerified:boolean) => ({status:vi.fn(async()=>({available:true,enabled:true,state:'paired',
    managedHere:true,localVerified})),revoke:vi.fn(),invite:vi.fn()});
  Object.defineProperties(adapter, {workBuddyPairing:{value:pair(false)}, workBuddyIntlPairing:{value:pair(true)}});
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await screen.findByText('核对两笔金额', { selector: 'h1' });
  fireEvent.click(within(screen.getByTestId('project-drawer')).getByRole('button',{name:'新建事项'}));
  const form = within(screen.getByTestId('create-task-form'));
  const owners = within(form.getByLabelText('当前负责人'));
  expect(await owners.findByRole('option',{name:/WorkBuddy AI/})).toBeInTheDocument();
  expect(owners.queryByRole('option',{name:/WorkBuddy（国内版）/})).toBeNull();
});

it('新建事项只保存事项，响应丢失用原编号重试，成功后再配置六岗', async () => {
  const user = userEvent.setup();
  const adapter = new MockHubAdapter();
  const probe = adapter.getProjectModelCapabilities.bind(adapter);
  vi.spyOn(adapter, 'getProjectModelCapabilities').mockImplementation(async (id,member,options) => {
    const caps = await probe(id,member,options);
    if(member==='deepseek') caps.reasoning=[{model:'demo-deepseek',levels:['off','high'],current:'off'}];
    return caps;
  });
  const projects = await adapter.listProjects();
  vi.spyOn(adapter, 'listProjects').mockResolvedValue(projects.map(project => ({
    ...project, activeMembers: ['codex', 'deepseek'],
  })));
  const submit = vi.spyOn(adapter, 'createTask')
    .mockRejectedValueOnce(new HubAdapterError('DISCONNECTED', '创建响应未收到'));
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await screen.findByText('核对两笔金额', { selector: 'h1' });
  await user.click(within(screen.getByTestId('project-drawer')).getByRole('button', { name: '新建事项' }));
  const form = within(screen.getByTestId('create-task-form'));
  fireEvent.change(form.getByRole('textbox', { name: '新事项名称' }), { target: { value: '六岗检查' } });
  fireEvent.change(form.getByLabelText('创建后打开'),{target:{value:'workflow'}});
  fireEvent.change(form.getByLabelText('当前负责人'),{target:{value:'deepseek'}});
  expect(form.queryByText('六步岗位负责人')).toBeNull();
  await user.click(form.getByRole('button', {name:'创建事项'}));
  const retry = await form.findByRole('button', {name:'重试创建（同编号）'});
  expect(submit.mock.calls[0][0]).toMatchObject({currentOwner:'deepseek'});
  expect(submit.mock.calls[0][0]).not.toHaveProperty('workflow');
  expect(submit.mock.calls[0][0]).not.toHaveProperty('launchMembers');
  expect(form.getByLabelText('当前负责人')).toBeDisabled();
  expect(form.getByLabelText('创建后打开')).toBeDisabled();
  await user.click(retry);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
  const roles=within(await screen.findByTestId('workflow-launch-modal'));
  for (const stage of WORKFLOW_STAGES) {
    const field = roles.getByLabelText<HTMLSelectElement>(stage.label+'负责人');
    expect([...field.options].filter(option => !option.disabled).map(option => option.value)).toEqual(['codex','deepseek']);
  }
  await user.click(roles.getByRole('button',{name:'自定义分组'}));
  fireEvent.change(roles.getByLabelText('定稿会话'),{target:{value:'draft'}});
  await user.click(roles.getByText('岗位模型与思考强度'));
  fireEvent.change(await roles.findByLabelText('执行思考强度'),{target:{value:'high'}});
  fireEvent.change(roles.getByLabelText('定稿模型'),{target:{value:'default'}});
  expect(roles.getByLabelText('执行思考强度')).toHaveValue('high');
  expect(roles.getByLabelText('定稿模型')).toHaveValue('default');
}, 30_000);

it('窄栏整列切换，宽栏并排，创建窗口关闭后不丢列表筛选或焦点', async () => {
  const user = userEvent.setup();
  const adapter = new MockHubAdapter();
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await screen.findByRole('heading', {name:'核对两笔金额'});
  const drawer = screen.getByTestId('project-drawer');
  const lists = within(drawer);
  const resize = screen.getByTestId('sidebar-resizer');
  fireEvent.keyDown(resize, {key:'Home'});
  expect(drawer).toHaveClass('is-compact-sidebar');
  expect(drawer).not.toHaveClass('is-stacked');
  await user.click(lists.getByRole('button', {name:'项目列表'}));
  expect(drawer).toHaveClass('mobile-level-projects');
  await user.type(lists.getByLabelText('筛选项目'), '核账');
  const create = lists.getByRole('button', {name:'新建项目'});
  await user.click(create);
  const projectDialog = lists.getByRole('dialog', {name:'新建合作项目'});
  expect(within(projectDialog).getByLabelText('新项目目录')).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(create).toHaveFocus();
  expect(lists.queryByRole('dialog')).toBeNull();
  await user.click(lists.getByRole('button', {name:'事项列表'}));
  expect(drawer).toHaveClass('mobile-level-tasks');
  await user.click(lists.getByRole('button', {name:'新建事项'}));
  const taskDialog = lists.getByRole('dialog', {name:'新建事项'});
  expect(within(taskDialog).getByTestId('create-task-form')).toBeVisible();
  await user.keyboard('{Escape}');
  fireEvent.keyDown(resize, {key:'End'});
  expect(drawer).not.toHaveClass('is-compact-sidebar');
  expect(lists.queryByRole('navigation',{name:'切换项目和事项'})).toBeNull();
  expect(lists.getByLabelText('筛选项目')).toHaveValue('核账');
  expect(lists.getByLabelText('筛选事项')).toBeVisible();
});
