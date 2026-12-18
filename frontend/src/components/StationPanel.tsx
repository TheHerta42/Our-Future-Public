import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Boxes, Cat, CheckCheck, ChevronRight, CircleAlert, Clock3,
  ChartNoAxesColumn, Cloud, Gauge, Database, Fish, Globe2, History, Laptop, ListFilter, LoaderCircle, Network,
  PauseCircle, RefreshCw, Search, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { AssistantMemberId } from '../types/hub';
import { phases, type StationJob, type StationProvider, type StationScope, type StationSnapshot, type StationState } from '../api/station';
import { connection, dayOf, identity, StationDetail, timeOf, type RunAction, type StationProps, type DesktopMenus } from './StationDetail';
import './StationPanel.css';
import { StationUsage, JobMeter, jobLine, totalsLine } from './StationUsage';

const labels = {running:'执行中',queued:'排队',waiting:'等待',review:'待核对',failed:'失败',completed:'已完成'};
const shapes = {running:Activity,queued:Clock3,waiting:PauseCircle,review:ShieldCheck,failed:CircleAlert,completed:CheckCheck};
const icons = {codex:Sparkles,antigravity:Cat,deepseek:Fish,gemini:Cloud,workbuddy:Laptop,'workbuddy-intl':Globe2};
const pages = [{key:'home',name:'助手与模型',icon:Boxes},{key:'board',name:'调度总览',icon:ChartNoAxesColumn},
  {key:'jobs',name:'调度记录',icon:History},{key:'usage',name:'Token 用量',icon:Gauge},
  {key:'relay',name:'外部中转站',icon:Network}] as const;
type Page=typeof pages[number]['key'];
type Filter=StationState|'all';
const shortError=(cause:unknown)=>cause instanceof Error ? cause.message : '暂时无法完成，请刷新重试。';

