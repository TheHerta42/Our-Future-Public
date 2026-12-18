import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import type { TeamBatch, TeamPanelProps } from '../types/team';
import { TeamPanel } from './TeamPanel';
import { sampleReviewPlan, festivalPlan, formatTeamReport } from './TeamPlan';

const task = normalizeTask({ title: '社区文化节', projectId: 'star', taskId: 'festival', mode: 'daily', currentVersion: 'v1' })!;
const plan = festivalPlan('codex');
function batch(status: TeamBatch['status'] = 'completed'): TeamBatch {
  return {
    id: 'first-batch', status, brief: '共同验证试玩流程', inputVersion: task.currentVersion, createdAt: '2026-12-12T22:13:21Z',
    items: [...plan.roles, plan.coordinator!].map((role, i) => ({
      ...role, handoffId: 'h' + i, coordinator: i === 4,
      status: status === 'completed' ? 'completed' : i === 4 ? 'waiting_dependencies' : 'running',
      ...(status === 'completed' && { result: '岗位成果 ' + i, evidenceIds: ['evidence-' + i] }),
    })),
  };
}

function setup(extra: Partial<TeamPanelProps> = {}) {
  const onSubmit = vi.fn<TeamPanelProps['onSubmit']>(async () => {});
  const props: TeamPanelProps = { task, data: { plan: null, batches: [] }, busy: false, onClose: vi.fn(), demo: false,
    onSubmit, onRefresh: vi.fn(), ...extra };
  const view = render(<TeamPanel {...props} />);
  return { onSubmit, props, view, user: userEvent.setup() };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });

