import {cleanup,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach,it,expect,vi} from 'vitest';
import type {TeamApi} from '../api/team';
import {readRosters,readTeamView} from '../api/team';
import {normalizeTask} from '../api/normalize';
import type {RosterApi,TeamTurn,TeamView,TeamRoster,TeamItem} from '../types/team';
import {StaffingLibrary,staffingCopy,positionsFrom} from './StaffingLibrary';
import {TeamDialog} from './TeamDialog';
import {leadRole} from './TeamPlan';

const task=normalizeTask({projectId:'p',taskId:'q',title:'新事项',goal:'保留旧目标',currentVersion:'v1',mode:'daily'})!;
const saved:TeamRoster={name:'小镇开场',id:'r1',revision:2,changedAt:'2026-12-15',parallelism:2,
  roles:[{name:'剧情',duty:'保持原有设定。',member:'deepseek'},{name:'玩法',duty:''}]};
const fixed:TeamRoster={...saved,id:'r2',name:'固定剧情岗',roles:[saved.roles[0]]};
const turn:TeamTurn={id:'t',member:'codex',status:'completed',message:'一页方案',reply:'建议先梳理约束。',createdAt:'2026-12-15',
  execution:{route:'lead',brief:'对照原设定交一页方案。'}};
const btn=(name:string)=>screen.getByRole('button',{name});
const field=(name:string)=>screen.getByLabelText(name);
const change=(label:string,value:string)=>fireEvent.change(field(label),{target:{value}});
function library(){
  return {list:vi.fn<RosterApi['list']>().mockResolvedValue([saved,fixed]),
    change:vi.fn<RosterApi['change']>().mockResolvedValue([saved])};
}
function setup(data:TeamView={batches:[],plan:null}){
  const rosters=library();
  const submit=vi.fn<TeamApi['submit']>().mockResolvedValue(data);
  const api={load:vi.fn().mockResolvedValue(data),submit,rosters};
  render(<TeamDialog task={task} api={api} members={['codex','deepseek','antigravity']}
    runnableMembers={['codex','deepseek']} createRequestId={()=>crypto.randomUUID()} onChanged={vi.fn()} onClose={vi.fn()}/>);
  return {user:userEvent.setup(),rosters,submit};
}
const clickLoaded=async (user:ReturnType<typeof userEvent.setup>,name:string)=>user.click(await screen.findByRole('button',{name}));
afterEach(()=>{cleanup();sessionStorage.clear();});

it('新事项不需要选模式。选择常用方案、临时改岗、撤回，只有发给总策划时才交讨论',async()=>{
  const {user,submit,rosters}=setup();
  await clickLoaded(user,'选择岗位方案');
  await clickLoaded(user,'使用小镇开场');
  expect(btn('选择岗位方案')).toHaveTextContent('玩法 · 待安排');
  await user.click(btn('选择岗位方案'));
  await user.click(btn('调整本轮'));
  expect(field('负责助手')).toHaveValue('deepseek');
  change('岗位名称','对话');
  await user.click(btn('仅本轮使用'));
  expect(btn('选择岗位方案')).toHaveTextContent('对话');
  expect(saved.roles[0].name).toBe('剧情');
  expect(rosters.change).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  change('给总策划的消息','写一页，确认后开始。');
  await user.click(btn('发给总策划'));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',member:'codex',turnId:null,staffing:{
    roles:[{name:'对话',member:'deepseek',duty:'保持原有设定。'},{name:'玩法',duty:''}]}});
  const sent=JSON.stringify(submit.mock.calls[0][2]);
  expect(sent).not.toContain('changedAt');
  expect(sent).not.toContain(task.goal);
});

it('完整分工表默认由当前总策划只读汇总，允许明确取消',async()=>{
  const {user,submit}=setup();
  await screen.findByLabelText('选择总策划');
  await user.selectOptions(field('选择总策划'),'deepseek');
  await clickLoaded(user,'选择岗位方案');
  await clickLoaded(user,'打开完整分工表');
  expect(field('启用汇总岗位')).toBeChecked();
  await user.click(screen.getByRole('button',{name:/总策划.+交齐后汇总/}));
  expect(field('负责助手')).toHaveValue('deepseek');
  expect(screen.getByRole('checkbox',{name:/全员只读/})).toBeChecked();
  await user.click(field('启用汇总岗位'));
  expect(field('启用汇总岗位')).not.toBeChecked();
  expect(submit).not.toHaveBeenCalled();
});

