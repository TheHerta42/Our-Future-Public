import { useEffect, useRef, useState } from 'react';
import { ContactRound, Check, ChevronRight, CircleCheck, CircleDashed, ExternalLink, Laptop, LoaderCircle, Monitor, RefreshCw, Search, Unplug, X } from 'lucide-react';
import type { DesktopInfo, StationProvider, StationApi } from '../api/station';
import type { WorkBuddyPairingApi } from '../api/workBuddyPairing';
import type { GeminiAccountsApi } from '../api/geminiAccounts';
import type { AssistantMemberId, ProjectSummary, RunnerModelCapabilities, TaskSummary, WorkBuddyMember } from '../types/hub';
import { getMemberProfile, isWorkBuddyMember } from '../constants/members';
import type { LoadModelCapabilities, SaveTaskModel } from './TaskModelFields';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
import { pageLabel,slotName,viewTime } from './CloudTrace';
import { ReasoningSelect, effortNames, effortFor } from './ReasoningSelect';
import type { ReasoningLevel } from '../types/hub';

export interface StationProps {
  api:StationApi;
  onCards?:(member:AssistantMemberId)=>void;
  project?:ProjectSummary|null;
  task?:TaskSummary|null;
  load:LoadModelCapabilities;
  save?:SaveTaskModel;
  pairing:Partial<Record<WorkBuddyMember,WorkBuddyPairingApi>>;
  gemini?:GeminiAccountsApi;
  changed:()=>void;
  connections:()=>void;
  close:()=>void;
  navigate:(project:string,task:string)=>void;
}

export function identity(id:AssistantMemberId) {
  const p=getMemberProfile(id);
  return id==='workbuddy' ? {name:'WorkBuddy',engine:'国内版'} :
    id==='workbuddy-intl' ? {name:'WorkBuddy AI',engine:'国际版'} : {name:p.name,engine:p.engineLabel};
}

export const timeOf = (at?:string|null) => at && Number.isFinite(Date.parse(at))
  ? new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit',second:'2-digit'}) : '—';
export const dayOf = (at:string) => new Date(at).toLocaleDateString('zh-CN',{month:'2-digit',day:'2-digit'})+' '+timeOf(at).slice(0,5);
export function connection(row:StationProvider) {
  if (row.desktop && !row.desktop.bridge) return '桥接异常';
  if (row.desktop?.pairing==='pending') return '待配对';
  if (row.desktop?.verified===false) return '待核对';
  if (row.desktop?.pairing==='disabled') return '未配对';
  // 模型菜单是独立的按需读取，历史窗口提示不能覆盖配对和进程状态。
  if (row.desktop?.pairing==='paired' && row.desktop.managed && row.desktop.verified && row.desktop.running) return '已连接';
  if (row.state==='standby' || row.channel.includes('自动待命') && !row.desktop) return '待命';
  return ({connected:'已连接',working:'已连接',unconfigured:'未配置',auth_required:'待登录',disconnected:'未连接'} as Record<string,string>)[row.state] ?? '待检查';
}

const abilities:Record<AssistantMemberId,string> = {
  codex:'Codex可按事项权限读写项目、运行测试和受限命令。担任负责人时可直接分工，结果进收件箱。',
  antigravity:'Antigravity通过本机客户端处理项目，可直接调度。指定外部资料、限定执行者或要求严格只读的岗位，请选支持相应权限的助手。',
  deepseek:'DeepSeek可以使用工作台授权的项目文件、测试与受限命令。自由模式可主动邀请协作者，其他模式追加分工需要你批准。',
  gemini:'Gemini可通过工作台按授权读写项目。在「云端文件交办」里，默认只读，逐个点「可修改」才允许写回。文件内容会发到所选账号。',
  workbuddy:'国内版接收文字。在项目对话点「附文件」可以把所选文字发到国内版，无需授予整个项目目录的权限。不能用这条通道写回本机。',
  'workbuddy-intl':'国际版接收文字，使用独立的桌面客户端和账号。在项目对话点「附文件」可分享所选文字，不能用这条通道写回本机。',
};

