import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { normalizeTask } from '../api/normalize';
import { readTeamReadiness, readTeamView, type TeamApi } from '../api/team';
import type { TeamBatch, TeamReadiness, TeamTurn, TeamView } from '../types/team';
import { TeamDialog } from './TeamDialog';
import { readTeamLink, teamLink } from '../lib/teamLink';
import { sampleReviewPlan, formatDiscussion, formatTeamReport } from './TeamPlan';

const task = normalizeTask({ projectId:'game', taskId:'event', title:'小镇', goal:'核对主线。', mode:'daily', currentVersion:'v1' })!;
const plan = sampleReviewPlan('codex');
const reply: TeamTurn = {id:'first', message:'先拟一份分工。', member:'codex', status:'completed', reply:'两岗执行。', proposal:plan, createdAt:'2026-12-12T18:00:00Z'};
const ready: TeamReadiness = {directory:'D:/game',inputVersion:'v1',readOnlyTeam:true,
  checks:[{member:'codex',state:'session_ready',supportsReadOnly:true,ready:true}]};
const btn = (name:string|RegExp) => screen.getByRole('button',{name});
const wait = async () => waitFor(() => expect(btn('重新检查项目关联')).toBeEnabled());
const page = 'http://127.0.0.1:4318/?source=hub';
const setup = (data:TeamView={plan:null,batches:[]}, check=vi.fn<NonNullable<TeamApi['check']>>().mockResolvedValue(ready),initialBatchId?:string, bothAvailable=false) => {
  const submit=vi.fn<TeamApi['submit']>().mockResolvedValue(data);
  const onOpenEvidence=vi.fn(), onCheckConnections=vi.fn();
  const api:TeamApi={load:vi.fn().mockResolvedValue(data),submit,check};
  const user=userEvent.setup();
  const view=render(<TeamDialog task={task} api={api} projectDirectory="D:/game" members={['codex','deepseek']} runnableMembers={bothAvailable ? ['codex','deepseek'] : ['codex']}
    linkBase={page} initialBatchId={initialBatchId}
    createRequestId={()=>crypto.randomUUID()} onOpenEvidence={onOpenEvidence}
    onCheckConnections={onCheckConnections} onClose={vi.fn()} onChanged={vi.fn()} />);
  return {submit,api,check,user,onOpenEvidence,onCheckConnections,view};
};
afterEach(()=>{cleanup();sessionStorage.clear();});

it('快捷卡片只填写草稿，目录变动后禁止发送，再核对成功后带原目录提交一次',async()=>{
  const check=vi.fn<NonNullable<TeamApi['check']>>().mockResolvedValueOnce({...ready,directory:'D:/other'}).mockResolvedValue(ready);
  const {user,submit}=setup(undefined,check);
  await user.click(await screen.findByText('拟一份分工'));
  await screen.findByText(/项目目录已变更/);
  expect((screen.getByLabelText('给总策划的消息') as HTMLTextAreaElement).value).toContain('核对主线');
  expect(btn('发给总策划')).toBeDisabled();
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('重新检查项目关联'));
  await wait();
  await user.click(btn('发给总策划'));
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',turnId:null,member:'codex',expectedDirectory:'D:/game',expectedVersion:'v1'});
});

it('只读草案调整后保留原轮次、目录和权限，未按启动不会派发',async()=>{
  const {user,submit}=setup({plan:null,batches:[],turns:[reply]});
  await user.click(await screen.findByRole('button',{name:'调整分工'}));
  await wait();
  expect(screen.getByRole('checkbox',{name:/全员只读/})).toBeDisabled();
  fireEvent.change(screen.getByLabelText('本轮共同目标'),{target:{value:'缩小试跑范围'}});
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('启动协作'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'launch',turnId:'first',expectedDirectory:ready.directory,plan:{brief:'缩小试跑范围',readOnly:true}});
});

