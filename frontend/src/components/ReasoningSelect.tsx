import { getMemberProfile } from '../constants/members';
import { isReasoningLevel, type ReasoningLevel, type RunnerModelCapabilities, type AssistantMemberId } from '../types/hub';

export const effortNames: Record<ReasoningLevel, string> = {
  off: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高', max: 'Max', ultra: 'Ultra', persistent: '持续',
};

export function effortNote(member: AssistantMemberId, value?: ReasoningLevel | null) {
  if (member !== 'codex') return '';
  if (value === 'max') return 'Max 会花更多时间深入分析，可能消耗更多额度。';
  if (value === 'ultra') return 'Ultra 可调用 Codex 内部助手并行处理，可能消耗更多额度。';
  if (value === 'persistent') return '持续模式会继续推进，可能显著增加用量。本次交办仍有 60 分钟上限。';
  return '';
}

export function effortFor(caps?: RunnerModelCapabilities | null, selected?: string | null) {
  if (!caps?.managed || !caps.probed || caps.authStatus !== 'ready') return;
  return caps.reasoning?.find(option => option.model === (selected || caps.defaultModel));
}

export function ReasoningSelect({ member, caps, model, value, onChange, disabled, label = '思考强度', name, ariaLabel, compact, inherit, defaultLabel }: {
  member: AssistantMemberId;
  caps?: RunnerModelCapabilities | null;
  model?: string | null;
  value?: ReasoningLevel | null;
  onChange: (value: ReasoningLevel | null) => void;
  disabled?: boolean;
  label?: string;
  name?: string;
  ariaLabel?: string;
  compact?: boolean;
  inherit?: ReasoningLevel;
  defaultLabel?:string;
}) {
  const info = effortFor(caps, model);
  if (!info && !value) return null;
  const missing = value && !info?.levels.includes(value);
  const note = effortNote(member, value || inherit || (defaultLabel?undefined:info?.current));
  const title = (level: ReasoningLevel) => member === 'deepseek' && level === 'max' ? '最高' : effortNames[level];
  const select = <select aria-label={ariaLabel ?? getMemberProfile(member).name + '的' + label} title={note || undefined} name={name} value={value ?? ''}
      disabled={disabled} onChange={e => onChange(isReasoningLevel(e.target.value) ? e.target.value : null)}>
      <option value="">{defaultLabel || (inherit ? '沿用事项（' + title(inherit) + '）' :
        '跟随客户端' + (info?.current ? '（' + title(info.current) + '）' : ''))}</option>
      {missing && <option value={value} disabled>{title(value)}（待核对）</option>}
      {info?.levels.map(level => <option value={level} key={level}>{title(level)}</option>)}
    </select>;
  return compact ? select : <label className="wb-reasoning"><span>{label}</span>{select}
    {note && <small className="wb-effort-note">{note}</small>}</label>;
}
