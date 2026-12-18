import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { MockHubAdapter } from '../api/hubAdapter';
import { normalizeTask } from '../api/normalize';
import type { TeamApi } from '../api/team';
import type { TeamView } from '../types/team';
import { TeamDialog } from './TeamDialog';
import { festivalPlan } from './TeamPlan';

const plan = festivalPlan('codex');
const view: TeamView = { plan, batches: [] };
const button = (name: string) => (document.querySelector<HTMLElement>('[data-testid="team-panel"]')
  ? within(screen.getByTestId('team-panel')) : screen).findByRole('button', { name });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function setup(extraPlanner=false) {
  const load = vi.fn<TeamApi['load']>().mockResolvedValue(view);
  const submit = vi.fn<TeamApi['submit']>(async (_, __, request) => ({ plan: request.plan ?? null, batches: [] }));
  const adapter = Object.assign(new MockHubAdapter(), { team: { load, submit } });
  if (extraPlanner) {
    const list=adapter.listProjects.bind(adapter);
    vi.spyOn(adapter,'listProjects').mockImplementation(async options=>(await list(options)).map(project=>({
      ...project,activeMembers:['codex','deepseek'] as ('codex'|'deepseek')[],
    })));
  }
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  const create=vi.spyOn(adapter,'createTask');
  return { user: userEvent.setup(), load, submit, create };
}

it('时间线打开本事项分工，读取失败可重试，刷新保留编辑，提交丢失回执时复用请求编号', async () => {
  const { user, load, submit } = setup();
  load.mockRejectedValueOnce(new Error('读取失败'));
  await user.click(await button('专业协作'));
  expect(await screen.findByText('读取失败')).toBeVisible();
  await user.click(await button('重试加载'));
  await user.click(await button('使用已存分工'));
  const input = await screen.findByLabelText('本轮共同目标');
  fireEvent.change(input, { target: { value: '设计夜市' } });
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  expect(input).toHaveValue('设计夜市');
  submit.mockRejectedValueOnce(new Error('回执丢失'));
  await user.click(await button('仅保存分工'));
  expect(await screen.findByText('回执丢失')).toBeVisible();
  await user.click(await button('仅保存分工'));
  expect(await screen.findByText('分工已保存，尚未派发。')).toBeVisible();
  const [project, task, command] = submit.mock.calls[0];
  expect([project, task]).toEqual(['ledger-demo', 'check-totals']);
  expect(command).toMatchObject({ action: 'save', plan: { brief: '设计夜市' }, requestId: expect.any(String) });
  expect(submit.mock.calls[1][2]).toEqual(command);
  await user.click(screen.getByLabelText('派发场地规划'));
  await user.click(await button('启动协作'));
  const launch = submit.mock.calls[2][2];
  expect(launch.requestId).not.toEqual(command.requestId);
  expect(launch).toMatchObject({ action: 'launch', roleIds: plan.roles.slice(1).map(role => role.id), plan: { roles: plan.roles } });
});

it('新建事项直接进入总策划讨论，不派任务，使用所选总策划和当前目标', async () => {
  const {user,load,submit,create}=setup(true);
  await user.click(await button('新建事项'));
  const form=within(screen.getByTestId('create-task-form'));
  fireEvent.change(form.getByLabelText('新事项名称'),{target:{value:'新讨论示例'}});
  fireEvent.change(form.getByLabelText('新事项目标'),{target:{value:'先核对卡片'}});
  await user.selectOptions(form.getByLabelText('创建后打开'),'team');
  expect(form.queryByText('同时启动的助手')).toBeNull();
  await user.selectOptions(form.getByLabelText('总策划'),'deepseek');
  await user.click(form.getByRole('button',{name:'创建事项'}));
  const team=within(await screen.findByTestId('team-panel',{}, {timeout:8000}));
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][0].currentOwner).toBe('deepseek');
  expect(create.mock.calls[0][0]).not.toHaveProperty('launchMembers');
  expect(create.mock.calls[0][0]).not.toHaveProperty('workflow');
  expect(team.getByText('新讨论示例')).toBeVisible();
  expect(team.getByLabelText('选择总策划')).toHaveValue('deepseek');
  expect(load.mock.calls[0][1]).not.toBe('check-totals');
  await user.click(team.getByText('把事项目标放入输入框'));
  expect(team.getByLabelText('给总策划的消息')).toHaveValue('先核对卡片');
  expect(submit).not.toHaveBeenCalled();
});

it('切换事项取消旧请求，迟到的旧事项响应不会覆盖新分工', async () => {
  const { user, load } = setup();
  let resolve!: (view: TeamView) => void;
  load.mockReturnValueOnce(new Promise<TeamView>(done => { resolve = done; }));
  await user.click(await button('专业协作'));
  const signal = load.mock.calls[0][2];
  fireEvent.click(within(screen.getByTestId('project-drawer')).getByRole('button', { name: /复核四月报销清单/ }));
  await waitFor(() => expect(signal?.aborted).toBe(true));
  await user.click(await button('专业协作'));
  await user.click(await button('使用已存分工'));
  const input = await screen.findByLabelText('本轮共同目标');
  expect(load.mock.calls[1][1]).not.toBe(load.mock.calls[0][1]);
  await act(async () => resolve({ plan: { ...plan, brief: '旧目标' }, batches: [] }));
  expect(input).toHaveValue(plan.brief);
});

it('六步工作流待触发时允许编辑但不能并行启动专业协作', async () => {
  const { user, submit } = setup();
  await user.click(await button('启动工作流'));
  await user.click(await button('启用，等我下一条发言触发'));
  await user.click(await button('专业协作'));
  expect(await screen.findByText(/新建日常事项来开展专业协作/)).toBeVisible();
  await user.click(await button('使用已存分工'));
  expect(await button('启动协作')).toBeDisabled();
  expect(await button('仅保存分工')).toBeEnabled();
  expect(submit).not.toHaveBeenCalled();
});

it('进行中按时获取回执，切到已完成后降低刷新频率，关闭后停止请求', async () => {
  vi.useFakeTimers();
  const task = normalizeTask({ projectId: 'game', taskId: 'event', title: '灯会', mode: 'daily', currentVersion: 'v1' })!;
  const item = { ...plan.roles[0], handoffId: 'a', coordinator: false, status: 'running' };
  const batch = { id: 'b', createdAt: '2026-12-12T10:00:00Z', brief: '查阅节庆背景', inputVersion: 'v1' };
  const load = vi.fn<TeamApi['load']>()
    .mockResolvedValueOnce({ plan, batches: [{ ...batch, status: 'active', items: [item] }] })
    .mockResolvedValue({ plan, batches: [{ ...batch, status: 'completed', items: [
      { ...item, status: 'completed', result: '已核对世界观设定' },
    ] }] });
  const { unmount } = render(<TeamDialog task={task} api={{ load, submit: vi.fn() }}
    createRequestId={vi.fn()} onClose={vi.fn()} onChanged={vi.fn()} />);
  const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await advance(0);
  expect(screen.getByText('0 / 1 已完成')).toBeVisible();
  await advance(2500);
  expect(screen.getByText('1 / 1 已完成')).toBeVisible();
  expect(screen.getByText('已核对世界观设定')).toBeInTheDocument();
  await advance(11999);
  expect(load).toHaveBeenCalledTimes(2);
  await advance(1);
  expect(load).toHaveBeenCalledTimes(3);
  unmount();
  await advance(12000);
  expect(load).toHaveBeenCalledTimes(3);
});