export function StationPanel(props:StationProps) {
  const {api,project,close,changed}=props;
  const projectId=project?.projectId??null;
  const dialog=useRef<HTMLDialogElement>(null);
  const menus=useRef<DesktopMenus>(new Map());
  const chosenRow=useRef<HTMLButtonElement>(null);
  const [scope,setScope]=useState<StationScope>(project?'project':'all');
  const [page,setPage]=useState<Page>('home');
  const [active,setActive]=useState<AssistantMemberId>();
  const [filter,setFilter]=useState<Filter>('all');
  const [agent,setAgent]=useState<AssistantMemberId|'all'>('all');
  const [history,setHistory]=useState(false);
  const [usagePeriod,setPeriod]=useState<'day'|'week'|'all'>('all');
  const [listKey,resetList]=useState(0);
  const [snapshot,setSnapshot]=useState<StationSnapshot>();
  const [busy,setBusy]=useState('');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const [feedback,setFeedback]=useState<{msg:string;ok:boolean}>();
  const [tick,force]=useState(0);
  const refresh=()=>force(n=>n+1);
  const alive=useRef(false);
  const isManual=useRef(false);
  const data=snapshot?.scope===scope && snapshot.projectId===projectId?snapshot:undefined;
  const providers=data?.providers??[];
  const selected=providers.find(row=>row.id===active)??providers.find(r=>r.counts.running>0)??
    providers.find(row=>row.desktop && row.desktop.pairing==='disabled')??providers.find(row=>row.id==='workbuddy')??providers[0];
  const accumulated=history && (page==='board' || page==='jobs');

  useEffect(()=>{
    if (page!=='home') return;
    // Keep an open model picker on its own assistant when another starts work.
    if (selected) setActive(selected.id);
    const reveal=()=>chosenRow.current?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    reveal();
    const narrow=window.matchMedia?.('(max-width:720px)');
    narrow?.addEventListener?.('change',reveal);
    return ()=>narrow?.removeEventListener?.('change',reveal);
  },[page,selected?.id]);
  useEffect(()=>{
    const node=dialog.current;
    alive.current=true;
    const source=document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (node?.showModal) node.showModal(); else node?.setAttribute('open','');
    node?.querySelector<HTMLButtonElement>('.st-dismiss')?.focus();
    return ()=>{alive.current=false;node?.close?.();source?.focus?.();};
  },[]);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    let timer:number|undefined;
    let inFlight=false;
    async function sync() {
      if (signal.aborted || document.hidden || inFlight) return;
      inFlight=true;
      window.clearTimeout(timer);
      const manual=isManual.current; isManual.current=false;
      setLoading(true);
      let delay=25000;
      try {
        const value=await api.read(projectId,scope,manual,signal);
        if (signal.aborted) return;
        for (const member of ['workbuddy','workbuddy-intl'] as const) {
          const d=value.providers.find(p=>p.id===member)?.desktop;
          const cached=menus.current.get(member);
          if (!d?.managed || !d.verified || !d.bridge || !d.running ||
              (cached && d.probe && (Date.parse(d.probe.at)>cached.at+1000 || !d.probe.count))) menus.current.delete(member);
        }
        setSnapshot(value);setError('');
        if (value.meter==='preparing') delay=1800;
        else if (value.providers.some(p=>p.counts.running || p.counts.queued)) delay=4000;
      } catch (e) { if (!signal.aborted) setError(shortError(e)); }
      finally {
        inFlight=false;
        if (!signal.aborted) {setLoading(false);timer=window.setTimeout(sync,delay);}
      }
    }
    const visible=()=>{if (!document.hidden) void sync();};
    void sync();
    document.addEventListener('visibilitychange',visible);
    return ()=>{controller.abort();window.clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[api,projectId,scope,tick]);
  useEffect(()=>{
    if (!feedback?.ok) return;
    const timer=window.setTimeout(()=>setFeedback(undefined),5000);
    return ()=>window.clearTimeout(timer);
  },[feedback]);
  const run:RunAction=async(label,job,notify)=>{
    if (busy) return;
    setBusy(label);setFeedback(undefined);
    try {
      const msg=await job();
      if (notify) changed();
      if (alive.current) setFeedback({msg,ok:true});
    } catch(e) { if (alive.current) setFeedback({msg:shortError(e),ok:false}); }
    finally { if (alive.current) {setBusy('');refresh();} }
  };
  function openJobs(phase:Filter='all',member:AssistantMemberId|'all'='all') {
    resetList(n=>n+1);
    if (page==='home' && member==='all') setHistory(false);
    else if (page==='home') setHistory(true);
    setAgent(member);setFilter(phase);setPage('jobs');
  }
  function pickAssistant(id:AssistantMemberId) {
    setActive(id);setPage('home');
  }
  const connected = providers.filter(row=>connection(row)==='已连接').length;
  const standby = providers.filter(row=>connection(row)==='待命').length;
  return <dialog className="st-panel" aria-modal="true" aria-label="中转站" ref={dialog}
    onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget) close();}}>
    <div className="st-shell">
      <header className="st-top">
        <span className="st-logo"><Network size={23}/></span>
        <div className="st-title"><h2>中转站</h2><small>{data?.profile??'本地工作台'}{data?.edition?' · '+data.edition:''}{project?'  /  '+project.title:''}</small></div>
        <nav aria-label="中转站分页">{pages.map(({key,name,icon:Icon})=><button key={key} aria-pressed={page===key}
          onClick={()=>{if(key==='jobs') openJobs();else setPage(key);}}><Icon size={15}/>{name}
          {key==='relay' && <i className="st-dot" data-good={!!data?.relay.online}/>}</button>)}</nav>
        <div className="st-tools"><span>{data?timeOf(data.at):'连接中'}</span>
          <button title="重新检查连接" aria-label="刷新中转站" disabled={loading||!!busy}
            onClick={()=>{isManual.current=true;refresh();}}>
            <RefreshCw size={16} className={loading?'st-spin':''}/></button>
          <button aria-label="关闭中转站" className="st-dismiss" onClick={close}><X size={19}/></button></div>
      </header>
      {(error || feedback || busy) && <div className="st-message" data-error={!!error || feedback?.ok===false}
        role={error || feedback?.ok===false?'alert':'status'}>
        {busy && <LoaderCircle className="st-spin" size={15}/>}{busy || error || feedback?.msg}
        {!busy && !error && <button aria-label="关闭提示" onClick={()=>setFeedback(undefined)}><X size={14}/></button>}
        {error && !busy && <button onClick={refresh}>重试</button>}</div>}
      {!data ? <div className="st-empty">{!error && <LoaderCircle className="st-spin" size={22}/>}
        {error?'暂时没有连接信息':'正在核对本机连接和调度记录…'}</div>
      : page==='relay' ? <Relay data={data} busy={busy} run={run} api={api}/>
      : page==='usage' ? <StationUsage data={data} period={usagePeriod} setPeriod={setPeriod} scope={scope} setScope={setScope} pick={pickAssistant}
          jobs={id=>{setHistory(true);openJobs('all',id);}}/>
      : <>
        <div className="st-overview">
          <div className="st-scope">
            <span>调度范围</span>
            <select aria-label="调度范围" value={scope} onChange={e=>setScope(e.target.value as StationScope)}>
              {project&&<option value="project">当前项目</option>}<option value="all">全部项目</option>
            </select>
          </div>
          <div className="st-metrics">{phases.map(phase=>{
            const Icon=shapes[phase];
            const count=providers.reduce((n,p)=>n+(accumulated?p.totals:p.counts)[phase],0);
            const ended=phase==='completed'||phase==='failed';
            return <button key={phase} data-state={phase} data-lit={count>0} aria-pressed={page==='jobs'&&filter===phase}
              onClick={()=>openJobs(phase)} title={ended?(accumulated?'累计结果，点击查看记录':'近 24 小时，点击查看记录'):'点击筛选调度记录'}>
              <span><Icon size={14}/>{labels[phase]}</span><strong>{count}</strong>{ended&&<small>{accumulated?'累计':'24h'}</small>}
            </button>;
          })}</div>
        </div>
        {page==='home' && selected && <div className="st-columns">
          <div className="st-directory">
            <h4>助手 <small>{providers.length}</small><span>{connected} 已连接{standby>0 ? ` · ${standby} 待命` : ''}</span></h4>
            <div className="st-list">{providers.map(row=>{
              const {id,counts}=row;
              const Icon=icons[id];
              const {name,engine}=identity(id);
              const status=connection(row);
              return <button key={id} ref={selected.id===id?chosenRow:undefined} aria-pressed={selected.id===id}
                data-desktop={!!row.desktop} onClick={()=>setActive(id)}>
                <span className="st-icon" data-id={id}><Icon size={18}/></span>
                <span className="st-name"><strong>{name}{row.desktop&&<span className="st-mobile-edition"> · {engine}</span>}</strong>
                  <small>{engine}{row.desktop?.probe?.count ? ' · '+row.desktop.probe.count+' 个模型' : ''}</small></span>
                <span className="st-mini" data-good={['已连接','待命'].includes(status)}>
                  {counts.running>0?`${counts.running} 执行中`:counts.review>0?`${counts.review} 待核对`:status}
                  {counts.queued+counts.waiting>0&&<small>等候 {counts.queued+counts.waiting}</small>}</span>
              </button>;
            })}</div>
            <button className="st-go" onClick={()=>setPage('relay')}><Network size={16}/>外部中转站
              <i className="st-dot" data-good={data.relay.online}/><span>{data.relay.online?'已联通':'查看连接'}</span><ChevronRight size={15}/></button>
          </div>
          <StationDetail {...props} key={JSON.stringify([projectId,selected.id])} row={selected} busy={busy} run={run} refresh={refresh} activeGeminiSlot={data.geminiSlot}
            menus={menus.current} bothReady={providers.filter(p=>p.desktop?.verified && p.desktop.managed && p.desktop.bridge && p.desktop.installed).length===2}
            history={()=>openJobs('all',selected.id)}/>
        </div>}
        {page==='board' && <DispatchBoard providers={providers} openJobs={openJobs} pickAssistant={pickAssistant}
          history={history} setHistory={setHistory}/>}
        {page==='jobs' && <JobList key={listKey} providers={providers} filter={filter} setFilter={setFilter}
          history={history} setHistory={setHistory}
          agent={agent} setAgent={setAgent} navigate={props.navigate} at={data.at}/>}
      </>}
    </div>
  </dialog>;
}

