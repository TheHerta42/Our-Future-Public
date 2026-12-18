import { effortNames } from './ReasoningSelect';
import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, ArrowRight, BookMarked, Check, ClipboardCheck, Download, LayoutList, MessagesSquare, PencilLine, RefreshCw, ScanSearch, ShieldCheck, Sparkles } from 'lucide-react';
import { getMemberProfile } from '../constants/members';
import type { AssistantMemberId, TaskSummary } from '../types/hub';
import type { TeamBatch, TeamMember, TeamPlan, TeamRole, TeamTurn, Staffing } from '../types/team';
import { TeamTraceDetails } from './TeamInspector';
import { deliveryEnded } from '../types/team';
import { CopyDelivery, DeliveryChoice, DeliveryResult, RoleDelivery, type DeliveryActions, type Arrangement } from './TeamDelivery';
import { isFilled, positionsFrom, rosterLabel, StaffingLibrary, staffingPlan } from './StaffingLibrary';
import { ReceiptDocument } from './ReceiptDocument';
import { downloadDiscussion, itemLabel, leadRole } from './TeamPlan';
import './LeadDiscussion.css';

export interface LeadDiscussionProps {
  task: TaskSummary;
  control?:DeliveryActions;
  onManual?:()=>void;
  hasSavedPlan?:boolean;
  savedDraft?:TeamPlan;
  projectDraft?:string;
  turns: TeamTurn[];
  finalReply?: string;
  batches?: TeamBatch[];
  choice?: TeamMember;
  onChoice?: (member: TeamMember) => void;
  blockSend?: boolean;
  blockApprove?: boolean;
  available: TeamMember[];
  runnable?: AssistantMemberId[];
  busy: boolean;
  blocked?: string;
  demo: boolean;
  error?: string;
  onDiscuss: (message: string, member: TeamMember, staffing?:Staffing, staffingGoal?:string) => Promise<void>;
  onApprove: (id: string) => Promise<void>;
  onCloseFailed?: (id: string) => Promise<void>;
  onRefresh: () => void;
  onEdit: (plan: TeamPlan) => void;
  onProgress: (id?: string) => void;
}

const limit = 4000;
const sensitive = /\b(?:bearer\s+|(?:ghp|github_pat|sk|xox[baprs])[-_])[\w-]{8,}|PRIVATE KEY|(?:passw(?:or)?d|secret|token|api[-_ ]?key|密码|密钥|口令|验证码)\s*[=:：\s]/i;

function restore(key: string) {
  try {
    const text = sessionStorage.getItem(key) ?? '';
    return !sensitive.test(text) && text.length <= limit ? text : '';
  } catch { return ''; }
}
function remember(key: string, text: string) {
  try {
    sessionStorage.removeItem(key);
    if (text.trim() && !sensitive.test(text)) sessionStorage.setItem(key, text);
  } catch { /* Sending does not depend on tab storage. */ }
}

function RoleLine({ role, lead = false }: { role: TeamRole; lead?: boolean }) {
  return <li className={lead ? 'is-coordinator' : undefined}>
    <div><strong>{role.name}</strong>
      <span>{getMemberProfile(role.member).name}
        {role.model && role.model !== 'default' && ' · ' + role.model}
        {role.effort && ' · ' + effortNames[role.effort]}
      </span>
    </div>
    <p>{role.duty}</p>
  </li>;
}

