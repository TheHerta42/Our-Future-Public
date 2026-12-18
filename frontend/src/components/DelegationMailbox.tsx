import {effortNames} from './ReasoningSelect';
import {modelIdLabel} from '../lib/modelId';
import {DesktopReadback} from './DesktopReadback';
import {buildTrace, TraceFrame, type TraceData} from './DispatchTrace';
import { useState, useEffect } from 'react';
import { ArrowLeft, Check, ChevronRight, Pause, Play, CircleCheck, CircleDot, CornerDownRight, Inbox, RefreshCw, ShieldCheck, StopCircle, Users } from 'lucide-react';
import { tierName, type EngineChoice, type Delegation, type Assignment, type Authority, activeCase, modeLabel, stateLabel, scopeLabel } from '../api/delegations';
import type { Mailbox } from '../hooks/useDelegations';
import { getMemberProfile } from '../constants/members';
import { formatInboxTime } from '../lib/inboxTime';
import { WorkbenchDialog } from './WorkbenchDialog';
import './delegation.css';

const person=(m:Delegation['lead']|'user')=>m==='user'?'你':getMemberProfile(m).name;
const assigned=(a:Assignment)=>person(a.member)+(a.slot? a.slot==='edge'?' · Edge':' · Chrome':'');
const recipientList=(item:Delegation)=>item.assignments.map(assigned).join('、') || '未投递';
const routeText=(item:Delegation)=> (item.direct?'你':person(item.lead))+' → '+recipientList(item)+
  (item.compareBy?' → '+person(item.compareBy)+(item.management==='free'?'接手':'对比'):'');
function deliverySettings(item:Delegation, member:Delegation['lead']) {
  const choice=item.selected?.[member];
  if(!choice) return '';
  const effort=member==='deepseek' && choice.effort==='max'?'最高':choice.effort && effortNames[choice.effort];
  return (choice.model ? modelIdLabel(choice.model) : '跟随客户端')+(effort?' · '+effort:'');
}
const amount=(item:Delegation)=>item.assignments.filter(a=>a.status==='completed').length;
const tone=(s:string)=>s==='completed'?'green':['partial','blocked','attention','pending','reviewing','needs_review','leased'].includes(s)?'amber':activeCase(s)?'purple':'muted';
const label=(s:string)=>stateLabel[s] || '待核对';
const batchLabel=(b:Delegation)=>b.management==='free' && b.state==='summarizing' ? b.continuation?'下一阶段':'接手处理中' : label(b.state);
const sourceName={client:'客户端',message:'本条指定',task:'事项设置',card:'人物卡',auto:'自动匹配'};
function Choice({choice,prefix}:{choice?:EngineChoice;prefix?:string}) {
  if (!choice) return null;
  const model=choice.model?modelIdLabel(choice.model):'默认模型';
  const effort=choice.effort?effortNames[choice.effort]:choice.effortSource==='auto'?'待匹配':'跟随客户端';
  return <div className="free-choice">{prefix && <b>{prefix} · </b>}{tierName[choice.difficulty]} · {model}（{sourceName[choice.modelSource]}） · 强度{effort}
    {choice.effort && '（'+sourceName[choice.effortSource]+'）'}
    {choice.reportedModel && ' · 上报 '+modelIdLabel(choice.reportedModel)}</div>;
}

export function DelegationPreview({mail,onOpen}:{mail:Mailbox;onOpen:(id?:string)=>void}) {
  const waiting=mail.items.filter(item=>item.state==='pending');
  const running=mail.items.filter(item=>activeCase(item.state)&&item.state!=='pending');
  const first=waiting[0] ?? running[0] ?? mail.items.find(item=>item.unread) ?? mail.items[0];
  return <section className="delegation-preview" aria-label="全部项目调度通知">
    <button type="button" onClick={()=>onOpen(first?.id)}>
      <span className="delegate-icon"><Users size={17}/></span>
      <span><strong>调度通知 <small>全部项目</small></strong>
        <span>{waiting.length?waiting.length+' 条待你确认':running.length?running.length+' 条进行中':mail.items.length?mail.count+' 条未读':'暂无调度'}</span>
      </span>
      <ChevronRight size={16}/>
    </button>
    {first && <button type="button" className="delegate-latest" onClick={()=>onOpen(first.id)}>
      <span className="delegate-dot" data-tone={tone(first.state)}/><span>{routeText(first)}</span>
      <small>{batchLabel(first)}</small>
    </button>}
    {mail.failure && <small role="alert">{mail.failure}</small>}
  </section>;
}

