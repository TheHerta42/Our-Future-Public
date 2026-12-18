import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft, ArrowRight, BookMarked, Check, ChevronRight, Download, History, Layers3, Link2, Plus, RefreshCw, Send, ShieldCheck, Trash2, Users, X,
} from 'lucide-react';
import { getMemberProfile } from '../constants/members';
import { teamLink } from '../lib/teamLink';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
import type { RunnerModelCapabilities } from '../types/hub';
import { effortNames, ReasoningSelect } from './ReasoningSelect';
import type { TeamAction, TeamBatch, TeamMember, TeamPanelProps, TeamPlan, TeamRole } from '../types/team';
import {
  allRoles, sampleReviewPlan, batchLabel, batchTime, blankPlan, checkRoles, cleanPlan, downloadTeamReport, festivalPlan,
  itemLabel, leadRole, TEAM_MEMBERS,
} from './TeamPlan';
import './TeamPanel.css';
import { LeadDiscussion } from './LeadDiscussion';
import { positionsFrom, StaffingLibrary } from './StaffingLibrary';
import type {Staffing} from '../types/team';
import { deliveryEnded } from '../types/team';
import { ReceiptDocument } from './ReceiptDocument';
import { TeamInspector, TeamEvidence, TeamTraceDetails, useTeamCheck } from './TeamInspector';

type Catalog = Record<string, RunnerModelCapabilities | null | undefined>;

function RoleEditor({ role, isLead, available, ui, update, remove, canRemove, disabled, readOnly }: {
  readOnly?: boolean;
  role: TeamRole; isLead: boolean; available: TeamMember[]; ui: TeamPanelProps;
  update: (role: TeamRole) => void; remove: () => void; canRemove: boolean; disabled: boolean;
}) {
  const [catalog, setCatalog] = useState<Catalog>({});
  const [advanced, setAdvanced] = useState(false);
  const { loadModels, task, demo, runnableMembers } = ui;
  const member = role.member;
  const slot = member === 'gemini' ? task.geminiSlot ?? undefined : undefined;
  const key = member + '/' + (slot ?? '');
  const current = catalog[key];
  const candidates = current?.managed && current.probed && current.switchSupported
    ? (current.candidates ?? []).filter(model => model !== 'default') : [];
  const needsLoad = advanced && !demo && !!loadModels && current === undefined;
  useEffect(() => {
    if (!needsLoad || !loadModels) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (response: RunnerModelCapabilities | null) => {
      if (!signal.aborted) setCatalog(old => ({ ...old, [key]: response }));
    };
    void loadModels(member, { signal, ...(slot && { geminiSlot: slot }) }).then(finish, () => finish(null));
    return () => controller.abort();
  }, [loadModels, key, member, slot, needsLoad]);
  const profile = getMemberProfile(member);
  const choices = available.filter(id => (isLead && !readOnly) || id !== 'antigravity');
  const missing = !choices.includes(member);
  const unknown = role.model && role.model !== 'default' && !candidates.includes(role.model);
  const saved = task.memberModels?.[member];
  const note = needsLoad ? '正在读取可用模型…' : modelAvailabilityNote(current) ??
    (current === null ? '读取模型失败，可沿用事项设置。' : '');
  return <fieldset className="team-editor" disabled={disabled}>
    <div className="team-row">
      <strong>{isLead ? '汇总岗位' : '专业岗位'}</strong>
      {!isLead && <button type="button" className="team-text team-remove"
        onClick={remove} disabled={!canRemove}><Trash2 size={13} />移除岗位</button>}
    </div>
    <div className="team-fields">
      <label>岗位名称
        <input value={role.name} maxLength={40} placeholder="例如，关卡设计"
          onChange={e => update({ ...role, name: e.target.value })} />
      </label>
      <label>负责助手
        <select aria-label="负责助手" value={member} onChange={e => {
          const next = e.target.value as TeamMember;
          if (next !== member) update({ id: role.id, name: role.name, duty: role.duty, member: next });
        }}>
          {missing && <option disabled value={member}>{profile.name}（不可用）</option>}
          {choices.map(id => <option key={id} value={id} disabled={!!runnableMembers && !runnableMembers.includes(id)}>{getMemberProfile(id).name}
            {runnableMembers && !runnableMembers.includes(id) ? '（待连接）' : ''}</option>)}
        </select>
      </label>
    </div>
    <label>{isLead ? '汇总要求' : '岗位职责'}
      <textarea rows={4} maxLength={2000} placeholder="写清楚要解决的问题、交付物和验收标准。"
        value={role.duty} onChange={e => update({ ...role, duty: e.target.value })} />
    </label>
    <button type="button" className="team-advanced" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
      <ChevronRight size={15} />模型{member !== 'gemini' && '与思考强度'}
      <span>{role.model ? role.model === 'default' ? '客户端默认' : modelIdLabel(role.model) : '沿用事项'}
        {role.effort && ' · ' + effortNames[role.effort]}</span>
    </button>
    {advanced && <>
      <div className="team-fields">
        <label>岗位模型
          <select aria-label="岗位模型" value={role.model ?? ''}
            onChange={e => update({ ...role, model: e.target.value || undefined, effort: undefined })}>
            <option value="">沿用事项{saved ? '（' + modelIdLabel(saved) + '）' : ''}</option>
            <option value="default">客户端默认</option>
            {unknown && <option value={role.model} disabled>{modelIdLabel(role.model!)}（待确认）</option>}
            {candidates.map(model => <option key={model} value={model}>{modelIdLabel(model)}</option>)}
          </select>
        </label>
        <ReasoningSelect member={member} ariaLabel="思考强度" caps={current}
          model={role.model === 'default' ? null : role.model || saved}
          inherit={role.model ? undefined : task.memberEfforts?.[member]} value={role.effort}
          onChange={effort => update({ ...role, effort: effort ?? undefined })}/>
      </div>
      {note && <div className="team-muted">{note} {!needsLoad && loadModels &&
        <button type="button" className="team-text" onClick={() => setCatalog(old => ({ ...old, [key]: undefined }))}>重新读取</button>}</div>}
    </>}
    <div className="team-muted">{isLead ? (readOnly ? '收齐各岗交付后只读汇总，不修改项目。' : '等所有选中岗位交付后再汇总。项目修改沿用事项已有授权。')
      : '专业岗只读项目文件，独立提交成果和证据。本机Antigravity仅可担任汇总岗位。'}</div>
  </fieldset>;
}

