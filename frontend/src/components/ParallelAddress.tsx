import { useState } from 'react';
import { createPortal } from 'react-dom';
import { WorkbenchDialog } from './WorkbenchDialog';
import { ArrowUpRight, CircleCheck, ArrowRight, UsersRound, X } from 'lucide-react';
import type { AssistantMemberId as Member } from '../types/hub';
import { composeRoute, conversationRoute, changeReviewer, shortName } from '../lib/conversationRoute';
import { stateLabel, tierName, scopeLabel, type Authority, type Delegation, type DelegationOptions, type Difficulty } from '../api/delegations';
import { MEMBER_PROFILES } from '../constants/members';

// Map only IDs present in this operator's mailbox. Older history and filtered
// views keep the original rows (including their individual links and actions).
export function directBatchesByHandoff(items:Delegation[]|undefined,project?:string,task?:string) {
  const result=new Map<string,Delegation>();
  for(const item of items ?? []) {
    if(!item.direct || item.projectId!==project || item.taskId!==task) continue;
    for(const a of item.assignments) if(a.id) result.set(a.id,item);
    if(item.summaryId) result.set(item.summaryId,item);
  }
  return result;
}

export function ParallelProgress({batch,open}:{batch:Delegation;open:(id:string)=>void}) {
  const received=batch.assignments.filter(a=>a.repliedAt || a.status==='completed').length;
  const done=batch.state==='completed';
  const waiting=batch.awaitingDecision || ['blocked','attention','revoked','expired','partial'].includes(batch.state);
  return <button type="button" className="parallel-progress" data-state={waiting?'attention':done?'done':'active'}
    title="查看这次分工的模型、强度和完整进度" onClick={()=>open(batch.id)}>
    {done?<CircleCheck size={15}/>:<UsersRound size={15}/>}
    <span>{batch.assignments.map(a=>shortName(a.member)).join('、')}</span>
    <b>{received}/{batch.assignments.length} 已回复</b>
    {batch.compareBy && <span>→ {shortName(batch.compareBy)}{batch.awaitingDecision?'':batch.management==='free'?done?'已交付':batch.state==='partial'?'已交进度':batch.continuation?'安排下一阶段':batch.state==='summarizing'?'处理中':'接手':done?'已汇总':batch.state==='summarizing'?'汇总中':'对比'}</span>}
    {!!batch.handoverFiles?.length && <span>已转交 {batch.handoverFiles.length} 份附件</span>}
    {waiting && <strong>{batch.awaitingDecision?'等你拍板':stateLabel[batch.state]}</strong>}
    <span>查看分工 <ArrowUpRight size={13}/></span>
  </button>;
}

export function ParallelAddress({ text, disabled, available, onChange, hasFiles, label, options, onOptions }: {
  options?:DelegationOptions;onOptions?:(v:DelegationOptions)=>void;
  text:string;disabled:boolean;available:Member[];onChange:(value:string)=>void;hasFiles:boolean;label?:string;
}) {
  const [editing,edit]=useState(false);
  const route=conversationRoute(text);
  const free=options?.management==='free';
  const {members,reviewer}=route;
  const reviewers=available.filter(id=>!members.includes(id) || members.length>1);
  return <section className="parallel-line" aria-label="本次分工">
    <div className="parallel-people">
      <UsersRound size={15} aria-hidden/>
      {members.map(id=><button type="button" className="parallel-chip" key={id} disabled={disabled}
        data-offline={!available.includes(id)} aria-label={'移除点名 '+MEMBER_PROFILES[id].name}
        onClick={()=>onChange(composeRoute(members.filter(m=>m!==id),reviewer,route.body))}>
        {shortName(id)} <X size={12}/></button>)}
      <ArrowRight size={14} aria-hidden/>
      <select disabled={disabled} aria-label={free?'收齐后交给谁接手':'收齐后交给谁对比'} value={reviewer ?? ''}
        onChange={e=>onChange(changeReviewer(text,(e.target.value || null) as Member|null))}>
        <option value="">分别回复我</option>
        {reviewer && !reviewers.includes(reviewer) &&
          <option disabled value={reviewer}>{shortName(reviewer)} · 未连接</option>}
        {reviewers.map(id=><option value={id} key={id}>{shortName(id)}{free?' 接手':' 对比汇总'}</option>)}
      </select>
      {free && onOptions && <button type="button" className="handover-trigger" disabled={disabled} onClick={()=>edit(true)}>
        {Object.keys(options?.duties ?? {}).length?'查看分工':'分开交代'}</button>}
    </div>
    <span role="status">{free?<>{members.length} 位先做{reviewer?' · 收齐后按目标接手':''} · {hasFiles?'只读附件，不再转发':
      scopeLabel[options?.delegationScope ?? 'work']+' · '+(options?.delegationMode==='solo'?'仅点名成员':options?.delegationMode==='ask'?'再分工先问我':'可继续分工')}</>:
      <>{members.length} 份独立回复{reviewer?' + 1 次汇总':''}{hasFiles?' · 同一版只读文本':' · 只读分析'}</>}
      {label && ' · '+label}</span>
    {editing && free && onOptions && createPortal(<HandoverEditor members={route.all} reviewer={reviewer} initial={options}
      hasFiles={hasFiles} close={()=>edit(false)} save={value=>{onOptions(value);edit(false);}}/>,document.body)}
  </section>;
}