export function DelegationMailbox({mail,initial,onClose}:{mail:Mailbox;initial?:string;onClose:()=>void}) {
  const [selected,setSelected]=useState(initial);
  const [trace,setTrace]=useState<TraceData>();
  const [filter,setFilter]=useState<'all'|'pending'|'active'|'unread'>('all');
  const records=mail.items.filter(i=>filter==='all'|| (filter==='pending'? i.state==='pending' :filter==='active'?activeCase(i.state):i.unread));
  const item=records.find(i=>i.id===selected) ?? records[0];
  function select(id:string) { setFilter('all');setSelected(id); }
  if(trace) return <TracePlayer trace={trace} onBack={()=>setTrace(undefined)} onClose={onClose}/>;
  return <WorkbenchDialog title="我的收件箱 · 调度通知" subtitle="查看全部项目和日常聊天里的分工、审批和最终答复。" icon={Inbox} wide onClose={onClose}>
    <div className="delegate-box">
      <div className="delegate-filter">
        <div className="delegate-pills" role="group" aria-label="筛选调度通知">
          {([['all','全部'],['pending','待我确认'],['active','进行中'],['unread','未读']] as const).map(([value,name])=>
            <button key={value} type="button" aria-pressed={filter===value} onClick={()=>setFilter(value)}>{name}
              {value==='pending' && mail.items.some(i=>i.state==='pending')?' '+mail.items.filter(i=>i.state==='pending').length:''}</button>)}
        </div>
        <button type="button" className="delegate-light" aria-label="刷新调度通知" onClick={mail.refresh}><RefreshCw size={15}/></button>
      </div>
      {mail.failure && <div role="alert" className="delegate-alert">{mail.failure}</div>}
      {item ? <div className="delegate-mail">
        <nav aria-label="调度通知列表">
          {records.map(record=><button type="button" key={record.id} aria-current={item.id===record.id} onClick={()=>setSelected(record.id)}>
            <span className="delegate-mail-meta">{record.unread&&<span className="delegate-dot" data-tone={tone(record.state)}/>}
              <span>{record.takeover?'下一阶段':record.parent?record.management==='free'?'协作分工':'协作申请':record.title}</span><small>{formatInboxTime(record.updated)}</small></span>
            <strong>{record.parent&&<CornerDownRight size={13}/>} {routeText(record)}</strong>
            <span className="delegate-mail-meta"><small data-tone={tone(record.state)}>{batchLabel(record)}</small>
              <small>{amount(record)} / {record.assignments.length} 交回</small></span>
          </button>)}
        </nav>
        <Details key={item.id} mail={mail} item={item} select={select} replay={()=>setTrace(buildTrace(mail.items,item))}/>
      </div>:<div className="delegate-empty"><Inbox size={27}/>这里暂无调度通知。</div>}
    </div>
  </WorkbenchDialog>;
}

function TracePlayer({trace,onBack,onClose}:{trace:TraceData;onBack:()=>void;onClose:()=>void}) {
  const [index,go]=useState(0);
  const [playing,play]=useState(false);
  const end=trace.points.length-1;
  const active=trace.points[index];
  useEffect(()=>{
    if(!playing) return;
    if(index>=end) {play(false);return;}
    const timer=window.setTimeout(()=>go(index+1),3800);
    return ()=>window.clearTimeout(timer);
  },[index,playing,end]);
  return <WorkbenchDialog title="调度回放" subtitle="本次回放仅使用已记录的内容，不会派发任务。" icon={Play} onClose={onClose} wide>
    <div className="delegate-player">
      <TraceFrame trace={trace} index={index}/>
      <div className="delegate-heading">
        <button type="button" onClick={onBack} className="delegate-light"><ArrowLeft size={15}/>返回通知</button>
        <button type="button" onClick={()=>{if(index===end)go(0);play(!playing);}} className="delegate-cta">
          {playing?<><Pause size={14}/>暂停</>:<><Play size={14}/>{index===end?'重放':'播放'}</>}</button>
        <input type="range" min={0} max={end} value={index} aria-label="回放进度"
          onChange={e=>{play(false);go(Number(e.target.value));}}/>
        <button type="button" className="delegate-light" disabled={index===0} onClick={()=>{play(false);go(index-1);}}>上一步</button>
        <button type="button" className="delegate-light" disabled={index===end} onClick={()=>{play(false);go(index+1);}}>下一步</button>
      </div>
      <details><summary>{active.actor} · {active.title} · 展开详情</summary><p>{active.body}</p></details>
    </div>
  </WorkbenchDialog>;
}

