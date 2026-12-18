import {render,screen,within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {it,expect,vi} from 'vitest';
import {buildTrace} from './DispatchTrace';
import {ParallelProgress} from './ParallelAddress';
import {DelegationSettings} from './DelegationSettings';
import {DelegationMailbox,DelegationPreview} from './DelegationMailbox';
import type {Mailbox} from '../hooks/useDelegations';
import type {Delegation} from '../api/delegations';
const item:Delegation={
 id:'id',root:'id',depth:0,lead:'deepseek',manager:'deepseek',projectId:'p',project:'新项目',title:'测试',taskId:'t',
 reason:'希望交叉核对',state:'pending',reviewer:'user',approved:false,unread:true,canResume:false,
 created:'2026-12-14T12:10:22Z',updated:'2026-12-14T12:10:22Z',management:'authorized',ceiling:'read',budget:6,used:0,reserved:0,
 assignments:[{member:'codex',scope:'read',status:'pending',instruction:'请检查两处用词'}],
};
function mailbox(row=item):Mailbox {
 return {items:[row],count:1,busy:null,decide:vi.fn().mockResolvedValue(undefined),failure:'',refresh:vi.fn()};
}
it('接手人待拍板时在进度、回放和收件箱标明等待，附件按需展开',async()=>{
  const u=userEvent.setup();
  const row:Delegation={...item,lead:'antigravity',manager:'antigravity',state:'partial',management:'free',
    direct:true,compareBy:'antigravity',selected:{},summary:'待确认后继续',awaitingDecision:true,handoverFiles:['构图计划.md'],
    assignments:[{...item.assignments[0],status:'completed',repliedAt:item.created,answer:'规划交回'}]};
  expect(buildTrace([row],row).points.at(-1)?.title).toEqual('等待你拍板');
  const open=vi.fn(),mail=mailbox(row);
  render(<><ParallelProgress batch={row} open={open}/><DelegationMailbox mail={mail} onClose={vi.fn()}/></>);
  await u.click(screen.getByText('等你拍板'));
  expect(open).toHaveBeenCalledWith(row.id);
  expect(screen.getByText('已转交 1 份附件')).toBeVisible();
  expect(screen.getByText(/Antigravity正在等你拍板/)).toBeVisible();
  await u.click(screen.getByText('已转交给Antigravity的附件（1）'));
  expect(screen.getByText('构图计划.md')).toBeVisible();
  expect(mail.decide).not.toHaveBeenCalled();
});

it('总调度单条配置可限制成员和范围，开启双云端，预留汇总的轮次',async()=>{
 const u=userEvent.setup(),save=vi.fn();
 render(<DelegationSettings member="codex" disabled={false} members={['codex','gemini','deepseek','antigravity']} onChange={save}/>);
 await u.click(screen.getByRole('button',{name:/本次调度设置/}));
 const dialog=within(screen.getByRole('dialog'));
 await u.click(dialog.getByRole('button',{name:/自主管理/}));
 await u.click(dialog.getByRole('button',{name:'DeepSeek'}));
 await u.click(dialog.getByRole('checkbox',{name:/两位 Gemini 助手/}));
 await u.selectOptions(dialog.getByRole('combobox',{name:/本轮权限/}),'read');
 await u.selectOptions(dialog.getByRole('combobox',{name:/追加交办/}),'5');
 expect(save).not.toHaveBeenCalled();
 await u.click(dialog.getByRole('button',{name:'用于本条'}));
 expect(save).toHaveBeenCalledWith({delegationMode:'auto',management:'autonomous',delegationMembers:['gemini','antigravity'],dualCloud:true,delegationScope:'read',delegationBudget:5});
});
it('自由模式下Gemini能直接派发，切回授权协作仍需人工批准',async()=>{
 const u=userEvent.setup();
 render(<DelegationSettings member="gemini" disabled={false} members={['codex','gemini']} onChange={vi.fn()}/>);
 await u.click(screen.getByRole('button',{name:/本次调度设置/}));
 expect(screen.getByRole('button',{name:'先派后报'})).toHaveAttribute('aria-pressed','true');
 await u.click(screen.getByRole('button',{name:/授权协作/}));
 expect(screen.queryByRole('button',{name:'先派后报'})).not.toBeInTheDocument();
 expect(screen.getByText('所有分工都会等你同意。')).toBeVisible();
});
it('收件箱内批准时可收窄范围，不允许升级',async()=>{
 const u=userEvent.setup(),mail=mailbox(),open=vi.fn();
 render(<DelegationPreview mail={mail} onOpen={open}/>);
 await u.click(screen.getByText('1 条待你确认'));
 expect(open).toHaveBeenCalledWith('id');
 render(<DelegationMailbox mail={mail} onClose={vi.fn()}/>);
 await u.click(screen.getByRole('button',{name:'调整申请'}));
 expect(screen.queryByRole('option',{name:'原事项范围'})).not.toBeInTheDocument();
 await u.selectOptions(screen.getByRole('combobox',{name:'权限范围'}),'text');
 await u.clear(screen.getByRole('textbox'));await u.type(screen.getByRole('textbox'),'只看第一处');
 await u.click(screen.getByRole('button',{name:'按调整批准'}));
 expect(mail.decide).toHaveBeenCalledWith(item,'adjust',{instruction:'只看第一处',scope:'text'});
});
it('分工与申请双向跳转，收回需二次确认',async()=>{
 const u=userEvent.setup(),mail=mailbox({...item,lead:'codex',manager:'codex',state:'running',reviewer:'auto',
   assignments:[{member:'antigravity',status:'reviewing',scope:'text',instruction:'起名',child:'nested'}]});
 mail.items.push({...item,id:'nested',parent:item.id,lead:'antigravity',depth:1,manager:'codex',state:'reviewing',reviewer:'lead'});
 render(<DelegationMailbox mail={mail} onClose={vi.fn()}/>);
 await u.click(screen.getByRole('button',{name:/查看协作申请/}));
 expect(screen.getByText('Antigravity 申请协作')).toBeVisible();
 await u.click(screen.getByRole('button',{name:/查看上级分工/}));
 await u.click(screen.getByRole('button',{name:'收回本轮授权'}));
 expect(mail.decide).not.toHaveBeenCalled();
 await u.click(screen.getByRole('button',{name:'确认收回'}));
 expect(mail.decide).toHaveBeenCalledWith(mail.items[0],'revoke');
});

it('回放只读收件箱快照，可以逐步走到最终答复，不调用派发接口',async()=>{
  const u=userEvent.setup();
  const mail=mailbox({...item,approved:true,state:'completed',summary:'标题已核对',approvedAt:'2026-12-14T12:10:25Z',
    approvedBy:'user',updated:'2026-12-14T12:11:00Z',assignments:[{...item.assignments[0],status:'completed',
      repliedAt:'2026-12-14T12:10:51Z',answer:'标题无误',grant:{issued:item.created,approver:'user',consumed:'2026-12-14T12:10:26Z'}}]});
  render(<DelegationMailbox mail={mail} onClose={vi.fn()}/>);
  await u.click(screen.getByRole('button',{name:'回放'}));
  expect(screen.getByRole('img',{name:/交代目标/})).toBeVisible();
  const next=screen.getByRole('button',{name:'下一步'});
  for(let n=0;n<6 && !next.hasAttribute('disabled');n++) await u.click(next);
  expect(screen.getByRole('img',{name:/最终汇总.*标题已核对/})).toBeVisible();
  expect(mail.decide).not.toHaveBeenCalled();
});

it('用户自己点名时，回放从直接派发开始，核对各人本轮选择，可选收齐后对比',async()=>{
  const u=userEvent.setup();
  const row:Delegation={...item,approved:true,approvedBy:'user',approvedAt:item.created,direct:true,state:'completed',
    compareBy:'deepseek',summary:'结论一致',selected:{codex:{model:'example-1',effort:'ultra'},deepseek:{model:null,effort:'max'}},
    assignments:[{...item.assignments[0],status:'completed',repliedAt:item.created,answer:'我的回复',
      grant:{issued:item.created,approver:'user',consumed:item.created}}]};
  const trace=buildTrace([row],row);
  expect(trace.points.map(p=>p.title)).toEqual(['直接点名','交回结果','最终汇总']);
  expect(trace.points[1].to).toBe('DeepSeek');
  const single={...row,compareBy:null,summary:undefined};
  expect(buildTrace([single],single).points[1].to).toBe('你');
  render(<DelegationMailbox mail={mailbox(row)} onClose={vi.fn()}/>);
  await u.click(screen.getByText('本轮指定的模型与强度'));
  expect(screen.getByText(/Codex · example-1 · Ultra/)).toBeVisible();
  expect(screen.getByText(/汇总 · DeepSeek · 跟随客户端 · 最高/)).toBeVisible();
});

it('仅当前待窗口的交办可唤起，核对中的交办不出现发送按钮',async()=>{
 const u=userEvent.setup(),mail=mailbox({...item,state:'running',lead:'codex',manager:'codex',reviewer:'auto',
  assignments:[
    {id:'dom',member:'workbuddy',status:'claimed',desktopState:'leased',desktopNote:'需要前台',scope:'text',instruction:'中文标题'},
    {id:'intl',member:'workbuddy-intl',status:'claimed',desktopState:'needs_review',desktopNote:'请核对原会话',scope:'text',instruction:'英文标题'}
  ]});
 render(<DelegationMailbox mail={mail} onClose={vi.fn()}/>);
 expect(screen.getByText('等待客户端')).toBeVisible();
 expect(screen.getByText('请核对原会话')).toBeVisible();
 expect(screen.queryByRole('button',{name:/唤起国际版/})).not.toBeInTheDocument();
 await u.click(screen.getByRole('button',{name:'唤起国内版并继续'}));
 expect(mail.decide).toHaveBeenCalledWith(mail.items[0],'showDesktop',{handoffId:'dom'});
});

it('只有原单待核对时才可预览，用户取消不写入，再确认才恢复',async()=>{
 const u=userEvent.setup();
 const readback=vi.fn().mockResolvedValueOnce({proof:'first',expires:Date.now()+120000,answer:'星夜共读'})
  .mockResolvedValueOnce({proof:'second',expires:Date.now()+120000,answer:'星夜共读'}).mockResolvedValueOnce({recovered:true});
 const mail={...mailbox({...item,state:'attention',lead:'codex',manager:'codex',reviewer:'auto',assignments:[
   {id:'old',member:'workbuddy',scope:'text',status:'claimed',desktopState:'needs_review',instruction:'起标题'}]}),readback};
 render(<DelegationMailbox mail={mail} onClose={vi.fn()}/>);
 await u.click(screen.getByRole('button',{name:'核对原会话'}));
 expect(screen.getByText('星夜共读')).toBeVisible();
 await u.click(screen.getByRole('button',{name:'取消'}));
 expect(readback).toHaveBeenCalledTimes(1);
 await u.click(screen.getByRole('button',{name:'核对原会话'}));
 await u.click(screen.getByRole('button',{name:'确认取回原回执'}));
 expect(readback).toHaveBeenLastCalledWith('p','t','workbuddy','old',{action:'confirm',proof:'second'});
 expect(mail.decide).not.toHaveBeenCalled();
 expect(mail.refresh).toHaveBeenCalledTimes(1);
});
