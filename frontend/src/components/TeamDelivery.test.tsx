import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeTask } from '../api/normalize';
import { getTaskStatusLabel } from '../constants/members';
import { readTeamView, type TeamApi } from '../api/team';
import type { TeamTurn, TeamView } from '../types/team';
import { TeamDialog } from './TeamDialog';
import { sampleReviewPlan } from './TeamPlan';

const task=normalizeTask({projectId:'p',taskId:'q',title:'座位安排',mode:'daily',currentVersion:'v1'})!;
const turn:TeamTurn={id:'t1',message:'核算座位。',reply:'建议先核对人数。',member:'codex',status:'completed',
  execution:{brief:'一共七桌，每桌六人。',route:'lead',reason:'只需要一份结果。'},createdAt:'2026-12-14T12:00:00Z'};
const setup=(data:TeamView={turns:[turn],plan:null,batches:[]},solo=false)=>{
  const submit=vi.fn<TeamApi['submit']>().mockResolvedValue(data);
  const api:TeamApi={load:vi.fn().mockResolvedValue(data),submit,check:vi.fn(async()=>({
    directory:'D:/card',inputVersion:'v1',readOnlyTeam:true as const,
    checks:[{member:'codex' as const,state:'session_ready',supportsReadOnly:true,ready:true}],
  }))};
  const inbox=vi.fn(),progress=vi.fn();
  const ui=render(<TeamDialog task={task} api={api} createRequestId={()=>crypto.randomUUID()}
    projectDraft="写在项目对话框里的要求" onOpenDelegation={inbox} onWorkflowProgress={progress}
    members={['codex','deepseek']} runnableMembers={solo?['codex']:['codex','deepseek']}
    projectDirectory="D:/card" onChanged={vi.fn()} onClose={vi.fn()}/>);
  return {submit,inbox,progress,ui,user:userEvent.setup()};
};
const btn=(name:string|RegExp)=>screen.getByRole('button',{name});
const box=()=>screen.getByLabelText('给总策划的消息');
const ready=async()=>waitFor(()=>expect(btn('重新检查项目关联')).toBeEnabled(),{timeout:6500});
afterEach(()=>{cleanup();sessionStorage.clear()});

it('日常排队、专业统筹、待你确认和异常核对使用不同提示，实际异常优先',()=>{
  const q={...task,status:'queued' as const};
  expect(getTaskStatusLabel(q)).toBe('待接手');
  expect(getTaskStatusLabel({...q,teamActivity:'统筹中'})).toBe('统筹中');
  expect(getTaskStatusLabel({...q,awaitingTeamReply:true})).toBe('待你确认');
  expect(getTaskStatusLabel({...q,teamActivity:'统筹中',dispatch:{
    state:'needs_check',handoffId:'h',attemptedAt:'2026-12-14T00:00:00Z',detail:'dispatch_needs_check',canRetry:false
  }})).toBe('待核对状态');
  expect(getTaskStatusLabel({...q,status:'needs_check',teamActivity:'统筹中'})).toBe('待核对状态');
  expect(getTaskStatusLabel(normalizeTask({...q,status:'awaiting_decisions'})!)).toBe('待核对状态');
});