function Details({mail,item,select,replay}:{mail:Mailbox;item:Delegation;select:(id:string)=>void;replay:()=>void}) {
  const [action,setAction]=useState<'edit'|'revoke'|null>(null);
  const free=item.management==='free';
  const first=item.assignments[0];
  const [instruction,setInstruction]=useState(first?.instruction ?? '');
  const [scope,setScope]=useState(first?.scope);
  const locked=!!mail.busy;
  const scopes=Object.keys(scopeLabel) as Authority[];
  const review=item.reviewer==='budget'?'预算内自主投递':item.reviewer==='lead'?'由'+person(item.manager)+'审批':
    item.reviewer==='user'?item.approved?'你已同意':item.state==='pending'?'尚未投递':'由你裁决':'先派后报';
  const deliveryLabel=(a:Assignment)=>a.status==='claimed' && a.desktopState ? a.desktopState : a.status;
  return <article className="delegate-detail">
    <div className="delegate-heading">
      <span className="delegate-state" data-tone={tone(item.state)}>{batchLabel(item)}</span>
      <span>{item.direct?free?'自由模式 · 直接点名':'项目对话 · 直接点名':modeLabel[item.management]+' · '+review}</span>
      {item.unread && <button className="delegate-link" disabled={locked} type="button" onClick={()=>void mail.decide(item,'read')}>标为已读</button>}
    </div>
    <div className="delegate-heading"><h3>{item.direct?'你直接点名的交办':item.takeover?person(item.lead)+' 安排下一阶段':item.parent?person(item.lead)+(free?' 发起协作':' 申请协作'):person(item.manager)+' 负责调度'}</h3>
      <button type="button" className="delegate-light" style={{marginLeft:'auto'}} onClick={replay}><Play size={13}/>回放</button></div>
    <p className="delegate-origin">{item.project} / {item.title} · {formatInboxTime(item.created)}</p>
    {item.parent && <button className="delegate-link" type="button" onClick={()=>select(item.parent!)}>↖ 查看上级分工</button>}
    <p>{item.reason}</p>
    {!!item.files?.length && <p className="delegate-origin">只读附件 · {item.files.join('、')}</p>}
    {item.question && !item.parent && <details className="delegate-source"><summary>原始交办</summary><p>{item.question}</p></details>}
    <div className="delegate-facts"><div><small>交办轮次</small><b>{item.used} / {item.budget}</b></div>
      {item.direct?<div><small>交付方式</small><b>{item.compareBy?person(item.compareBy)+(free?'接手':'汇总'):'分别回复'}</b></div>:
        <div><small>{free?'预留接回':'预留汇总'}</small><b>{item.reserved} 轮</b></div>}
      <div><small>收齐进度</small><b>{amount(item)} / {item.assignments.length}</b></div></div>
    {item.nextInstruction && <p>{person(item.lead)}接手后 · {item.nextInstruction}</p>}
    {free && <Choice choice={item.finalChoice} prefix={person(item.lead)+'接手'}/>}
    {!!item.handoverFiles?.length && <details className="delegate-source">
      <summary>已转交给{person(item.lead)}的附件（{item.handoverFiles.length}）</summary>
      {item.handoverFiles.map((file,i)=><p key={i}>{file}</p>)}
    </details>}
    {item.continuation && <button type="button" className="delegate-link" onClick={()=>select(item.continuation!)}>查看下一阶段 →</button>}
    {!free && item.direct && item.selected && <details className="delegate-source">
      <summary>本轮指定的模型与强度</summary>
      {item.assignments.map(a=><p key={a.member}>{assigned(a)} · {deliverySettings(item,a.member)}</p>)}
      {item.compareBy && <p>汇总 · {person(item.compareBy)} · {deliverySettings(item,item.compareBy)}</p>}
    </details>}
    {item.awaitingDecision ? <div className="delegate-alert">{person(item.lead)}正在等你拍板。请在事项的「交办待拍板」里答复，原交办会保留。</div> : item.note && <div className="delegate-alert">{item.note}</div>}
    {item.reviewNote && item.reviewNote!==item.note && <p className="delegate-decision"><ShieldCheck size={16}/>{item.approvedBy && person(item.approvedBy)} · {item.reviewNote}</p>}
    {item.summary && <div className="delegate-result"><strong>{item.awaitingDecision?'待你拍板':free?item.state==='partial'?'已交进度':item.parent?'阶段交付':'最终交付':item.parent?'回交答复':'最终汇总'} · {person(item.lead)}</strong><p>{item.summary}</p></div>}
    {item.assignments.map((a,i)=><section className="delegate-row" key={i}>
      <div className="delegate-heading">
        {a.status==='completed'?<CircleCheck size={17} color="#13856b"/>:<CircleDot size={16}/>}
        <strong>{assigned(a)}</strong>
        <small data-tone={tone(deliveryLabel(a))}>{a.status==='pending'?activeCase(item.state)?'未投递':'未执行':
          a.outcome==='decision'?'需要裁决':a.outcome==='partial'?'部分交回':label(deliveryLabel(a))}</small>
      </div>
      <div className="delegate-tags">{scopeLabel[a.scope]} · {a.grant?.revoked?'授权已收回':a.grant?.consumed?'一次授权已使用':'限本次任务'}</div>
      {a.desktopNote && activeCase(item.state) && a.status==='claimed' && <div className="delegate-desktop">
        <span>{a.desktopNote}</span>
        {a.desktopState==='leased' && a.id && <button type="button" className="delegate-light" disabled={locked}
          onClick={()=>void mail.decide(item,'showDesktop',{handoffId:a.id})}>唤起{a.member==='workbuddy'?'国内版':'国际版'}并继续</button>}
      </div>}
      {a.desktopState==='needs_review' && a.id && item.taskId && mail.readback && activeCase(item.state) &&
        (a.member==='workbuddy'||a.member==='workbuddy-intl') &&
        <DesktopReadback key={a.id} api={mail.readback} project={item.projectId} task={item.taskId} member={a.member}
          handoff={a.id} refresh={mail.refresh}/>}
      {a.recovered && <small className="delegate-decision">已从原桌面会话核对取回</small>}
      {free && <Choice choice={a.choice}/>}
      {(!item.direct || free && a.instruction!==item.question) && <p>{a.instruction}</p>}
      {item.originalPlan?.[i] && <details><summary>调整前的申请</summary><p>{scopeLabel[item.originalPlan[i].scope]} · {item.originalPlan[i].instruction}</p></details>}
      {a.child && <button className="delegate-link" type="button" onClick={()=>select(a.child!)}>{free?'查看这次分工':'查看协作申请和审批记录'} →</button>}
      {a.answer && <details open={item.assignments.length===1 && !item.summary}><summary>{a.child && a.status!=='completed'?'已交进度':'查看回复'}</summary><p>{a.answer}</p></details>}
    </section>)}
    {item.state==='pending' && <div className="delegate-actions">
      {action==='edit' && <div className="delegate-edit">
        <label>批准的协作内容<textarea rows={3} maxLength={1600} value={instruction} onChange={e=>setInstruction(e.target.value)}/></label>
        <label>权限范围<select value={scope} onChange={e=>setScope(e.target.value as Authority)}>
          {scopes.slice(0,scopes.indexOf(first.scope)+1).map(key=><option key={key} value={key}>{scopeLabel[key]}</option>)}
        </select></label>
      </div>}
      <button className="delegate-cta" disabled={locked || action==='edit' && !instruction.trim()} type="button"
        onClick={()=>void (action==='edit'?mail.decide(item,'adjust',{scope,instruction}):mail.decide(item,'approve'))}>
        <Check size={15}/>{action==='edit'?'按调整批准':'同意并派发'}</button>
      {item.assignments.length===1 && <button className="delegate-light" type="button" disabled={locked}
        onClick={()=>setAction(action==='edit'?null:'edit')}>{action==='edit'?'取消调整':'调整申请'}</button>}
      <button className="delegate-danger" type="button" disabled={locked} onClick={()=>void mail.decide(item,'reject')}>驳回</button>
    </div>}
    {activeCase(item.state) && item.state!=='pending' && <div className="delegate-actions">
      {item.canResume && <button type="button" disabled={locked} className="delegate-cta" onClick={()=>void mail.decide(item,'resume')}>继续未发出的步骤</button>}
      {action==='revoke'?<>
        <p>将停止后续派发并撤回本轮未完成的交办。已发出的消息和已执行的操作会保留。</p>
        <button type="button" disabled={locked} className="delegate-danger" onClick={()=>void mail.decide(item,'revoke')}>确认收回</button>
        <button type="button" className="delegate-light" onClick={()=>setAction(null)}>取消</button></>:
        <button type="button" disabled={locked} className="delegate-danger" onClick={()=>setAction('revoke')}><StopCircle size={14}/>{item.parent?'收回这次协作':'收回本轮授权'}</button>}
    </div>}
  </article>;
}
