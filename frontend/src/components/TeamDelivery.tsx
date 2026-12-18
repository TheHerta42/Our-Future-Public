import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, BookMarked, Check, ChevronDown, CircleCheck, ClipboardCheck, Clock3, Copy, GitBranch, PencilLine, Users, Waypoints } from 'lucide-react';
import { getMemberProfile, WORKBUDDY_MEMBERS, WORKFLOW_STAGES } from '../constants/members';
import { modeLabel, scopeLabel, trustedManager, type Authority, type DelegationOptions } from '../api/delegations';
import { deliveryEnded, type TeamBatch, type TeamDelivery, type TeamLaunch, type TeamPanelProps, type TeamPlan, type Staffing, type TeamTurn } from '../types/team';
import { isFilled, positionsFrom, rosterLabel, staffingPlan } from './StaffingLibrary';
import { blankPlan, leadRole, itemLabel } from './TeamPlan';
import { DelegationSettings } from './DelegationSettings';
import { WorkflowModal } from './WorkflowModal';
import { ReceiptDocument } from './ReceiptDocument';
import './TeamDelivery.css';

export type DeliveryActions = Pick<TeamPanelProps,'task'|'loadModels'|'members'|'runnableMembers'|'bridges'|'onOpenDelegation'|'rosters'> & {
  launch?: (command:TeamLaunch)=>Promise<void>;
  onTimeline?: (workflow:boolean)=>void;
};
export type Arrangement = Staffing | 'proposal' | 'workflow' | null;
const explanation:Record<Authority,string>={
  text:'仅使用本轮文字。',
  read:'可读授权资料，不改文件。',
  edit:'在已有授权内改文件，不运行测试。',
  work:'沿用事项的执行、测试和审批限制。',
};

// Older replies might contain only a clarifying question. Never treat that
// question as a new instruction. An operator can explicitly prepare a brief.
function fromDiscussion(turns:TeamTurn[],last:TeamTurn) {
  if (last.staffingGoal) return last.staffingGoal;
  if (last.execution || last.proposal) return last.execution?.brief ?? last.proposal!.brief;
  const messages:string[]=[];
  for (const t of [...turns].reverse()) {
    if(t.member!==last.member || t.delivery || t.launchedBatchId) break;
    if(t.status==='completed') messages.unshift(t.message);
  }
  return messages.join('\n\n');
}
type ChoiceProps = {
  arrangement?:Arrangement;
  onArrange:(value:Arrangement)=>void;
  onLibrary:(save?:Staffing)=>void;
  savedDraft?:TeamPlan;
  turns:TeamTurn[];
  control:DeliveryActions;
  disabled:boolean;
  leadBlocked?:boolean;
  unsent:boolean;
  onAsk:(message:string,goal?:string)=>Promise<void>;
  onEdit:(plan:TeamPlan)=>void;
  children:(brief:string)=>ReactNode;
};