it('同一条路径展示确认与执行，保存调度范围和编辑的目标。带入草稿不发送，也不遗漏草稿',async()=>{
  const {user,submit}=setup();
  await ready();
  expect(screen.queryByText('团队分工')).toBeNull();
  expect(screen.getByText('确认方案')).toHaveAttribute('aria-current','step');
  expect(screen.getByLabelText('本轮分工')).toHaveTextContent('Codex统筹');
  expect(screen.queryByRole('button',{name:'按岗位分工'})).toBeNull();
  expect(screen.getByLabelText('总策划执行范围')).toHaveValue('read');
  await user.click(btn('修改目标'));
  fireEvent.change(screen.getByLabelText('本轮执行目标'),{target:{value:'只写座位总数。'}});
  await user.click(btn('收起编辑'));
  await user.click(btn('设置岗位'));
  await user.click(btn('按需安排'));
  await user.click(btn('带入项目对话草稿'));
  expect(box()).toHaveValue('写在项目对话框里的要求');
  expect(btn('确认，交给Codex统筹')).toBeDisabled();
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('清空'));
  await user.selectOptions(screen.getByLabelText('总策划执行范围'),'text');
  await user.click(btn(/本次调度设置/));
  await user.selectOptions(screen.getByLabelText('追加交办上限'),'2');
  await user.click(btn('用于本轮'));
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('确认，交给Codex统筹'));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][2]).toMatchObject({action:'entrust',turnId:'t1',expectedVersion:'v1',expectedDirectory:'D:/card',
    brief:'只写座位总数。',options:{delegationMode:'auto',delegationScope:'text',management:'authorized',delegationBudget:2,delegationMembers:['deepseek']}});
});

it('只有负责人可用时不假装能调度，显式选独立完成后再确认',async()=>{
  const {user,submit}=setup(undefined,true);
  await ready();
  expect(btn('确认，交给Codex统筹')).toBeDisabled();
  await user.click(btn('改为独立完成'));
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('确认，交给Codex完成'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'entrust',options:{delegationMode:'solo',delegationScope:'read'}});
});

it('总策划只问了问题时，不能将问题当作执行目标',async()=>{
  const {user,submit}=setup({plan:null,batches:[],turns:[{...turn,reply:'每桌几人？',execution:undefined}]});
  await ready();
  expect(screen.queryByText('确认执行目标')).toBeNull();
  await user.click(btn('用这段讨论准备执行'));
  expect(screen.getByLabelText('本轮执行目标')).toHaveValue('核算座位。');
  expect(submit).not.toHaveBeenCalled();
});

it('对比稿使用自己的目标，岗位文字与当前人选不符时先核对，确认调整也不会派发',async()=>{
  const planned=sampleReviewPlan('codex');
  const proposal={...planned,readOnly:true,brief:'这是两岗备选',roles:[{...planned.roles[0],name:'人数核算',duty:'仅由DeepSeek按七桌计算总人数。'}]};
  const {user,submit}=setup({turns:[{...turn,proposal}],plan:null,batches:[]});
  await ready();
  await user.click(btn('更多安排'));
  await user.click(btn('采用建议的 1 岗'));
  expect(screen.getByText(proposal.brief)).toBeInTheDocument();
  expect(screen.getByText(/点名了DeepSeek，当前排给了Codex/)).toBeVisible();
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  await user.click(btn('更多安排'));
  await user.click(btn('交给Codex按需安排'));
  expect(screen.getByText(turn.execution!.brief)).toBeVisible();
  await user.click(btn('更多安排'));
  await user.click(btn('采用建议的 1 岗'));
  await user.click(btn('按点名调整并核对'));
  expect(screen.getByLabelText('负责助手')).toHaveValue('deepseek');
  expect(screen.getByLabelText('本轮共同目标')).toHaveValue(proposal.brief);
  expect(submit).not.toHaveBeenCalled();
});

