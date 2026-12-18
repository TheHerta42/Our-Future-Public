import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantMemberId, RunnerModelCapabilities } from '../types/hub';
import { CreationModelFields, readTaskModels, TaskModelEditor, TaskModelFields, type LoadModelCapabilities } from './TaskModelFields';

const members: AssistantMemberId[] = ['codex', 'antigravity', 'deepseek'];
function capabilities(...models: string[]): RunnerModelCapabilities {
  return { probed: true, managed: true, authStatus: 'ready', defaultModel: models[0] ?? null,
    candidates: models, switchSupported: models.length > 0, note: null };
}

describe('事项默认模型', () => {
  it('按名称筛选或刷新菜单时保留手选模型，列表移除该模型后提示重新选择', async () => {
    const user = userEvent.setup();
    const cn = '["workbuddy","春山"]';
    const others = Array.from({ length: 7 }, (_, i) => JSON.stringify(['workbuddy', '海风-' + i]));
    let finish!: (caps: RunnerModelCapabilities) => void;
    const pending = new Promise<RunnerModelCapabilities>(resolve => { finish = resolve; });
    const load = vi.fn<LoadModelCapabilities>(async (member, options) =>
      member === 'workbuddy' && options?.refresh ? pending : capabilities(cn, ...others));
    const { container } = render(<form><TaskModelFields members={['workbuddy']} busy={false} load={load} /></form>);
    const form = container.querySelector('form')!;
    await screen.findByRole('option', { name:'春山' });
    const select = screen.getByRole('combobox');
    await user.selectOptions(select, cn);
    await user.type(screen.getByRole('searchbox'), '海风-3');
    expect(screen.getByText('匹配 1 项')).toBeVisible();
    expect(readTaskModels(form, ['workbuddy'])).toEqual({ workbuddy: cn });
    await user.click(screen.getByRole('button', { name:'刷新WorkBuddy（国内版）的模型' }));
    expect(readTaskModels(form, ['workbuddy'])).toEqual({ workbuddy: cn });
    await act(async () => finish(capabilities(...others)));
    expect(screen.getByText(/之前选的模型/)).toBeVisible();
    expect(select).toHaveValue(cn);
    await user.selectOptions(select, '');
    expect(readTaskModels(form, ['workbuddy'])).toEqual({});
  });
  it('展开时才检查桌面窗口，只有未就绪版本自动补查一次，收起再展开保留选择',async()=>{
    const user=userEvent.setup();
    const cn='["workbuddy","国内测试模型"]';
    const intl='["workbuddy-intl","国际测试模型"]';
    const load=vi.fn<LoadModelCapabilities>(async (member,options)=>member==='workbuddy-intl' ?
      capabilities(intl) : options?.refresh?capabilities(cn):
        {...capabilities(),probed:false,authStatus:'unknown',note:'窗口已最小化'});
    render(<CreationModelFields members={['workbuddy','workbuddy-intl']} busy={false} load={load}/>);
    const summary=screen.getByText('事项默认模型');
    expect(load).not.toHaveBeenCalled();
    await user.click(summary);
    await screen.findByRole('option',{name:'国内测试模型'});
    expect(load).toHaveBeenCalledTimes(3);
    expect(load).toHaveBeenCalledWith('workbuddy',expect.objectContaining({refresh:true}));
    const select=screen.getByRole('combobox',{name:'WorkBuddy（国内版）的事项默认模型'});
    await user.selectOptions(select,cn);
    await user.click(summary);
    await user.click(summary);
    expect(select).toHaveValue(cn);
    expect(load).toHaveBeenCalledTimes(3);
  });
  it('仅记录用户为对应助手选中的已探测模型，其他助手仍可用默认设置创建', async () => {
    const user = userEvent.setup();
    const selected = vi.fn();
    const load = vi.fn(async (member: AssistantMemberId) => member === 'codex'
      ? capabilities('silver-a', 'silver-b') : capabilities());
    render(<form onSubmit={event => {
      event.preventDefault();
      selected(readTaskModels(event.currentTarget, members));
    }}><TaskModelFields members={members} busy={false} load={load} /><button>保存</button></form>);
    await screen.findByRole('option', { name: 'silver-b' });
    expect(screen.getByRole('combobox', { name: 'Antigravity的事项默认模型' })).toBeDisabled();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Codex的事项默认模型' }), 'silver-b');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(selected).toHaveBeenCalledWith({ codex: 'silver-b' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Codex的事项默认模型' }), '');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(selected).toHaveBeenLastCalledWith({});
  });

  it('切换项目取消旧读取，旧选项和迟到响应都不会覆盖新表单', async () => {
    let resolveOld!: (caps: RunnerModelCapabilities) => void;
    const delayed = new Promise<RunnerModelCapabilities>(resolve => { resolveOld = resolve; });
    const loadOld = vi.fn((_member: AssistantMemberId, _options?: { signal?: AbortSignal }) => delayed);
    const loadNew = vi.fn(async () => capabilities('new-model'));
    const ui = render(<TaskModelFields key="old" members={['codex']} busy={false} load={loadOld} />);
    ui.rerender(<TaskModelFields key="new" members={['codex']} busy={false} load={loadNew} />);
    expect(loadOld.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await screen.findByRole('option', { name: 'new-model' });
    await act(async () => resolveOld(capabilities('old-model')));
    expect(screen.queryByRole('option', { name: 'old-model' })).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue('');
  });

  it('分别保存云端账号与两版 WorkBuddy 的模型，切换云端账号清空上一账号选择', async () => {
    const user = userEvent.setup();
    const selected = vi.fn();
    const desktopMembers: AssistantMemberId[] = ['gemini', 'workbuddy', 'workbuddy-intl'];
    const cn = '["workbuddy","国内模型"]';
    const intl = '["workbuddy-intl","国际模型"]';
    const edge = '["Gemini Tasks","账号一模型"]';
    const chrome = '["Gemini Tasks","账号二模型"]';
    const load = vi.fn<LoadModelCapabilities>(async (member, options) => capabilities(member === 'workbuddy' ? cn :
      member === 'workbuddy-intl' ? intl : options?.geminiSlot === 'chrome' ? chrome : edge));
    const renderForm = (slot: 'edge' | 'chrome') => <form onSubmit={event => {
      event.preventDefault();
      selected(readTaskModels(event.currentTarget, desktopMembers));
    }}><TaskModelFields members={desktopMembers} geminiSlot={slot} busy={false} load={load} /><button>记录模型</button></form>;
    const ui = render(renderForm('edge'));
    await screen.findByRole('option', { name: 'Gemini Tasks · 账号一模型' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Gemini的事项默认模型' }), edge);
    await user.selectOptions(screen.getByRole('combobox', { name: 'WorkBuddy（国内版）的事项默认模型' }), cn);
    await user.selectOptions(screen.getByRole('combobox', { name: 'WorkBuddy AI（国际版）的事项默认模型' }), intl);
    await user.click(screen.getByRole('button', { name: '记录模型' }));
    expect(selected).toHaveBeenLastCalledWith({ gemini: edge, workbuddy: cn, 'workbuddy-intl': intl });

    ui.rerender(renderForm('chrome'));
    await screen.findByRole('option', { name: 'Gemini Tasks · 账号二模型' });
    expect(screen.queryByRole('option', { name: 'Gemini Tasks · 账号一模型' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Gemini的事项默认模型' })).toHaveValue('');
    await user.click(screen.getByRole('button', { name: '记录模型' }));
    expect(selected).toHaveBeenLastCalledWith({ workbuddy: cn, 'workbuddy-intl': intl });
    expect(load.mock.calls.filter(([member]) => member !== 'gemini')).toHaveLength(2);
  });

  it('探测失败可单独重试；创建结果未知时原模型固定显示，且不重新探测', async () => {
    const user = userEvent.setup();
    const load = vi.fn().mockRejectedValueOnce(new Error('暂时离线')).mockResolvedValue(capabilities('recovered'));
    const ui = render(<TaskModelFields members={['antigravity']} busy={false} load={load} />);
    await user.click(await screen.findByRole('button', { name: '重新读取Antigravity的模型' }));
    await screen.findByRole('option', { name: 'recovered' });
    ui.rerender(<TaskModelFields members={['antigravity']} busy={false} load={load} submittedModels={{ antigravity: 'saved' }} />);
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('saved'));
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('历史事项按需读取列表，保存失败保留选择，重试期间锁住当前行', async () => {
    const user = userEvent.setup();
    const load = vi.fn(async () => capabilities('silver-new'));
    let finish!: () => void;
    const save = vi.fn().mockRejectedValueOnce(new Error('保存请求暂时失败'))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const ui = render(<TaskModelEditor members={['codex']} load={load} onSave={save} />);
    expect(load).not.toHaveBeenCalled();
    await user.click(screen.getByText('事项默认模型'));
    await screen.findByRole('option', { name: 'silver-new' });
    const select = screen.getByRole('combobox', { name: 'Codex的事项默认模型' });
    await user.selectOptions(select, 'silver-new');
    const button = screen.getByRole('button', { name: '保存Codex的事项默认模型' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('保存请求暂时失败');
    expect(select).toHaveValue('silver-new');
    await user.click(button);
    expect(select).toBeDisabled();
    expect(button).toBeDisabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(save).toHaveBeenLastCalledWith('codex', 'silver-new');
    await act(async () => {
      ui.rerender(<TaskModelEditor members={['codex']} models={{ codex: 'silver-new' }} load={load} onSave={save} />);
      finish();
    });
    expect(await screen.findByRole('status')).toHaveTextContent('已保存');
    expect(select).toBeEnabled();
    expect(select).toHaveValue('silver-new');
    expect(screen.queryByRole('button', { name: '保存Codex的事项默认模型' })).toBeNull();
  });

  it('旧模型即使不再出现在列表，也可以恢复客户端默认或撤回未保存的选择', async () => {
    const user = userEvent.setup();
    const load = vi.fn(async () => capabilities());
    const save = vi.fn().mockResolvedValue(undefined);
    render(<TaskModelEditor members={['codex']} models={{ codex: 'retired-model' }} load={load} onSave={save} />);
    await user.click(screen.getByText('事项默认模型'));
    const select = await screen.findByRole('combobox', { name: 'Codex的事项默认模型' });
    expect(select).toHaveValue('retired-model');
    await user.selectOptions(select, '');
    await user.selectOptions(select, 'retired-model');
    expect(screen.queryByRole('button', { name: '保存Codex的事项默认模型' })).toBeNull();
    await user.selectOptions(select, '');
    await user.click(screen.getByRole('button', { name: '保存Codex的事项默认模型' }));
    expect(save).toHaveBeenCalledWith('codex', null);
  });
});