it('旧版检查失效时不可启动，连接修复入口可用，分工可以单独保存',async()=>{
  const check=vi.fn<NonNullable<TeamApi['check']>>().mockRejectedValue(new Error('请升级本机服务'));
  const {user,submit,onCheckConnections}=setup({plan,batches:[]},check);
  await screen.findByText('请升级本机服务');
  await user.click(btn('使用已存分工'));
  expect(btn('启动协作')).toBeDisabled();
  await user.click(btn('仅保存分工'));
  expect(submit.mock.calls[0][2].action).toBe('save');
  await user.click(btn('检查关联'));
  expect(onCheckConnections).toHaveBeenCalledOnce();
});

it('追问后能打开上一轮汇总、回执与证据，选中续做前不自动派发',async()=>{
  const evidence={id:'ev-1',name:'一页方案.md',mimeType:'text/markdown',accessStatus:'authorized' as const};
  const batch:TeamBatch={id:'b1',createdAt:reply.createdAt,inputVersion:'v1',status:'completed',brief:'自由探索',readOnly:true,
    items:[{...plan.roles[0],handoffId:'hand-worker',coordinator:false,claimCount:1,status:'completed'},
      {...plan.coordinator!,handoffId:'hand-lead',coordinator:true,claimCount:1,sessionId:'session-1',runId:'run-1',
        status:'completed',receiptId:'receipt-1',evidenceIds:['ev-1'],evidence:[evidence],result:'保留三个地点。'}]};
  const data=readTeamView({plan,batches:[batch],turns:[{...reply,launchedBatchId:'b1'},
    {...reply,id:'after',message:'怎样缩小范围？',reply:'减少静景。',proposal:undefined}]});
  const {user,submit,onOpenEvidence}=setup(data);
  expect(await screen.findByLabelText('总策划汇总')).toHaveTextContent('保留三个地点');
  await user.click(btn('缩小范围'));
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('清空'));
  await user.click(btn('查看上轮汇总'));
  await user.click(btn('查看证据 1'));
  expect(onOpenEvidence.mock.calls[0][0]).toMatchObject(evidence);
  expect(screen.getByText('receipt-1')).toBeInTheDocument();
  expect(screen.getByText('session-1')).toBeInTheDocument();
  expect(formatTeamReport('小镇',batch)).toContain('receipt-1');
  const notes = formatDiscussion('小镇',data.turns!,data.batches);
  for(const line of ['先拟一份分工。','保留三个地点。','怎样缩小范围？','减少静景。','receipt-1','ev-1']) expect(notes).toContain(line);
  expect(notes.indexOf('保留三个地点。')).toBeLessThan(notes.indexOf('怎样缩小范围？'));
  expect(notes).not.toContain('一条最短验证路径');
  expect(submit).not.toHaveBeenCalled();
});

it('本机协作链接只携带定位字段，拒绝跨站、错参和额外操作',()=>{
  const link=teamLink(page+'&key=private#old',task,'batch-42')!;
  expect(link).toBe(page+'#team=1&project=game&task=event&version=v1&batch=batch-42');
  expect(readTeamLink(link)).toEqual({projectId:'game',taskId:'event',currentVersion:'v1',batchId:'batch-42'});
  expect(readTeamLink(teamLink(page,task)!)).toEqual({projectId:'game',taskId:'event',currentVersion:'v1'});
  for(const hint of ['not a link',link.replace('127.0.0.1','example.org'),link.replace('127.0.0.1','user@localhost'),
    link.replace('event','%2Fetc'),link+'&project=other',link+'&action=launch',link+'&extra=1',link.replace('=v1','='),link.replace('=hub','=demo')])
    expect(readTeamLink(hint)).toBeUndefined();
  expect(teamLink('https://example.org',task)).toBeUndefined();
  expect(teamLink('bad',task)).toBeUndefined();
});

