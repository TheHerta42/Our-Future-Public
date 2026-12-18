import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import App from '../App';
import { MockHubAdapter } from '../api/hubAdapter';
import { normalizeTask, normalizeWorkflowInfo } from '../api/normalize';
import type { WorkBuddyState } from '../api/workBuddyPairing';
import { readWorkBuddyTask } from '../api/workBuddyTask';
import { ALL_ASSISTANTS, DEFAULT_WORKFLOW_ROLES, WORKFLOW_STAGES } from '../constants/members';
import { workflowControlAnchor } from './WorkflowControls';
import { WorkflowDelegationForm } from './WorkflowDelegation';
import { WorkflowModal } from './WorkflowModal';
import { WorkBuddyHistory } from './WorkBuddyHistory';

it('日常新建事项只列已配对的 WorkBuddy，选为负责人不会启动助手', async () => {
  const user = userEvent.setup();
  const paired = { domestic: false, international: false };
  const pairing = (edition: keyof typeof paired) => ({
    status: vi.fn(async (): Promise<WorkBuddyState> => ({ available: true, enabled: paired[edition],
      state: paired[edition] ? 'paired' : 'disabled' })), invite: vi.fn(), revoke: vi.fn(),
  });
  const adapter = Object.assign(new MockHubAdapter(), {
    workBuddyPairing: pairing('domestic'), workBuddyIntlPairing: pairing('international'),
  });
  const create = vi.spyOn(adapter, 'createTask');
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await user.click(await screen.findByRole('button', { name: '新建事项' }));
  const form = within(screen.getByTestId('create-task-form'));
  const owner = form.getByLabelText('当前负责人');
  expect(form.queryByText('同时启动的助手')).toBeNull();
  for (const edition of [/WorkBuddy（国内版）/, /WorkBuddy AI（国际版）/]) {
    expect(within(owner).queryByRole('option', { name: edition })).toBeNull();
  }
  paired.domestic = true;
  paired.international = true;
  fireEvent(window, new Event('workbuddy-pairing-changed'));
  expect(await within(owner).findByRole('option', {name:/^WorkBuddy（国内版）(?: · .*)?$/})).toBeEnabled();
  expect(await within(owner).findByRole('option', {name:/^WorkBuddy AI（国际版）(?: · .*)?$/})).toBeEnabled();
  await user.selectOptions(owner, 'workbuddy-intl');
  fireEvent.change(form.getByRole('textbox', { name: '新事项名称' }), { target: { value: '双版本创建' } });
  await user.click(form.getByRole('button', { name: '创建事项' }));
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0][0].currentOwner).toBe('workbuddy-intl');
  expect(create.mock.calls[0][0]).not.toHaveProperty('launchMembers');
  expect(create.mock.calls[0][0].memberModels?.workbuddy).toBeUndefined();
  expect(create.mock.calls[0][0].memberModels?.['workbuddy-intl']).toBeUndefined();
}, 15_000);

it('新建事项选择工作流时只打开配置，显式选用 WorkBuddy 后配对撤销不能启动', async () => {
  const user = userEvent.setup();
  let allowed = false;
  const adapter = Object.assign(new MockHubAdapter(), { workBuddyTasks: {
    load: vi.fn(async () => ({ paired:true, canDispatch:true, canAssignWorkflow:allowed,
      workflowUnavailableReason:'项目配对已撤销。', deliveries:[] })), cancel:vi.fn(),
  } });
  const projects = await adapter.listProjects();
  vi.spyOn(adapter, 'listProjects').mockResolvedValue(projects.map(project => ({ ...project, activeMembers: ALL_ASSISTANTS })));
  const create = vi.spyOn(adapter, 'createTask');
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  await screen.findByRole('heading', { name: '核对两笔金额' });
  await user.click(screen.getByRole('button', { name: '新建事项' }));
  const form = within(screen.getByTestId('create-task-form'));
  fireEvent.change(form.getByRole('textbox', { name: '新事项名称' }), { target: { value: 'WorkBuddy 联合核对' } });
  await user.selectOptions(form.getByLabelText('创建后打开'), 'workflow');
  await user.click(form.getByRole('button',{name:'创建事项'}));
  const roles = within(await screen.findByTestId('workflow-launch-modal'));
  const fields = roles.getAllByRole('combobox',{name:/负责人$/});
  expect(fields).toHaveLength(6);
  for (const option of roles.getAllByRole('option', { name: /WorkBuddy.*当前不可派/ })) expect(option).toBeDisabled();
  expect(roles.getAllByRole('option', { name: /WorkBuddy.*当前不可派/ })).toHaveLength(12);
  allowed = true;
  fireEvent(window, new Event('workbuddy-pairing-changed'));
  await waitFor(() => expect(roles.getAllByRole('option', { name: 'WorkBuddy（国内版）' })).toHaveLength(6));
  for (const [i, field] of fields.entries()) expect(field).toHaveValue(WORKFLOW_STAGES[i].defaultRole);
  const select = roles.getByLabelText('初拟负责人');
  await user.selectOptions(select, 'workbuddy');
  const submit = roles.getByRole('button',{name:'启用，等我下一条发言触发'});
  allowed = false;
  fireEvent(window, new Event('workbuddy-pairing-changed'));
  await waitFor(() => expect(submit).toBeDisabled());
  expect(select).toHaveValue('workbuddy');
  expect(roles.getByText(/项目配对已撤销/)).toBeInTheDocument();
  allowed = true;
  fireEvent(window, new Event('workbuddy-pairing-changed'));
  await waitFor(() => expect(submit).toBeEnabled());
  await user.click(submit);
  await waitFor(() => expect(create).toHaveBeenCalledOnce());
  expect(create.mock.calls[0][0]).not.toHaveProperty('workflow');
  expect(create.mock.calls[0][0]).not.toHaveProperty('launchMembers');
  expect(create.mock.calls[0][0].memberModels?.workbuddy).toBeUndefined();
}, 15_000);

