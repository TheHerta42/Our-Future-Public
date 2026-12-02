import { useEffect, useRef, useState } from 'react';
import { getMemberProfile } from '../constants/members';
import { modelIdLabel } from '../lib/modelId';
import type { AssistantMemberId } from '../types/hub';

interface Props {
  member: AssistantMemberId;
  taskModel?: string;
  choice?: string | null;
  candidates: string[];
  onChange: (model: string | null | undefined) => void;
  onSave?: (member: AssistantMemberId, model: string | null) => Promise<void>;
}

export function DispatchModelSettings({ member, taskModel, choice, candidates, onChange, onSave }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function saveDefault() {
    if (!onSave || choice === undefined || saving) return;
    setSaving(true);
    setError('');
    try {
      await onSave(member, choice);
      if (mounted.current) {
        onChange(undefined);
        setFeedback(`已将${getMemberProfile(member).name}的事项默认模型设为${modelIdLabel(choice ?? '客户端默认')}。`);
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return <details className="dispatch-model-settings">
    <summary title="选择本次派发的模型，或将选择保存到事项">
      {choice === undefined ? '事项模型' : '本次模型'} · {modelIdLabel(choice === null ? '客户端默认' : choice ?? taskModel ?? '客户端默认')}
    </summary>
    <label className="model-choice-select" data-testid="model-choice-row">
      <span className="model-choice-label">本次模型</span>
      <select aria-label={`选择${getMemberProfile(member).name}本次派发的模型`}
        disabled={saving} value={choice === null ? ':client-default' : choice ?? ''}
        onChange={({ target: { value } }) => {
          setError('');
          setFeedback('');
          onChange(value === ':client-default' ? null : value || undefined);
        }}>
        <option value="">沿用事项设置（{modelIdLabel(taskModel ?? '客户端默认')}）</option>
        {(taskModel || choice === null) && <option value=":client-default">本次使用客户端默认</option>}
        {choice && !candidates.includes(choice) && <option value={choice} disabled>{modelIdLabel(choice)}（待确认可用）</option>}
        {candidates.map(candidate => <option key={candidate} value={candidate}>{modelIdLabel(candidate)}</option>)}
      </select>
    </label>
    {onSave && choice !== undefined && choice !== (taskModel ?? null) && (
      <button type="button" className="desk-inline-link" onClick={() => void saveDefault()}
        disabled={saving || (choice !== null && !candidates.includes(choice))}>
        {saving ? '保存中…' : '设为事项默认'}
      </button>
    )}
    {feedback && <span role="status">{feedback}</span>}
    {error && <span role="alert">{error}</span>}
  </details>;
}