describe('专业协作', () => {
  it('清单应用评审只预填两岗和独立汇总，手动启动才派发', async () => {
    const { user, onSubmit } = setup();
    await user.click(button('清单应用评审'));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('本轮共同目标')).toHaveValue(sampleReviewPlan('codex').brief);
    expect(button('并发上限 2')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('派发流程核对')).toBeChecked();
    expect(screen.getByLabelText('派发新手引导')).toBeChecked();
    expect(screen.getByLabelText('启用汇总岗位')).toBeChecked();
    await user.click(button('仅保存分工'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('save', sampleReviewPlan('codex'));
    await user.click(button('启动协作'));
    expect(onSubmit).toHaveBeenLastCalledWith('launch', sampleReviewPlan('codex'));
  });

  it('从已保存的分工进入试跑会先确认，取消后原分工不变', async () => {
    const { user, onSubmit } = setup({ data: { plan, batches: [] } });
    await user.click(button('清单应用评审'));
    expect(screen.getByRole('alert')).toHaveTextContent('替换编辑区');
    await user.click(button('取消'));
    expect(screen.getByLabelText('本轮共同目标')).toHaveValue(plan.brief);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('默认四岗和独立总策划，保存不派发，选部分岗位后保留完整团队并跳过汇总', async () => {
    const { onSubmit, user } = setup();
    expect(screen.getByLabelText('本轮共同目标')).toHaveValue(plan.brief);
    expect(button('并发上限 4')).toHaveAttribute('aria-pressed', 'true');
    expect(within(screen.getByLabelText('负责助手')).queryByRole('option', { name: 'Antigravity' })).toBeNull();
    await user.click(button(/总策划/));
    await user.selectOptions(screen.getByLabelText('负责助手'), 'antigravity');
    await user.click(button('并发上限 2'));
    await user.click(button('仅保存分工'));
    expect(await screen.findByText('分工已保存，尚未派发。')).toBeVisible();
    const saved = { ...plan, parallelism: 2, coordinator: { ...plan.coordinator!, member: 'antigravity' } };
    expect(onSubmit).toHaveBeenCalledWith('save', saved);
    await user.click(screen.getByLabelText('派发场地规划'));
    expect(screen.getByLabelText('启用汇总岗位')).toBeDisabled();
    expect(screen.getByText(/仅派发选中岗位/)).toBeVisible();
    await user.click(button('启动协作'));
    expect(onSubmit).toHaveBeenLastCalledWith('launch', saved, plan.roles.slice(1).map(role => role.id));
  });

  it('添加岗位、清理跨助手模型、校验重名，并保留轮询期间的用户编辑', async () => {
    const loadModels = vi.fn(async (member:string) => ({
      candidates: ['base', 'designer'], probed: true, managed: true, authStatus: 'ready',
      defaultModel: 'base', switchSupported: true, note: null,
      reasoning: member==='codex' ? [{model:'designer',levels:['low' as const,'high' as const],current:'low' as const}]:[],
    }));
    const { user, onSubmit, props, view } = setup({ loadModels });
    await user.click(button('添加岗位'));
    await user.click(button('仅保存分工'));
    expect(screen.getByRole('alert')).toHaveTextContent('岗位的名称');
    fireEvent.change(screen.getByLabelText('岗位名称'), { target: { value: '内容策划' } });
    fireEvent.change(screen.getByLabelText('岗位职责'), { target: { value: '规划角色的表情变化。' } });
    await user.click(button('启动协作'));
    expect(screen.getByRole('alert')).toHaveTextContent('已存在');
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('岗位名称'), { target: { value: '美术设计' } });
    expect(loadModels).not.toHaveBeenCalled();
    await user.click(button(/模型与思考强度/));
    await screen.findByRole('option', { name: 'designer' });
    await user.selectOptions(screen.getByLabelText('岗位模型'), 'designer');
    await user.selectOptions(screen.getByLabelText('思考强度'), 'high');
    await user.selectOptions(screen.getByLabelText('负责助手'), 'deepseek');
    expect(screen.queryByLabelText('思考强度')).toBeNull();
    expect(screen.getByLabelText('岗位模型')).toHaveValue('');
    view.rerender(<TeamPanel {...props} data={{ plan, batches: [batch()] }} />);
    expect(screen.getByLabelText('岗位名称')).toHaveValue('美术设计');
    await user.click(button('仅保存分工'));
    const newest = onSubmit.mock.calls[0][1].roles.at(-1)!;
    expect(newest).toEqual({ id: expect.any(String), name: '美术设计', duty: '规划角色的表情变化。', member: 'deepseek' });
    await user.click(button('移除岗位'));
    expect(screen.queryByText('美术设计')).toBeNull();
  });

  it('历史交付按需展开，选择一个岗位续做可沿用该职位编号', async () => {
    const done = batch();
    const { user, onSubmit } = setup({ data: { plan, batches: [done] } });
    await user.click(button('协作进度'));
    expect(screen.getByText('岗位成果 0')).not.toBeVisible();
    await user.click(screen.getByText('场地规划'));
    expect(screen.getByText('岗位成果 0')).toBeVisible();
    expect(screen.getByText(/evidence-0/)).toBeVisible();
    await user.click(screen.getByLabelText('续做场地规划'));
    await user.click(button(/按选中岗位续做/));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('本轮共同目标')).toHaveValue(done.brief);
    fireEvent.change(screen.getByLabelText('本轮共同目标'), { target: { value: '补充古城地名' } });
    await user.click(button('启动协作'));
    expect(onSubmit).toHaveBeenCalledWith('launch', { ...plan, brief: '补充古城地名' }, [plan.roles[0].id]);
  });

  it('进行中的同版本批次阻止重派，报告标明不完整，另一个版本不受阻塞', async () => {
    const live = batch('active');
    const { props, user, view } = setup({ data: { plan, batches: [live] } });
    expect(screen.getByText('等待各岗交付')).toBeVisible();
    const snapshot = formatTeamReport('社区文化节', live);
    expect(snapshot).toContain('当前为进度快照');
    expect(snapshot).toContain('本岗位尚未交付');
    const report = formatTeamReport('社区文化节', batch());
    expect(report).toContain('汇总 · 总策划');
    expect(report).toContain('岗位成果 4');
    expect(report).toContain('evidence-4');
    expect(report).not.toContain('当前为进度快照');
    await user.click(button('团队分工'));
    expect(button('启动协作')).toBeDisabled();
    view.rerender(<TeamPanel {...props} data={{ plan, batches: [{ ...live, inputVersion: 'old' }] }} />);
    expect(button('启动协作')).toBeEnabled();
  });

  it('导出当前批次文档，历史全选续做也不自动附加汇总', async () => {
    const done = batch();
    const { user, onSubmit } = setup({ data: { plan, batches: [done] } });
    const create = vi.fn(() => 'blob:team-report');
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const oldUrl = URL;
    vi.stubGlobal('URL', class extends oldUrl {
      static createObjectURL = create;
      static revokeObjectURL = vi.fn();
    });
    try {
      await user.click(button('协作进度'));
      await user.click(button('导出协作文档'));
      expect(create).toHaveBeenCalledWith(expect.any(Blob));
      expect(clicked.mock.instances[0]).toHaveAttribute('download', '社区文化节_专业协作_first-ba.md');
      await user.click(button('全选专岗'));
      await user.click(button(/按选中岗位续做/));
      expect(screen.getByLabelText('启用汇总岗位')).not.toBeChecked();
      await user.click(button('启动协作'));
      expect(onSubmit).toHaveBeenLastCalledWith('launch', { ...plan, brief: done.brief }, plan.roles.map(role => role.id));
    } finally {
      vi.unstubAllGlobals();
      clicked.mockRestore();
    }
  });

  it('样例不会派发，失败保留原输入，未保存的改动可取消关闭', async () => {
    const { user, props, view, onSubmit } = setup({ demo: true });
    expect(button('启动协作')).toBeDisabled();
    expect(button('仅保存分工')).toBeDisabled();
    view.rerender(<TeamPanel {...props} demo={false} />);
    onSubmit.mockRejectedValueOnce(new Error('暂时离线'));
    await user.click(screen.getByLabelText('启用汇总岗位'));
    await user.click(button('启动协作'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('暂时离线'));
    expect(screen.getByLabelText('启用汇总岗位')).not.toBeChecked();
    await user.click(button('关闭专业协作'));
    await user.click(button('取消'));
    expect(props.onClose).not.toHaveBeenCalled();
    await user.click(button('关闭专业协作'));
    await user.click(button('确认'));
    expect(props.onClose).toHaveBeenCalledOnce();
  });
});
