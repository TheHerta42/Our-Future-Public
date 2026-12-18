import { render,screen,waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect,it,vi } from 'vitest';
import { StationPanel } from './StationPanel';
import { readStation,type StationSnapshot,type StationJob } from '../api/station';
import type { ProjectSummary,TaskSummary } from '../types/hub';

const project={projectId:'p',title:'界面验收'} as ProjectSummary;
const task={projectId:'p',taskId:'task',title:'校对',memberModels:{}} as TaskSummary;
const counts={running:0,queued:0,waiting:1,review:0,failed:0,completed:0};
const time='2026-12-14T08:00:00.000Z';
function fixture(){
  const row={id:'workbuddy' as const,channel:'桌面',state:'connected',model:null,counts,totals:counts,lastAt:null,
    detail:'本机配对已核对',selectedHere:true,link:null,runnable:null,canOpen:true,
    desktop:{installed:true,running:true,managed:true,verified:true,paired:1,bridge:true,autoConnect:true,
      autoLaunch:true,pairing:'paired',enrollment:'paired',probe:null},
    jobs:[{id:'h-1',projectId:'p',taskId:'task',member:'workbuddy',title:'原始事项',state:'waiting',
      project:project.title,createdAt:time,updatedAt:time,label:'等待前置任务',requestedModel:'first',effectiveModel:'second',
      automatic:true,purpose:'daily',modelSource:'client_reported',blocked:4} as StationJob]};
  const data:StationSnapshot={edition:'2.3',profile:'主工作台',at:time,projectId:'p',scope:'project',providers:[row],relay:{configured:true,online:false}};
  const read=vi.fn(async()=>data);
  const action=vi.fn(async()=>({opened:true}));
  const save=vi.fn(async()=>{});
  const navigate=vi.fn();
  const close=vi.fn();
  const revoke=vi.fn(async()=>({available:false as const}));
  const models=Array.from({length:12},(_,i)=>JSON.stringify(['workbuddy','Local-'+(i+1)]));
  const load=vi.fn(async()=>({managed:true,authStatus:'ready' as const,probed:true,defaultModel:models[0],candidates:models,switchSupported:true,note:null}));
  const props={api:{read,action},project,task,load,save,navigate,close,pairing:{workbuddy:{
    status:vi.fn(),revoke,invite:vi.fn(),connectLocal:vi.fn()}},changed:vi.fn(),connections:vi.fn()};
  return {user:userEvent.setup(),props,read,action,load,save,navigate,models,data,revoke};
}

it('opens without reading the model menu or launching anything, then searches models and saves only a confirmed choice',async()=>{
  const f=fixture();
  render(<StationPanel {...f.props}/>);
  const inspect=await screen.findByRole('button',{name:'读取模型'});
  expect(f.action).not.toHaveBeenCalled();expect(f.load).not.toHaveBeenCalled();
  await f.user.click(inspect);
  expect(f.load).toHaveBeenCalledWith('workbuddy',expect.objectContaining({refresh:true}));
  await f.user.type(await screen.findByRole('searchbox',{name:'搜索可用模型'}),'12');
  await f.user.click(screen.getByRole('button',{name:'Local-12'}));
  expect(f.save).not.toHaveBeenCalled();
  await f.user.click(screen.getByRole('button',{name:'保存到事项'}));
  expect(f.save).toHaveBeenCalledWith('workbuddy',f.models[11]);
  expect(f.action).not.toHaveBeenCalled();
});
it('the future enrollment switch does not revoke the current project, and revocation requires confirmation',async()=>{
  const f=fixture();render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('switch',{name:'新项目自动连接国内版'}));
  expect(f.action).toHaveBeenCalledWith({action:'auto',member:'workbuddy',enabled:false});
  await f.user.click(screen.getByRole('button',{name:'断开项目'}));
  expect(f.revoke).not.toHaveBeenCalled();
  await f.user.click(screen.getByRole('button',{name:'确认断开'}));
  expect(f.revoke).toHaveBeenCalledWith('p');
});
it('a stale pairing only moves the matching project after explicit confirmation',async()=>{
  const f=fixture();
  const desktop=f.data.providers[0].desktop!;
  desktop.verified=false;
  const old={available:true as const,enabled:true,state:'paired' as const,localVerified:false,
    managedHere:true,deviceFingerprint:'a'.repeat(64)};
  const original=f.props.pairing.workbuddy;
  original.status.mockResolvedValue(old);
  const rebindLocal=vi.fn(async()=>{desktop.verified=true;return {...old,localVerified:true};});
  render(<StationPanel {...f.props} pairing={{workbuddy:{...original,rebindLocal}}}/>);
  await f.user.click(await screen.findByRole('button',{name:'换绑本机'}));
  expect(screen.getByText(/将「界面验收」的 WorkBuddy/)).toBeVisible();
  expect(rebindLocal).not.toHaveBeenCalled();
  await f.user.click(screen.getByRole('button',{name:'取消'}));
  expect(rebindLocal).not.toHaveBeenCalled();
  await f.user.click(screen.getByRole('button',{name:'换绑本机'}));
  await f.user.click(await screen.findByRole('button',{name:'确认换绑'}));
  await waitFor(()=>expect(rebindLocal).toHaveBeenCalledWith('p',old.deviceFingerprint));
  expect(f.revoke).not.toHaveBeenCalled();
  expect(f.load).not.toHaveBeenCalled();
  expect(f.action).not.toHaveBeenCalled();
});

