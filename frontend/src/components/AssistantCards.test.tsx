import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { CardApi, AssistantCard } from '../api/delegations';
import { AssistantCards } from './AssistantCards';

it('人物卡保留未保存的设置，只在要求时读模型，可清除档位并恢复初始设定',async()=>{
  const card:AssistantCard={role:'制作',skills:'执行',avoid:'重复',style:'朴实',invite:true,maxDifficulty:'hard',tiers:{}};
  const items=(['codex','gemini'] as const).map(member=>({member,card,defaults:card,revision:0}));
  const save=vi.fn<CardApi['save']>(async args=>({...args,defaults:card,revision:args.revision+1}));
  const load=vi.fn(async()=>({probed:true,authStatus:'ready',managed:true,defaultModel:'model-a',switchSupported:true,
    candidates:['model-a','model-b'],reasoning:[{model:'model-b',levels:['medium' as const,'high' as const],current:'medium' as const}],note:null}));
  render(<AssistantCards api={{list:async()=>items,save}} initial="codex" close={vi.fn()} load={load}/>);
  fireEvent.change(await screen.findByLabelText('角色定位'),{target:{value:'总制作'}});
  fireEvent.change(screen.getByLabelText('自动邀请范围'),{target:{value:'normal'}});
  fireEvent.click(screen.getByRole('button',{name:'Gemini'}));
  expect(screen.getByText(/这张人物卡还没保存/)).toBeVisible();
  fireEvent.click(screen.getByText('继续编辑'));
  fireEvent.click(screen.getByText(/模型与思考强度/));
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'读取可用模型'}));
  const select=screen.getByLabelText('复杂任务模型');
  await waitFor(()=>expect(select).toBeEnabled());
  fireEvent.change(select,{target:{value:'model-b'}});
  const effort=screen.getByLabelText('复杂任务思考强度');
  expect(within(effort).queryByText('Ultra')).toBeNull();
  fireEvent.change(effort,{target:{value:'high'}});
  fireEvent.click(screen.getByRole('button',{name:'保存人物卡'}));
  await screen.findByText(/已保存，后续/);
  expect(save).toHaveBeenLastCalledWith({member:'codex',revision:0,card:{...card,role:'总制作',maxDifficulty:'normal',
    tiers:{hard:{model:'model-b',effort:'high'}}}});
  fireEvent.click(screen.getByRole('button',{name:'恢复初始设定'}));
  expect( select ).toHaveValue('');
  fireEvent.click(screen.getByRole('button',{name:'保存人物卡'}));
  await waitFor(()=>expect(save).toHaveBeenLastCalledWith({member:'codex',revision:1,card}));
  expect(load).toHaveBeenCalledTimes(1);
});