export function DeliveryChoice({turns,control,disabled,leadBlocked,unsent,onAsk,onEdit,children,savedDraft,arrangement,onArrange,onLibrary}:ChoiceProps) {
  const t=turns.at(-1)!;
  const name=getMemberProfile(t.member).name;
  const recommended=t.execution?.route ?? (t.proposal ? 'roles' : 'lead');
  const [more,setMore]=useState(false);
  const original=savedDraft ?? t.proposal;
  const useOriginal=!!original && (arrangement==='proposal' ||
    (arrangement===undefined && (!!savedDraft || !!t.staffing || recommended==='roles')));
  const positions=arrangement===undefined ? t.pendingStaffing ?? t.staffing :
    arrangement==='proposal' ? t.staffing : typeof arrangement==='object' ? arrangement : undefined;
  const workflow=arrangement==='workflow' || (arrangement===undefined && !useOriginal && !positions && recommended==='workflow');
  const fixed=!!positions || useOriginal;
  const pick=(next:Arrangement)=>{setMore(false);onArrange(next);};
  const [open,setOpen]=useState(!!(savedDraft || t.execution || t.proposal));
  const [editing,setEditing]=useState(false);
  const [editedGoal,setGoal]=useState<string>();
  const goal=editedGoal ?? savedDraft?.brief ?? (useOriginal?t.proposal?.brief:undefined) ?? fromDiscussion(turns,t);
  const [flow,setFlow]=useState(false);
  const [saving,setSaving]=useState(false);
  const lock=useRef(false);
  const [options,setOptions]=useState<DelegationOptions>({delegationScope:'read',management:'authorized',delegationBudget:9,
    delegationMode:trustedManager(t.member)?'auto':'ask'});
  const members=[...new Set([...(control.members ?? [t.member]).filter(id=>id===t.member || !control.runnableMembers || control.runnableMembers.includes(id)),
    ...WORKBUDDY_MEMBERS.filter(m=>control.bridges?.[m]?.canDispatch)])];
  const text=goal.trim();
  const invalid=!text || text.length>8000;
  const freeze=disabled || saving || unsent;
  const solo=options.delegationMode==='solo';
  const offline=options.delegationMembers?.filter(id=>!members.includes(id)) ?? [];
  const unavailable=!solo && !!control.members && (members.every(id=>id===t.member) || offline.length>0);
  const scope=options.delegationScope ?? 'read';
  const hint=solo?'只由'+name+'完成':(options.delegationMode==='ask'?'每次分工等你同意':modeLabel[options.management ?? 'authorized'])+
    ' · 最多追加 '+ (options.delegationBudget ?? 9) +' 轮';
  const blocked=freeze || invalid || leadBlocked;
  const propose='请按本轮目标拟一份只读分工，为各岗选好助手、写清职责和验收要求，等我确认。';
  async function run(action:()=>Promise<void>) {
    if (lock.current) return;
    lock.current=true;
    setSaving(true);
    try {await action();} finally {lock.current=false;setSaving(false);}
  }
  const base=()=>({...blankPlan(t.member),brief:text,readOnly:true,coordinator:leadRole(t.member)});
  const manual=()=>onEdit(base());
  const requestPlan=()=>void run(()=>onAsk(propose,text)).catch(()=>{});
  if (!open) return <button type="button" className="team-text team-make-brief" disabled={disabled}
    onClick={()=>{setOpen(true);setEditing(true);}}>用这段讨论准备执行 <ArrowRight size={14}/></button>;
  return <div className="team-choice">
    <div className="choice-heading">
      <ClipboardCheck size={17}/><b>确认执行目标</b>
      {savedDraft ? <small>已带入你保存的分工</small> : !(t.execution || t.proposal) && <small>取自你的消息，请补齐未定的内容</small>}
      <button type="button" className="team-text" disabled={disabled || saving} onClick={()=>setEditing(!editing)}>
        {editing?<Check size={14}/>:<PencilLine size={14}/>}{editing?'收起编辑':'修改目标'}</button>
    </div>
    {editing ? <textarea className="choice-editor" aria-label="本轮执行目标" value={goal} rows={4} maxLength={8000} readOnly={disabled || saving}
      onChange={e=>setGoal(e.target.value)}/> : <div className="choice-brief" tabIndex={0}>{goal}</div>}
    {invalid && <p role="alert">请将本轮目标整理到 1 至 8000 字内。</p>}
    <div className="choice-line" role="group" aria-label="本轮分工">
      {workflow?<GitBranch size={16}/>:fixed?<Users size={16}/>:<Waypoints size={16}/>}
      <b>{workflow?'六步工作流':name+'统筹'}</b>
      <span>{workflow?'起草、评议、执行与验收':fixed?
        positions?.name || (useOriginal ? (savedDraft?'已存分工':original!.roles.length+' 岗建议') : rosterLabel(positions!)):
        solo?'独立完成':'按需安排，收齐后汇总'}</span>
      {control.rosters && useOriginal && <button type="button" className="team-text" disabled={saving}
        onClick={()=>onLibrary(positionsFrom(original!.roles,original!.parallelism))}><BookMarked size={14}/>存为方案</button>}
      <button type="button" className="team-text" disabled={saving} onClick={()=>{setMore(false);onLibrary();}}>
        {fixed?'更换岗位':'设置岗位'}</button>
      <button type="button" className="team-text" aria-expanded={more} disabled={saving} onClick={()=>setMore(!more)}>
        更多安排<ChevronDown size={14}/></button>
    </div>
    {more && <div className="choice-more" role="group" aria-label="更多安排">
      {(fixed || workflow) && <button type="button" className="team-text" onClick={()=>pick(null)} disabled={saving}>交给{name}按需安排</button>}
      {original && !useOriginal && <button type="button" className="team-text" disabled={saving}
        onClick={()=>pick('proposal')}>{savedDraft?'采用已存分工':'采用建议的 '+original.roles.length+' 岗'}</button>}
      {!fixed && !workflow && <button type="button" className="team-text" disabled={blocked}
        onClick={requestPlan}>请总策划拟分工</button>}
      <button type="button" className="team-text" disabled={freeze || invalid} onClick={manual}>手动分工</button>
      {!workflow && <button type="button" className="team-text" disabled={saving} onClick={()=>pick('workflow')}>
        <GitBranch size={14}/>六步工作流</button>}
    </div>}
    {!savedDraft && text===t.execution?.brief && arrangement===undefined && t.execution?.reason &&
      <p className="choice-reason"><strong>{name}的建议</strong>　{t.execution.reason}</p>}
    {unsent && <p className="choice-caution" role="status">还有未发送的补充，请先发给总策划或清空输入框。</p>}
    {!fixed && !workflow ? <>
      <div className="choice-options">
        <label>执行范围<select aria-label="总策划执行范围" value={scope} disabled={saving}
          onChange={e=>setOptions(old=>({...old,delegationScope:e.target.value as Authority}))}>
          {(Object.keys(scopeLabel) as Authority[]).map(level=><option key={level} value={level}>{scopeLabel[level]}</option>)}
        </select></label>
        <span>{explanation[scope]}</span>
        <DelegationSettings planned member={t.member} members={members} options={options} onChange={setOptions} disabled={saving || disabled}/>
      </div>
      {unavailable && <p className="choice-caution" role="status">
        {offline.length?offline.map(id=>getMemberProfile(id).name).join('、')+' 已离线。':'当前没有可调度的其他助手。'}
        请重新选择或让{name}独立完成。
        <button type="button" className="team-text" disabled={saving} onClick={()=>setOptions({delegationMode:'solo',delegationScope:scope})}>改为独立完成</button>
      </p>}
      <div className="choice-action">
        <span>{hint}{options.delegationMembers && !solo && ' · 已选 '+options.delegationMembers.length+' 位助手'}{options.dualCloud && ' · 双云端'}</span>
        <button type="button" className="ink-button" disabled={blocked || unavailable || !control.launch} onClick={()=>{
          if (!blocked && !unavailable && control.launch) void run(()=>control.launch!({action:'entrust',turnId:t.id,brief:text,options})).catch(()=>{});
        }}><Check size={16}/>{saving?'正在交办…':'确认，交给'+name+(solo?'完成':'统筹')}</button>
      </div>
    </> : workflow ? <div className="choice-action">
      <span>这份目标会进入起草阶段。选好六个负责人后再启动。</span>
      <button type="button" className="ink-button" disabled={freeze || invalid || !control.launch}
        onClick={()=>setFlow(true)}>设置六步工作流 <ArrowRight size={15}/></button>
    </div> : useOriginal ? children(text) : positions && <>
      <ul className="choice-positions" aria-label="本轮预设岗位">{positions.roles.map(role=><li key={role.name}>
        <b>{role.name}</b><span>{role.member?getMemberProfile(role.member).name:'待负责人选人'}</span>
        <p>{role.duty || '待负责人补充职责'}</p>
      </li>)}</ul>
      <div className="choice-action">
        {isFilled(positions) ? <>
          <span>人选和职责已齐全，可直接核对本轮分工。</span>
          <button type="button" className="ink-button" disabled={freeze || invalid}
            onClick={()=>onEdit(staffingPlan(positions,base()))}>核对本轮岗位 <ArrowRight size={14}/></button>
        </> : <>
          <span>只把目标与岗位交给{name}，补齐后等你确认。</span>
          <button type="button" className="ink-button" disabled={blocked} onClick={requestPlan}>请{name}补齐分工</button>
        </>}
      </div>
    </>}
    {flow && createPortal(<WorkflowModal mode="planned" task={control.task} plannedBrief={text} bridges={control.bridges}
      getProjectModelCapabilities={control.loadModels} projectMembers={control.members}
      runnableMembers={control.runnableMembers} initialOptions={{roles:{draft:t.member,approve:t.member},autoFinalize:false}}
      onClose={()=>setFlow(false)}
      onConfirm={settings=>{
        if(freeze || invalid || !control.launch) return Promise.reject(new Error('当前目标状态有变化，请返回核对。'));
        return run(()=>control.launch!({action:'workflow',turnId:t.id,brief:text,options:settings}));
      }}/>,document.body)}
  </div>;
}