it('links to the exact handoff project and task and separates requested and effective models',async()=>{
  const f=fixture();render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('button',{name:/等待 1/}));
  await f.user.click(screen.getByText('原始事项'));
  expect(screen.getByText('前置未完成')).toBeVisible();
  expect(screen.getByText('指定 first')).toBeVisible();
  await f.user.click(screen.getByRole('button',{name:'前往事项'}));
  expect(f.navigate).toHaveBeenCalledWith('p','task');
});
it('model browsing and a manual refresh are available without any task',async()=>{
  const f=fixture();render(<StationPanel {...f.props} task={null}/>);
  await f.user.click(await screen.findByRole('button',{name:'读取模型'}));
  await screen.findByRole('button',{name:'Local-12'});
  expect(screen.queryByRole('button',{name:'保存到事项'})).toBeNull();
  await f.user.click(screen.getByRole('button',{name:'刷新中转站'}));
  await waitFor(()=>expect(f.read).toHaveBeenCalledWith('p','project',true,expect.anything()));
});
it('rejects responses for another client, project or scope',()=>{
  const {data}=fixture();expect(readStation(data,'p','project')).toBe(data);
  expect(()=>readStation(data,'other','project')).toThrow();
  expect(()=>readStation(data,'p','all')).toThrow();
  data.providers[0].jobs[0].member='workbuddy-intl';
  expect(()=>readStation(data,'p','project')).toThrow();
});

it('keeps reported and estimated tokens distinct and drills into the exact usage record',async()=>{
  const f=fixture(), p=f.data.providers[0];
  const values={entries:2,measured:1,partial:1,missing:0,estimated:1,totalTokens:12600,inputTokens:12000,
    outputTokens:600,cachedInputTokens:4500,estimatedTokens:73};
  const empty={entries:0,measured:0,partial:0,missing:0,estimated:0,totalTokens:null,estimatedTokens:null};
  p.usage=values;
  p.usageByModel=[{model:'计数模型',all:values,week:values,day:empty}];
  p.jobs[0].usage={kind:'estimated',totalTokens:73,inputTokens:43,outputTokens:30,transport:'workbuddy-desktop',runs:1};
  render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('button',{name:'Token 用量'}));
  expect(screen.getByText(/已知缓存读取 4,500/)).toBeVisible();
  expect(screen.queryByText('12,673')).not.toBeInTheDocument();
  await f.user.click(screen.getByRole('button',{name:'近 24 小时'}));
  expect(screen.getByText(/暂无可统计的记录/)).toBeVisible();
  await f.user.click(screen.getByRole('button',{name:'累计'}));
  await f.user.click(screen.getByText('WorkBuddy'));
  expect(screen.getByText('计数模型')).toBeVisible();
  await f.user.click(screen.getByRole('button',{name:'全部记录'}));
  await f.user.click(screen.getByText('原始事项'));
  expect(screen.getByText(/窗口没有返回用量/)).toBeVisible();
  expect(f.load).not.toHaveBeenCalled();
});
it('reopens a paired local menu from memory without activating the client',async()=>{
  const f=fixture();
  Object.assign(f.data.providers[0].desktop!,{cachedModels:await f.load.getMockImplementation()!(),
    probe:{at:time,count:12,current:'Local-1'}});
  render(<StationPanel {...f.props}/>);
  expect(await screen.findByRole('button',{name:/Local-12/})).toBeVisible();
  expect(screen.getByText(/模型列表读取于/)).toBeVisible();
  expect(f.load).not.toHaveBeenCalled();expect(f.action).not.toHaveBeenCalled();
});

