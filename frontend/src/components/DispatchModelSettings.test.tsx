import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import type { ReasoningLevel, RunnerModelCapabilities } from '../types/hub';
import { DispatchModelSettings } from './DispatchModelSettings';

it('can keep a one-off choice or save it for later handoffs without sending a message', async () => {
  const user = userEvent.setup();
  const persist = vi.fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('连接已断开')).mockResolvedValueOnce(undefined);
  function Composer() {
    const [taskModel, setTaskModel] = useState<string>();
    const [choice, setChoice] = useState<string | null>();
    return <DispatchModelSettings member="codex" taskModel={taskModel} choice={choice} demo={false}
      candidates={['model-a', 'model-b']} onChange={setChoice}
      onSave={async (_member, model) => { await persist(); setTaskModel(model ?? undefined); }} />;
  }
  render(<Composer />);
  await user.click(screen.getByText('事项模型 · 客户端默认'));
  const select = screen.getByRole('combobox');
  await user.selectOptions(select, 'model-b');
  expect(persist).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '设为事项默认' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('连接已断开');
  expect(select).toHaveValue('model-b');
  await user.click(screen.getByRole('button', { name: '设为事项默认' }));
  expect(await screen.findByRole('status')).toHaveTextContent('model-b');
  expect(select).toHaveValue('');
  expect(screen.getByText('事项模型 · model-b')).toBeVisible();
});

it('只列出当前模型报告的强度，一次更改不会自动保存，换模型不带入旧档位', async () => {
  const user = userEvent.setup();
  const save = vi.fn().mockResolvedValue(undefined);
  const caps: RunnerModelCapabilities = { managed:true, probed:true, switchSupported:true,
    authStatus:'ready', defaultModel:'model-a', note:null, candidates:['model-a','model-b'],
    reasoning:[{model:'model-a', levels:['low','high'], current:'low'}] };
  function Form() {
    const [pick, setPick] = useState<{model?:string|null;effort?:ReasoningLevel|null}>({});
    return <DispatchModelSettings member="codex" demo={false} capabilities={caps}
      choice={pick.model} effortChoice={pick.effort} candidates={caps.candidates!}
      onChange={(model,effort)=>setPick({model,effort})} onSave={save}/>;
  }
  render(<Form/>);
  await user.click(screen.getByText('事项模型 · 客户端默认'));
  const effort = () => screen.getByLabelText('Codex的本次思考强度');
  expect(screen.getByText('跟随客户端（低）')).toBeInTheDocument();
  expect(screen.queryByText('极高')).toBeNull();
  await user.selectOptions(effort(),'high');
  expect(save).not.toHaveBeenCalled();
  await user.selectOptions(screen.getByLabelText('选择Codex本次派发的模型'),'model-b');
  expect(screen.queryByLabelText('Codex的本次思考强度')).toBeNull();
  await user.selectOptions(screen.getByLabelText('选择Codex本次派发的模型'),'model-a');
  expect(effort()).toHaveValue('');
  await user.selectOptions(effort(),'high');
  await user.click(screen.getByRole('button',{name:'设为事项默认'}));
  expect(save).toHaveBeenCalledExactlyOnceWith('codex','model-a','high');
});

it('filters large menus without losing the chosen model, submitting the form or changing task settings', async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  const onChange = vi.fn();
  const onRefresh = vi.fn();
  render(<form onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    <DispatchModelSettings member="workbuddy" taskModel="alpha" choice="beta" demo={false} onChange={onChange}
      candidates={['alpha','beta','gamma','delta','Model-V4','m4','v5']} onRefresh={onRefresh} />
    <button type="submit">发送</button>
  </form>);
  await user.click(screen.getByText('本次模型 · beta'));
  const search = screen.getByRole('searchbox');
  await user.type(search,'v4{Enter}');
  expect(screen.getByRole('combobox')).toHaveValue('beta');
  expect(screen.getByRole('option', { name: 'Model-V4' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'gamma' })).not.toBeInTheDocument();
  await user.type(search,'z');
  expect(screen.getByText('无匹配项')).toBeVisible();
  await user.click(screen.getByRole('button', {name:'刷新模型'}));
  expect(onRefresh).toHaveBeenCalledTimes(1);
  expect(onChange).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
});
