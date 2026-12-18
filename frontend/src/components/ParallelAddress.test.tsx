import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../App';
import { HubAdapterError, MockHubAdapter } from '../api/hubAdapter';
import { conversationRoute, insertAddress, changeReviewer } from '../lib/conversationRoute';
import { relativeProjectFile } from './ProjectFileList';
import type { AssistantMemberId, QuickDispatchRequest } from '../types/hub';

afterEach(cleanup);

it('只解析连续点名和明确汇总指令，分开两个桌面版，保留邮件与正文',()=>{
  expect(conversationRoute('＠WorkBuddy@Antigravity、@DeepSeek 读文件，交给 @Codex 对比')).toMatchObject({
    members:['workbuddy','antigravity','deepseek'],reviewer:'codex',
  });
  expect(conversationRoute('@WorkBuddy AI（国际版） @workbuddy → @Codex 比较').members).toEqual(['workbuddy-intl','workbuddy']);
  expect(conversationRoute('@Codex 请和 @Antigravity 交流，联系 a@example.com').all).toEqual(['codex']);
  expect(conversationRoute('＠WorkBuddy和＠Antigravity 各写一句，收齐后交给@Codex进行对比。').reviewer).toBe('codex');
  for(const body of ['不要再交给@Codex对比。','不要 交给@Codex 对比','请@Codex对比吗？','交给@Codex对比是个例子','交给@Codex对比，暂不派出']) {
    expect(conversationRoute('@WorkBuddy @Antigravity 读一下，'+body).reviewer).toBeNull();
  }
  expect(changeReviewer('@Antigravity @WorkBuddy 摘要，交给@Codex复核。','deepseek')).toBe('@Antigravity @WorkBuddy（国内版） → @DeepSeek 摘要');
  expect(conversationRoute('@Codex @未知\n第二行').invalid).toBe(true);
  expect(conversationRoute('a@example.com @Codex').all).toEqual([]);
  expect(conversationRoute('@Antigravity @DeepSeek 各出一版，交给@Codex直接制作游戏').reviewer).toBe('codex');
  expect(conversationRoute('@Antigravity @DeepSeek 整理文献，由@Codex撰写论文').reviewer).toBe('codex');
  expect(conversationRoute('@Antigravity @DeepSeek 设计，交给@Codex安排第二阶段').reviewer).toBe('codex');
  expect(conversationRoute('@Codex @Codex @Antigravity 读文件').members).toEqual(['codex','antigravity']);
  expect(conversationRoute('@Codex @未知 读文件').invalid).toBe(true);
  expect(insertAddress('@Antigravity @WorkBuddy → @Codex 做摘要','codex',true)).toBe('@Antigravity @WorkBuddy（国内版） 做摘要');
  expect(insertAddress('@Codex @An','antigravity',true)).toBe('@Codex @Antigravity ');
  expect(changeReviewer('@Antigravity @WorkBuddy 做摘要','codex')).toBe('@Antigravity @WorkBuddy（国内版） → @Codex 做摘要');
  expect(changeReviewer('@Antigravity @WorkBuddy 做摘要，交给 @Codex 对比',null)).toBe('@Antigravity @WorkBuddy（国内版） 做摘要');
  expect(relativeProjectFile('C:\\论文\\章节\\一.md','C:\\论文')).toBe('章节/一.md');
  expect(()=>relativeProjectFile('C:\\论文备份\\一.md','C:\\论文')).toThrow();
  expect(()=>relativeProjectFile('../越界.md','C:\\论文')).toThrow();
});

function setup(paired=true,free=false) {
  const base=new MockHubAdapter();
  const tasks=base.listProjectTasks.bind(base);
  const projects=base.listProjects.bind(base);
  const send=vi.fn(async (request:QuickDispatchRequest)=>({requestId:request.requestId,eventId:'a',status:'queued',created:true}));
  const group=vi.spyOn(base,'sendPublicGroupMessage');
  const model=vi.fn(async (_project:string,member:AssistantMemberId)=>({
    managed:true,probed:true,defaultModel:member+'-a',switchSupported:true,authStatus:'ready' as const,note:null,
    candidates:[member+'-a',member+'-b'],reasoning:member==='codex'?[{model:'codex-a',levels:['low','medium','high','xhigh','max','ultra','persistent'] as ('low'|'medium'|'high'|'xhigh'|'max'|'ultra'|'persistent')[],current:'medium' as const}]:
      member==='antigravity'?[{model:'antigravity-a',levels:['medium' as const,'high' as const],current:'medium' as const}]:[],
  }));
  const adapter=Object.assign(base,{...(free && {delegations:{list:async()=>[],decide:async()=>({})},
    listProjects:async()=>(await projects()).map(row=>({...row,activeMembers:['codex','antigravity','deepseek'] as AssistantMemberId[]}))}),supportsParallelDispatch:true,sendQuickDispatch:send,
    getProjectModelCapabilities:model,
    getProjectConnections:async (projectId:string)=>({projectId,directory:'D:\\临时',apps:(['codex','antigravity','deepseek'] as const).map(member=>({
      member,state:'linked' as const,detail:null,nativeProjectId:null,runnable:true}))}),
    listProjectTasks:async (projectId:string)=>(await tasks(projectId)).map(task=>({...task, mode:'daily' as const,allowedActions:[...task.allowedActions,'quick_dispatch' as const]})),
    workBuddyTasks:{load:vi.fn(async()=>({paired,canDispatch:paired,deliveries:[]})),cancel:vi.fn()},
  });
  render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence/>);
  return {send,group};
}