it('compares assistants by state, links the exact count including history and keeps model reports distinct',async()=>{
  const f=fixture();
  const cn=f.data.providers[0];
  cn.totals={...counts,completed:1};
  cn.lastAt=time;
  cn.model='已回报的模型';
  cn.jobs.push({...cn.jobs[0],id:'old',updatedAt:'2026-03-01T00:00:00Z',title:'旧记录',state:'completed',label:'已完成'});
  f.data.providers.push({...cn,id:'workbuddy-intl',model:null,totals:counts,
    jobs:[{...cn.jobs[0],id:'intl-1',member:'workbuddy-intl',title:'另一版本'}]});
  render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('button',{name:'调度总览'}));
  expect(await screen.findByRole('table',{name:'按助手和状态统计交办'})).toBeVisible();
  expect(screen.getByText('已回报的模型')).toBeVisible();
  expect(screen.getByText('未回报')).toBeVisible();
  expect(screen.getByRole('button',{name:'WorkBuddy · 已完成 0 项'})).toBeDisabled();
  await f.user.click(screen.getByRole('checkbox',{name:'包含更早记录'}));
  await f.user.click(screen.getByRole('button',{name:'WorkBuddy · 已完成 1 项'}));
  expect(screen.getByRole('combobox',{name:'筛选助手'})).toHaveValue('workbuddy');
  expect(screen.getByRole('combobox',{name:'筛选状态'})).toHaveValue('completed');
  expect(screen.getByText('旧记录')).toBeVisible();
  expect(screen.queryByText('另一版本')).toBeNull();
  await f.user.click(screen.getByRole('button',{name:'调度总览'}));
  await f.user.click(screen.getByRole('button',{name:'查看WorkBuddy AI的连接与模型'}));
  expect(screen.getByRole('switch',{name:'新项目自动连接国际版'})).toBeChecked();
  expect(f.load).not.toHaveBeenCalled();
  expect(f.action).not.toHaveBeenCalled();
});

it('a new running job does not interrupt model selection on the current assistant',async()=>{
  const f=fixture();
  const cn=f.data.providers[0];
  render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('button',{name:'读取模型'}));
  await f.user.click(await screen.findByRole('button',{name:'Local-12'}));
  f.data.providers.unshift({...cn,id:'workbuddy-intl',counts:{...counts,running:1},jobs:[]});
  f.read.mockResolvedValue({...f.data,providers:[...f.data.providers]});
  await f.user.click(screen.getByRole('button',{name:'刷新中转站'}));
  await screen.findByRole('button',{name:/WorkBuddy AI.*执行中/});
  expect(screen.getByRole('button',{name:'Local-12'})).toHaveAttribute('aria-pressed','true');
  expect(f.save).not.toHaveBeenCalled();
});

it('reads both paired desktop menus in order and reuses the other edition without sending or saving',async()=>{
  const f=fixture();
  f.data.providers.push({...f.data.providers[0],id:'workbuddy-intl',jobs:[]});
  const intl=JSON.stringify(['workbuddy-intl','International-1']);
  f.load.mockResolvedValueOnce(await f.load.getMockImplementation()!()).mockResolvedValueOnce({
    managed:true,authStatus:'ready',probed:true,defaultModel:intl,candidates:[intl],switchSupported:true,note:null});
  render(<StationPanel {...f.props} task={null}/>);
  await f.user.click(await screen.findByRole('button',{name:'读取两版'}));
  expect(await screen.findByText(/国内版 12 个 · 国际版 1 个/)).toBeVisible();
  expect(f.load).toHaveBeenNthCalledWith(1,'workbuddy',expect.objectContaining({refresh:true}));
  expect(f.load).toHaveBeenNthCalledWith(2,'workbuddy-intl',expect.objectContaining({refresh:true}));
  await f.user.click(screen.getByRole('button',{name:/WorkBuddy AI/}));
  expect(await screen.findByRole('button',{name:/International-1/})).toBeVisible();
  expect(f.load).toHaveBeenCalledTimes(2);
  expect(f.save).not.toHaveBeenCalled();
  expect(f.action).not.toHaveBeenCalled();
});

