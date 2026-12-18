import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { MockHubAdapter } from '../api/hubAdapter';
import type { ComposerScopeState } from '../hooks/useConsoleState';
import { rememberDrafts, restoreDrafts } from '../lib/composerDrafts';
import { messageWithoutAddress } from './InlineComposer';

const empty: ComposerScopeState = {
  draft: '', sending: false, uncertain: false, captureToGoal: false, pendingRequest: null, error: null,
};
const textbox = () => screen.findByRole('textbox', { name: '在公开群发言' });
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('输入 @ 支持方向键、回车和 Tab，切换点名保留正文，取消可回到群聊', async () => {
  const user = userEvent.setup();
  const adapter = new MockHubAdapter();
  const send = vi.spyOn(adapter, 'sendPublicGroupMessage');
  render(<App adapterOverride={adapter} disableAutoHubProbe />);
  const field = await textbox();
  await user.type(field, '@{ArrowDown}{Enter}');
  expect(field).toHaveValue('@Antigravity ');
  await user.keyboard('{Enter}');
  expect(send).not.toHaveBeenCalled();
  await user.clear(field);
  await user.type(field, '＠C{Tab}评一下这个版本');
  expect(field).toHaveValue('@Codex 评一下这个版本');
  await user.click(screen.getByRole('button', { name: '@DeepSeek' }));
  expect(field).toHaveValue('@DeepSeek 评一下这个版本');
  await user.click(screen.getByRole('button', { name: '取消点名，保留正文' }));
  expect(field).toHaveValue('评一下这个版本');
  expect(field).toHaveFocus();
  expect(send).not.toHaveBeenCalled();
});

it('中文选词中的回车不触发点名或派发，Esc 只收起候选项', async () => {
  const adapter = new MockHubAdapter();
  const send = vi.spyOn(adapter, 'sendPublicGroupMessage');
  const user = userEvent.setup();
  render(<App adapterOverride={adapter} disableAutoHubProbe />);
  const field = await textbox();
  await user.type(field, '@');
  expect(screen.getByRole('listbox', { name: '点名助手' })).toBeVisible();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('listbox', { name: '点名助手' })).toBeNull();
  fireEvent.compositionStart(field);
  fireEvent.change(field, { target: { value: '@An' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(field).toHaveValue('@An');
  fireEvent.compositionEnd(field);
  fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
  expect(field).toHaveValue('@An');
  expect(send).not.toHaveBeenCalled();
});

it('消息正文中的联系方式与助手名字保留，多字别名只替换开头一次', () => {
  const body = '请发给 @Antigravity，联系 a@example.org';
  for (const name of ['@WorkBuddy AI（国际版）', '@WorkBuddy 国内版', '@Antigravity', '@codex', '@workbuddy-intl']) {
    expect(messageWithoutAddress(name + '：' + body)).toBe(body);
  }
  expect(messageWithoutAddress(body)).toBe(body);
});

it('按发送后可以继续输入，等回执时不会重复发，也不抢回已经切走的焦点', async () => {
  const adapter = new MockHubAdapter();
  const sendMessage = adapter.sendPublicGroupMessage.bind(adapter);
  let release!: () => void;
  const send = vi.spyOn(adapter, 'sendPublicGroupMessage').mockImplementation(async (...args) => {
    await new Promise<void>(resolve => { release = resolve; });
    return sendMessage(...args);
  });
  const user = userEvent.setup();
  render(<><App adapterOverride={adapter} disableAutoHubProbe /><button type="button">另一个控件</button></>);
  const field = await textbox();
  fireEvent.change(field, { target: { value: '第一条' } });
  await user.click(screen.getByRole('button', { name: '发送' }));
  expect(field).toHaveFocus();
  expect(field).toHaveAttribute('readonly');
  await user.keyboard('{Enter}');
  expect(send).toHaveBeenCalledTimes(1);
  release();
  await waitFor(() => expect(field).toHaveValue(''));
  expect(field).toHaveFocus();
  await user.keyboard('第二条{Enter}');
  const other = screen.getByRole('button', { name: '另一个控件' });
  await user.click(other);
  expect(send).toHaveBeenCalledTimes(2);
  release();
  await waitFor(() => expect(field).toHaveValue(''));
  expect(other).toHaveFocus();
});

it('离开再返回可恢复未发草稿，投递前即移除暂存，不能把未确认消息当作普通草稿重新发', async () => {
  const adapter = new MockHubAdapter();
  const send = vi.spyOn(adapter, 'sendPublicGroupMessage').mockImplementation(async () => {
    expect(restoreDrafts(empty)).toEqual({});
    throw Error('模拟请求失败');
  });
  const mount = () => render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence={false} />);
  const first = mount();
  fireEvent.change(await textbox(), { target: { value: '新角色的开场文字' } });
  first.unmount();
  const second = mount();
  const field = await textbox();
  expect(field).toHaveValue('新角色的开场文字');
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  await screen.findByText('模拟请求失败');
  expect(field).toHaveValue('新角色的开场文字');
  second.unmount();
  mount();
  expect(await textbox()).toHaveValue('');
  expect(send).toHaveBeenCalledTimes(1);
});

it('排除凭据、派发中、待核对及云端文件交办，只保存同一标签页内的文字与收录设置', () => {
  const draft = { ...empty, draft: '草稿正文' };
  rememberDrafts({
    'hub::server::p::1': draft,
    'hub::server::p::2': { ...draft, draft: '密码：abc' },
    'hub::server::p::3': { ...draft, draft: 'Authorization: Bearer 1234567890123' },
    'hub::server::p::4': { ...draft, uncertain: true },
    'hub::server::p::5': { ...draft, draft: '/云端文件交办 路径' },
    'hub::server::p::6': { ...draft, sending: true },
    'demo::server::p::1': { ...draft, draft: '样例内容' },
  });
  expect(restoreDrafts(empty)).toEqual({
    'hub::server::p::1': draft, 'demo::server::p::1': { ...draft, draft: '样例内容' },
  });
});
