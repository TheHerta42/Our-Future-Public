import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../App';
import { detectLeadingMention, MockHubAdapter } from '../api/hubAdapter';
import { readWorkBuddyTask } from '../api/workBuddyTask';
import type { WorkBuddyState } from '../api/workBuddyPairing';
import type { RunnerModelCapabilities } from '../types/hub';
import { WorkBuddyHistory } from './WorkBuddyHistory';

afterEach(cleanup);

function workbench(paired: boolean, intl = false, local = false, mode: 'daily' | 'workflow' = 'daily',
  intlModels?: RunnerModelCapabilities) {
  const base = new MockHubAdapter();
  const list = base.listProjectTasks.bind(base);
  const probe = base.getProjectModelCapabilities.bind(base);
  const sendQuickDispatch = vi.fn(async () => ({ requestId: 'test', eventId: '1', status: 'queued' as const, created: true }));
  const connectLocal = vi.fn(async (): Promise<WorkBuddyState> => {
    intl = true;
    return { available: true, enabled: true, state: 'paired', managedHere: true, localDeviceAvailable: true };
  });
  const adapter = Object.assign(base, {
    sendQuickDispatch,
    getProjectModelCapabilities: async (...args: Parameters<typeof probe>) =>
      args[1] === 'workbuddy-intl' && intlModels ? intlModels : probe(...args),
    workBuddyTasks: { load: vi.fn(async () => ({ paired, canDispatch: paired, deliveries: [] })), cancel: vi.fn() },
    workBuddyIntlTasks: { load: vi.fn(async () => ({ paired: intl, canDispatch: intl, deliveries: [] })), cancel: vi.fn() },
    ...(local && { workBuddyIntlPairing: {
      status: async (): Promise<WorkBuddyState> => intl
        ? { available: true, enabled: true, state: 'paired', managedHere: true, localDeviceAvailable: true }
        : { available: true, enabled: false, state: 'disabled', localDeviceAvailable: true },
      connectLocal, invite: vi.fn(), revoke: vi.fn(),
    } }),
    listProjectTasks: async (projectId: string) => (await list(projectId)).map(task => ({
      ...task, mode, allowedActions: [...task.allowedActions, 'quick_dispatch' as const],
    })),
  });
  const group = vi.spyOn(base, 'sendPublicGroupMessage');
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
  return { sendQuickDispatch, group, history: adapter.workBuddyTasks.load, connectLocal };
}

it('派单使用同一事项的快捷入口，未配对时不把 WorkBuddy 消息发进群', async () => {
  const user = userEvent.setup();
  const { sendQuickDispatch, group } = workbench(false);
  const composer = await screen.findByRole('textbox', { name: '在公开群发言' });
  await user.click(screen.getByRole('button', { name: '@WorkBuddy（国内版）' }));
  await user.type(composer, '请回复{Enter}');
  expect(screen.getByRole('button', { name: /^发送$/ })).toBeDisabled();
  expect(sendQuickDispatch).not.toHaveBeenCalled();
  expect(group).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '助手连接' }));
  const connections = within(await screen.findByRole('region', { name: '助手连接' }));
  expect(connections.getByText('WorkBuddy（国内版）')).toBeInTheDocument();
  expect(connections.getByText('WorkBuddy AI（国际版）')).toBeInTheDocument();
  expect(composer).toHaveValue('@WorkBuddy（国内版） 请回复');
});

