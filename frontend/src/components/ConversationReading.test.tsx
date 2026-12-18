import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../App';
import { MockHubAdapter } from '../api/hubAdapter';
import type { PublicTimelineEvent } from '../types/hub';
import { adjacent } from './ConversationReading';

afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); });

const sample: PublicTimelineEvent = { projectId:'ledger-demo',taskId:'check-totals',sender:'codex',eventType:'message',
  status:'info',eventId:'phase-one',summary:'**开场**\n\n- 点亮灯塔\n- 遇见同行者', createdAt:'2026-12-12T15:55:00Z'};
function mount() {
  const adapter = new MockHubAdapter();
  vi.spyOn(adapter, 'getPublicTimeline').mockImplementation(async (projectId,taskId) =>
    taskId !== sample.taskId || projectId !== sample.projectId ? [] : [sample,
    {...sample,eventId:'phase-two',createdAt:'2026-12-12T15:55:20Z',summary:'角色介绍'},
    {...sample,eventId:'phase-three',createdAt:'2026-12-12T15:59:20Z',sender:'user',summary:'一场灯会'.repeat(120)}]);
  render(<App adapterOverride={adapter} disableAutoHubProbe/>);
  return adapter;
}
it('多行正常显示、同人连发归组，智能预览可展开，切换密度会记住', async () => {
  const user=userEvent.setup();
  mount();
  const body=await screen.findByTestId('message-body-phase-one');
  expect(body.querySelector('strong')).toHaveTextContent('开场');
  expect(body.querySelectorAll('li')).toHaveLength(2);
  expect(screen.getByTestId('message-body-phase-two').closest('li')).toHaveClass('same-speaker');
  expect(screen.getByTestId('message-body-phase-three')).toHaveAttribute('data-folded','preview');
  await user.click(screen.getByTestId('toggle-message-body-phase-three'));
  expect(screen.getByTestId('message-body-phase-three')).toHaveTextContent('一场灯会'.repeat(120));
  await user.click(screen.getByLabelText('阅读设置'));
  await user.click(screen.getByRole('button',{name:'紧凑'}));
  expect(screen.getByTestId('public-timeline')).toHaveClass('density-compact');
  expect(adjacent(sample,{...sample,createdAt:'2026-12-12T16:00:01Z'})).toBe(false);
  expect(adjacent(sample,{...sample,handoffId:'next'})).toBe(false);
  expect(adjacent(sample,{...sample,capturedToGoal:true})).toBe(false);
});
it('带收件箱链接的回执与点名消息共用一条操作栏，不为悬停按钮增加空行', async () => {
  const adapter = new MockHubAdapter();
  const messages: PublicTimelineEvent[] = [
    { ...sample, eventId:'received', eventType:'receipt', sender:'workbuddy', deliverTo:'user',
      handoffId:'first', summary:'WorkBuddy 已完成交办并传回回复。' },
    { ...sample, eventId:'dispatched', sender:'user', recipient:'workbuddy-intl',
      handoffId:'second', summary:'请确认收到测试消息。' },
  ];
  vi.spyOn(adapter, 'getPublicTimeline').mockResolvedValue(messages);
  render(<App adapterOverride={adapter} disableAutoHubProbe/>);
  for (const message of messages) {
    const body = await screen.findByTestId('message-body-' + message.eventId);
    const header = body.previousElementSibling!;
    expect(header).toHaveClass('row-head');
    expect([...header.children].map(child => child.className)).toEqual(['row-actors', 'row-meta-right']);
    const actions = within(header.querySelector<HTMLElement>('.row-meta-right')!);
    expect(actions.getByRole('button', { name: /收件箱/ })).toBeVisible();
    expect(actions.getByRole('button', { name: '复制消息全文' })).toBeVisible();
    expect(actions.getByRole('button', { name: '引用到输入框' })).toBeVisible();
  }
});
it('收藏仅记录编号，能搜发言人、查看上下文和引用，引用动作不发送', async () => {
  const user=userEvent.setup();
  const adapter=mount();
  const send=vi.spyOn(adapter,'sendPublicGroupMessage');
  const body=await screen.findByTestId('message-body-phase-two');
  const row=within(body.closest('li')!);
  await user.click(row.getByRole('button',{name:'收藏这条消息'}));
  expect(JSON.stringify(localStorage)).not.toContain('角色介绍');
  await user.click(screen.getByRole('button',{name:'收藏'}));
  expect(screen.queryByTestId('message-body-phase-one')).toBeNull();
  await user.click(screen.getByRole('button',{name:'看上下文'}));
  expect(screen.getByTestId('message-body-phase-two').closest('li')).toHaveClass('was-located');
  fireEvent.keyDown(window,{ctrlKey:true,shiftKey:true,key:'F'});
  await user.type(screen.getByRole('searchbox',{name:'搜索消息或发言人'}),'Codex');
  expect(screen.queryByTestId('message-body-phase-three')).toBeNull();
  await user.click(within(screen.getByTestId('message-body-phase-two').closest('li')!).getByRole('button',{name:'引用到输入框'}));
  expect(screen.getByRole('textbox',{name:'在公开群发言'})).toHaveValue('> Codex：角色介绍\n');
  expect(send).not.toHaveBeenCalled();
});
it('快速切换支持键盘选择，并且不会把内部聊天房间当作空项目', async () => {
  const user = userEvent.setup();
  const adapter = new MockHubAdapter();
  const projects=await adapter.listProjects();
  vi.spyOn(adapter,'listProjects').mockResolvedValue([...projects,{...projects[0],title:'内部闲聊空间',taskCount:0,projectId:'our-future-daily'}]);
  render(<App adapterOverride={adapter} disableAutoHubProbe/>);
  await screen.findByRole('textbox',{name:'在公开群发言'});
  fireEvent.keyDown(window,{ctrlKey:true,key:'k'});
  const dialog=within(screen.getByRole('dialog',{name:'快速切换'}));
  expect(dialog.queryByText('内部闲聊空间')).toBeNull();
  const box=dialog.getByRole('combobox');
  await user.type(box,'复核四月报销清单');
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('heading',{name:'复核四月报销清单'})).toBeVisible();
  expect(screen.queryByRole('dialog',{name:'快速切换'})).toBeNull();
});