interface HistoryProps {
  history:boolean;
  setHistory:(include:boolean)=>void;
}
function DispatchBoard({providers,openJobs,pickAssistant,history,setHistory}:HistoryProps & {
  providers:StationProvider[];
  openJobs:(phase:Filter,id:AssistantMemberId)=>void;
  pickAssistant:(id:AssistantMemberId)=>void;
}) {
  return <section className="st-board" aria-label="各助手调度总览">
    <div className="st-board-intro">
      <p>点助手看连接，点数字查记录。{history?'完成和失败按累计统计。':'完成和失败统计近 24 小时。'}</p>
      <label><input type="checkbox" checked={history} onChange={e=>setHistory(e.target.checked)}/>包含更早记录</label>
    </div>
    <table aria-label="按助手和状态统计交办">
      <thead><tr><th scope="col">助手</th>
        {phases.map(k=><th key={k} scope="col">{labels[k]}</th>)}
        <th scope="col">最近回报模型</th><th scope="col">最近调度</th>
      </tr></thead>
      <tbody>{providers.map(row=>{
        const {name,engine}=identity(row.id);
        const Icon=icons[row.id];
        const counts=history?row.totals:row.counts;
        return <tr key={row.id}>
          <th scope="row">
            <button aria-label={`查看${name}的连接与模型`} onClick={()=>pickAssistant(row.id)}>
              <span className="st-icon" data-id={row.id}><Icon size={17}/></span>
              <span>{name}<small>{engine} · {connection(row)}</small></span>
            </button>
          </th>
          {phases.map(k=><td key={k} data-state={k}>
            <button disabled={!counts[k]} aria-label={`${name} · ${labels[k]} ${counts[k]} 项`}
              onClick={()=>openJobs(k,row.id)}><span>{labels[k]}</span>{counts[k]}</button>
          </td>)}
          <td className="st-board-model"><small>最近回报模型</small>
            <span title={row.model??undefined}>{row.model??(row.lastAt?'未回报':'—')}</span>
            {!!row.usage?.entries && <span className="stm-tiny" title={'累计 · '+totalsLine(row.usage)}>{totalsLine(row.usage)}</span>}
          </td>
          <td className="st-board-recent">{row.lastAt ?
            <button aria-label={`查看${name}的调度记录`} onClick={()=>openJobs('all',row.id)}>
              <time dateTime={row.lastAt}>{dayOf(row.lastAt)}</time><ChevronRight size={14}/></button>
            : '暂无记录'}</td>
        </tr>;
      })}</tbody>
    </table>
  </section>;
}

