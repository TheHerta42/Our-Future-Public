import {afterEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,renderHook,screen,waitFor} from '@testing-library/react';
import {DispatchBrief,ModelInfoPanel} from './DispatchBrief';
import {DeliveryReading} from './DeliveryReading';
import {DispatchIssues} from './DispatchStatus';
import {InboxPending} from './CloudTrace';
import {DelegationSettings} from './DelegationSettings';
import {ownerNotice,ProjectExclusions} from './ProjectExclusions';
import {normalizeProject,normalizeTask,normalizeTimelineEvent} from '../api/normalize';
import {lastLocation,rememberLocation,rememberDrafts,restoreDrafts} from '../lib/composerDrafts';
import {useDraftRecovery} from '../hooks/useDraftRecovery';
import type {ComposerScopeState} from '../hooks/useConsoleState';
const basic={projectId:'p',taskId:'t',revision:3,currentVersion:'v1',title:'互动剧本复盘',mode:'daily',allowedActions:['quick_dispatch','recover']};
const at='2026-12-16T12:25:15.014Z';
const cloud={slot:'edge',state:'uncertain',counted:true,linked:false,answerSaved:false,receiptSaved:false,webStopped:false,
  lastProgressAt:at,submittedAt:at,phase:null,pageModel:null,pageEffort:null};
const issue={handoffId:'old',runId:'r',recipient:'gemini',state:'needs_check',attemptedAt:at,
  waitingSince:'2026-12-16T13:25:02.782Z',canRetry:false,canRecover:true,detail:'gemini_reply_timeout',cloud};
const base:ComposerScopeState={draft:'',sending:false,uncertain:false,captureToGoal:false,pendingRequest:null,error:null};
afterEach(()=>{cleanup();sessionStorage.clear();localStorage.clear();vi.unstubAllGlobals();});

