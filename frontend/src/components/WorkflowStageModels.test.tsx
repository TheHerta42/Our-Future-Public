import { useState } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import type { RunnerModelCapabilities, WorkflowStageModelOptions } from '../types/hub';
import type { LoadModelCapabilities } from './TaskModelFields';
import { clearStageModel, WorkflowStageModels } from './WorkflowStageModels';

function capabilities(...models: string[]): RunnerModelCapabilities {
  return { probed: true, managed: true, authStatus: 'ready', defaultModel: models[0] ?? null,
    candidates: models, switchSupported: models.length > 0, note: null };
}

describe('岗位模型与思考强度', () => {
  it('首次展开后每位助手只读取一次，兼任时可为各岗分别选模型、强度并恢复', async () => {
    const user = userEvent.setup();
    const load = vi.fn<LoadModelCapabilities>(async member => {
      const result=capabilities(member+'-a',member+'-b');
      if(member==='codex') result.reasoning=result.candidates!.map(model=>({model,current:'low',levels:['low','xhigh']}));
      if(member==='deepseek') result.reasoning=[{model:'deepseek-a',current:'high',levels:['off','high','max']}];
      return result;
    });
    const record = vi.fn();
    function Editor() {
      const [value, setValue] = useState<WorkflowStageModelOptions>({});
      return <WorkflowStageModels roles={DEFAULT_WORKFLOW_ROLES} task={{ memberModels: { codex: 'codex-a' } }}
        load={load} value={value} onChange={options => { setValue(options); record(options); }} />;
    }
    render(<Editor />);
    expect(load).not.toHaveBeenCalled();
    await user.click(screen.getByText('岗位模型与思考强度'));
    const draft = await screen.findByRole('combobox', { name: '初拟模型' });
    await within(draft).findByRole('option', { name: 'codex-b' });
    expect(load).toHaveBeenCalledTimes(3);
    expect(draft).toHaveDisplayValue('沿用事项（codex-a）');
    expect(screen.queryByRole('combobox', { name: '评议思考强度' })).toBeNull();
    expect(within(draft).queryByRole('option', { name: 'deepseek-b' })).toBeNull();
    const executor = screen.getByRole('combobox',{ name:'执行思考强度' });
    expect([...within(executor).getAllByRole<HTMLOptionElement>('option')].map(item=>item.value)).toEqual(['','off','high','max']);
    await user.selectOptions(executor,'max');
    expect(record).toHaveBeenLastCalledWith({stageEfforts:{execute:'max'}});
    await user.selectOptions(executor,'');
    await user.selectOptions(draft, 'codex-b');
    await user.selectOptions(screen.getByRole('combobox', { name: '初拟思考强度' }), 'low');
    await user.selectOptions(screen.getByRole('combobox', { name: '终审模型' }), 'default');
    await user.selectOptions(screen.getByRole('combobox', { name: '终审思考强度' }), 'xhigh');
    expect(record).toHaveBeenLastCalledWith({
      stageModels: { draft: 'codex-b', approve: 'default' }, stageEfforts: { draft: 'low', approve: 'xhigh' },
    });
    expect(screen.getByText('已调整 2 岗')).toBeVisible();
    expect(screen.getByRole('combobox', { name: '定稿模型' })).toHaveValue('');
    await user.selectOptions(draft, '');
    await user.selectOptions(screen.getByRole('combobox', { name: '初拟思考强度' }), '');
    expect(record).toHaveBeenLastCalledWith({ stageModels: { approve: 'default' }, stageEfforts: { approve: 'xhigh' } });
    await user.click(screen.getByRole('button', { name: '全部沿用事项' }));
    expect(record).toHaveBeenLastCalledWith({});
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('切换云端账号只更换该账号列表，迟到的响应不能覆盖新候选', async () => {
    const user = userEvent.setup();
    let finishOld!: (caps: RunnerModelCapabilities) => void;
    const delayed = new Promise<RunnerModelCapabilities>(resolve => { finishOld = resolve; });
    const roles = { ...DEFAULT_WORKFLOW_ROLES, review: 'gemini', supervise: 'gemini' } as const;
    const load = vi.fn<LoadModelCapabilities>(async (member, options) => member !== 'gemini'
      ? capabilities(member + '-a') : options?.geminiSlot === 'edge' ? delayed : capabilities('chrome-only'));
    const editor = (geminiSlot: 'edge' | 'chrome') => <WorkflowStageModels
      roles={roles} geminiSlot={geminiSlot} load={load} value={{}} onChange={vi.fn()} />;
    const ui = render(editor('edge'));
    await user.click(screen.getByText('岗位模型与思考强度'));
    const review = await screen.findByRole('combobox', { name: '评议模型' });
    expect(review).toHaveValue('');
    const first = load.mock.calls.find(([member]) => member === 'gemini');
    expect(first?.[1]?.geminiSlot).toBe('edge');
    ui.rerender(editor('chrome'));
    expect(first?.[1]?.signal?.aborted).toBe(true);
    expect(await screen.findAllByRole('option', { name: 'chrome-only' })).toHaveLength(2);
    await act(async () => finishOld(capabilities('edge-only')));
    expect(screen.queryByRole('option', { name: 'edge-only' })).toBeNull();
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('未确认的候选不可选，离线可单独重试，锁定的重试表单不再发起探测', async () => {
    const user = userEvent.setup();
    const load = vi.fn<LoadModelCapabilities>(async member => member === 'antigravity'
      ? { ...capabilities('not-verified'), switchSupported: false }
      : capabilities('model-' + member)).mockRejectedValueOnce(new Error('offline'));
    const onChange = vi.fn();
    const editor = (disabled: boolean) => <WorkflowStageModels roles={DEFAULT_WORKFLOW_ROLES} disabled={disabled}
      load={load} value={{ stageModels: { draft: 'old-model' } }} onChange={onChange} />;
    const ui = render(editor(true));
    await user.click(screen.getByText('岗位模型与思考强度'));
    const draft = await screen.findByRole('combobox', { name: '初拟模型' });
    expect(draft).toBeDisabled();
    expect(load).not.toHaveBeenCalled();
    ui.rerender(editor(false));
    await user.click(await screen.findByRole('button', { name: '重新读取Codex的岗位模型' }));
    await within(draft).findByRole('option', { name: 'model-codex' });
    expect(within(draft).getByRole('option', { name: 'old-model（待确认）' })).toBeDisabled();
    const review = screen.getByRole('combobox', { name: '评议模型' });
    expect(within(review).queryByRole('option', { name: 'not-verified' })).toBeNull();
    expect(load).toHaveBeenCalledTimes(4);
    await user.selectOptions(draft, '');
    expect(onChange).toHaveBeenCalledWith({});
  });

  it('两版 WorkBuddy 只展示本版候选，提交保留完整的模型编号', async () => {
    const user = userEvent.setup();
    const cn = '["workbuddy","国内模型"]';
    const intl = '["workbuddy-intl","国际模型"]';
    const roles = { ...DEFAULT_WORKFLOW_ROLES, draft: 'workbuddy', approve: 'workbuddy-intl' } as const;
    const load = vi.fn<LoadModelCapabilities>(async member => member === 'workbuddy'
      ? capabilities(cn) : member === 'workbuddy-intl' ? capabilities(intl) : capabilities());
    const onChange = vi.fn();
    render(<WorkflowStageModels roles={roles} load={load} onChange={onChange} value={{}} />);
    await user.click(screen.getByText('岗位模型与思考强度'));
    const draft = await screen.findByRole('combobox', { name: '初拟模型' });
    const approve = screen.getByRole('combobox', { name: '终审模型' });
    await within(draft).findByRole('option', { name: '国内模型' });
    await within(approve).findByRole('option', { name: '国际模型' });
    expect(within(draft).queryByRole('option', { name: '国际模型' })).toBeNull();
    expect(within(approve).queryByRole('option', { name: '国内模型' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: '终审思考强度' })).toBeNull();
    await user.selectOptions(approve, intl);
    expect(onChange).toHaveBeenCalledWith({ stageModels: { approve: intl } });
  });

  it('改派只清空受影响岗位，不修改原配置', () => {
    const options = { stageModels: { draft: 'first', approve: 'last' }, stageEfforts: { draft: 'high' } } as const;
    const next = clearStageModel(options, 'draft');
    expect(next).toEqual({ stageModels: { approve: 'last' } });
    expect(clearStageModel(next, 'approve')).toEqual({});
    expect(options.stageModels.draft).toBe('first');
    expect(options.stageEfforts.draft).toBe('high');
  });
});
