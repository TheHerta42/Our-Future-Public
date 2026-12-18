import { useEffect, useRef, useState } from 'react';
import { getMemberProfile } from '../constants/members';
import { modelIdLabel } from '../lib/modelId';
import type { AssistantMemberId, SaveTaskModel, ReasoningLevel, RunnerModelCapabilities } from '../types/hub';
import { ReasoningSelect, effortNames, effortNote, effortFor } from './ReasoningSelect';
import { ChevronDown, Gauge, Star } from 'lucide-react';

interface Props {
  member: AssistantMemberId;
  taskModel?: string;
  choice?: string | null;
  candidates: string[];
  demo: boolean;
  tierLabel?:string;
  capabilities?: RunnerModelCapabilities | null;
  taskEffort?: ReasoningLevel;
  effortChoice?: ReasoningLevel | null;
  onChange: (model: string | null | undefined, effort?: ReasoningLevel | null) => void;
  onSave?: SaveTaskModel;
  onRefresh?: () => void;
}

export function DispatchModelSettings({ member, taskModel, choice, candidates, demo, capabilities, taskEffort, effortChoice,
  onChange, onSave, onRefresh, tierLabel }: Props) {
  const model = choice === undefined ? taskModel ?? null : choice;
  const inherited = choice === undefined ? taskEffort : undefined;
  const effort = effortChoice === undefined ? inherited ?? null : effortChoice;
  const changed = model !== (taskModel ?? null) || effort !== (taskEffort ?? null);
  const [filter, setFilter] = useState('');
  const searchable = candidates.length > 6;
  const term = searchable ? filter.trim().toLowerCase() : '';
  const matches = candidates.filter(model => modelIdLabel(model).toLowerCase().includes(term));
  const showing = choice && candidates.includes(choice) && !matches.includes(choice) ? [choice, ...matches] : matches;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function saveDefault() {
    if (!onSave || !changed || saving) return;
    setSaving(true);
    setError('');
    try {
      if (effort || taskEffort) await onSave(member, model, effort);
      else await onSave(member, model);
      if (mounted.current) {
        onChange(undefined);
        setFeedback(`已将${getMemberProfile(member).name}的事项默认模型设为${modelIdLabel(model ?? '客户端默认')}${effort?' · 强度'+effortNames[effort]:''}。`);
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  const info=effortFor(capabilities,model);
  const automatic=tierLabel && choice===undefined && effortChoice===undefined && !taskEffort;
  const card=automatic && !taskModel;
  const note=effortNote(member,effort ?? (automatic ? undefined : info?.current));
  const label=modelIdLabel(model ?? '客户端默认');
  return <div className="dispatch-model-rail">
    <details className="dispatch-model-settings" onKeyDown={event=>{
      if(event.key==='Escape'){event.currentTarget.open=false;event.stopPropagation();}
    }}>
    <summary title={'调整'+getMemberProfile(member).name+'的本次模型 · '+(model ?? capabilities?.defaultModel ?? '跟随客户端')}>
      <span>{card?'人物卡 · '+tierLabel+'档':(choice === undefined ? '事项模型' : '本次模型')+' · '+label}</span>
      {!card && !model && capabilities?.defaultModel && <small>{modelIdLabel(capabilities.defaultModel)}</small>}
      <ChevronDown size={13}/>
    </summary>
    <div className="dispatch-menu">
    {(searchable || onRefresh) && <div className="dispatch-model-tools">
      {searchable && <input type="search" aria-label="搜索本次派发的模型" value={filter}
        placeholder={`搜索 ${candidates.length} 个模型`} disabled={saving}
        onChange={event => setFilter(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); } }} />}
      {term && <span aria-live="polite">{matches.length ? `匹配 ${matches.length} 项` : '无匹配项'}</span>}
      {onRefresh && <button type="button" className="desk-inline-link" disabled={saving}
        onClick={onRefresh}>刷新模型</button>}
    </div>}
    <label className="model-choice-select" data-testid="model-choice-row">
      <span className="model-choice-label">本次模型</span>
      <select aria-label={`选择${getMemberProfile(member).name}本次派发的模型`}
        disabled={saving} value={choice === null ? ':client-default' : choice ?? ''}
        onChange={({ target: { value } }) => {
          setError('');
          setFeedback('');
          onChange(value === ':client-default' ? null : value || undefined);
        }}>
        <option value="">{tierLabel && !taskModel && !taskEffort?'按人物卡 · '+tierLabel+'档匹配':'沿用事项设置（'+modelIdLabel(taskModel ?? '客户端默认')+'）'}</option>
        {(tierLabel || taskModel || choice === null) && <option value=":client-default">本次使用客户端默认</option>}
        {choice && !candidates.includes(choice) && <option value={choice} disabled>{modelIdLabel(choice)}（待确认可用）</option>}
        {showing.map(candidate => <option key={candidate} value={candidate}>{modelIdLabel(candidate)}</option>)}
      </select>
      {demo && <span className="model-choice-demo-note" data-testid="model-demo-note">样例演示数据</span>}
    </label>
    </div>
    </details>
    {(info || effort) && <label className="dispatch-level"><Gauge size={14}/>强度
      <ReasoningSelect compact defaultLabel={tierLabel && choice===undefined && !taskEffort?'自动 · '+tierLabel:undefined} member={member} model={model} caps={capabilities} value={effort} disabled={saving}
      label="本次思考强度" onChange={next => {
        setFeedback(''); setError('');
        onChange(choice, next === (inherited ?? null) ? undefined : next);
      }}/>
    </label>}
    {onSave && changed && (
      <button type="button" className="desk-inline-link" onClick={() => void saveDefault()}
        disabled={saving || (model !== null && !candidates.includes(model)) || !!effort && !info?.levels.includes(effort)}>
        <Star size={13}/>
        {saving ? '保存中…' : '设为事项默认'}
      </button>
    )}
    {note && <small className="wb-effort-note">{note}</small>}
    {feedback && <span role="status">{feedback}</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}