it('按岗位分工可以提请拟稿或自己安排，带入目标、只读和本轮编号',async()=>{
  const {user,submit}=setup();
  await ready();
  await user.click(btn('更多安排'));
  await user.click(btn('请总策划拟分工'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',member:'codex',turnId:'t1',staffingGoal:turn.execution!.brief,staffing:null});
  await user.click(btn('手动分工'));
  expect(screen.getByLabelText('本轮共同目标')).toHaveValue(turn.execution!.brief);
  expect(screen.getByLabelText('启用汇总岗位')).toBeChecked();
  expect(screen.getByRole('checkbox',{name:/全员只读/})).toBeDisabled();
  expect(submit).toHaveBeenCalledOnce();
});

it('保留手调分工，打开已存版本时不再提供一键派发旧案',async()=>{
  const plan={...sampleReviewPlan('codex'),brief:'只需三行',readOnly:true};
  const data=readTeamView({plan,batches:[],turns:[{...turn,proposal:sampleReviewPlan('codex')}],savedTurnId:'t1'});
  const {user,submit}=setup(data);
  await ready();
  expect(screen.getByLabelText('本轮分工')).toHaveTextContent('已存分工');
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  await user.click(btn('核对已存分工'));
  expect(screen.getByLabelText('本轮共同目标')).toHaveValue('只需三行');
  await user.click(btn('社区文化节四岗模板'));
  await user.click(btn('确认'));
  expect(screen.getByLabelText('本轮共同目标')).toHaveValue('只需三行');
  await user.click(btn('仅保存分工'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'save',turnId:'t1',plan:{brief:'只需三行',readOnly:true}});
});

it('同一个确认目标直接启动六步，不要求用户再发一条消息',async()=>{
  const {user,submit}=setup();
  await ready();
  await user.click(btn('更多安排'));
  await user.click(btn('六步工作流'));
  await user.click(btn('设置六步工作流'));
  expect(screen.getByLabelText('本次工作流目标')).toHaveTextContent(turn.execution!.brief);
  expect(submit).not.toHaveBeenCalled();
  expect(btn('关闭启动工作流弹窗')).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByTestId('workflow-launch-modal')).toBeNull();
  expect(btn('设置六步工作流')).toHaveFocus();
  expect(screen.getByLabelText('本轮分工')).toHaveTextContent('六步工作流');
  await user.click(btn('设置六步工作流'));
  const modal=within(screen.getByTestId('workflow-launch-modal'));
  await user.selectOptions(modal.getByLabelText('执行负责人'),'deepseek');
  await user.click(btn('确认目标并启动六步工作流'));
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][2]).toMatchObject({action:'workflow',brief:turn.execution!.brief,turnId:'t1',expectedDirectory:'D:/card',
    options:{roles:{draft:'codex',approve:'codex',execute:'deepseek'},autoFinalize:false}});
});

it('收件箱可从调度明细进入，汇总归位后可在原地继续追问',async()=>{
  const {user,submit,inbox}=setup(readTeamView({plan:null,batches:[],turns:[{...turn,delivery:{
    route:'lead',member:'codex',scope:'text',brief:'算座位。',status:'completed',received:1,total:1,delegationId:'g',
    result:'核算结果是 42 人。',createdAt:turn.createdAt,handoffId:'h'}}]}));
  await ready();
  expect(screen.getByText('执行与交付')).toHaveAttribute('aria-current','step');
  expect(screen.getByText(/核算结果是 42/)).toBeVisible();
  expect(screen.queryByText('确认执行目标')).toBeNull();
  expect(screen.getByText(turn.reply!)).not.toBeVisible();
  await user.click(screen.getByText('确认前的讨论 · Codex'));
  expect(screen.getByText(turn.reply!)).toBeVisible();
  const write=vi.spyOn(navigator.clipboard,'writeText').mockResolvedValue(undefined);
  try {
    await user.click(btn('复制成稿'));
    expect(write).toHaveBeenCalledWith('核算结果是 42 人。');
    write.mockRejectedValueOnce(new Error('denied'));
    await user.click(btn('已复制成稿'));
    const raw=await screen.findByLabelText('请按 Ctrl+C 复制成稿');
    expect(raw).toHaveAttribute('readonly');
    expect(raw).toHaveValue('核算结果是 42 人。');
    expect(submit).not.toHaveBeenCalled();
  } finally { write.mockRestore(); }
  await user.click(btn('查看调度明细'));
  expect(inbox).toHaveBeenCalledWith('g');
  fireEvent.change(box(),{target:{value:'如果少一桌呢？'}});
  await user.click(btn('发给总策划'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',turnId:'t1',member:'codex',message:'如果少一桌呢？'});
});
