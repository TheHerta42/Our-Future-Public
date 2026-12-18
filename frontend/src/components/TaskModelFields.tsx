import { useEffect, useState } from 'react';
import type { ModelCapabilityOptions } from '../api/hubAdapter';
import { getMemberProfile, isWorkBuddyMember } from '../constants/members';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
import { isReasoningLevel, type AssistantMemberId, type TaskMemberEfforts, type ReasoningLevel, type RunnerModelCapabilities,
  type TaskMemberModels, type SaveTaskModel } from '../types/hub';
import { ReasoningSelect } from './ReasoningSelect';
import './TaskModelFields.css';

export type LoadModelCapabilities = (
  member: AssistantMemberId, options?: ModelCapabilityOptions,
) => Promise<RunnerModelCapabilities | null>;
export type { SaveTaskModel } from '../types/hub';

export function readTaskEfforts(form: HTMLFormElement, members: AssistantMemberId[]): TaskMemberEfforts {
  const values = new FormData(form);
  const choices: TaskMemberEfforts = {};
  for (const member of members) {
    const value = values.get(`effort-${member}`);
    if (isReasoningLevel(value)) choices[member] = value;
  }
  return choices;
}

export function readTaskModels(form: HTMLFormElement, members: AssistantMemberId[]): TaskMemberModels {
  const values = new FormData(form);
  const models: TaskMemberModels = {};
  for (const member of members) {
    const value = values.get(`model-${member}`);
    if (typeof value === 'string' && value) models[member] = value;
  }
  return models;
}

interface ModelFieldsProps {
  members: AssistantMemberId[];
  load?: LoadModelCapabilities;
  submittedModels?: TaskMemberModels;
  submittedEfforts?: TaskMemberEfforts;
  busy: boolean;
  geminiSlot?: ModelCapabilityOptions['geminiSlot'];
  recoverDesktop?: boolean;
}

interface MemberFieldProps extends Omit<ModelFieldsProps, 'members'> {
  member: AssistantMemberId;
  savedModel?: string;
  savedEffort?: ReasoningLevel;
  onSave?: SaveTaskModel;
}