function TeamResults({ batch, select, setSelect, onOpen }: {
  onOpen?: TeamPanelProps['onOpenEvidence'];
  batch: TeamBatch; select: string[]; setSelect: (ids: string[]) => void;
}) {
  const completed = batch.items.filter(item => item.status === 'completed').length;
  const workers = batch.items.filter(item => !item.coordinator);
  const lead = batch.items.find(item => item.coordinator);
  const delivered = workers.filter(item => item.status === 'completed').length;
  const claims = workers.filter(item => item.claimCount).length;
  const evidence = new Set(batch.items.flatMap(item => item.evidenceIds ?? [])).size;
  return <>
    <div className="team-progress-row">
      <strong>{batchLabel[batch.status]}</strong>
      <progress value={completed} max={batch.items.length || 1} aria-label="已交付岗位" />
      <span>{completed} / {batch.items.length} 已完成</span>
    </div>
    <div className="team-metrics">
      {workers.every(item => item.claimCount !== undefined) && <span>专岗领取 <b>{claims}/{workers.length}</b></span>}
      <span>专岗交付 <b>{delivered}/{workers.length}</b></span>
      {lead && <span>汇总 <b>{lead.status === 'waiting_dependencies' ? '收齐后启动' : itemLabel[lead.status] ?? '待核对'}</b></span>}
      <span>证据 <b>{evidence} 份</b></span>
      {batch.readOnly && <span><ShieldCheck size={14} />全员只读</span>}
    </div>
    <p className="team-brief">{batch.brief}</p>
    {batch.status === 'attention' && <p className="team-warning">有岗位需要处理。请到事项时间线核对失败、审批或待拍板的交办，处理后再刷新进度。</p>}
    <div className="team-row">
      <strong>各岗交付</strong>
      <button type="button" className="team-text"
        onClick={() => setSelect(select.length === workers.length ? [] : workers.map(item => item.id))}>
        {select.length === workers.length ? '取消全选' : '全选专岗'}
      </button>
    </div>
    {[...batch.items].sort((a,b) => batch.status === 'completed' ? Number(b.coordinator) - Number(a.coordinator) : 0).map(item => (
      <div key={item.handoffId} className={'team-result' + (item.coordinator ? ' is-lead' : '')}>
        {item.coordinator ? <Layers3 size={16} /> :
          <input type="checkbox" aria-label={'续做' + item.name} checked={select.includes(item.id)}
            onChange={e => setSelect(e.target.checked ? [...select, item.id] : select.filter(id => id !== item.id))} />}
        <details key={item.coordinator ? item.status : item.id} open={item.coordinator && item.status === 'completed' ? true : undefined}>
          <summary>
            <span className="team-result-title"><ChevronRight size={14} /><strong>{item.name}</strong>
              <span>{getMemberProfile(item.member).name}{item.coordinator && ' · 汇总'}</span></span>
            <span className={'team-state is-' + item.status}>{itemLabel[item.status] ?? '待核对'}</span>
          </summary>
          <p className="team-muted">{item.duty}</p>
          {item.summary && item.summary !== item.result && <p>{item.summary}</p>}
          {item.result && <div className="team-result-body"><ReceiptDocument text={item.result} format="markdown" /></div>}
          {!item.result && !item.summary && <p className="team-muted">{item.status === 'completed' ? '暂无文字回执。' : '尚未交付。'}</p>}
          <TeamEvidence item={item} onOpen={onOpen} />
          <TeamTraceDetails item={item} />
        </details>
      </div>
    ))}
  </>;
}