const links:Record<string,string>={linked:'已关联原生项目',session_ready:'会话就绪',unbound:'未关联目录',
  authorization_required:'目录待授权',requested:'关联中',manual:'待手动关联',unavailable:'关联不可用'};

export function ConnectionStrip({desktop:d}:{desktop:DesktopInfo}) {
  return <div className="st-steps" aria-label="桌面连接检查">
    {([[d.installed,'已安装','未找到应用'],[d.bridge,'桌面桥','桥接未启动'],
      [d.managed && d.verified,'本机已配对',d.pairing==='paired'?'待核对设备':'项目待配对'],
      [d.running,'进程在线','未启动']] as const).map(([yes,on,off])=>
      <span data-ready={!!yes} key={on}>{yes?<CircleCheck size={14}/>:<CircleDashed size={14}/>}{yes?on:off}</span>)}
  </div>;
}

export type RunAction=(label:string,job:()=>Promise<string>,sync?:boolean)=>Promise<void>;
export type DesktopMenus=Map<WorkBuddyMember,{at:number;caps:RunnerModelCapabilities}>;
type DetailProps = StationProps & {
  row:StationProvider; busy:string; run:RunAction; refresh:()=>void; history:()=>void;
  menus:DesktopMenus; bothReady:boolean; activeGeminiSlot?:'edge'|'chrome';
};
export function StationDetail(props:DetailProps) {
  const {row,project,task,api,pairing,gemini,connections,busy,run,history}=props;
  const {id,desktop:d}=row;
  const [revoke,confirmRevoke]=useState(false);
  const [replacement, setReplacement] = useState<{projectId:string; device:string}>();
  const replacing = project && replacement?.projectId === project.projectId && d?.managed && d.verified === false;
  const [previewSlot,setSlot]=useState<'edge'|'chrome'>();
  const slot=task?.geminiSlot ?? previewSlot ?? props.activeGeminiSlot ?? 'edge';
  const device=isWorkBuddyMember(id)?pairing[id]:undefined;
  const excluded=project?.excludedMembers?.includes(id);
  const pending=id==='gemini' && (project?.cloudSlots?.held.includes(slot) ||
    (task?.cloudRoute?.slot===slot && task.cloudRoute.pendingCheck));
  const status=excluded?'项目已排除':pending?'上轮待核对':connection(row);
  const canPair=d && project && d.bridge && d.installed && d.pairing!=='pending' &&
    (d.pairing!=='paired' || d.managed && d.verified===false) && device?.connectLocal;
  const recent=row.jobs[0];
  const launch=()=>run('正在打开客户端',async()=>{
    const result=await api.action({action:'launch',member:id});
    return result.running?'客户端已在运行，可以读取模型。':'已请求启动，客户端就绪后可读取模型。';
  },true);
  return <section className="st-detail" aria-label="助手详情">
    <div className="st-headline">
      <div><h3>{identity(id).name}<small>{identity(id).engine}</small></h3>
        <div className="st-channel">{d ? `本机桌面桥 · ${d.paired} 个项目已配对` : row.channel}</div>
      </div>
      {props.onCards && <button className="persona-trigger" type="button" onClick={()=>props.onCards?.(id)}><ContactRound size={15}/>人物卡</button>}
      <span className="st-badge" data-good={['已连接','待命'].includes(status)}>{status}</span>
    </div>
    {d && <ConnectionStrip desktop={d}/>}
    <p className="st-hint">{excluded?'已按项目设置排除，保留历史交办与既有连接。':pending?
      slotName(slot)+' 有原交办未确认停止。请打开对应账号核对。其他空闲账号仍可以独立使用。':row.detail}</p>
    <details className="st-capabilities" key={id}>
      <summary>文件与调度权限</summary>
      <p>{abilities[id]}</p>
      <p>自由模式下可相互邀请协作者，也可连续 @ 并指定一位接手。「附文件」只分享选定的文本，接手人收到要求和回执，不再扩大范围。</p>
    </details>
    {!d && project && <div className="st-binding"><Laptop size={15}/>
      <span>{project.title} · {row.selectedHere ? (row.link && links[row.link]) || '已加入项目' : '未加入当前项目'}</span>
      {id!=='gemini' && <button onClick={connections}>管理关联<ChevronRight size={14}/></button>}</div>}
    <div className="st-actions">
      {canPair && <button className="st-solid" disabled={!!busy} onClick={()=>void run('正在配对本机',async()=>{
        const next=await device.connectLocal!(project.projectId);
        if (!next.available || !next.managedHere || next.localVerified === false) throw Error('配对没有完成，请刷新检查。');
        return '已连接当前项目。本机模型可按需读取。';
      },true)}><Monitor size={14}/>{d.managed?'重新核对本机':'连接本项目'}</button>}
      {row.canOpen && (!d || !d.running) && <button disabled={!!busy} onClick={()=>void launch()}><ExternalLink size={14}/>启动应用</button>}
      {id==='gemini' && gemini && <>
        <select aria-label="云端模型账号" disabled={!!task?.geminiSlot || !!busy} value={slot}
          onChange={e=>setSlot(e.target.value==='edge'?'edge':'chrome')}>
          {(['edge','chrome'] as const).map(id=><option value={id} key={id}>{id==='chrome'?'Chrome':'Edge'} 账号{task?.geminiSlot===id?' · 事项绑定':props.activeGeminiSlot===id?' · 默认':''}</option>)}
        </select>
        <button disabled={!!busy} onClick={()=>void run('正在打开浏览器',async()=>{
          await gemini.openBrowser(slot); return '专用浏览器已打开。请在浏览器里完成登录。';
        },true)}><ExternalLink size={14}/>打开账号</button></>}
      {canPair && d.managed && d.verified === false && device?.rebindLocal && <button disabled={!!busy}
        onClick={() => void run('正在核对原设备', async () => {
          const before = await device.status(project.projectId);
          if (!before.available || !before.managedHere || !before.deviceFingerprint || before.localVerified !== false) {
            throw Error('当前设备或状态已经改变，请先刷新。');
          }
          confirmRevoke(false);
          setReplacement({projectId: project.projectId, device: before.deviceFingerprint});
          return '已核对原设备，等待确认。';
        })}>换绑本机</button>}
      {project && d?.managed && device && <button className="st-link" disabled={!!busy} onClick={()=>{setReplacement(undefined);confirmRevoke(!revoke);}}>
        <Unplug size={14}/>断开项目</button>}
    </div>
    {replacing && project && replacement && device?.rebindLocal && <div className="st-confirm">
      <span>将「{project.title}」的 {identity(id).name}（{identity(id).engine}）换到本机？旧设备会失去该项目的接单权限。保留历史，有未结束交办时不换绑。</span>
      <button disabled={!!busy} onClick={()=>setReplacement(undefined)}>取消</button>
      <button className="st-solid" disabled={!!busy} onClick={()=>void run('正在换绑本机', async () => {
        const next = await device.rebindLocal!(project.projectId, replacement.device);
        if (!next.available || !next.managedHere || next.localVerified !== true) throw Error('本机尚未通过验证，请刷新后核对设备。');
        setReplacement(undefined);
        window.dispatchEvent(new Event('workbuddy-pairing-changed'));
        return '本机已通过验证。历史交办已保留。';
      }, true)}>确认换绑</button>
    </div>}
    {revoke && project && device && <div className="st-confirm">确定断开「{project.title}」的{identity(id).name}？此项目不会自动重连。
      <button disabled={!!busy} onClick={()=>confirmRevoke(false)}>取消</button>
      <button className="st-danger" disabled={!!busy} onClick={()=>void run('正在断开',async()=>{
        await device.revoke(project.projectId); confirmRevoke(false);return '本项目已断开。';
      },true)}>确认断开</button></div>}
    {d && isWorkBuddyMember(id) && <div className="st-rule">
      <div><strong>新项目自动连接{identity(id).engine}</strong>
        <small>仅对以后新建的项目生效，保留手动断开的选择。</small></div>
      <button className="st-toggle" role="switch" aria-checked={d.autoConnect} disabled={!!busy}
        aria-label={`新项目自动连接${identity(id).engine}`} onClick={()=>void run('正在保存',async()=>{
          await api.action({action:'auto',member:id,enabled:!d.autoConnect});
          return (d.autoConnect?'已关闭':'已开启')+identity(id).engine+'新项目自动连接。';
        })}><span/></button>
    </div>}
    <ModelBrowser key={JSON.stringify([project?.projectId,task?.taskId,id,slot,d?.managed,d?.verified])} {...props} slot={slot}/>
    <button className="st-latest" onClick={history}>
      <span><strong>调度记录</strong>
        {recent ? <small>{recent.label} · {recent.title} · {dayOf(recent.updatedAt)}</small> : <small>当前范围还没有调度记录</small>}</span>
      <span>{row.usage?.entries?row.usage.measured+' 条实报 · '+row.usage.estimated+' 条估算':row.totals.completed+' 项完成'}<ChevronRight size={16}/></span>
    </button>
  </section>;
}

