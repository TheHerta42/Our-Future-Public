import { useEffect, useState } from 'react';
import { getMemberProfile, isWorkBuddyMember, WORKFLOW_STAGES } from '../constants/members';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
import type {
  AssistantMemberId, RunnerModelCapabilities, TaskSummary, WorkflowRoles, WorkflowStageEfforts,
  WorkflowStageId, WorkflowStageModelOptions, WorkflowStageModels as StageModelMap,
} from '../types/hub';
import type { LoadModelCapabilities } from './TaskModelFields';
import { ReasoningSelect } from './ReasoningSelect';
import './WorkflowStageModels.css';

interface Props {
  roles: WorkflowRoles;
  task?: Pick<TaskSummary, 'geminiSlot' | 'memberModels' | 'memberEfforts'>;
  geminiSlot?: 'edge' | 'chrome';
  load?: LoadModelCapabilities;
  value: WorkflowStageModelOptions;
  onChange: (options: WorkflowStageModelOptions) => void;
  disabled?: boolean;
}

function compact(stageModels: StageModelMap, stageEfforts: WorkflowStageEfforts): WorkflowStageModelOptions {
  return {
    ...(Object.keys(stageModels).length > 0 && { stageModels }),
    ...(Object.keys(stageEfforts).length > 0 && { stageEfforts }),
  };
}

/** A new assignee may have a different model catalog. */
export function clearStageModel(value: WorkflowStageModelOptions, stage: WorkflowStageId) {
  const models = { ...value.stageModels };
  const efforts = { ...value.stageEfforts };
  delete models[stage];
  delete efforts[stage];
  return compact(models, efforts);
}

function MemberModels({ member, roles, task, geminiSlot, load, value, onChange, disabled }: Props & {
  member: AssistantMemberId;
}) {
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{
    load: LoadModelCapabilities; attempt: number; caps: RunnerModelCapabilities | null;
  }>();
  useEffect(() => {
    if (!load || disabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const finish = (caps: RunnerModelCapabilities | null) => {
      if (!signal.aborted) setResponse({ load, attempt, caps });
    };
    void load(member, { signal, ...(attempt > 0 && { refresh:true }), ...(geminiSlot && { geminiSlot }) }).then(finish, () => finish(null));
    return () => controller.abort();
  }, [member, load, geminiSlot, attempt, disabled]);

  const current = response?.load === load && response?.attempt === attempt ? response : undefined;
  const caps = current?.caps;
  const candidates = caps?.managed && caps.switchSupported && caps.probed
    ? (caps.candidates ?? []).filter(model => model !== 'default') : [];
  const saved = task?.memberModels?.[member];
  const name = getMemberProfile(member).name;
  const retryable = !disabled && current && (!caps || (caps.managed && !caps.probed));
  const note = modelAvailabilityNote(caps) ?? (
    !disabled && load && !current ? '正在读取模型…' : retryable ? '暂时无法读取模型。' : undefined
  );

  function selectModel(stage: WorkflowStageId, model: string) {
    const models = { ...value.stageModels };
    if (model) models[stage] = model;
    else delete models[stage];
    const efforts = { ...value.stageEfforts };
    delete efforts[stage];
    onChange(compact(models, efforts));
  }

  function selectEffort(stage: WorkflowStageId, effort: string) {
    const efforts = { ...value.stageEfforts };
    if (effort) efforts[stage] = effort as WorkflowStageEfforts[WorkflowStageId];
    else delete efforts[stage];
    onChange(compact(value.stageModels ?? {}, efforts));
  }

  return <div className="wf-model-group">
    <div className="wf-model-heading">
      <strong>{name}</strong>
      {note && <span>{note}</span>}
      {retryable && <button type="button" className="ghost-link-btn" aria-label={`重新读取${name}的岗位模型`}
        onClick={() => setAttempt(n => n + 1)}>重试</button>}
    </div>
    {WORKFLOW_STAGES.filter(({ id }) => roles[id] === member).map(({ id, label }) => {
      const selected = value.stageModels?.[id] ?? '';
      const unknown = selected && selected !== 'default' && !candidates.includes(selected);
      return <div key={id} className="wf-model-row">
        <span>{label}</span>
        <select aria-label={`${label}模型`} value={selected} disabled={disabled}
          onChange={event => selectModel(id, event.target.value)}>
          <option value="">沿用事项{saved ? `（${modelIdLabel(saved)}）` : ''}</option>
          <option value="default">{isWorkBuddyMember(member) ? '跟随客户端当前选择' : '客户端默认'}
            {caps?.defaultModel ? `（${modelIdLabel(caps.defaultModel)}）` : ''}</option>
          {unknown && <option value={selected} disabled>{modelIdLabel(selected)}（待确认）</option>}
          {candidates.map(model => <option key={model} value={model}>{modelIdLabel(model)}</option>)}
        </select>
        <ReasoningSelect compact ariaLabel={label+'思考强度'} member={member}
          caps={caps} model={selected === 'default' ? null : selected || saved}
          inherit={selected ? undefined : task?.memberEfforts?.[member]}
          value={value.stageEfforts?.[id]} disabled={disabled}
          onChange={effort => selectEffort(id, effort ?? '')}/>
      </div>;
    })}
  </div>;
}

export function WorkflowStageModels(props: Props) {
  const [visited, setVisited] = useState(false);
  const { roles, task, geminiSlot, value, onChange, disabled } = props;
  const members = [...new Set(WORKFLOW_STAGES.map(({ id }) => roles[id]))];
  const count = WORKFLOW_STAGES.filter(({ id }) => value.stageModels?.[id] || value.stageEfforts?.[id]).length;
  return <details className="wf-stage-models"
    onToggle={event => { if (event.currentTarget.open) setVisited(true); }}>
    <summary>岗位模型与思考强度 <span>{count ? `已调整 ${count} 岗` : '沿用事项设置'}</span></summary>
    {visited && <>
      {members.map(member => {
        const slot = member === 'gemini' ? geminiSlot ?? task?.geminiSlot ?? undefined : undefined;
        return <MemberModels {...props} key={`${member}-${slot ?? ''}`} member={member} geminiSlot={slot} />;
      })}
      <div className="wf-model-footer">
        <span>同一助手可以按岗位选择不同模型。支持调整思考强度时会显示可选档位。</span>
        {count > 0 && <button type="button" className="ghost-link-btn" disabled={disabled}
          onClick={() => onChange({})}>全部沿用事项</button>}
      </div>
    </>}
  </details>;
}