it('剪贴板不可用时提供只读链接，切换页面后清除，未触发派发',async()=>{
  const {user,submit}=setup({plan:null,batches:[],turns:[reply]});
  const write=vi.spyOn(navigator.clipboard,'writeText').mockRejectedValue(new Error('denied'));
  try {
    await user.click(await screen.findByRole('button',{name:'复制本机协作链接'}));
    expect(write).toHaveBeenCalledWith(teamLink(page,task));
    const hint=await screen.findByLabelText('手动复制本机链接');
    expect(hint).toHaveAttribute('readonly');
    expect(hint).toHaveValue(teamLink(page,task));
    await user.click(btn('调整分工'));
    expect(screen.queryByLabelText('手动复制本机链接')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  } finally {write.mockRestore();}
});

it('指定的批次已经滚出列表时不冒用最近一轮，手动切换后链接指向真实批次',async()=>{
  const latest:TeamBatch={id:'newest',createdAt:reply.createdAt,inputVersion:'v1',status:'completed',brief:'另一份方案',
    items:[{...plan.roles[0],handoffId:'new-worker',coordinator:false,claimCount:1,status:'completed'}]};
  const {user,submit}=setup({plan,batches:[latest]},undefined,'old');
  await screen.findByText(/未找到指定批次/);
  expect(screen.queryByText('另一份方案')).toBeNull();
  expect(screen.queryByRole('button',{name:'复制本机协作链接'})).toBeNull();
  await user.click(btn('查看最近一轮'));
  expect(screen.getByText('另一份方案')).toBeInTheDocument();
  const write=vi.spyOn(navigator.clipboard,'writeText').mockResolvedValue();
  try {
    await user.click(btn('复制本机协作链接'));
    expect(write).toHaveBeenCalledWith(teamLink(page,task,'newest'));
    expect(await screen.findByText(/已复制本机链接/)).toBeVisible();
    expect(submit).not.toHaveBeenCalled();
  } finally {write.mockRestore();}
});

it('只核对本轮已选助手，迟到的旧响应不能把新选择标为就绪',async()=>{
  let finish!: (r:TeamReadiness)=>void;
  const check=vi.fn<NonNullable<TeamApi['check']>>().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    .mockResolvedValue({...ready,checks:[{...ready.checks[0],member:'deepseek',ready:false,detail:'无法使用独立会话'}]});
  const {user,submit}=setup(undefined,check,undefined,true);
  await waitFor(()=>expect(check).toHaveBeenCalledOnce());
  await user.selectOptions(screen.getByLabelText('选择总策划'),'deepseek');
  await screen.findByText(/无法使用独立会话/);
  expect(check.mock.calls[0][3].aborted).toBe(true);
  finish(ready);
  await user.click(btn('把事项目标放入输入框'));
  expect(btn('发给总策划')).toBeDisabled();
  expect(check.mock.calls.map(call=>call[2])).toEqual([['codex'],['deepseek']]);
  expect(submit).not.toHaveBeenCalled();
});

it('拒绝助手不匹配、缺少只读声明和损坏的执行记录',()=>{
  expect(()=>readTeamReadiness(ready,['deepseek'])).toThrow();
  expect(()=>readTeamReadiness({...ready,readOnlyTeam:false},['codex'])).toThrow();
  expect(()=>readTeamView({plan:null,batches:[],turns:[{...reply,claimCount:-1}]})).toThrow();
});

it('修改模板须先替换提示语，导出纪要不发送任何请求或草稿',async()=>{
  const {user,submit}=setup({plan:null,batches:[],turns:[reply]});
  await user.click(await screen.findByRole('button',{name:'调整草案'}));
  await wait();
  expect(btn('发给总策划')).toBeDisabled();
  expect(btn('确认分工并派发')).toBeDisabled();
  const input=screen.getByLabelText('给总策划的消息');
  fireEvent.change(input,{target:{value:'保留一个场景'}});
  expect(btn('发给总策划')).toBeEnabled();
  const create=vi.fn(()=> 'blob:discussion');
  const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  const Base=URL;
  vi.stubGlobal('URL',class extends Base { static createObjectURL=create;static revokeObjectURL(){} });
  try {
    await user.click(btn('导出讨论纪要'));
    expect(create).toHaveBeenCalledWith(expect.any(Blob));
    expect(click.mock.instances[0]).toHaveAttribute('download','小镇_讨论纪要_first.md');
    expect(input).toHaveValue('保留一个场景');
    expect(submit).not.toHaveBeenCalled();
  } finally {click.mockRestore();vi.unstubAllGlobals();}
});