const statusNames: Record<string,string>={
  ...itemLabel,active:'工作流执行中',running:'执行中',pending:'等你批准分工',blocked:'调度受阻',reviewing:'总策划审批中',
  held:'等待放行',interrupted:'已中断',attention:'需要处理',summarizing:'总策划汇总中',needs_reply:'等你拍板',
  needs_review:'待你核对',rejected:'已驳回',revoked:'已收回',completed:'已交付',
};

export function CopyDelivery({text}: {text:string}) {
  const [state,setState]=useState<'idle'|'copied'|'manual'>('idle');
  const manual=useRef<HTMLTextAreaElement>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('manual');
      requestAnimationFrame(()=>manual.current?.select());
    }
  }
  return <>
    <button className="team-text" type="button" onClick={()=>void copy()}>
      {state==='copied'?<Check size={14}/>:<Copy size={14}/>}
      <span aria-live="polite">{state==='copied'?'已复制成稿':'复制成稿'}</span>
    </button>
    {state==='manual' && <div className="delivery-manual-copy">
      <label>请按 Ctrl+C 复制成稿
        <textarea ref={manual} readOnly value={text} onFocus={e=>e.target.select()} rows={3}/>
      </label>
      <button type="button" className="team-text" onClick={()=>setState('idle')}>收起</button>
    </div>}
  </>;
}