it('把待核对和正式回执区分开来，解除占用必须单独确认且不重试',async()=>{
  const task=normalizeTask({...basic,dispatch:issue})!;
  const refresh=vi.fn(),release=vi.fn().mockResolvedValue(undefined),retry=vi.fn();
  const inbox=render(<InboxPending task={task}/>);
  expect(screen.getByText(/原单未重发/)).toBeVisible();
  expect(screen.getByText(/无已保存答复/)).toBeVisible();
  inbox.unmount();
  render(<DispatchIssues task={task} onControl={retry} onRefresh={refresh} confirmCloudStop={release}/>);
  expect(screen.getByText('账号一 · Edge')).toBeVisible();
  expect(screen.getByText('网页是否停止未知')).toBeVisible();
  expect(screen.getByText(/本机停止等待/)).toBeVisible();
  expect(screen.queryByText('确认上次已停止并重派')).toBeNull();
  fireEvent.click(screen.getByText('核对账号占用'));
  const button=screen.getByRole('button',{name:'只解除占用，不重派'});
  expect(button).toBeDisabled();
  expect(release).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(button);
  await waitFor(()=>expect(refresh).toHaveBeenCalledOnce());
  expect(release).toHaveBeenCalledWith('p','t','old','r','edge');
  expect(retry).not.toHaveBeenCalled();
});
it('留存但未确认的文字只走预览，不会交回、释放或重新派发',async()=>{
  const task=normalizeTask({...basic,dispatch:{...issue,cloud:{...cloud,linked:true,draftSaved:true}}})!;
  const preview=vi.fn().mockResolvedValue('仅供核对的正文'), release=vi.fn(), retry=vi.fn();
  render(<DispatchIssues task={task} onControl={retry} onRefresh={vi.fn()} confirmCloudStop={release} cloudPreview={preview}/>);
  fireEvent.click(screen.getByText('查看留存文字'));
  expect(await screen.findByText('仅供核对的正文')).toBeVisible();
  expect(screen.getByText(/可能不完整/)).toBeVisible();
  expect(preview).toHaveBeenCalledWith('p','t','old');
  expect(release).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
});
it('正式回执从摘要按需读取，显示 Unicode 计数和可切换的原文',async()=>{
  const event=normalizeTimelineEvent({...basic,sender:'gemini',eventType:'receipt',eventId:'e1',deliverTo:'user',
    createdAt:at,inputVersion:'v1',handoffId:'h1',summary:'已交付',receiptPreview:{memberId:'gemini',
      outcome:'complete',handoffMessage:'已交付',receiptId:'receipt1',bodyLength:5}})!;
  const load=vi.fn().mockResolvedValue('开场白🎬。');
  render(<DeliveryReading taskName={basic.title} event={event} load={load}/>);
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:/读剧本全文.*5 字符/}));
  expect(await screen.findByText('开场白🎬。')).toBeVisible();
  expect(load).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText('查看原文'));
  expect(screen.getByText('开场白🎬。').tagName).toBe('PRE');
});
it('固定独立时在按钮旁说明收件人、使用的浏览器、权限和上一轮提交页，不把网页选择当作实报',()=>{
  const task=normalizeTask({...basic,soloScope:'text',cloudRoute:{slot:'chrome',last:{...cloud,
    handoffId:'old',at,runState:'reconciling',pageModel:'Neon',pageEffort:'high'}}})!;
  render(<DispatchBrief member="gemini" task={task} available={['codex','gemini']}/>);
  fireEvent.click(screen.getByRole('button',{name:/仅发给Gemini.*Chrome.*无额外协作/}));
  expect(screen.getByText(/提交页 Neon · 高/)).toHaveTextContent(/实际运行 未上报/);
  expect(screen.getByText(/本通道不支持持续模式/)).toBeVisible();
  expect(screen.queryByText(/追加.+轮交办/)).toBeNull();
});
it('仅根据当前模型实际提供的强度标出持续模式',()=>{
  render(<ModelInfoPanel member="codex" caps={{managed:true,probed:true,switchSupported:true,
    authStatus:'ready',defaultModel:'test',note:null,candidates:['test'],reasoning:[{model:'test',levels:['high','persistent'],current:'high'}]}}/>);
  expect(screen.getByText('支持持续模式')).toBeVisible();
});
it('独立设定只在明确固定时写入，保存失败时不伪装成功',async()=>{
  const write=vi.fn().mockRejectedValueOnce(Error('事项版本已更新')).mockResolvedValueOnce(undefined);
  const change=vi.fn();
  render(<DelegationSettings saveSolo={write} member="gemini" members={['gemini','codex']} disabled={false} onChange={change}/>);
  fireEvent.click(screen.getByRole('button',{name:/本次调度设置/}));
  fireEvent.click(screen.getByRole('button',{name:'独立完成'}));
  fireEvent.change(screen.getByLabelText('独立完成的权限范围'),{target:{value:'text'}});
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('固定到本事项'));
  expect(await screen.findByText('事项版本已更新')).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('固定到本事项'));
  await waitFor(()=>expect(change).toHaveBeenCalledWith(expect.objectContaining({delegationMode:'solo',delegationScope:'text'})));
  expect(write).toHaveBeenLastCalledWith('text');
});
it('项目排除含两个桌面版本，负责人限制不推测额度',()=>{
  const project=normalizeProject({projectId:'p',title:'样例',activeMembers:['codex','deepseek','gemini'],
    excludedMembers:['deepseek','workbuddy-intl'],rootDirectory:'D:/样例',cloudSlots:{active:'edge',held:['edge']}})!;
  expect(project.activeMembers).toEqual(['codex','gemini']);
  expect(project.excludedMembers).toEqual(['deepseek','workbuddy-intl']);
  expect(project.cloudSlots?.active).toBe('edge');
  const next=vi.fn();
  render(<ProjectExclusions disabled={false} change={next} value={project.excludedMembers!}/>);
  fireEvent.click(screen.getByText('排除助手'));
  fireEvent.click(screen.getByText('DeepSeek'));
  expect(next).toHaveBeenCalledWith(['workbuddy-intl']);
  const task=normalizeTask({...basic,cloudRoute:{slot:'edge',pendingCheck:true,busy:true}})!;
  expect(ownerNotice('gemini',[],[task],'edge')).toContain('待核对');
  expect(ownerNotice('gemini',[],[task],'chrome')).toBe('');
});
it('新标签限定同源项目和事项，持久位置没有正文，取回点名草稿前不传正文',async()=>{
  const key='hub::same-origin::p::t';
  const src={...base,draft:'@Gemini 读这篇剧本'};
  rememberLocation('p','t');
  rememberDrafts({[key]:src});
  expect(lastLocation()).toMatchObject({projectId:'p',taskId:'t'});
  expect(JSON.stringify(localStorage)).not.toContain('剧本');
  expect(restoreDrafts(base)[key].recovered).toBe(true);
  const apply=vi.fn();
  const original=renderHook(({item})=>useDraftRecovery(key,item,()=>false,vi.fn()),{initialProps:{item:src}});
  const dest=renderHook(()=>useDraftRecovery(key,base,()=>false,apply));
  const other=renderHook(()=>useDraftRecovery(key+'x',base,()=>false,apply));
  await waitFor(()=>expect(dest.result.current?.offer).toBeDefined());
  expect(other.result.current?.offer).toBeUndefined();
  expect(apply).not.toHaveBeenCalled();
  act(()=>dest.result.current?.offer?.load());
  await waitFor(()=>expect(apply).toHaveBeenCalledWith({draft:src.draft,captureToGoal:false}));
  original.rerender({item:{...src,uncertain:true}});
  await waitFor(()=>expect(dest.result.current?.offer).toBeUndefined());
});