function HandoverEditor({members,reviewer,initial,hasFiles,save,close}:{
  members:Member[];reviewer:Member|null;initial:DelegationOptions;hasFiles:boolean;save:(value:DelegationOptions)=>void;close:()=>void;
}) {
  const [draft,setDraft]=useState<DelegationOptions>(()=>initial.delegationBudget && initial.delegationBudget<members.length
    ? {...initial,delegationBudget:members.length} : initial);
  const policy=hasFiles?'solo':draft.delegationMode ?? 'auto';
  return <WorkbenchDialog title="分开交代" icon={UsersRound} subtitle="正文是共同目标。可以只填需要单独说明的部分，留空就按共同目标做。"
    onClose={close} closeLabel="取消分工编辑">
    <div className="handover-options">
      {members.map(id=><div className="handover-set" key={id} data-last={reviewer===id}>
        <label>{shortName(id)} · {reviewer===id?'收齐后做什么':'负责什么'}
          <textarea rows={2} maxLength={1600} value={draft.duties?.[id] ?? ''}
            placeholder={reviewer===id?'例如，根据材料写成初稿，缺资料时继续安排':'可选，只交给这一位'}
            onChange={e=>setDraft({...draft,duties:{...draft.duties,[id]:e.target.value}})}/></label>
        <label>任务难度<select aria-label={shortName(id)+'任务难度'} value={draft.difficulty?.[id] ?? 'normal'}
          onChange={e=>setDraft({...draft,difficulty:{...draft.difficulty,[id]:e.target.value as Difficulty}})}>
          {Object.entries(tierName).map(([level,name])=><option key={level} value={level}>{name}</option>)}
        </select></label>
      </div>)}
      {hasFiles?<p>所选文本只发给首轮助手，接手人仅收到要求和回执。全程只读，本轮不再邀请其他人。</p>:<>
        <div className="delegate-limit">
          <label>后续分工<select value={policy} onChange={e=>setDraft({...draft,delegationMode:e.target.value as DelegationOptions['delegationMode']})}>
            <option value="auto">自由协作，收件箱报备</option><option value="ask">每次先问我</option><option value="solo">按点名完成，不再邀请</option>
          </select></label>
          <label>本轮权限上限<select value={draft.delegationScope ?? 'work'} onChange={e=>setDraft({...draft,delegationScope:e.target.value as Authority})}>
            {Object.entries(scopeLabel).map(([key,name])=><option key={key} value={key}>{name}</option>)}
          </select></label>
          {policy!=='solo' && <label>总交办上限<select value={draft.delegationBudget ?? 9}
            onChange={e=>setDraft({...draft,delegationBudget:Number(e.target.value)})}>
            {Array.from({length:17-members.length},(_,i)=>i+members.length).map(n=><option key={n} value={n}>{n} 轮</option>)}
          </select></label>}
        </div>
        {initial.delegationBudget && initial.delegationBudget<members.length && <p role="status">当前点名共 {members.length} 位。应用分工将至少包含这 {members.length} 次交办。</p>}
        <p>难度匹配人物卡中的模型与强度。本条和事项设置优先。交办次数包含点名、协作和接回，单次交办里的模型请求另计。</p>
      </>}
      <div className="delegate-footer"><small>只用于这条消息</small>
        <button type="button" className="delegate-cta" onClick={()=>save({...draft,management:'free',
          duties:Object.fromEntries(Object.entries(draft.duties ?? {}).filter(([,v])=>v?.trim()).map(([k,v])=>[k,v.trim()]))})}>应用分工 <ArrowRight size={14}/></button></div>
    </div>
  </WorkbenchDialog>;
}