export function DeliveryResult({delivery:d, control}: {delivery:TeamDelivery;control:DeliveryActions}) {
  const flow=d.route==='workflow';
  const step=WORKFLOW_STAGES.find(s=>s.id===d.step);
  const done=deliveryEnded(d);
  const note=d.scope && scopeLabel[d.scope];
  return <section className="team-delivery-result" data-done={d.status==='completed'} aria-label="执行与交付">
    <header>{d.status==='completed'?<CircleCheck size={17}/>:<Clock3 size={17}/>}<strong>{flow?'六步工作流':(d.member?getMemberProfile(d.member).name:'总策划')+(d.solo?'独立完成':'统筹')}</strong>
      {note && <span>{note}</span>}
      <b>{flow && step && !done && step.label+' · '}{statusNames[d.status] ?? '待核对'}</b></header>
    <details><summary><ChevronDown size={14}/>已确认的目标</summary><p>{d.brief}</p></details>
    {!!d.total && <div className="delivery-meter"><progress value={d.received ?? 0} max={d.total} aria-label="已收回执"/>
      <span>已交回 {d.received ?? 0} / {d.total}</span></div>}
    {d.note && <p className="choice-caution">{d.note}</p>}
    {d.result && <ReceiptDocument text={d.result} format="markdown"/>}
    <footer>
      {d.result && d.status==='completed' && <CopyDelivery key={d.handoffId} text={d.result}/>}
      {d.delegationId && control.onOpenDelegation && <button type="button" className="team-text"
        onClick={()=>control.onOpenDelegation!(d.delegationId!)}>{d.status==='pending'?'去收件箱审批':'查看调度明细'}<ArrowRight size={14}/></button>}
      {control.onTimeline && (!done || flow) && <button type="button" className="team-text" onClick={()=>control.onTimeline!(flow)}>
        {flow?'查看工作流进度':'查看原交办'}<ArrowRight size={14}/></button>}
    </footer>
  </section>;
}

export function RoleDelivery({batch,onProgress,onSave}:{
  batch:TeamBatch;
  onProgress:(id:string)=>void;
  onSave?:(value:Staffing)=>void;
}) {
  const workers=batch.items.filter(r=>!r.coordinator);
  const lead=batch.items.find(r=>r.coordinator);
  const total=workers.length;
  const received=workers.filter(r=>r.status==='completed').length;
  const done=batch.status==='completed';
  const review=batch.status==='attention';
  const result=done && (lead?.result || lead?.summary);
  const state=done?'已交付':review?'需要处理':batch.status==='cancelled'?'已结束':
    received===total && lead?'汇总中':'各岗进行中';
  const details=<ul className="delivery-seats" aria-label="各岗进度">
    {batch.items.map(r=><li key={r.handoffId} data-ready={r.status==='completed'}>
      <b>{r.name}</b><span>{getMemberProfile(r.member).name}</span>
      <small>{r.status==='waiting_dependencies'?'收齐后汇总':itemLabel[r.status] ?? '待核对'}</small>
    </li>)}
  </ul>;
  return <section className="team-delivery-result" data-done={done} aria-label="岗位交付">
    <header>{done?<CircleCheck size={17}/>:<Clock3 size={17}/>}
      <strong>{lead?getMemberProfile(lead.member).name+'统筹':'各岗交付'}</strong>
      <span>{total} 个专业岗{batch.readOnly?' · 全员只读':''}</span>
      <b>{state}</b>
    </header>
    <details><summary><ChevronDown size={14}/>已确认的目标</summary><p>{batch.brief}</p></details>
    {done?<details><summary><ChevronDown size={14}/>已交回 {received} / {total} 岗</summary>{details}</details>:<>
      <div className="delivery-meter"><progress value={received} max={total || 1} aria-label="已交回岗位"/>
        <span>已交回 {received} / {total} 岗</span></div>{details}
    </>}
    {review && <p className="choice-caution">有岗位需要处理。请打开协作进度，核对提示或待拍板的交办。</p>}
    {result && <div aria-label="总策划汇总" role="region" className="delivery-document">
      <b>总策划汇总</b><ReceiptDocument text={result} format="markdown"/>
    </div>}
    {done && !result && <p>可在协作进度查看各岗回执与证据。</p>}
    <footer>
      {result && <CopyDelivery text={result}/>}
      {onSave && total>0 && <button type="button" className="team-text"
        onClick={()=>onSave(positionsFrom(workers,batch.parallelism ?? 2))}><BookMarked size={14}/>存为方案</button>}
      <button type="button" className="team-text" onClick={()=>onProgress(batch.id)}>查看协作进度 <ArrowRight size={14}/></button>
    </footer>
  </section>;
}