function ModelBrowser({row,project,task,load,save,slot,busy,run,refresh,menus,bothReady,activeGeminiSlot}:DetailProps & {slot:'edge'|'chrome'}) {
  const saved=task?.memberModels?.[row.id] ?? '';
  const [choice,setChoice]=useState<string|null>(null);
  const savedEffort=task?.memberEfforts?.[row.id] ?? null;
  const [effortChoice,setEffortChoice]=useState<ReasoningLevel|null>();
  const effort=effortChoice===undefined?savedEffort:effortChoice;
  function choose(model:string) {
    setChoice(model);
    setEffortChoice(model===saved?undefined:null);
  }
  const [filter,setFilter]=useState('');
  const [caps,setCaps]=useState<RunnerModelCapabilities|null|undefined>(()=>{
    if (!isWorkBuddyMember(row.id)) return;
    const d=row.desktop;
    if (!d?.verified || !d.managed || !d.bridge || !d.running) return;
    if (d.probe?.note) return;
    if (d.cachedModels) return d.cachedModels;
    const existing=menus.get(row.id);
    return existing && Date.now()-existing.at<60_000?existing.caps:undefined;
  });
  const [error,setError]=useState('');
  const [checking,setChecking]=useState(false);
  const [reading,setReading]=useState<string>();
  const [summary,setSummary]=useState('');
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function inspect(both=false) {
    if (checking || !project) return;
    const controller=new AbortController();
    pending.current=controller;
    setChecking(true); setError(''); setFilter('');setSummary('');
    const ids:AssistantMemberId[]=[row.id];
    if (both && bothReady && isWorkBuddyMember(row.id)) ids.push(row.id==='workbuddy'?'workbuddy-intl':'workbuddy');
    const results:string[]=[];
    try {
      for (const id of ids) {
        if (controller.signal.aborted) return;
        const name=identity(id);
        setReading(ids.length>1?`${name.engine}（${results.length+1}/2）`:name.name);
        let result:RunnerModelCapabilities|null=null;
        try {
          result=await load(id,{signal:controller.signal,refresh:true,...(id==='gemini'&&{geminiSlot:slot})});
        } catch(e) {
          if (!controller.signal.aborted && id===row.id) setError(e instanceof Error?e.message:'读取模型失败，请稍后再试。');
        }
        if (controller.signal.aborted) return;
        if (id===row.id) setCaps(result);
        if (isWorkBuddyMember(id)) {
          const count=result?.probed && result.switchSupported?new Set(result.candidates??[]).size:0;
          if (count && result) menus.set(id,{caps:result,at:Date.now()});
          else menus.delete(id);
          results.push(name.engine+(count?` ${count} 个`:'暂未读到'));
        }
      }
      if (ids.length>1) setSummary(results.join(' · ')+'。切换助手可查看对应列表。');
    } finally {
      if (!controller.signal.aborted) {setChecking(false);refresh();}
    }
  }
  const d=row.desktop;
  const available=!!project && row.selectedHere && row.state!=='unconfigured' && (!d || d.verified!==false && d.bridge);
  const items=caps?.probed && caps.managed && caps.switchSupported ? [...new Set(caps.candidates??[])]:[];
  const chosen=choice??saved;
  const settings=effortFor(caps,chosen);
  const previous=row.id==='gemini'?task?.cloudRoute?.last:undefined;
  const options=items.filter(x=>modelIdLabel(x).toLowerCase().includes(filter.trim().toLowerCase()));
  const canWrite=!!save && !!task && available && (row.id!=='gemini' || slot===(task.geminiSlot ?? activeGeminiSlot ?? 'edge'));
  const hint=error || modelAvailabilityNote(caps) || '本次没有读取到可选模型。';
  return <section className="st-models" aria-label="模型选择">
    <header><div><h4>可用模型{items.length>0 && <small>{items.length}</small>}</h4>
      <p>{task?`事项「${task.title}」· ${saved?modelIdLabel(saved):'跟随客户端'}${savedEffort?' · 强度'+effortNames[savedEffort]:''}`:project?'可先看模型，选中事项后再设置默认值。':'请先选择项目。'}</p></div>
      <div className="st-actions">
        {d && bothReady && <button onClick={()=>void inspect(true)} disabled={!available || checking || !!busy}
          title="依次读取两个已配对的客户端，不更换模型，也不发消息">读取两版</button>}
        <button className="st-primary" onClick={()=>void inspect()} disabled={!available || checking || !!busy}>
          {checking?<LoaderCircle className="st-spin" size={15}/>:<RefreshCw size={14}/>}
          {checking?'读取中…':caps===undefined?'读取模型':'刷新模型'}
        </button>
      </div>
    </header>
    <div className="st-model-context">
      <span>{row.id!=='codex'?'本通道不支持持续模式':!settings?'读取模型后可确认是否支持持续模式':
        settings.levels.includes('persistent')?'可选持续模式 · 单次交办上限 60 分钟':'当前模型不支持持续模式'}</span>
      {row.id==='gemini' && <span>查看 {slotName(slot)} · {slot!== (task?.geminiSlot ?? activeGeminiSlot ?? 'edge')?'只预览，不改变派发账号':task?.geminiSlot?'事项绑定':'跟随工作台'}</span>}
      {previous && <span>最近交办 {viewTime(previous.at)} · {slotName(previous.slot)} · 提交页 {pageLabel(previous)} · 实际运行 {previous.effectiveModel?modelIdLabel(previous.effectiveModel):'未上报'}</span>}
    </div>
    {!checking && row.id==='gemini' && caps?.defaultModel && <p className="st-hint" role="status">
      {slot==='chrome'?'Chrome':'Edge'} · 网页当前模型 <strong>{modelIdLabel(caps.defaultModel)}</strong></p>}
    {!checking && summary && <p role="status" className="st-hint">{summary}</p>}
    {!available && project && <p className="st-hint">{d?'请先连接本项目并核对本机设备。':
      row.state==='unconfigured'?'此入口尚未配置模型运行器，暂时不能读取列表。':'请先将助手加入项目。'}</p>}
    {checking && <p role="status" className="st-hint">正在核对{reading}的模型列表。{d?'请保持会话空闲。':''}</p>}
    {!checking && caps===undefined && row.id==='gemini' && available && <p className="st-hint">
      {slot==='chrome'?'Chrome':'Edge'} · 读取此账号在 Gemini Tasks 网页提供的模型，不发送消息。
      {!task?.geminiSlot && activeGeminiSlot && slot!==activeGeminiSlot && '此账号仅供预览，未更改默认账号。'}</p>}
    {!checking && caps===undefined && d && available && d.probe?.note && <p className="st-hint st-menu-note" role="status">
      上次未读到模型菜单（{timeOf(d.probe.at)}） · {d.probe.note}</p>}
    {!checking && caps===undefined && d && available && !d.probe?.note && <p className="st-hint">{d.probe?.count?
      `上次读取 ${d.probe.count} 个模型，客户端选中 ${d.probe.current}。`:'读取时可自动打开或恢复窗口。不会切换模型或发送消息。'}</p>}
    {!checking && caps!==undefined && !items.length && <p className="st-hint st-menu-note" role="status">{hint}</p>}
    {!checking && items.length>0 && <>
      {d?.probe?.count && <p className="st-hint">模型列表读取于 {timeOf(d.probe.at)} · 切换账号或模型后可刷新。</p>}
      {items.length>5 && <div className="st-search"><Search size={15}/>
        <input type="search" placeholder="输入模型名称" value={filter} onChange={e=>setFilter(e.target.value)} aria-label="搜索可用模型"/>
        {filter && <button aria-label="清空搜索" onClick={()=>setFilter('')}><X size={15}/></button>}
        <span>{options.length} 项</span></div>}
      <div className="st-choices" role="group" aria-label="本次读取的模型">
        {!filter && <button data-selected={!chosen} aria-pressed={!chosen} disabled={!!busy}
          onClick={()=>choose('')}>跟随客户端{!chosen && <Check size={14}/>}</button>}
        {options.map(model=><button key={model} aria-pressed={chosen===model} data-selected={chosen===model}
          onClick={()=>choose(model)} disabled={!!busy}>
          <span>{modelIdLabel(model)}</span>{model===caps?.defaultModel && <small>{d?'读取时选中':'当前'}</small>}
          {model===chosen && <Check size={14}/>}</button>)}
        {!options.length && <p className="st-hint">没有符合条件的模型。试试缩短关键词。</p>}
      </div>
    </>}
    {!checking && available && <ReasoningSelect member={row.id} model={chosen} caps={caps} value={effort}
      disabled={!!busy || !canWrite} onChange={setEffortChoice}/>}
    {!checking && (items.length>0 || saved && available || savedEffort && available || !!caps?.reasoning?.length) && <div className="st-save">
      <span>{!canWrite?(task && row.id==='gemini' && slot!==(task.geminiSlot ?? activeGeminiSlot ?? 'edge') ? '当前仅预览。切回事项使用的账号后可保存。' : '当前仅预览模型。选中可编辑的事项后即可保存。'):choice!==null ? (chosen?modelIdLabel(chosen):'跟随客户端') :
        saved && !items.length ? '已保存的偏好仍保留。' : '选择只影响当前事项后续派发。'}</span>
      {!items.length && saved && canWrite && <button onClick={()=>choose('')} disabled={!!busy}>改为跟随</button>}
      {canWrite && <button className="st-solid" disabled={!!busy || (chosen===saved && effort===savedEffort) || !!chosen && !items.includes(chosen)}
        onClick={()=>void run('保存中',async()=>{
          if (effort || savedEffort) await save!(row.id,chosen||null,effort);
          else await save!(row.id,chosen||null);
          setChoice(null);setEffortChoice(undefined);return '已保存事项默认设置。没有发送消息。';
        })}>保存到事项</button>}
    </div>}
  </section>;
}