it('岗位与助手均已确定时，直接带入事项目标和负责人，再核对，不多发一次讨论',async()=>{
  const {user,submit,rosters}=setup();
  await clickLoaded(user,'选择岗位方案');
  await clickLoaded(user,'使用固定剧情岗');
  await user.selectOptions(field('选择总策划'),'deepseek');
  expect(btn('选择岗位方案')).toHaveTextContent('固定剧情岗');
  await user.selectOptions(field('选择总策划'),'codex');
  await user.click(btn('直接核对岗位'));
  expect(field('本轮共同目标')).toHaveValue(task.goal);
  expect(field('负责助手')).toHaveValue('deepseek');
  expect(field('启用汇总岗位')).toBeChecked();
  expect(screen.getByRole('checkbox',{name:/全员只读/})).toBeChecked();
  expect(submit).not.toHaveBeenCalled();
  expect(rosters.change).not.toHaveBeenCalled();
});

it('按岗确认后留在同一讨论，刷新进度、汇总、存为方案和追问都不重复派单',async()=>{
  const plan={brief:'交付一页。',roles:[{...saved.roles[0],member:'deepseek' as const,id:'story'}],
    readOnly:true,parallelism:1,coordinator:leadRole('codex')};
  const proposed={...turn,proposal:plan,staffing:staffingCopy(fixed),execution:{route:'roles' as const,brief:plan.brief}};
  const accepted={...proposed,launchedBatchId:'b'};
  function response(done=false):TeamView {
    return {turns:[accepted],plan,batches:[{id:'b',brief:plan.brief,inputVersion:'v1',createdAt:'2026-12-15',
      status:done?'completed':'active',readOnly:true,parallelism:1,items:[
        {...plan.roles[0],status:'completed',handoffId:'s',coordinator:false,result:'剧情正文。'},
        {...plan.coordinator,status:done?'completed':'running',handoffId:'lead',coordinator:true,result:done?'一页完整稿。':undefined},
      ]}]};
  }
  const rosters=library(),user=userEvent.setup();
  const api={load:vi.fn<TeamApi['load']>().mockResolvedValueOnce({plan:null,batches:[],turns:[proposed]}).mockResolvedValue(response(true)),
    submit:vi.fn<TeamApi['submit']>().mockResolvedValue(response()),rosters};
  render(<TeamDialog task={task} api={api} members={['codex','deepseek']} runnableMembers={['codex','deepseek']}
    onChanged={vi.fn()} onClose={vi.fn()} createRequestId={()=>crypto.randomUUID()}/>);
  await clickLoaded(user,'确认分工并派发');
  const stage=await screen.findByLabelText('岗位交付');
  expect(stage).toHaveTextContent('汇总中');
  expect(stage).toHaveTextContent('DeepSeek');
  expect(stage).toHaveTextContent('已交回 1 / 1 岗');
  expect(screen.queryByLabelText('给总策划的消息')).toBeNull();
  await user.click(btn('刷新讨论'));
  expect(await screen.findByLabelText('总策划汇总')).toHaveTextContent('一页完整稿');
  expect(btn('复制成稿')).toBeEnabled();
  await user.click(btn('存为方案'));
  change('方案名称','文案常用岗');
  await user.click(btn('保存方案'));
  expect(rosters.change.mock.calls[0][1]).toMatchObject({action:'save',roster:{name:'文案常用岗',roles:[saved.roles[0]],parallelism:1}});
  expect(JSON.stringify(rosters.change.mock.calls[0][1])).not.toContain('交付一页');
  await user.click(btn('缩小范围'));
  expect((field('给总策划的消息') as HTMLTextAreaElement).value).toContain('缩到一次');
  expect(api.submit).toHaveBeenCalledOnce();
  expect(api.submit.mock.calls[0][2]).toMatchObject({action:'approve',turnId:'t'});
});