it('shows blocked roles and can follow the same batch across status and history filters',async()=>{
  const f=fixture();
  const jobs=f.data.providers[0].jobs;
  jobs[0].batchId='batch-1';
  jobs[0].blockers=[{member:'workbuddy',state:'failed',attempts:1,role:'剧情',label:'执行失败'}];
  jobs.push({...jobs[0],id:'h-2',title:'早期交办',blockers:[],updatedAt:'2025-12-10T00:00:00Z',state:'failed'});
  render(<StationPanel {...f.props}/>);
  await f.user.click(await screen.findByRole('button',{name:/等待 1/}));
  await f.user.click(screen.getByText('原始事项'));
  expect(screen.getByText('剧情')).toBeVisible();
  expect(screen.getByText('执行失败')).toBeVisible();
  await f.user.click(screen.getByRole('button',{name:'查看同批调度'}));
  expect(screen.getByText('早期交办')).toBeVisible();
  await f.user.click(screen.getByRole('button',{name:'清除批次筛选'}));
  await f.user.click(screen.getByRole('checkbox',{name:'包含更早记录'}));
  expect(screen.queryByText('早期交办')).not.toBeInTheDocument();
  await f.user.click(screen.getByRole('button',{name:/显示更早的 1 条记录/}));
  expect(screen.getByText('早期交办')).toBeVisible();
});

it('两版已配对且进程在线时，窗口读取失败只影响菜单，不降低已连接计数',async()=>{
  const f=fixture();
  const cn=f.data.providers[0];
  cn.desktop!.probe={at:time,count:0,note:'未找到主窗口，请从托盘打开。'};
  f.data.providers.push({...cn,id:'workbuddy-intl',jobs:[]});
  render(<StationPanel {...f.props}/>);
  expect(await screen.findByText('2 已连接')).toBeVisible();
  expect(screen.queryByText('待检查')).toBeNull();
  const warning=screen.getByText(/未找到主窗口/);
  expect(warning.closest('section')).toHaveAccessibleName('模型选择');
  expect(f.load).not.toHaveBeenCalled();
  await f.user.click(screen.getByRole('button',{name:'读取模型'}));
  await screen.findByRole('searchbox',{name:'搜索可用模型'});
  expect(screen.queryByText(/未找到主窗口/)).toBeNull();
});

it('Gemini采用工作台账号，预览不切换账号，绑定事项优先',async()=>{
  const f=fixture();
  f.data.geminiSlot='chrome';
  f.data.providers=[{...f.data.providers[0],id:'gemini',desktop:undefined,jobs:[]}];
  const gemini={status:vi.fn(),openBrowser:vi.fn(),switchSlot:vi.fn()};
  const view=render(<StationPanel {...f.props} gemini={gemini}/>);
  const account=await screen.findByRole('combobox',{name:'云端模型账号'});
  expect(account).toHaveValue('chrome');
  await f.user.click(screen.getByRole('button',{name:'读取模型'}));
  expect(f.load).toHaveBeenCalledWith('gemini',expect.objectContaining({geminiSlot:'chrome',refresh:true}));
  await f.user.selectOptions(account,'edge');
  await f.user.click(screen.getByRole('button',{name:'读取模型'}));
  await screen.findByRole('searchbox',{name:'搜索可用模型'});
  expect(screen.queryByRole('button',{name:'保存到事项'})).toBeNull();
  expect(gemini.switchSlot).not.toHaveBeenCalled();
  expect(gemini.openBrowser).not.toHaveBeenCalled();
  view.unmount();
  render(<StationPanel {...f.props} task={{...task,geminiSlot:'edge'}} gemini={gemini}/>);
  const pinned=await screen.findByRole('combobox',{name:'云端模型账号'});
  expect(pinned).toHaveValue('edge');
  expect(pinned).toBeDisabled();
});