it('从普通助手连接一键绑定国际版，原草稿直接走同一条派单入口', async () => {
  const user = userEvent.setup();
  const { sendQuickDispatch, connectLocal } = workbench(false, false, true);
  await user.click(await screen.findByRole('button', { name: '@WorkBuddy AI（国际版）' }));
  const composer = screen.getByRole('textbox', { name: '在公开群发言' });
  await user.type(composer, '保留草稿');
  await user.click(screen.getByRole('button', { name: '助手连接' }));
  const card = within(await screen.findByRole('region', { name: '助手连接' }));
  await user.click(await card.findByRole('button', { name: '连接本机WorkBuddy AI（国际版）' }));
  expect(connectLocal).toHaveBeenCalledExactlyOnceWith('ledger-demo', expect.any(AbortSignal));
  expect(await card.findByRole('button', { name: '项目连接 · 已连接本机' })).toBeInTheDocument();
  expect(composer).toHaveValue('@WorkBuddy AI（国际版） 保留草稿');
  const send = await screen.findByRole('button', { name: '发送给WorkBuddy AI（国际版）' });
  await user.click(send);
  expect(sendQuickDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recipient: 'workbuddy-intl',
    text: '@WorkBuddy AI（国际版） 保留草稿' }));
});

it('已配对项目可在普通事项输入框直接 @WorkBuddy', async () => {
  const user = userEvent.setup();
  const { sendQuickDispatch, history } = workbench(true);
  await waitFor(() => expect(history).toHaveBeenCalledWith('ledger-demo', 'check-totals', expect.anything()));
  const mentions = await screen.findByRole('group', { name: '快捷提及成员' });
  await waitFor(() => expect(mentions).toHaveTextContent('@WorkBuddy'));
  await user.click(screen.getByRole('button', { name: '@WorkBuddy（国内版）' }));
  const composer = screen.getByRole('textbox', { name: '在公开群发言' });
  await user.type(composer, '只回复一行{Enter}');
  await waitFor(() => expect(sendQuickDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: 'quick_dispatch', recipient: 'workbuddy', projectId: 'ledger-demo', taskId: 'check-totals', text: '@WorkBuddy（国内版） 只回复一行',
  })));
});

it('允许派办的六阶段事项可用同一输入框直接 @WorkBuddy AI', async () => {
  const user = userEvent.setup();
  const { sendQuickDispatch } = workbench(false, true, false, 'workflow');
  await user.click(await screen.findByRole('button', { name: '@WorkBuddy AI（国际版）' }));
  const composer = screen.getByRole('textbox', { name: '在公开群发言' });
  await user.type(composer, '请单独核对原数据');
  await user.click(await screen.findByRole('button', { name: '发送给WorkBuddy AI（国际版）' }));
  expect(sendQuickDispatch).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'workbuddy-intl',
    kind: 'quick_dispatch', projectId: 'ledger-demo', taskId: 'check-totals' }));
});

it('仅已探测的 WorkBuddy 模型可用于本次消息，切换提及时清除选择', async () => {
  const user = userEvent.setup();
  const requestedModel = '["workbuddy-intl","国际模型"]';
  const { sendQuickDispatch } = workbench(true, true, false, 'daily', {
    managed: true, probed: true, switchSupported: true, candidates: [requestedModel], authStatus: 'logged_in', defaultModel: null, note: null,
  });
  const form = within(await screen.findByLabelText('公开群发言输入框'));
  await user.click(await form.findByRole('button', { name: '@WorkBuddy AI（国际版）' }));
  const composer = form.getByLabelText('在公开群发言');
  await user.click(composer);
  await user.paste('校对数据');
  const openModels = async () => user.click(await form.findByText('事项模型 · 客户端默认'));
  const modelSelect = () => form.getByLabelText('选择WorkBuddy AI（国际版）本次派发的模型');
  await openModels();
  expect(within(modelSelect()).getByRole('option', { name: '国际模型' })).toHaveValue(requestedModel);
  await user.selectOptions(modelSelect(), requestedModel);
  await user.click(form.getByRole('button', { name: '@WorkBuddy（国内版）' }));
  await form.findByTestId('model-switch-unsupported');
  expect(form.queryByTestId('model-choice-row')).not.toBeInTheDocument();
  await user.click(form.getByRole('button', { name: '@WorkBuddy AI（国际版）' }));
  await openModels();
  expect(modelSelect()).toHaveValue('');
  await user.selectOptions(modelSelect(), requestedModel);
  await user.click(form.getByRole('button', { name: '发送给WorkBuddy AI（国际版）' }));
  expect(sendQuickDispatch).toHaveBeenCalledWith(expect.objectContaining({ recipient: 'workbuddy-intl', requestedModel }));
});

