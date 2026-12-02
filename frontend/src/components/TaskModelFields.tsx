import { useEffect, useState } from 'react';
import { getMemberProfile } from '../constants/members';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
import type { AssistantMemberId, RunnerModelCapabilities, TaskMemberModels } from '../types/hub';
import './TaskModelFields.css';

export type LoadModelCapabilities = (
  member: AssistantMemberId, options?: { signal?: AbortSignal },
) => Promise<RunnerModelCapabilities | null>;
export type SaveTaskModel = (member: AssistantMemberId, model: string | null) => Promise<void>;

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
  busy: boolean;
}

interface MemberFieldProps extends Omit<ModelFieldsProps, 'members'> {
  member: AssistantMemberId;
  savedModel?: string;
  onSave?: SaveTaskModel;
}

function MemberModelField({ member, load, submittedModels, busy, savedModel = '', onSave }: MemberFieldProps) {
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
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
    void load(member, { signal }).then(capabilities => {
      if (!signal.aborted) setResponse({ load, attempt, capabilities, failed: false });
    }).catch(() => {
      if (!signal.aborted) setResponse({ load, attempt, capabilities: null, failed: true });
    });
    return () => controller.abort();
  }, [attempt, load, member, readOnly]);

  const current = response?.load === load && response?.attempt === attempt ? response : undefined;
  const caps = current?.capabilities;
  const candidates = caps?.managed && caps.switchSupported && caps.probed ? caps.candidates ?? [] : [];
  const memberName = getMemberProfile(member).name;
  const fixedModel = submittedModels?.[member];
  const selected = readOnly ? fixedModel ?? '' : draft ?? savedModel;
  const locked = busy || saving || readOnly;
  const retryable = !locked && load && current && (current.failed || (caps?.managed && !caps.probed));
  let defaultLabel = '客户端默认';
  if (caps?.note === 'native_model_selection_unverified') defaultLabel = '跟随原生客户端默认模型';
  else if (caps?.defaultModel) defaultLabel += `（${modelIdLabel(caps.defaultModel)}）`;
  else if (!readOnly && load && !current) defaultLabel += '（读取中…）';
  else if (caps?.authStatus === 'login_required') defaultLabel += '（待登录）';
  else if (retryable) defaultLabel += '（列表暂不可用）';
  else if (!readOnly && !candidates.length) defaultLabel += '（暂无可选模型）';

  async function save() {
    if (!onSave || saving || draft === null || draft === savedModel) return;
    setSaving(true);
    setFeedback(null);
    try {
      await onSave(member, draft || null);
      setFeedback({ saved: draft });
      setDraft(null);
    } catch (cause) {
      setFeedback({ error: cause instanceof Error ? cause.message : '模型未能保存，请重试。' });
    } finally {
      setSaving(false);
    }
  }

  return <div className="task-model-row">
    <label>
      <span>{memberName}</span>
      <select name={`model-${member}`} aria-label={`${memberName}的事项默认模型`}
        value={selected} onChange={event => { setDraft(event.target.value); setFeedback(null); }}
        title={modelAvailabilityNote(caps)} disabled={locked || (!candidates.length && !savedModel)}>
        <option value="">{defaultLabel}</option>
        {savedModel && !candidates.includes(savedModel) && <option value={savedModel}>{modelIdLabel(savedModel)}</option>}
        {selected && selected !== savedModel && !candidates.includes(selected) && <option value={selected}>{modelIdLabel(selected)}</option>}
        {candidates.map(model => <option key={model} value={model}>{modelIdLabel(model)}</option>)}
      </select>
    </label>
    {retryable && <button type="button" className="ghost-link-btn" aria-label={`重新读取${memberName}的模型`}
      onClick={() => setAttempt(prev => prev + 1)}>重试</button>}
    {onSave && selected !== savedModel && <button type="button" className="subtle-button"
      disabled={locked} onClick={() => void save()} aria-label={`保存${memberName}的事项默认模型`}>{saving ? '保存中…' : '保存'}</button>}
    {feedback?.saved !== undefined && savedModel === feedback.saved && <span role="status">已保存</span>}
    {feedback?.error && <span role="alert">{feedback.error}</span>}
  </div>;
}

export function TaskModelFields({ members, ...props }: ModelFieldsProps) {
  return <fieldset className="task-model-fields">
    <legend>事项默认模型</legend>
    {members.map(member => <MemberModelField key={member} member={member} {...props} />)}
  </fieldset>;
}

export function TaskModelEditor({ members, models = {}, load, onSave }: {
  members: AssistantMemberId[]; models?: TaskMemberModels; load?: LoadModelCapabilities; onSave?: SaveTaskModel;
}) {
  const [visited, setVisited] = useState(false);
  return <details id="task-default-models" className="task-models-summary"
    onToggle={event => { if (event.currentTarget.open) setVisited(true); }}>
    <summary>事项默认模型</summary>
    {visited && <div className="task-model-editor">
      {onSave && <p>保存后用于这位助手的后续派发。已受阻的交办可在保存后重试。</p>}
      {members.map(member => <MemberModelField key={member} member={member} load={load} busy={false}
        savedModel={models[member]} submittedModels={onSave ? undefined : models} onSave={onSave} />)}
    </div>}
  </details>;
}