it('不设岗直接讨论。已确认内容临时改用一套预设，人选未定先补齐，人选明确则不重复请求',async()=>{
  const {user,submit}=setup({plan:null,batches:[],turns:[turn]});
  await clickLoaded(user,'修改目标');
  change('本轮执行目标','核对六十字。');
  await user.click(btn('收起编辑'));
  await user.click(btn('设置岗位'));
  await clickLoaded(user,'使用小镇开场');
  expect(screen.queryByText('确认，交给Codex统筹')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  await user.click(btn('请Codex补齐分工'));
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',turnId:turn.id,staffingGoal:'核对六十字。',staffing:staffingCopy(saved)});
  await user.click(btn('设置岗位'));
  await clickLoaded(user,'使用固定剧情岗');
  await user.click(btn('核对本轮岗位'));
  expect(field('本轮共同目标')).toHaveValue('核对六十字。');
  expect(field('负责助手')).toHaveValue('deepseek');
  expect(field('启用汇总岗位')).toBeChecked();
  expect(screen.getByRole('checkbox',{name:/全员只读/})).toBeDisabled();
  expect(submit).toHaveBeenCalledOnce();
  await user.click(btn('启动协作'));
  expect(submit.mock.calls[1][2]).toMatchObject({action:'launch',turnId:turn.id,plan:{
    readOnly:true,brief:'核对六十字。',roles:[{name:'剧情',member:'deepseek'}],coordinator:{member:'codex'}}});
});

it('事先存岗位时支持只写岗位名、调整顺序、清空人选、保存失败保留草稿、按原请求重试',async()=>{
  const user=userEvent.setup(),api=library(),close=vi.fn();
  api.change.mockRejectedValueOnce(Error('回执失联'));
  render(<StaffingLibrary api={api} members={['codex','deepseek','antigravity']} projectId="p" onClose={close}/>);
  await clickLoaded(user,'编辑固定剧情岗');
  await user.click(btn('添加岗位'));
  change('岗位名称','剧情');
  await user.click(btn('保存修改'));
  expect(screen.getByRole('alert')).toHaveTextContent('重名');
  expect(api.change).not.toHaveBeenCalled();
  change('岗位名称','节奏');
  await user.click(btn('上移岗位'));
  await user.click(btn('人选全部留空'));
  expect(within(field('负责助手')).queryByRole('option',{name:'Antigravity'})).toBeNull();
  await user.click(btn('保存修改'));
  expect(await screen.findByText('回执失联')).toBeVisible();
  expect(field('岗位名称')).toHaveValue('节奏');
  await user.click(btn('保存修改'));
  await screen.findByText('已保存到本项目，可在新事项里使用。');
  const post=api.change.mock.calls[0][1];
  expect(post).toMatchObject({action:'save',id:'r2',revision:2,roster:{roles:[{name:'节奏',duty:''},{name:'剧情',duty:'保持原有设定。'}]}});
  expect(api.change.mock.calls[1][1]).toEqual(post);
  expect(JSON.stringify(post)).not.toContain('"member"');
  await user.click(btn('删除小镇开场'));
  expect(api.change).toHaveBeenCalledTimes(2);
  await user.click(btn('确认删除'));
  expect(api.change.mock.calls[2][1]).toMatchObject({action:'remove',id:'r1',revision:2});
  expect(close).not.toHaveBeenCalled();
});

it('无预设时只给负责人发送一次，设置岗位的取消动作不清空正文，也不保存',async()=>{
  const {user,submit,rosters}=setup();
  await screen.findByLabelText('给总策划的消息');
  change('给总策划的消息','我只想核对一件事。');
  await user.click(btn('选择岗位方案'));
  await waitFor(()=>expect(btn('新建方案')).toBeEnabled());
  await user.click(btn('新建方案'));
  change('岗位名称','审校');
  await user.keyboard('{Escape}');
  expect(screen.getByRole('alert')).toHaveTextContent('确定放弃');
  await user.click(btn('放弃改动'));
  expect(field('给总策划的消息')).toHaveValue('我只想核对一件事。');
  await user.click(btn('发给总策划'));
  expect(rosters.change).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0][2]).toMatchObject({action:'discuss',member:'codex',staffing:null});
});

it('已发岗位保留原设定，人选不完整时不能直接启动，历史回执不会存入模板',async()=>{
  const pending=staffingCopy(saved);
  const previous=readTeamView({plan:null,batches:[],turns:[{...turn,staffing:pending,pendingStaffing:pending}]});
  setup(previous);
  await screen.findByText('请Codex补齐分工');
  expect(screen.queryByText('确认分工并派发')).toBeNull();
  const item:TeamItem={...leadRole('codex'),name:'文案',coordinator:false,claimCount:3,receiptId:'收据',sessionId:'会话',
    handoffId:'交办',status:'completed',result:'结果',evidenceIds:['证据']};
  expect(positionsFrom([item],1)).toEqual({parallelism:1,roles:[{name:'文案',duty:item.duty,member:'codex'}]});
  expect(readRosters({rosters:[saved]})).toEqual([saved]);
  expect(()=>readRosters({rosters:[{...saved,revision:-1}]})).toThrow();
  expect(()=>readTeamView({plan:null,batches:[],turns:[{...turn,staffing:{...pending,roles:[{member:'workbuddy'}]}}]})).toThrow();
});