function JobList({providers,filter,setFilter,agent,setAgent,navigate,at,history,setHistory}:HistoryProps & {
  providers:StationProvider[]; filter:Filter;setFilter:(filter:Filter)=>void;
  agent:AssistantMemberId|'all';setAgent:(agent:AssistantMemberId|'all')=>void;
  navigate:StationProps['navigate'];at:string;
}) {
  const [search,setSearch]=useState('');
  const [batch,setBatch]=useState<string>();
  const list=useRef<HTMLDivElement>(null);
  const words=search.trim().toLocaleLowerCase();
  const priority:StationState[]=['running','review','queued','waiting','failed','completed'];
  const matches=providers.filter(p=>agent==='all'||p.id===agent).flatMap(p=>p.jobs).filter(row=>{
    if (filter!=='all' && row.state!==filter) return false;
    if (batch && row.batchId!==batch) return false;
    return !words || [row.project,row.title,row.role,row.effectiveModel,row.requestedModel,row.id,row.runId,row.batchId,
      row.receipt,identity(row.member).name,identity(row.member).engine,...(row.blockers??[]).map(b=>b.role)]
      .join(' ').toLowerCase().includes(words);
  });
  const jobs=matches.filter(row=>history || !['completed','failed'].includes(row.state) ||
    Date.parse(at)-Date.parse(row.updatedAt)<=86400000)
    .sort((a,b)=>priority.indexOf(a.state)-priority.indexOf(b.state) || b.updatedAt.localeCompare(a.updatedAt));
  function showBatch(value:string) {
    setSearch('');setAgent('all');setFilter('all');setBatch(value);setHistory(true);
    if (list.current) list.current.scrollTop=0;
  }
  return <div className="st-job-view">
    <div className="st-filters"><ListFilter size={16}/>
      <select aria-label="筛选助手" value={agent} onChange={e=>setAgent(e.target.value as typeof agent)}>
        <option value="all">所有助手</option>
        {providers.map(p=><option key={p.id} value={p.id}>{identity(p.id).name}</option>)}
      </select>
      <select aria-label="筛选状态" value={filter} onChange={e=>setFilter(e.target.value as Filter)}>
        <option value="all">所有状态</option>
        {phases.map(s=><option key={s} value={s}>{labels[s]}</option>)}
      </select>
      <div className="st-search"><Search size={15}/><input aria-label="搜索调度记录" type="search" value={search}
        onChange={e=>setSearch(e.target.value)} placeholder="搜索项目、岗位、模型或编号"/></div>
      <label><input type="checkbox" checked={history} onChange={e=>setHistory(e.target.checked)}/>包含更早记录</label>
    </div>
    {batch && <div className="st-batch-focus">当前批次 · {batch.slice(0,8)}
      <button onClick={()=>setBatch(undefined)}>清除批次筛选<X size={13}/></button></div>}
    <div ref={list} className="st-jobs">
      <div className="st-table-caption">{jobs.length} 条记录 · {history?'每位助手最多显示 100 条，优先展示未结束的调度':'包含未结束的调度和近 24 小时的结果'}</div>
      {jobs.length===0 && !matches.length && <div className="st-empty"><History size={25}/>当前范围没有符合条件的调度记录。</div>}
      {jobs.map(row=><JobRow row={row} key={row.id} navigate={navigate} at={at} showBatch={batch?undefined:showBatch}/>)}
      {matches.length>jobs.length && <button className="st-earlier" onClick={()=>setHistory(true)}>
        <History size={15}/>显示更早的 {matches.length-jobs.length} 条记录</button>}
    </div>
  </div>;
}
function elapsed(row:StationJob,at:string) {
  const start=Date.parse(row.startedAt??row.createdAt);
  const end=Date.parse(row.endedAt??(['completed','failed'].includes(row.state)?row.updatedAt:at));
  const seconds=Math.max(0,Math.floor((end-start)/1000));
  if (!Number.isFinite(seconds)) return '—';
  if (seconds>=3600) return Math.floor(seconds/3600)+' 时 '+Math.floor(seconds%3600/60)+' 分';
  return seconds>=60 ? Math.floor(seconds/60)+' 分 '+seconds%60+' 秒' : seconds+' 秒';
}
function JobRow({row,navigate,at,showBatch}:{row:StationJob;navigate:StationProps['navigate'];at:string;showBatch?:(batch:string)=>void}) {
  const Icon=icons[row.member];
  const phase=shapes[row.state];
  const Mark=phase;
  return <details className="st-job">
    <summary>
      <span className="st-icon" data-id={row.member}><Icon size={17}/></span>
      <span><strong>{row.title}</strong><small>{row.project} · {identity(row.member).name}{row.role && ' / '+row.role}</small></span>
      <span className="st-return"><strong>{row.effectiveModel||'模型未回报'}</strong><small>{jobLine(row.usage)||'指定 '+(row.requestedModel??'跟随客户端')}</small></span>
      <span className="st-phase" data-state={row.state}><Mark size={14}/>{row.label}</span>
      <time dateTime={row.updatedAt}>{dayOf(row.updatedAt)}</time><ChevronRight size={15}/>
    </summary>
    <div className="st-log">
      <dl>{[['提交',dayOf(row.createdAt)],['开始',row.startedAt&&dayOf(row.startedAt)],['结束',row.endedAt&&dayOf(row.endedAt)],
        [row.startedAt?'用时':'已等待',elapsed(row,at)],['前置未完成',row.blocked],['启动次数',row.attempts],
        ['指定模型',row.requestedModel??'跟随客户端'],['回报模型',row.effectiveModel??'未回报'],
        ['交办编号',row.id],['执行编号',row.runId],['批次',row.batchId],['回执',row.receipt]]
        .map(([name,value])=>value!=null && <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      {row.usage && <JobMeter usage={row.usage}/>}
      {!!row.blockers?.length && <ul className="st-blockers" aria-label="未完成的前置岗位">
        {row.blockers.map((dep,index)=><li key={index}><div>{dep.role||identity(dep.member).name}
          <small>{dep.role && identity(dep.member).name+' · '}启动 {dep.attempts} 次</small></div>
          <span className="st-phase" data-state={dep.state}>{dep.label}</span></li>)}
      </ul>}
      <div className="st-actions">
        {row.taskId && <button className="st-primary" onClick={()=>navigate(row.projectId,row.taskId!)}>
          前往事项<ArrowUpRight size={14}/></button>}
        {row.batchId && showBatch && <button onClick={()=>showBatch(row.batchId!)}>查看同批调度</button>}
      </div>
    </div>
  </details>;
}

const relayNames:Record<string,string>={'workbuddy-cn':'WorkBuddy 国内版','workbuddy-ai':'WorkBuddy AI 国际版',
  'gemini-edge':'Gemini · Edge','gemini-chrome':'Gemini · Chrome','chatgpt-web':'ChatGPT 网页',
  codex:'Codex',antigravity:'Antigravity','openai-api':'OpenAI API','anthropic-api':'Anthropic API'};
const reasons:Record<string,string>={changed:'检测到本机程序或配置已变化，请从 外部中转站 打开中转站。',
  occupied:'中转站端口被其他程序占用，已停止自动启动。',start_failed:'自动启动未完成。若有未处理任务，请先在 外部中转站 检查。',
  untrusted:'本机连接文件未通过校验。',mismatch:'本机服务版本或签名不匹配。',not_linked:'本机尚未关联 外部中转站，可继续使用工作台的连接和调度。'};
function Relay({data,api,busy,run}:{data:StationSnapshot;api:StationProps['api'];busy:string;run:RunAction}) {
  const {relay:r}=data;
  return <div className="st-peer">
    <div className="st-peer-head">
      <span className="st-icon"><Database size={21}/></span>
      <div><h3>外部中转站</h3><p>{r.online?`已联通 · 本机端口 ${r.port} · ${timeOf(new Date(r.received!).toISOString())} 更新`:
        reasons[r.reason??'']??'未连接。可启动本机中转站或刷新状态。'}</p></div>
      {r.configured && <button className="st-solid" disabled={!!busy} onClick={()=>void run(r.online?'正在打开控制台':'正在连接',async()=>{
        const res=await api.action({action:r.online?'relay_open':'relay_start'});
        if (!r.online && !res.online) throw Error('暂时未能连接，请查看本机服务提示。');
        return r.online?'已请求在浏览器打开 外部中转站 控制台。':'已联通 外部中转站。';
      })}>{r.online?'打开控制台':'启动并连接'}<ArrowUpRight size={14}/></button>}
    </div>
    <p className="st-hint">下列统计来自 外部中转站 的独立项目。两边共享调度和用量汇总与回报模型，聊天内容和项目密钥各自保留。
      工作台的 WorkBuddy 配对只对工作台生效。</p>
    <div className="st-peers">{r.providers?.map(p=><section key={p.id}>
      <h4>{relayNames[p.id]??p.id}</h4><p>{p.model??'暂无模型回报'}</p>
      <div>{phases.map(phase=><span key={phase}>{labels[phase]} <strong>{p.counts[phase]}</strong></span>)}</div>
      {!!p.usage?.entries && <p className="stm-peer">累计 · {totalsLine(p.usage)}</p>}
      <small>{p.lastAt?'最近更新 '+dayOf(p.lastAt):'没有调度记录'}</small></section>)}</div>
    {r.online && <small>失败和已完成统计近 24 小时。项目、请求详情与历史用量可在控制台查看。</small>}
  </div>;
}
