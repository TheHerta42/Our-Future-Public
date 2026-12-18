import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import type { TeamTurn } from '../types/team';
import { LeadDiscussion, type LeadDiscussionProps } from './LeadDiscussion';
import { sampleReviewPlan } from './TeamPlan';

const task = normalizeTask({ projectId: 'axis', taskId: 'first', title: '第一回合',
  goal: '先看预览再选招', mode: 'daily', currentVersion: 'v1' })!;
const answer: TeamTurn = {
  id: 'turn-1', message: '先只做战斗教学', member: 'codex', reply: '建议分为 **两个岗位**。',
  proposal: sampleReviewPlan('codex'), status: 'completed', createdAt: '2026-12-12T18:01:00Z',
};

it('派发完成后直接在总策划对话中看到最终汇总', () => {
  setup({turns:[{...answer, launchedBatchId:'settled'}],finalReply:'两份交付都已核对。'});
  expect(screen.getByRole('region', {name:'总策划汇总'})).toHaveTextContent('两份交付都已核对。');
  expect(screen.queryByRole('button',{name:'确认分工并派发'})).toBeNull();
});

function setup(extra: Partial<LeadDiscussionProps> = {}) {
  const props: LeadDiscussionProps = {
    task, turns: [], available: ['codex', 'deepseek'], busy: false, demo: false,
    onDiscuss: vi.fn(async () => {}), onApprove: vi.fn(async () => {}), onCloseFailed: vi.fn(async () => {}),
    onRefresh: vi.fn(), onEdit: vi.fn(), onProgress: vi.fn(), ...extra,
  };
  const view = render(<LeadDiscussion {...props} />);
  return { props, view, user: userEvent.setup() };
}

const button = (name: string) => screen.getByRole('button', { name });
const box = () => screen.getByRole('textbox', { name: '给总策划的消息' });

afterEach(() => { cleanup(); sessionStorage.clear(); });

it('预填目标只写入草稿，按回车只找总策划，支持中文输入法和切换人选', async () => {
  const { user, props } = setup();
  await user.click(button('把事项目标放入输入框'));
  expect(box()).toHaveValue(task.goal);
  await user.selectOptions(screen.getByLabelText('选择总策划'), 'deepseek');
  fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
  fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
  expect(props.onDiscuss).not.toHaveBeenCalled();
  fireEvent.keyDown(box(), { key: 'Enter' });
  expect(props.onDiscuss).toHaveBeenCalledWith(task.goal, 'deepseek');
  expect(props.onApprove).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
  await screen.findByText('把事项目标放入输入框');
});

it('只让用户确认最新未派发的草案，编辑和输入补充均不派发', async () => {
  const { user, props } = setup({ turns: [answer, { ...answer, id: 'turn-2', reply: '只做这两岗。' }] });
  expect(screen.getByText('两个岗位').tagName).toBe('STRONG');
  const review = within(screen.getByLabelText('待确认分工'));
  expect(review.getByText('流程核对')).toBeInTheDocument();
  expect(review.getByText('新手引导')).toBeInTheDocument();
  expect(review.getByText('总策划')).toBeInTheDocument();
  await user.click(button('调整分工'));
  expect(props.onEdit).toHaveBeenCalledWith(answer.proposal);
  await user.type(box(), '加一项存档测试');
  expect(button('确认分工并派发')).toBeDisabled();
  expect(props.onApprove).not.toHaveBeenCalled();
  await user.clear(box());
  await user.click(button('确认分工并派发'));
  expect(props.onApprove).toHaveBeenCalledWith('turn-2');
  expect(props.onDiscuss).not.toHaveBeenCalled();
});

it('继续讨论后旧草案不可确认，已派发时可跳到协作进度', async () => {
  const { user, props, view } = setup({ turns: [answer, { ...answer, id: 'turn-2', status: 'running', reply: undefined, proposal: undefined }] });
  expect(button('等待回复')).toBeDisabled();
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  view.rerender(<LeadDiscussion {...props} turns={[{ ...answer, launchedBatchId: 'batch' }]} />);
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  await user.click(button('查看协作进度'));
  expect(props.onProgress).toHaveBeenCalledOnce();
});

it('等待重新关联时仍可二次确认结束最后一条尚未启动的讨论', async () => {
  const { user, props } = setup({ turns: [{ ...answer, reply: undefined, proposal: undefined,
    canClose: true, status: 'failed', detail: '尚未关联目录' }], blocked: '请检查助手连接' });
  expect(screen.getByText('尚未关联目录')).toBeVisible();
  await user.click(button('结束未启动的讨论'));
  await user.click(button('取消'));
  expect(props.onCloseFailed).not.toHaveBeenCalled();
  await user.click(button('结束未启动的讨论'));
  await user.click(button('确认结束'));
  expect(props.onCloseFailed).toHaveBeenCalledWith(answer.id);
  expect(props.onApprove).not.toHaveBeenCalled();
});

it('按版本区分未发草稿，敏感内容和未确认请求均不持久化', async () => {
  const { user, view, props } = setup({ onDiscuss: vi.fn(async () => { throw Error('连接中断'); }) });
  await user.type(box(), '保护存档');
  view.rerender(<LeadDiscussion {...props} task={{ ...task, currentVersion: 'v2' }} />);
  expect(box()).toHaveValue('');
  view.rerender(<LeadDiscussion {...props} />);
  expect(box()).toHaveValue('保护存档');
  await user.click(button('发给总策划'));
  expect(box()).toHaveValue('保护存档');
  expect(sessionStorage.length).toBe(0);
  fireEvent.change(box(), { target: { value: '密钥：不得存储' } });
  expect(sessionStorage.length).toBe(0);
});

it('更换总策划时不确认旧人选的分工', async () => {
  const { user, props } = setup({ turns: [answer] });
  await user.selectOptions(screen.getByLabelText('选择总策划'), 'deepseek');
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  expect(screen.getByText(/新总策划不会接收此前的讨论/)).toBeVisible();
  await user.selectOptions(screen.getByLabelText('选择总策划'), 'codex');
  expect(button('确认分工并派发')).toBeEnabled();
  expect(props.onApprove).not.toHaveBeenCalled();
});