it('同一轮可给国内、国际版分配不同岗位，单独撤销只影响对应版本', async () => {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  const initial = { ...DEFAULT_WORKFLOW_ROLES, draft: 'workbuddy' as const, review: 'workbuddy-intl' as const };
  const modal = (international: boolean) => <WorkflowModal mode="rerun" task={task} initialOptions={{ roles: initial }}
    bridges={{ workbuddy: { canAssignWorkflow: true }, 'workbuddy-intl': { canAssignWorkflow: international } }}
    onClose={vi.fn()} onConfirm={onConfirm} />;
  const view = render(modal(false));
  expect(screen.getByLabelText('评议负责人')).toHaveValue('workbuddy-intl');
  expect(within(screen.getByLabelText('评议负责人')).getByRole('option', { name: /国际版/ })).toBeDisabled();
  expect(within(screen.getByLabelText('初拟负责人')).getByRole('option', { name: /国内版/ })).toBeEnabled();
  expect(screen.getByRole('button', { name: '按此分工重跑' })).toBeDisabled();
  view.rerender(modal(true));
  await user.click(screen.getByRole('button', { name: '按此分工重跑' }));
  expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ roles: initial }));
});

const task = normalizeTask({ projectId: 'p', taskId: 't', mode: 'workflow', currentVersion: 'v1', revision: 2 })!;
const roles = { ...DEFAULT_WORKFLOW_ROLES, execute: 'workbuddy' as const };

it('旧事项撤销权限后保留既有岗位，显式改派后才可开始新一轮', async () => {
  const user = userEvent.setup();
  const onConfirm = vi.fn();
  render(<WorkflowModal mode="rerun" task={task} initialOptions={{ roles }}
    bridges={{ workbuddy: { canAssignWorkflow: false, workflowUnavailableReason: '本事项启用了托管权限。' } }}
    onClose={vi.fn()} onConfirm={onConfirm} />);
  expect(screen.getByText(/本事项启用了托管权限/)).toBeInTheDocument();
  const select = screen.getByLabelText('执行负责人');
  expect(select).toHaveValue('workbuddy');
  expect(within(select).getByRole('option', { name: /WorkBuddy（国内版）/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: '按此分工重跑' })).toBeDisabled();
  await user.selectOptions(select, 'deepseek');
  await user.click(screen.getByRole('button', { name: '按此分工重跑' }));
  expect(onConfirm).toHaveBeenCalledWith({ roles: DEFAULT_WORKFLOW_ROLES, autoFinalize: true, sessionPolicy: 'stage' });
});

it('正式岗位可以改派到 WorkBuddy，沿用客户端模型', async () => {
  const user = userEvent.setup();
  const onControl = vi.fn().mockResolvedValue(undefined);
  const getModels = vi.fn().mockResolvedValue(null);
  const workflow = normalizeWorkflowInfo({ workflowId: 'round', inputVersion: 'v1', status: 'active',
    step: 'execute', roles: DEFAULT_WORKFLOW_ROLES, currentHandoffId: 'h' })!;
  render(<WorkflowDelegationForm draft={{ kind: 'retarget', anchor: workflowControlAnchor(task, workflow) }}
    workflow={workflow} task={task} members={['deepseek', 'workbuddy']} onControl={onControl} getModels={getModels}
    onClose={vi.fn()} onRefresh={vi.fn()} />);
  await user.selectOptions(screen.getByLabelText('接手人'), 'workbuddy');
  expect(screen.queryByLabelText('本棒模型')).toBeNull();
  expect(getModels.mock.calls.some(([id]) => id === 'workbuddy')).toBe(false);
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(onControl).toHaveBeenCalledOnce());
  expect(onControl.mock.calls[0][0]).toMatchObject({ recipient: 'workbuddy', action: 'retarget_workflow' });
  expect(onControl.mock.calls[0][0]).not.toHaveProperty('requestedModel');
});

it('工作流回传待核对时展示阶段与 Hub 原因，保留原交办由工作流接管', () => {
  const row = { projectId: 'p', taskId: 't', handoffId: 'h', workflowStage: 'review', detail: '回执缺少评议结论。',
    text: '评议目标', reply: null, rejectedReply: '拷回的原文', state: 'needs_review' };
  const history = readWorkBuddyTask({ projectId: 'p', taskId: 't', canDispatch: false, paired: false, canAssignWorkflow: true, deliveries: [row] }, 'p', 't');
  expect(history.canAssignWorkflow).toBe(false);
  expect(normalizeWorkflowInfo({ workflowId: 'w', roles })?.roles.execute).toBe('workbuddy');
  render(<WorkBuddyHistory task={history} api={{ load: vi.fn(), cancel: vi.fn() }} projectId="p" taskId="t" refresh={vi.fn()} />);
  fireEvent.click(screen.getByText('WorkBuddy（国内版） 收发记录（1）'));
  expect(screen.getByText('评议')).toBeInTheDocument();
  expect(screen.getByText('回执缺少评议结论。')).toBeInTheDocument();
  fireEvent.click(screen.getByText('查看未通过校验的回复原文'));
  expect(screen.getByText('拷回的原文')).toBeVisible();
  expect(screen.queryByRole('button', { name: '结束这条待核对交办' })).toBeNull();
});