function pairButton(field:HTMLElement) {
  const button=within(field.closest('form')!).getByText('派发给 2 位').closest('button')!;
  expect(button).toHaveAccessibleName('派发给 2 位');
  expect(button).toBeVisible();
  return button;
}

it('普通对话多选助手、附文件、切换每人强度、同编号恢复，成功后清空',async()=>{
  const {send,group}=setup();
  const user=userEvent.setup();
  const field=await screen.findByLabelText('在公开群发言');
  // Resolve controls in the actual composer, not every button in the timeline
  // and sidebars. Keep the original timeout and the accessible name checks.
  const composer=within(field.closest('form')!);
  const attach=await composer.findByLabelText('附上项目文件',{selector:'button'});
  expect(attach).toHaveAccessibleName('附上项目文件');
  expect(attach).toBeVisible();
  await user.click(composer.getByLabelText('@WorkBuddy（国内版）'));
  await user.keyboard('@An{Tab}分别概括');
  expect(field).toHaveValue('@WorkBuddy（国内版） @Antigravity 分别概括');
  await user.selectOptions(screen.getByLabelText('收齐后交给谁对比'),'codex');
  expect(screen.queryByRole('button',{name:'启动工作流'})).toBeNull();
  const level=await screen.findByLabelText('Codex的本次思考强度');
  await user.selectOptions(level,'persistent');
  expect(screen.getByText(/60 分钟/)).toBeVisible();
  await user.selectOptions(screen.getByLabelText('调整哪位助手的模型'),'antigravity');
  await user.selectOptions(await screen.findByLabelText('Antigravity的本次思考强度'),'high');
  await user.selectOptions(screen.getByLabelText('调整哪位助手的模型'),'codex');
  expect(await screen.findByLabelText('Codex的本次思考强度')).toHaveValue('persistent');
  await user.click(attach);
  await user.type(screen.getByLabelText('项目文件路径'),'摘要.md{Enter}');
  await user.click(screen.getByText('附到消息'));
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new HubAdapterError('DISCONNECTED','测试网络断开'));
  await user.click(pairButton(field));
  await user.click(await screen.findByText('重试（同编号）'));
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0]);
  expect(send.mock.calls[0][0].parallel).toMatchObject({members:['workbuddy','antigravity'],reviewer:'codex',
    efforts:{codex:'persistent',antigravity:'high'},projectFiles:['摘要.md'],directory:'D:\\临时'});
  expect(group).not.toHaveBeenCalled();
  await waitFor(()=>expect(field).toHaveValue(''));
  expect(screen.queryByLabelText('移除全部附件')).toBeNull();
},20000);

it('主控制台自由模式可按人编辑职责，接手者自由处理，固定点名只保留当前事项的地址',async()=>{
  const {send,group}=setup(true,true);
  const u=userEvent.setup();
  const field=await screen.findByLabelText('在公开群发言');
  await screen.findByLabelText('附上项目文件');
  fireEvent.change(field,{target:{value:'@Antigravity @DeepSeek 完成游戏'}});
  await u.click(screen.getByText('分开交代',{selector:'button'}));
  fireEvent.change(screen.getByLabelText('Antigravity · 负责什么'),{target:{value:'剧情设计'}});
  fireEvent.change(screen.getByLabelText('DeepSeek · 负责什么'),{target:{value:'数值'}});
  await u.click(screen.getByText('应用分工',{selector:'button'}));
  await u.selectOptions(screen.getByLabelText('收齐后交给谁接手'),'codex');
  await u.click(screen.getByText('查看分工',{selector:'button'}));
  expect(screen.getByLabelText('Antigravity · 负责什么')).toHaveValue('剧情设计');
  expect(screen.getByLabelText('DeepSeek · 负责什么')).toHaveValue('数值');
  fireEvent.change(screen.getByLabelText('Codex · 收齐后做什么'),{target:{value:'制作游戏'}});
  await u.selectOptions(screen.getByLabelText('Codex任务难度'),'hard');
  await u.click(screen.getByText('应用分工',{selector:'button'}));
  await u.click(screen.getByText('派发给 2 位').closest('button')!);
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toMatchObject({parallel:{members:['antigravity','deepseek'],reviewer:'codex'},
    delegation:{management:'free',duties:{antigravity:'剧情设计',deepseek:'数值',codex:'制作游戏'},difficulty:{codex:'hard'}}});
  await waitFor(()=>expect(field).toHaveValue(''));
  fireEvent.change(field,{target:{value:'@DeepSeek 你安排'}});
  await u.click(screen.getByText('固定点名',{selector:'button'}));
  fireEvent.keyDown(field,{key:'Enter'});
  await waitFor(()=>expect(field).toHaveValue('@DeepSeek '));
  expect(send.mock.calls[1][0].delegation).toEqual({management:'free'});
  await u.click(screen.getByLabelText('取消点名，保留正文'));
  expect(field).toHaveValue('');
  expect(group).not.toHaveBeenCalled();
},30000);

it('未配对的第二人不会导致只发给第一位或误发群消息',async()=>{
  const {send,group}=setup(false);
  const field=await screen.findByLabelText('在公开群发言');
  fireEvent.change(field,{target:{value:'@Antigravity @WorkBuddy 各读一遍'}});
  fireEvent.keyDown(field,{key:'Enter'});
  expect(await screen.findByText(/整组尚未发出/)).toBeInTheDocument();
  expect(pairButton(field)).toBeDisabled();
  expect(send).not.toHaveBeenCalled();
  expect(group).not.toHaveBeenCalled();
});