// Older plans express the requested assignee in prose. A name here is a hint
// for manual review only, never a grant or an automatic routing decision.
function staffingHints(plan:TeamPlan,available:TeamMember[]) {
  const hints=new Map<string,TeamMember>();
  for (const role of plan.roles) {
    const names=available.filter(id=>id!=='antigravity' && id!==role.member && [role.name,role.duty].some(text=>{
      const name=getMemberProfile(id).name;
      return new RegExp('(?:^|[。；，、\\s])(?:仅由|由|只派|只请|交给|指定|派给|请|让|交由|安排)\\s*'+name).test(text)
        || text.startsWith(name+'负责') || text.startsWith(name+'：');
    }));
    if (names.length===1) hints.set(role.id,names[0]);
  }
  return hints;
}
function Proposal({ plan, compact, hints }: { plan: TeamPlan; compact?:boolean; hints?:Map<string,TeamMember> }) {
  return <>
    <header><strong>分工草案</strong><span>{plan.roles.length} 个专业岗 · 同时最多 {Math.min(plan.parallelism, plan.roles.length)} 岗</span></header>
    {plan.readOnly && <div className="lead-permission"><ShieldCheck size={14} />全员只读 · 仅交文字回执与证据，不改项目文件</div>}
    {hints?.size ? <p className="choice-caution" role="status">{plan.roles.filter(role=>hints.has(role.id)).map(role=>
      role.name+'的职责点名了'+getMemberProfile(hints.get(role.id)!).name+'，当前排给了'+getMemberProfile(role.member).name).join('。')}。请核对人选后再启动。</p> :
      compact && plan.roles.length>1 && plan.roles.every(role=>role.member===plan.roles[0].member) &&
      <p className="lead-staffing">{getMemberProfile(plan.roles[0].member).name}分会话负责这 {plan.roles.length} 个岗位。可在分工里更换助手。</p>}
    {!compact && <p className="lead-brief">{plan.brief}</p>}
    <ol aria-label="专业岗位">{plan.roles.map(role => <RoleLine role={role} key={role.id} />)}</ol>
    {plan.coordinator && <ul aria-label="交齐后汇总"><RoleLine role={plan.coordinator} lead /></ul>}
  </>;
}

function DiscussionMessages({turn}: {turn:TeamTurn}) {
  const name=getMemberProfile(turn.member).name;
  const messages=<>
    <div className="lead-user" aria-label="我发给总策划的消息">{turn.message}</div>
    {(turn.staffing || turn.staffingGoal) && <details className="lead-request">
      <summary>{turn.staffing ? '本轮岗位 · '+rosterLabel(turn.staffing) : '本轮目标'}</summary>
      {turn.staffingGoal && <p>{turn.staffingGoal}</p>}
      {turn.staffing?.roles.map(r=><p key={r.name}><strong>{r.name} · {r.member?getMemberProfile(r.member).name:'负责人安排'}</strong>　{r.duty||'根据目标补充职责'}</p>)}
    </details>}
    <div className="lead-author">{name} · 总策划</div>
    {turn.reply && <ReceiptDocument text={turn.reply} format="markdown" />}
  </>;
  return (turn.delivery || turn.launchedBatchId) && turn.reply ? <details className="lead-previous lead-agreement">
    <summary>确认前的讨论 · {name}</summary>
    {messages}
  </details> : messages;
}

export function LeadDiscussion(props: LeadDiscussionProps) {
  const { projectId, taskId, currentVersion } = props.task;
  const key = 'our_future:lead:' + JSON.stringify([props.demo, projectId, taskId, currentVersion]);
  return <DiscussionBody {...props} key={key} draftKey={key} />;
}