export function TeamPanel(ui: TeamPanelProps) {
  const { task, data, demo, members, runnableMembers, onSubmit, onClose, onRefresh, busy, error, launchBlocked } = ui;
  const available = TEAM_MEMBERS.filter(id => !members || members.includes(id));
  const leads = available.filter(id => id !== 'antigravity');
  const connectedLeads = leads.filter(id => !runnableMembers || runnableMembers.includes(id));
  const first = connectedLeads.find(id => task.currentOwner===id) ?? connectedLeads[0] ?? leads[0] ?? 'codex';
  const turns = data.turns ?? [];
  const latest = turns.at(-1);
  const discussing = latest && !['completed', 'cancelled', 'superseded'].includes(latest.status);
  const [plan, setPlan] = useState<TeamPlan>(() => data.plan ?? (ui.onPlanning ? blankPlan(first) : festivalPlan(first)));
  const [focusId, setFocusId] = useState(plan.roles[0]?.id);
  const [included, setIncluded] = useState(() => plan.roles.map(role => role.id));
  const [specialistsOnly, setSpecialistsOnly] = useState(false);
  const [results, setResults] = useState(() => !!ui.initialBatchId || (data.batches[0]?.inputVersion === task.currentVersion &&
    (!ui.onPlanning || latest?.launchedBatchId!==data.batches[0]?.id) &&
    ['active', 'attention'].includes(data.batches[0]?.status)));
  const [chat, setChat] = useState(() => !!ui.onPlanning && !results);
  const [batchId, setBatchId] = useState(ui.initialBatchId ?? '');
  const [copyState, setCopyState] = useState<'copied'|'manual'>();
  const [redo, setRedo] = useState<{ batchId: string; ids: string[] }>({ batchId: '', ids: [] });
  const [pending, setPending] = useState<TeamAction>();
  const [warning, setWarning] = useState('');
  const [notice, setNotice] = useState('');
  const [toSave,setToSave]=useState<Staffing>();
  const [dirty, setDirty] = useState(false);
  const [editingTurn, setEditingTurn] = useState<string>();
  const [leadChoice, setLeadChoice] = useState<TeamMember>();
  const [confirm, setConfirm] = useState<{ text: string; ok: () => void }>();
  const body = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const spareLead = useRef<TeamRole | undefined>(undefined);
  const locked = busy || !!pending;
  const batch = batchId ? data.batches.find(item => item.id === batchId) : data.batches[0];
  const link = ui.linkBase && (chat || (results && batch)) ?
    teamLink(ui.linkBase,task,!chat && results ? batch?.id : undefined) : undefined;
  useEffect(() => { setCopyState(undefined); }, [link]);
  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = setTimeout(() => setCopyState(undefined), 2200);
    return () => clearTimeout(timer);
  }, [copyState]);
  const selected = redo.batchId === batch?.id ? redo.ids : [];
  const focused = allRoles(plan).find(role => role.id === focusId) ?? plan.roles[0];
  const used = plan.roles.filter(role => included.includes(role.id));
  const partial = used.length < plan.roles.length;
  const skipLead = partial || specialistsOnly;
  const manual = [...used, ...(!skipLead && plan.coordinator ? [plan.coordinator] : [])].map(role => role.member);
  const waiting = [...new Set(manual)]
    .filter(member => runnableMembers && !runnableMembers.includes(member));
  const active = data.batches.some(item => item.inputVersion === task.currentVersion &&
    (item.status === 'active' || item.status === 'attention'));
  const selectedLead = [leadChoice, latest?.member, first].find((id): id is TeamMember => !!id && id !== 'antigravity' && available.includes(id));
  const isExecuting=(!!latest?.delivery && !deliveryEnded(latest.delivery)) ||
    !!data.batches.find(b=>b.id===latest?.launchedBatchId && (b.status==='active' || b.status==='attention'));
  const savedDraft=latest && latest.id===data.savedTurnId ? data.plan ?? undefined : undefined;
  const proposal = latest?.status === 'completed' && !latest.delivery && !latest.launchedBatchId && latest.member === selectedLead ? savedDraft ?? latest.proposal : undefined;
  const recipients = proposal ? allRoles(proposal).map(r => r.member) : [];
  const leadIds = selectedLead ? [selectedLead] : [];
  // A person removed from the project must not prevent the lead from
  // receiving a revision request. Approval still requires every recipient.
  const targets = chat ? [...leadIds, ...recipients.filter(id=>available.includes(id))] : manual;
  const lockedReadOnly = !!editingTurn;
  const readOnly = chat || !!plan.readOnly || skipLead || !plan.coordinator;
  const status = useTeamCheck(ui, (!chat && results) || (chat && isExecuting) ? [] : targets, readOnly ? targets : used.map(r => r.member));
  const stale = editingTurn && (latest?.id !== editingTurn || latest.launchedBatchId || latest.delivery || latest.status!=='completed');
  const phase = results || (chat && (latest?.delivery || latest?.launchedBatchId)) ? 3 :
    !chat || (latest?.status==='completed' && latest.member===selectedLead && (proposal || latest.execution)) ? 2 : 1;
  const blocked = launchBlocked || (!chat && stale ? '讨论已更新，请回到讨论页核对最新草案。' : '') ||
    (isExecuting ? '请等待上轮执行结束。' : '') || (!chat && discussing ? '请先在总策划讨论中处理本轮消息。' : '') || (active ? '当前还有未结束的专业协作，请先查看协作进度。' : '');

  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);

  function change(next: TeamPlan) {
    setPlan(next);
    setDirty(true);
    setConfirm(undefined);
    setWarning('');
    setNotice('');
  }

  function switchTab(toResults: boolean) {
    setChat(false);
    setResults(toResults);
    setWarning('');
    setNotice('');
    setConfirm(undefined);
    if (body.current) body.current.scrollTop = 0;
  }

  function openDiscussion() {
    if (locked) return;
    const show = () => {
      setConfirm(undefined);
      setChat(true);
      setResults(false);
      setEditingTurn(undefined);
      if (dirty) {
        const saved = data.plan ?? blankPlan(first);
        setPlan(saved);
        setIncluded(saved.roles.map(r=>r.id));
        setFocusId(saved.roles[0].id);
        setSpecialistsOnly(false);
        setDirty(false);
      }
    };
    if (dirty) setConfirm({ text:'分工尚未保存。放弃这次编辑，回到讨论？', ok:show });
    else show();
  }

  function close() {
    if (locked) return;
    if (dirty) setConfirm({ text: '本次改动还没保存，确定放弃并关闭吗？', ok: onClose });
    else onClose();
  }

  function handleKey(e: KeyboardEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (confirm) setConfirm(undefined);
      else close();
    } else if (e.key === 'Tab') {
      const nodes = [...e.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled,input:enabled,select:enabled,textarea:enabled,summary',
      )];
      const from = e.shiftKey ? nodes[0] : nodes.at(-1);
      const to = e.shiftKey ? nodes.at(-1) : nodes[0];
      if (from === document.activeElement) { e.preventDefault(); to?.focus(); }
    }
  }

  function replace(next: TeamPlan, ids = next.roles.map(role => role.id), only = false, turnId?: string) {
    const apply = () => {
      switchTab(false);
      spareLead.current = undefined;
      setEditingTurn(turnId);
      change(next);
      setIncluded(ids);
      setSpecialistsOnly(only);
      setFocusId(ids[0] ?? next.roles[0].id);
    };
    if (dirty || (data.plan && !results && !chat)) setConfirm({ text: '将替换编辑区的分工。确认后仍需手动保存或启动。', ok: apply });
    else apply();
  }

  function template(next:TeamPlan) {
    if (!editingTurn) return replace(next);
    replace({...next, brief:plan.brief, readOnly:true, coordinator:next.coordinator ?? plan.coordinator},undefined,false,editingTurn);
  }

  function newRoster() {
    const lead=selectedLead ?? first;
    return {...blankPlan(lead),readOnly:true,coordinator:leadRole(lead)};
  }

  function openSaved() {
    const next=data.plan ?? newRoster();
    setPlan(next);
    setEditingTurn(data.savedTurnId);
    setFocusId(next.roles[0].id);
    setIncluded(next.roles.map(role=>role.id));
    setSpecialistsOnly(false);
    spareLead.current=undefined;
    setDirty(false);
    switchTab(false);
  }

  function reuse(previous: TeamBatch) {
    const priorRoles = previous.items.filter(role => !role.coordinator);
    const current = plan.roles;
    const roles = [...current];
    for (const item of priorRoles.filter(role => selected.includes(role.id))) {
      const at = roles.findIndex(role => role.id === item.id);
      if (at < 0) roles.push(item);
      else roles[at] = item;
    }
    const picked = roles.filter(role => selected.includes(role.id));
    if (roles.length > 16) {
      setWarning('最多设置 16 个专业岗位。请先移除不用的职位，再从历史批次续做。');
      return;
    }
    const next = cleanPlan({ ...plan, roles, brief: previous.brief, readOnly: previous.readOnly || plan.readOnly });
    replace(next, picked.map(role => role.id), true);
  }

  function updateRole(next: TeamRole) {
    change(next.id === plan.coordinator?.id ? { ...plan, coordinator: next }
      : { ...plan, roles: plan.roles.map(role => role.id === next.id ? next : role) });
  }

  function removeRole() {
    const roles = plan.roles.filter(role => role.id !== focused.id);
    change({ ...plan, roles });
    setIncluded(included.filter(id => id !== focused.id));
    setFocusId(roles[0].id);
  }

  function addRole() {
    const role = blankPlan(first).roles[0];
    change({ ...plan, roles: [...plan.roles, role] });
    setFocusId(role.id);
    setIncluded([...included, role.id]);
  }

  function toggleLead(enabled: boolean) {
    setSpecialistsOnly(false);
    if (enabled && plan.coordinator) { setFocusId(plan.coordinator.id); return; }
    if (!enabled) spareLead.current = plan.coordinator ?? undefined;
    const lead = spareLead.current ?? leadRole(first);
    const coordinator = enabled ? { ...lead, id: plan.roles.some(role => role.id === lead.id) ? crypto.randomUUID() : lead.id } : null;
    change({ ...plan, coordinator });
    setFocusId(coordinator?.id ?? plan.roles[0].id);
  }

  async function submit(action: TeamAction) {
    if (locked || demo || (action === 'launch' && (blocked || status.blocked(manual)))) return;
    setConfirm(undefined);
    setNotice('');
    const clean = cleanPlan(plan);
    const problem = checkRoles(clean, available);
    if (problem) { setFocusId(problem.role.id); setWarning(problem.message); return; }
    if (action === 'launch' && !clean.brief) { setWarning('请填写本轮共同目标。'); return; }
    if (action === 'launch' && !used.length) { setWarning('请至少勾选一个本轮派发的专业岗位。'); return; }
    setWarning('');
    setPending(action);
    try {
      if (action === 'launch' && (editingTurn || ui.check)) await onSubmit(action, clean, skipLead ? used.map(role => role.id) : undefined, editingTurn, status.directory);
      else if (action === 'launch' && skipLead) await onSubmit(action, clean, used.map(role => role.id));
      else if (action === 'save' && editingTurn) await onSubmit(action, clean, undefined, editingTurn);
      else await onSubmit(action, clean);
      setPlan(clean);
      setDirty(false);
      if (action === 'launch') {
        setEditingTurn(undefined);
        setBatchId('');
        setRedo({ batchId: '', ids: [] });
        if (editingTurn && ui.onPlanning) {
          setChat(true);
          setResults(false);
        } else switchTab(true);
      } else setNotice('分工已保存，尚未派发。');
    } catch (cause) {
      setWarning(cause instanceof Error ? cause.message : '操作未确认，请刷新后再试。');
    } finally { setPending(undefined); }
  }

  return createPortal(<div className="modal-backdrop team-backdrop" onMouseDown={e => {
    if (e.target === e.currentTarget) close();
  }}>
    <div role="dialog" aria-modal="true" aria-label="专业协作" className="team-dialog"
      onKeyDown={handleKey} data-testid="team-panel">
      <header className="team-header">
        <div className="team-title"><Users size={18} /><strong>专业协作</strong><span>{task.title}</span></div>
        {ui.onPlanning ? <>
          <ol className="team-steps" aria-label="专业协作阶段">
            {['明确需求','确认方案','执行与交付'].map((label,i)=><li key={label} aria-current={phase===i+1?'step':undefined}
              data-done={phase>i+1}><span>{phase>i+1?<Check size={12}/>:i+1}</span>{label}</li>)}
          </ol>
          <div className="team-tools">
            {!chat && <button className="team-text" type="button" onClick={openDiscussion} disabled={locked}>
              <ArrowLeft size={14}/>返回讨论</button>}
            {!results && data.batches.length>0 && <button type="button" className="team-close" aria-label="查看岗位交付记录" title="查看岗位交付记录"
              onClick={()=>{setBatchId('');switchTab(true);}} disabled={locked || dirty}><History size={17}/></button>}
          </div>
        </> : <div className="team-tabs">
          <button type="button" aria-pressed={!results} disabled={locked} onClick={() => switchTab(false)}>团队分工</button>
          <button type="button" aria-pressed={results} disabled={locked} onClick={() => switchTab(true)}>协作进度</button>
        </div>}
        {link && <button type="button" className="team-close team-link" aria-label="复制本机协作链接" title="复制本机协作链接，打开时需已有工作台会话"
          onClick={async () => {
            try { await navigator.clipboard.writeText(link); setCopyState('copied'); }
            catch { setCopyState('manual'); }
          }}>{copyState === 'copied' ? <Check size={17}/> : <Link2 size={17}/>}</button>}
        <button type="button" ref={closeButton} className="team-close" aria-label="关闭专业协作" onClick={close} disabled={locked}><X size={18} /></button>
      </header>
      {copyState && link && <div role="status" className="team-link-notice">
        {copyState==='copied' ? '已复制本机链接 · 仅在本机已登录的工作台中打开' :
          <><input aria-label="手动复制本机链接" value={link} readOnly onFocus={e=>e.target.select()} />
            <button type="button" className="team-text" onClick={()=>setCopyState(undefined)}>收起</button></>}
      </div>}
      <TeamInspector path={ui.projectDirectory} status={status} readOnly={readOnly} discussion={chat}
        onConnect={ui.onCheckConnections && !locked ? () => {
          if (dirty) setConfirm({text:'分工尚未保存。放弃改动，去检查助手关联？', ok:ui.onCheckConnections!});
          else ui.onCheckConnections!();
        } : undefined} />
      {demo && <div className="team-alert">样例模式可预览和编辑分工。连接本机工作台后才能保存或派发。</div>}
      {chat && ui.onPlanning ? <LeadDiscussion
        batches={data.batches} choice={selectedLead} onChoice={setLeadChoice}
        hasSavedPlan={!!data.plan} savedDraft={savedDraft} onManual={openSaved} projectDraft={ui.projectDraft}
        control={{task,members,runnableMembers,rosters:ui.rosters,bridges:ui.bridges,loadModels:ui.loadModels,
          onOpenDelegation:ui.onOpenDelegation,onTimeline:flow=>flow && ui.onWorkflowProgress ? ui.onWorkflowProgress() : onClose(),
          launch:command=>ui.onPlanning!(command,status.directory)}}
        blockSend={!!selectedLead && !connectedLeads.some(id => id === selectedLead) || status.blocked(leadIds)}
        blockApprove={recipients.some(id=>!available.includes(id) || !!runnableMembers && !runnableMembers.includes(id)) || status.blocked(recipients)}
        task={task} turns={turns} available={leads}
        runnable={runnableMembers} busy={locked} blocked={blocked} demo={demo} error={error}
        onDiscuss={(message,member,staffing,staffingGoal) => ui.onPlanning!({action:'discuss',message,member,
          ...(ui.rosters || staffing || staffingGoal ? {staffing:staffing ?? null} : {}),...(staffingGoal && {staffingGoal}),turnId:latest?.id ?? null}, status.directory)}
        onApprove={async turnId => {
          await ui.onPlanning!({action:'approve',turnId}, status.directory);
          if (latest?.proposal) {
            setPlan(latest.proposal);
            setIncluded(latest.proposal.roles.map(r=>r.id));
            setFocusId(latest.proposal.roles[0].id);
            setSpecialistsOnly(false);
            spareLead.current = undefined;
            setDirty(false);
          }
          setBatchId('');
          setRedo({batchId:'',ids:[]});
        }}
        onCloseFailed={batchId=>ui.onPlanning!({action:'closeFailed',batchId})}
        onRefresh={()=>{status.retry();onRefresh();}} onEdit={draft=>replace(draft,undefined,false,latest?.id)}
        onProgress={id=>{setBatchId(id ?? latest?.launchedBatchId ?? '');switchTab(true);}} /> : <>
      <div className="team-body" ref={body}>
        {results ? !batch ? <div className="team-empty">{batchId ? <>未找到指定批次，可能已超出最近 20 轮记录。
          {data.batches.length > 0 && <button type="button" className="team-text" onClick={()=>setBatchId('')}>查看最近一轮</button>}</>
          : '暂无岗位交付记录。确认岗位分工后可在这里跟进。'}</div> : <>
          <div className="team-row team-history">
            <select aria-label="选择协作批次" value={batch.id} onChange={e => {
              setBatchId(e.target.value);
              setWarning('');
              setConfirm(undefined);
            }}>
              {data.batches.map((item, index) => <option key={item.id} value={item.id}>
                {index === 0 ? '最近一轮' : '历史记录'} · {batchTime(item)} · {batchLabel[item.status]} · {item.brief.slice(0, 22)}
              </option>)}
            </select>
            {ui.rosters && <button type="button" className="team-text" disabled={locked}
              onClick={()=>setToSave(positionsFrom(batch.items.filter(item=>!item.coordinator),batch.parallelism ?? Math.min(2,batch.items.length)))}>
              <BookMarked size={14}/>存为岗位方案</button>}
            <button type="button" className="subtle-button" disabled={locked} onClick={onRefresh}><RefreshCw size={14} />刷新进度</button>
          </div>
          {batch.status === 'attention' && Array.from(new Set(batch.items.map(i => i.detail).filter(Boolean))).map(detail =>
            <div className="team-warning" key={detail} role="status">{detail}</div>)}
          {batch.canClose && ui.onPlanning && <div className="team-recover">
            <span>本批没有岗位启动或领取。可以结束本批，保留分工和记录。</span>
            <button className="subtle-button" type="button" disabled={locked || demo} onClick={() => setConfirm({
              text:'确定结束这批未启动的交办？不会重新派发。', ok: async () => {
                setConfirm(undefined);
                try {
                  await ui.onPlanning!({action:'closeFailed',batchId:batch.id});
                  setNotice('已结束。请先核对项目目录和助手关联，再发起新讨论。');
                } catch { /* Parent shows the error. */ }
              },
            })}>结束未启动批次</button>
          </div>}
          <TeamResults key={batch.id} batch={batch} onOpen={ui.onOpenEvidence} select={selected} setSelect={ids => setRedo({ batchId: batch.id, ids })} />
        </> : <fieldset disabled={locked} className="team-setup">
          <div className="team-row">
            <label htmlFor="team-target">{editingTurn?'已带入讨论 · ':''}<span>本轮共同目标</span></label>
            <div className="team-links">
              {ui.rosters && <button type="button" className="team-text" onClick={()=>setToSave(positionsFrom(plan.roles,plan.parallelism))}>
                <BookMarked size={14}/>存为岗位方案</button>}
              <button type="button" className="team-text" onClick={() => template(festivalPlan(first))}>社区文化节四岗模板</button>
              <button type="button" className="team-text" onClick={() => template(sampleReviewPlan(first))}>清单应用评审</button>
              <button type="button" className="team-text" onClick={() => template(ui.onPlanning ? newRoster() : blankPlan(first))}>空白分工</button>
            </div>
          </div>
          <textarea id="team-target" aria-label="本轮共同目标" value={plan.brief} maxLength={8000} rows={3} placeholder="为每个岗位说明本轮目标和共同约束。"
            onChange={e => change({ ...plan, brief: e.target.value })} />
          <div className="team-limits">
            <strong>并发上限</strong>
            <div role="group" aria-label="并发上限" className="team-segments">
              {[1, 2, 3, 4, 5, 6, 7, 8].map(count => <button type="button" key={count} aria-label={'并发上限 ' + count}
                aria-pressed={count === plan.parallelism} onClick={() => change({ ...plan, parallelism: count })}>{count}</button>)}
            </div>
            <span className="team-muted">最多 16 个专业岗，另加 1 个汇总岗。Codex可并行，其他助手各自按顺序处理。</span>
          </div>
          <div className="team-grid">
            <div className="team-list">
              <div className="team-row"><strong>本轮派发 {used.length} / {plan.roles.length}</strong>
                <button type="button" className="team-text" disabled={plan.roles.length >= 16} onClick={addRole}><Plus size={14} />添加岗位</button>
              </div>
              {plan.roles.map((role, i) => {
                const name = role.name.trim() || '新岗位 ' + (i + 1);
                return <div className={'team-seat' + (role.id === focused.id ? ' is-selected' : '')} key={role.id}>
                  <input type="checkbox" aria-label={'派发' + name} checked={included.includes(role.id)}
                    onChange={e => setIncluded(e.target.checked ? [...included, role.id] : included.filter(id => id !== role.id))} />
                  <button type="button" aria-pressed={role.id === focused.id} onClick={() => setFocusId(role.id)}>
                    <strong>{name}</strong><span>{getMemberProfile(role.member).name}</span><ChevronRight size={14} />
                  </button>
                </div>;
              })}
              <div className="team-seat team-coordinator">
                <input type="checkbox" aria-label="启用汇总岗位" disabled={partial} checked={!skipLead && !!plan.coordinator} onChange={e => toggleLead(e.target.checked)} />
                {plan.coordinator ? <button type="button" aria-pressed={focused.id === plan.coordinator.id}
                  onClick={() => setFocusId(plan.coordinator!.id)}>
                  <strong>{plan.coordinator.name.trim() || '汇总岗位'}</strong><span>{skipLead ? '本轮跳过' : '交齐后汇总'}</span><ChevronRight size={14} />
                </button> : <button type="button" disabled={partial} onClick={() => toggleLead(true)}>交齐后自动汇总</button>}
              </div>
            </div>
            <RoleEditor role={focused} isLead={focused.id === plan.coordinator?.id} available={available} ui={ui} readOnly={plan.readOnly}
              update={updateRole} remove={removeRole} canRemove={plan.roles.length > 1} disabled={locked} />
          </div>
          <label className="team-readonly">
            <input type="checkbox" checked={readOnly} disabled={lockedReadOnly || skipLead || !plan.coordinator}
              onChange={e => change({ ...plan, readOnly:e.target.checked })} />
            全员只读
            <span>{readOnly ? '仅交回执和证据，不改项目文件。' : '专业岗只读，汇总岗沿用事项授权。'}</span>
          </label>
          {!ui.check && waiting.length > 0 && <p className="team-warning">{waiting.map(member => getMemberProfile(member).name).join('、')}尚未就绪，请检查助手连接。</p>}
        </fieldset>}
      </div>
      {confirm ? <div className="team-alert team-confirm" role="alert">
        <span>{confirm.text}</span>
        <button type="button" className="subtle-button" onClick={() => setConfirm(undefined)}>取消</button>
        <button type="button" className="ink-button" onClick={confirm.ok}>确认</button>
      </div> : <>
        {(warning || error || (!results && blocked)) && <div className="team-alert" role="alert">{warning || error || blocked}</div>}
        {notice && <div className="team-success" role="status"><Check size={15} />{notice}</div>}
        <footer className="team-footer">
          {results ? batch ? <>
            <span className="team-muted">勾选需要续做的岗位，可先修改目标再派发。</span>
            <button type="button" className="subtle-button" onClick={() => {
              try { downloadTeamReport(task.title, batch); }
              catch { setWarning('导出未完成，请使用网页入口重试。'); }
            }}><Download size={14} />导出协作文档</button>
            {ui.onPlanning && !selected.length && batch.status === 'completed' && batch.id === data.batches[0]?.id &&
             turns.some(turn => turn.launchedBatchId === batch.id) ?
              <button type="button" className="ink-button team-continue" disabled={locked} onClick={openDiscussion}>继续讨论 <ArrowRight size={14} /></button>
              : <button type="button" className="ink-button" disabled={!selected.length || locked}
                onClick={() => reuse(batch)}>按选中岗位续做{selected.length ? '（' + selected.length + '）' : ''}</button>}
          </> : <button type="button" className="subtle-button" disabled={locked} onClick={onRefresh}>重新加载记录</button> : <>
            <span className="team-muted">{partial ? '保留全部分工，仅派发选中岗位，本轮不汇总。' :
              specialistsOnly ? '只续做选中岗位。如需再汇总，请勾选汇总岗位。' :
                '保存全部分工并派发勾选岗位。' + (plan.coordinator ? '最后由' + (plan.coordinator.name || '汇总岗') + '汇总。' : '')}</span>
            <button type="button" className="subtle-button" disabled={locked || demo} onClick={() => submit('save')}>{pending === 'save' ? '正在保存…' : '仅保存分工'}</button>
            <button type="button" className="ink-button" disabled={locked || demo || !!blocked || !used.length || status.blocked(manual)}
              onClick={() => submit('launch')}><Send size={14} />{pending === 'launch' ? '正在派发…' : '启动协作'}</button>
          </>}
        </footer>
      </>}
      </>}
      {toSave && ui.rosters && <StaffingLibrary projectId={task.projectId} api={ui.rosters} initial={toSave}
        members={members} runnable={runnableMembers} onClose={()=>setToSave(undefined)}
        onSaved={name=>setNotice('已将「'+name+'」存到本项目。本轮分工不变。')}/>}
    </div>
  </div>, document.body);
}