it('国际版单独配对时，只能向国际版派单；旧国内别名保持原身份', async () => {
  const user = userEvent.setup();
  const { sendQuickDispatch, group } = workbench(false, true);
  const mention = await screen.findByRole('button', { name: '@WorkBuddy AI（国际版）' });
  expect(screen.getByRole('button', { name: '@WorkBuddy（国内版）' })).toBeVisible();
  for (const alias of ['@WorkBuddy AI', '@WorkBuddy国际版', '@workbuddy-intl', '@WorkBuddy AI（国际版）']) {
    expect(detectLeadingMention(alias + ' 校对')).toBe('workbuddy-intl');
  }
  expect(detectLeadingMention('@WorkBuddy 校对')).toBe('workbuddy');
  const composer = screen.getByRole('textbox', { name: '在公开群发言' });
  await user.type(composer, '@WorkBuddy 国内{Enter}');
  expect(sendQuickDispatch).not.toHaveBeenCalled();
  expect(group).not.toHaveBeenCalled();
  await user.clear(composer);
  await user.click(mention);
  await user.type(composer, '国际{Enter}');
  await waitFor(() => expect(sendQuickDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    recipient: 'workbuddy-intl', projectId: 'ledger-demo', taskId: 'check-totals',
  })));
});

it('历史只展示同一项目、同一事项的回复', () => {
  const row = { projectId: 'a', taskId: 'one', handoffId: 'turn', text: '问题', state: 'completed', reply: '答案' };
  const history = { projectId: 'a', taskId: 'one', paired: false, canDispatch: false, deliveries: [row] };
  expect(readWorkBuddyTask(history, 'a', 'one').deliveries[0].reply).toBe('答案');
  expect(() => readWorkBuddyTask(history, 'b', 'one')).toThrow();
  expect(() => readWorkBuddyTask({ ...history, deliveries: [{ ...row, taskId: 'two' }] }, 'a', 'one')).toThrow();
  expect(() => readWorkBuddyTask(history, 'a', 'one', 'workbuddy-intl')).toThrow();
  const international = { ...history, member: 'workbuddy-intl' };
  expect(() => readWorkBuddyTask(international, 'a', 'one', 'workbuddy-intl')).toThrow();
  expect(() => readWorkBuddyTask(international, 'a', 'one')).toThrow();
  expect(readWorkBuddyTask({ ...international, deliveries: [{ ...row, member: 'workbuddy-intl' }] }, 'a', 'one', 'workbuddy-intl').deliveries).toHaveLength(1);
});

it('可从原事项读完整回传，核对操作只结束点中的交办', async () => {
  const user = userEvent.setup();
  const cancel = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn();
  render(<WorkBuddyHistory projectId="alpha" taskId="daily" task={{ paired: true, canDispatch: true, deliveries: [
    { handoffId: 'turn-complete', state: 'completed', text: '第一轮问题', reply: '答复上半段\n答复下半段' },
    { handoffId: 'turn-uncertain', state: 'needs_review', text: '第二轮问题', reply: null },
  ] }} api={{ load: vi.fn(), cancel }} refresh={refresh} />);
  await user.click(screen.getByText('WorkBuddy（国内版） 收发记录（2）'));
  const [completed, uncertain] = screen.getAllByRole('article');
  expect(completed).toHaveTextContent('已回传');
  expect(completed).toHaveTextContent('turn-complete');
  expect(completed).toHaveTextContent('答复上半段 答复下半段');
  expect(within(completed).queryByRole('button')).toBeNull();
  expect(uncertain).toHaveTextContent('发送或回复状态待核对');
  await user.click(within(uncertain).getByRole('button', { name: '结束这条待核对交办' }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith('alpha', 'daily', 'turn-uncertain');
  expect(refresh).toHaveBeenCalledOnce();
});