function DiscussionBody({ turns, control, onManual, hasSavedPlan, savedDraft, projectDraft, finalReply, batches, choice: parentChoice, onChoice, blockSend, blockApprove, task, available, runnable, busy, blocked, error, demo, draftKey,
  onDiscuss, onApprove, onCloseFailed, onRefresh, onEdit, onProgress }: LeadDiscussionProps & { draftKey: string }) {
  const latest = turns.at(-1);
  const [choice, setChoice] = useState<TeamMember | undefined>();
  const selected = [parentChoice, choice, latest?.member, available.find(id => runnable?.includes(id)), available[0]]
    .find((id): id is TeamMember => !!id && available.includes(id));
  const [draft, setDraft] = useState(() => restore(draftKey));
  const [exportError, setExportError] = useState('');
  const [pending, setPending] = useState<'discuss' | 'approve' | 'close'>();
  const [closing, setClosing] = useState<string>();
  const input = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const proposalCard = useRef<HTMLElement>(null);
  const nearBottom = useRef(true);
  const flight = useRef(false);
  const waiting = latest && !['completed', 'cancelled', 'superseded', 'failed'].includes(latest.status);
  const launched=batches?.find(batch=>batch.id===latest?.launchedBatchId);
  const activeDelivery=(latest?.delivery && !deliveryEnded(latest.delivery)) ||
    launched?.status==='active' || launched?.status==='attention';
  const locked = busy || !!pending;
  const disabled = locked || demo || !!blocked || !!activeDelivery;
  const placeholder = /【补充(目标|要求)】/.test(draft);
  const canSend = selected && !disabled && !waiting && !blockSend && !placeholder && !!draft.trim();
  const oldGoal = task.goal?.trim();
  const canConfirm = latest?.status === 'completed' && !latest.launchedBatchId && !latest.delivery;
  const proposal = canConfirm ? savedDraft ?? latest.proposal : undefined;
  const [library,setLibrary]=useState<{save?:Staffing}>();
  const [savedName,setSavedName]=useState<string>();
  const [selection,setSelection]=useState<{key:string;value:Arrangement}>();
  const contextKey=latest ? JSON.stringify([latest.id,latest.launchedBatchId,latest.delivery?.handoffId,selected]) : 'before-discussion';
  const arrangement=selection?.key===contextKey ? selection.value : undefined;
  const ongoing=latest?.member===selected && !latest?.delivery && !latest?.launchedBatchId &&
    !['cancelled','superseded'].includes(latest?.status ?? '');
  const staffing=arrangement===undefined || arrangement==='proposal' ?
    ongoing ? latest?.pendingStaffing ?? latest?.staffing : undefined : arrangement && arrangement!=='workflow' ? arrangement : undefined;
  const showingProposal=!!proposal && (arrangement==='proposal' || (arrangement===undefined &&
    (!!savedDraft || !!latest?.staffing || !latest?.execution || latest.execution.route==='roles')));
  const preview=showingProposal ? positionsFrom(proposal!.roles,proposal!.parallelism) : staffing;
  function arrange(value:Arrangement) {
    setSelection({key:contextKey,value});setLibrary(undefined);
  }
  const hints=proposal && !savedDraft ? staffingHints(proposal,available) : undefined;
  const recipients = proposal ? [...proposal.roles, ...(proposal.coordinator ? [proposal.coordinator] : [])] : [];
  const disconnected = Array.from(new Set(recipients.filter(role => !available.includes(role.member) || (runnable && !runnable.includes(role.member)))
    .map(role => getMemberProfile(role.member).name)));
  const switched = !!latest && !!selected && selected !== latest.member;
  const issue = error || (!activeDelivery && blocked) || exportError || (!selected || !!runnable && !runnable.includes(selected) ? '请先在「助手项目关联」中连接一位可担任总策划的助手。' : '');
  const summaries = new Map(batches?.filter(batch => batch.status === 'completed').map(batch => {
    const lead = batch.items.find(item => item.coordinator);
    return [batch.id, lead?.result || lead?.summary] as const;
  }));
  if (latest?.launchedBatchId && finalReply) summaries.set(latest.launchedBatchId, finalReply);
  const latestSummary = latest?.launchedBatchId && summaries.get(latest.launchedBatchId);
  const previousBatch = [...turns].reverse().find(turn => turn.launchedBatchId && summaries.has(turn.launchedBatchId))?.launchedBatchId;
  const canFollowUp = !!latest && !switched && !waiting && !activeDelivery && !draft && !blocked;
  const goal = oldGoal ? '本轮目标是「' + oldGoal.slice(0, 3650).replace(/[。！？]+$/, '') + '」。' : '本轮目标是【补充目标】。';
  const leadName=selected ? getMemberProfile(selected).name : '总策划';
  const readyCard=canConfirm && (proposal || latest.execution) && !switched;

  // A new proposal can be long. Land at its beginning and keep the review button after its contents.
  useLayoutEffect(() => {
    const el = feed.current;
    if (!el || !latest || !nearBottom.current) return;
    el.scrollTop = canConfirm && (proposal || latest.execution) && proposalCard.current ? proposalCard.current.offsetTop - 12 : el.scrollHeight;
  }, [latest?.id, latest?.status, latest?.launchedBatchId, !!proposal, latest?.execution?.brief,latest?.delivery?.status,launched?.status,latestSummary]);

  function update(text: string) {
    const value = text.slice(0, limit);
    setDraft(value);
    remember(draftKey, value);
  }

  function prefill(text: string) {
    if (locked || draft) return;
    update(text);
    input.current?.focus();
    const marker = text.search(/【补充(目标|要求)】/);
    if (marker >= 0) requestAnimationFrame(() => input.current?.setSelectionRange(marker, marker + 6));
  }

  async function send(message?:string,staffingGoal?:string) {
    if ((!message && !canSend) || !selected || flight.current || disabled || blockSend || waiting || (message && draft.trim())) return;
    flight.current = true;
    setPending('discuss');
    nearBottom.current = true;
    remember(draftKey, '');
    try {
      if(staffing || staffingGoal) await onDiscuss(message ?? draft.trim(), selected,staffing,staffingGoal);
      else await onDiscuss(message ?? draft.trim(), selected);
      setDraft('');
      setSelection(undefined);
    } catch { /* Keep uncertain sends only in memory. The parent owns request deduplication. */ }
    finally { flight.current = false; setPending(undefined); }
  }

  async function approve() {
    if (!latest || !proposal || savedDraft || hints?.size || disabled || blockApprove || switched || flight.current || draft.trim()) return;
    flight.current = true;
    setPending('approve');
    try { await onApprove(latest.id); }
    catch { /* A failed confirmation leaves the proposal in view. */ }
    finally { flight.current = false; setPending(undefined); }
  }

  async function closeFailed() {
    if (!onCloseFailed || !latest?.canClose || latest.id !== closing || demo || locked || flight.current) return;
    flight.current = true;
    setPending('close');
    try { await onCloseFailed(latest.id); setClosing(undefined); }
    catch { /* Failed requests can be retried with the parent's request ID. */ }
    finally { flight.current = false; setPending(undefined); }
  }

  return <section className="lead-discussion" aria-label="和总策划确定需求">
    <div className="lead-bar">
      <label>总策划
        <select aria-label="选择总策划" value={selected ?? ''} disabled={!selected || locked || !!waiting || !!activeDelivery}
          onChange={e => { const value = e.target.value as TeamMember; setChoice(value); onChoice?.(value); }}>
          {!selected && <option value="">暂无可用助手</option>}
          {available.map(id => <option value={id} key={id} disabled={!!runnable && !runnable.includes(id)}>{getMemberProfile(id).name}
            {runnable && !runnable.includes(id) ? '（待连接）' : ''}</option>)}
        </select>
      </label>
      {latest && !readyCard && !waiting && !activeDelivery && <button type="button" className="team-text lead-roster-link"
        disabled={locked} onClick={()=>setLibrary({})} aria-label="选择岗位方案"><BookMarked size={14}/><span>{staffing?rosterLabel(staffing):'岗位方案'}</span></button>}
      {readyCard ? <button type="button" className="team-text lead-jump"
        onClick={() => { review.current?.scrollIntoView?.({block:'nearest'}); review.current?.focus({preventScroll:true}); }}>
        待你确认 · 查看目标 ↓
      </button> : previousBatch && !switched && !waiting ? <button type="button" className="team-text lead-jump is-ready"
        onClick={()=>onProgress(previousBatch)}>查看上轮汇总</button> :
        <span>{waiting ? '等待总策划回复' : activeDelivery ? '已确认，正在执行' : latest ? '可继续补充要求' : '讨论阶段只读，确认后才开始'}</span>}
      {latest && !savedDraft && hasSavedPlan && onManual && !waiting && !activeDelivery && <button type="button" className="team-text"
        disabled={locked || !!draft.trim()} onClick={onManual} title="单独打开已保存的岗位，不带入当前讨论">使用已存分工</button>}
      {latest && <button type="button" className="team-text lead-export" aria-label="导出讨论纪要" title="导出已载入的讨论、分工、回执和追问，不含未发草稿"
        disabled={locked} onClick={() => {
          setExportError('');
          try { downloadDiscussion(task.title, turns, batches ?? []); }
          catch { setExportError('未能导出讨论纪要，请在网页入口重试。'); }
        }}><Download size={15} /><span>导出纪要</span></button>}
      <button type="button" className="team-text" aria-label="刷新讨论" title="刷新讨论" disabled={locked} onClick={onRefresh}>
        <RefreshCw size={15} />
      </button>
    </div>
    {switched && <div className="team-alert" role="status">
      新总策划不会接收此前的讨论，请在消息中说明要求。切回{getMemberProfile(latest.member).name}可继续原讨论。
    </div>}
    <div className="lead-feed" ref={feed} role="log" aria-label="讨论记录" aria-live="polite"
      onScroll={e => {
        const el = e.currentTarget;
        nearBottom.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
      }}>
      {!latest && <section className="lead-intro">
        <div className="lead-mark"><MessagesSquare size={24} /></div>
        <div><strong>想让总策划帮你完成什么？</strong>
          <p>先和{leadName}说清目标，确认后在这里查看结果。</p>
        </div>
        <button type="button" className="lead-roster-card" aria-label="选择岗位方案" disabled={locked} onClick={()=>setLibrary({})}>
          <i>{staffing?<BookMarked size={20}/>:<Sparkles size={20}/>}</i>
          <span><b>{staffing?rosterLabel(staffing):'交给负责人安排'}</b>
            <small>{staffing?staffing.roles.map(r=>r.name+' · '+(r.member?getMemberProfile(r.member).name:'待安排')).join('　') :
              '按需分工，收齐后汇总。也可以先选一套常用岗位。'}</small>
          </span><em>{staffing?'调整岗位':'设置岗位'}<ArrowRight size={14}/></em>
        </button>
        <div className="lead-quick">
          <button type="button" className="team-text" disabled={locked || !!draft} title="仅填入输入框"
            onClick={()=>prefill(goal+'请拟一份只读分工草案，写清每个岗位的人选、交付和验收要求，由你收齐后解决冲突。等我确认再派发。')}>
            <LayoutList size={14}/>拟一份分工</button>
          {!staffing && <button type="button" className="team-text" disabled={locked || !!draft} title="仅填入输入框"
            onClick={()=>prefill(goal+'请整理成六步工作流能直接采用的目标，列清执行边界、交付物和验收标准。等我确认再开始。')}>
            <ScanSearch size={14}/>逐步验收</button>}
          {hasSavedPlan && onManual && !staffing && <button type="button" className="team-text" disabled={locked || !!draft.trim()} onClick={onManual}>
            使用已存分工 <ArrowRight size={13}/></button>}
          {selected && staffing && isFilled(staffing) && !draft.trim() && <button type="button" className="team-text" disabled={locked}
            onClick={()=>onEdit(staffingPlan(staffing,{roles:[],brief:oldGoal && oldGoal.length<=8000 ? oldGoal : '',
              coordinator:leadRole(selected),parallelism:staffing.parallelism,readOnly:true}))}>直接核对岗位 <ArrowRight size={13}/></button>}
        </div>
        {!!oldGoal && !draft && <button type="button" className="team-text" disabled={locked}
          onClick={() => prefill(oldGoal)}>把事项目标放入输入框 <ArrowRight size={13} /></button>}
      </section>}
      {turns.map(turn => <article key={turn.id} ref={turn === latest ? tail : undefined} className="lead-turn">
        <DiscussionMessages turn={turn}/>
        {turn.status !== 'completed' && <div className="lead-status">
          {turn.status === 'running' ? '正在整理你的要求…' : itemLabel[turn.status] ?? '等待回复'}
        </div>}
        {turn.detail && turn.detail !== turn.reply && <p className="lead-detail">{turn.detail}</p>}
        <TeamTraceDetails item={turn} />
        {turn === latest && turn.canClose && onCloseFailed && (closing !== turn.id
          ? <button type="button" className="subtle-button" disabled={locked || demo} onClick={() => setClosing(turn.id)}>
            结束未启动的讨论</button>
          : <div className="lead-cancel" role="group" aria-label="确认结束讨论">
            <span>总策划还没有领取这条消息。确定结束这次讨论？</span>
            <button type="button" className="subtle-button" disabled={locked} onClick={() => setClosing(undefined)}>取消</button>
            <button type="button" className="ink-button" disabled={locked || demo} onClick={closeFailed}>确认结束</button>
          </div>)}
        {turn.delivery && <DeliveryResult delivery={turn.delivery} control={control ?? {task}}/>}
        {turn === latest && canConfirm && !switched ?
          <section className="lead-confirm" ref={proposalCard}>
            <div tabIndex={-1} ref={review}>
              <DeliveryChoice key={turn.id+JSON.stringify(savedDraft ?? null)} savedDraft={savedDraft} turns={turns} control={control ?? {task}} disabled={disabled}
                arrangement={arrangement} onArrange={arrange} onLibrary={save=>setLibrary({save})}
                leadBlocked={blockSend} unsent={!!draft.trim()} onEdit={onEdit} onAsk={send}>
                {brief => proposal && <section aria-label="待确认分工" className="lead-proposal">
                  <Proposal plan={proposal} compact hints={hints}/>
                  <div className="lead-review">
                    <p>{disconnected?.length ? disconnected.join('、') + ' 待连接，请先检查助手关联。' :
                      proposal.coordinator ? '各岗交齐后，' + proposal.coordinator.name + (proposal.readOnly ? '会只读汇总。' : '会按事项授权汇总。') : '本轮仅交付各岗成果。'}</p>
                    {!savedDraft && brief===proposal.brief && <button className="subtle-button" type="button" disabled={locked || !!draft.trim() || !brief}
                      onClick={()=>onEdit({...proposal,brief})}><PencilLine size={14}/>调整分工</button>}
                    {hints?.size ? <button className="ink-button" type="button" disabled={locked || !!draft.trim() || !brief || brief.length>8000}
                      onClick={()=>onEdit({...proposal,brief,roles:proposal.roles.map(role=>hints.has(role.id)?
                        {id:role.id,name:role.name,duty:role.duty,member:hints.get(role.id)!}:role)})}>按点名调整并核对</button>
                    : !savedDraft && brief===proposal.brief ? <button className="ink-button" type="button" onClick={approve}
                      disabled={disabled || blockApprove || !!draft.trim()}>
                      <Check size={16}/>{pending==='approve'?'正在派发…':'确认分工并派发'}
                    </button> : <button className="ink-button" type="button" disabled={disabled || !!draft.trim() || !brief || brief.length>8000}
                      onClick={()=>savedDraft && brief===proposal.brief ? onManual?.() : onEdit({...proposal,brief})}>
                      {savedDraft && brief===proposal.brief?'核对已存分工':'带新目标核对岗位'}</button>}
                  </div>
                </section>}
              </DeliveryChoice>
            </div>
          </section>
          : turn.proposal && turn.status==='completed' && <details className="lead-previous">
            <summary>{turn.launchedBatchId ? '讨论时的分工草案' : turn.delivery ? '备选分工 · 未派发' : '此前的分工'} · {turn.proposal.roles.length} 个专业岗</summary>
            <div className="lead-proposal"><Proposal plan={turn.proposal} /></div>
          </details>}
        {turn===latest && launched ? <RoleDelivery batch={launched} onProgress={onProgress}
          onSave={control?.rosters ? save=>setLibrary({save}) : undefined}/> : <>
        {turn.launchedBatchId && summaries.get(turn.launchedBatchId) && <section className="lead-final" aria-label="总策划汇总">
          <div className="lead-author"><ClipboardCheck size={16} />总策划汇总</div>
          <ReceiptDocument text={summaries.get(turn.launchedBatchId)!} format="markdown" />
          <footer><CopyDelivery text={summaries.get(turn.launchedBatchId)!}/></footer>
        </section>}
        {turn.launchedBatchId && (!batches || batches.some(batch => batch.id === turn.launchedBatchId)) &&
          <button className="team-text" type="button" onClick={() => onProgress(turn.launchedBatchId)}>查看协作进度 <ArrowRight size={14} /></button>}
        </>}
      </article>)}
    </div>
    {library && <StaffingLibrary projectId={task.projectId} api={control?.rosters} members={available} runnable={runnable}
      initial={library.save} current={preview} onUse={library.save?undefined:arrange} onClose={()=>setLibrary(undefined)}
      onManual={!latest && !staffing && !hasSavedPlan && !draft.trim() && onManual ? ()=>{setLibrary(undefined);onManual();} : undefined}
      onSaved={setSavedName}/>}
    {savedName && <div className="team-success" role="status">已将「{savedName}」存到本项目。
      <button className="team-text" type="button" onClick={()=>setSavedName(undefined)}>知道了</button></div>}
    {issue && <div className="team-alert" role="alert">{issue}</div>}
    {activeDelivery ? <div className="team-delivery-wait">进度会自动更新。可以先关闭，完成后回到这里继续追问。</div> :
    <form className="lead-composer" data-compact={!!(canConfirm && !switched && (proposal || latest.execution) && !draft)}
      onSubmit={e => { e.preventDefault(); void send(); }}>
      {canFollowUp && <aside className="lead-prompts" aria-label="追问建议">
        <button type="button" disabled={locked} onClick={() => prefill('保留主要目标和关键限制，怎样把范围缩到一次就能验收？请列出保留、删减和一条最短验证路径。只讨论，不派发。')}>缩小范围</button>
        <button type="button" disabled={locked} onClick={() => prefill('请把刚才的方案转成一份可逐项核对的验收清单，写明预期结果和失败条件。暂不派发。')}>列验收清单</button>
        {proposal && <button type="button" disabled={locked} onClick={() => prefill('请调整这份草案，保留已有约束，具体修改为【补充要求】。等我确认后再派发。')}>调整草案</button>}
      </aside>}
      {projectDraft && !draft && !waiting && !activeDelivery && projectDraft.length<=limit && !sensitive.test(projectDraft) &&
        <button type="button" className="team-text lead-copy" disabled={locked} onClick={()=>prefill(projectDraft)}
          title="仅复制文字，保留项目对话原稿，等你点发送">带入项目对话草稿 <ArrowRight size={13}/></button>}
      <textarea ref={input} value={draft} rows={2} maxLength={limit} aria-label="给总策划的消息"
        readOnly={locked} onChange={e => update(e.target.value)}
        placeholder={latest ? '补充要求，或告诉总策划哪里需要调整…' : '描述本轮目标、限制和希望收到的成果…'}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          void send();
        }} />
      <div>
        <span>{placeholder ? '请替换括号里的文字' : draft.length >= limit - 100 ? draft.length + ' / ' + limit :
          staffing?'带入 '+staffing.roles.length+' 岗 · 只发给总策划':'只发给总策划'}</span>
        <span>Shift + Enter 换行</span>
        {draft && !locked && <button type="button" className="team-text" onClick={() => { update(''); input.current?.focus(); }}>清空</button>}
        <button type="submit" className="ink-button" disabled={!canSend}><ArrowUp size={15} />
          {pending === 'discuss' ? '发送中…' : waiting ? '等待回复' : '发给总策划'}
        </button>
      </div>
    </form>}
  </section>;
}