function MemberModelField({ member, load, submittedModels, submittedEfforts, savedEffort, busy, geminiSlot, savedModel = '', onSave, recoverDesktop }: MemberFieldProps) {
  const [search,setSearch] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [draftEffort, setDraftEffort] = useState<ReasoningLevel | null>();
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error?: string; saved?: string } | null>(null);
  const [response, setResponse] = useState<{
    load: LoadModelCapabilities; attempt: number; capabilities: RunnerModelCapabilities | null; failed: boolean;
  }>();
  const readOnly = submittedModels !== undefined;
  useEffect(() => {
    if (!load || readOnly) return;
    const controller = new AbortController();
    const { signal } = controller;
    const options = { signal, ...(attempt>0 && {refresh:true}), ...(member === 'gemini' && geminiSlot && { geminiSlot }) };
    void load(member, options).then(capabilities => {
      // A background probe may only see a minimized window. Once the user
      // opens the model list, try one explicit window preparation if needed.
      if (recoverDesktop && attempt===0 && isWorkBuddyMember(member) && !signal.aborted &&
          capabilities?.managed && !capabilities.probed && capabilities.authStatus !== 'login_required') {
        return load(member,{...options,refresh:true});
      }
      return capabilities;
    }).then(capabilities => {
      if (!signal.aborted) setResponse({ load, attempt, capabilities, failed: false });
    }).catch(() => {
      if (!signal.aborted) setResponse({ load, attempt, capabilities: null, failed: true });
    });
    return () => controller.abort();
  }, [attempt, geminiSlot, load, member, readOnly, recoverDesktop]);

  const current = response?.load === load && response?.attempt === attempt ? response : undefined;
  const caps = current?.capabilities;
  const candidates = caps?.managed && caps.switchSupported && caps.probed ? caps.candidates ?? [] : [];
  const { name: memberName, engineLabel } = getMemberProfile(member);
  const fixedModel = submittedModels?.[member];
  const selected = readOnly ? fixedModel ?? '' : draft ?? savedModel;
  const effort = readOnly ? submittedEfforts?.[member] : draftEffort === undefined ? savedEffort : draftEffort;
  const changed = selected !== savedModel || (effort ?? null) !== (savedEffort ?? null);
  const filterable = !readOnly && candidates.length > 6;
  const keyword = filterable ? search.trim().toLowerCase() : '';
  const matches = keyword ? candidates.filter(model => modelIdLabel(model).toLowerCase().includes(keyword)) : candidates;
  const missing = !readOnly && !!selected && current && caps?.probed && !candidates.includes(selected);
  const locked = busy || saving || readOnly;
  const retryable = !locked && load && current && (current.failed || (caps?.managed && !caps.probed));
  const availabilityNote = modelAvailabilityNote(caps);
  const showAvailabilityNote = !readOnly && !candidates.length && availabilityNote &&
    (member === 'gemini' || isWorkBuddyMember(member));
  let defaultLabel = '客户端默认';
  if (caps?.note === 'native_model_selection_unverified') defaultLabel = '跟随原生客户端默认模型';
  else if (member === 'gemini' && caps?.defaultModel) defaultLabel = `跟随网页 · ${modelIdLabel(caps.defaultModel)}`;
  else if (caps?.defaultModel) defaultLabel += `（${modelIdLabel(caps.defaultModel)}）`;
  else if (!readOnly && load && !current) defaultLabel += '（读取中…）';
  else if (caps?.authStatus === 'login_required') defaultLabel += '（待登录）';
  else if (retryable) defaultLabel += '（列表暂不可用）';
  else if (!readOnly && !candidates.length) defaultLabel += '（暂无可选模型）';

  async function save() {
    if (!onSave || saving || !changed) return;
    setSaving(true);
    setFeedback(null);
    try {
      if (effort || savedEffort) await onSave(member, selected || null, effort ?? null);
      else await onSave(member, selected || null);
      setFeedback({saved: selected});
      setDraft(null);
      setDraftEffort(undefined);
    } catch (cause) {
      setFeedback({ error: cause instanceof Error ? cause.message : '模型未能保存，请重试。' });
    } finally {
      setSaving(false);
    }
  }

  return <div className={`task-model-row${(caps?.reasoning?.length || effort || showAvailabilityNote || filterable || missing) ? ' task-model-row-with-note' : ''}`}
    data-desktop={isWorkBuddyMember(member) || undefined}>
    <label>
      <span>{isWorkBuddyMember(member)
        ? <>{engineLabel}<small>{member === 'workbuddy' ? '国内版' : '国际版'}</small></>
        : memberName}</span>
      <select name={`model-${member}`} aria-label={`${memberName}的事项默认模型`}
        value={selected} onChange={event => {
          setDraft(event.target.value);
          setDraftEffort(event.target.value === savedModel ? undefined : null);
          setFeedback(null);
        }}
        title={availabilityNote} disabled={locked || (!candidates.length && !savedModel && !selected)}>
        <option value="">{defaultLabel}</option>
        {savedModel && !matches.includes(savedModel) && <option value={savedModel}>{modelIdLabel(savedModel)}</option>}
        {selected && selected !== savedModel && !matches.includes(selected) && <option value={selected}>{modelIdLabel(selected)}</option>}
        {matches.map(model => <option key={model} value={model}>{modelIdLabel(model)}</option>)}
      </select>
    </label>
    {retryable && <button type="button" className="ghost-link-btn" aria-label={`重新读取${memberName}的模型`}
      onClick={() => setAttempt(prev => prev + 1)}>重试</button>}
    {!retryable && current && !readOnly && load && <button type="button" className="ghost-link-btn"
      aria-label={`刷新${memberName}的模型`} disabled={locked} onClick={() => setAttempt(prev => prev+1)}>刷新</button>}
    {filterable && <div className="task-model-search">
      <input type="search" aria-label={`搜索${memberName}的模型`} value={search} placeholder={`搜索 ${candidates.length} 个模型`}
        disabled={locked} onKeyDown={e=>{if(e.key==='Enter') e.preventDefault();}} onChange={e=>setSearch(e.target.value)}/>
      <span aria-live="polite">{keyword ? `匹配 ${matches.length} 项` : '可按名称筛选'}</span>
    </div>}
    <ReasoningSelect member={member} model={selected} caps={caps} name={`effort-${member}`} value={effort}
      disabled={locked} onChange={next => {setDraftEffort(next);setFeedback(null);}}/>
    {onSave && changed && <button type="button" className="subtle-button"
      disabled={locked} onClick={() => void save()} aria-label={`保存${memberName}的事项默认模型`}>{saving ? '保存中…' : '保存'}</button>}
    {feedback?.saved !== undefined && savedModel === feedback.saved && <span role="status">已保存</span>}
    {feedback?.error && <span role="alert">{feedback.error}</span>}
    {missing && <p className="task-model-note">当前列表里没有之前选的模型。可以改选其他模型或恢复客户端默认。</p>}
    {showAvailabilityNote && <p className="task-model-note">{availabilityNote}</p>}
  </div>;
}

export function TaskModelFields({ members, geminiSlot, ...props }: ModelFieldsProps) {
  return <fieldset className="task-model-fields">
    <legend>事项默认模型</legend>
    {members.map(member => member === 'gemini'
      ? <MemberModelField key={`gemini-${geminiSlot ?? 'active'}`} member={member} geminiSlot={geminiSlot} {...props} />
      : <MemberModelField key={member} member={member} {...props} />)}
  </fieldset>;
}

export function CreationModelFields(props:ModelFieldsProps) {
  const [visited,setVisited]=useState(false);
  const submitted=props.submittedModels!==undefined;
  return <details className="creation-models" open={submitted?true:undefined}
    onToggle={event=>{if(event.currentTarget.open) setVisited(true);}}>
    <summary>事项默认模型</summary>
    {(visited || submitted) && <TaskModelFields {...props} recoverDesktop/>}
  </details>;
}

export function TaskModelEditor({ members, models = {}, efforts = {}, load, onSave, geminiSlot }: {
  members: AssistantMemberId[]; models?: TaskMemberModels; efforts?: TaskMemberEfforts; load?: LoadModelCapabilities; onSave?: SaveTaskModel;
  geminiSlot?: ModelCapabilityOptions['geminiSlot'];
}) {
  const [visited, setVisited] = useState(false);
  return <details id="task-default-models" className="task-models-summary"
    onToggle={event => { if (event.currentTarget.open) setVisited(true); }}>
    <summary>事项默认模型</summary>
    {visited && <div className="task-model-editor">
      {onSave && <p>保存后用于这位助手的后续派发。已受阻的交办可在保存后重试。</p>}
      {members.map(member => <MemberModelField key={member} member={member} load={load} busy={false} recoverDesktop
        geminiSlot={member === 'gemini' ? geminiSlot : undefined}
        savedModel={models[member]} savedEffort={efforts[member]} submittedEfforts={efforts}
        submittedModels={onSave ? undefined : models} onSave={onSave} />)}
    </div>}
  </details>;
}
