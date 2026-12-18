import { useEffect, useRef, useState } from 'react';
import { WORKFLOW_STAGES, getMemberProfile, isWorkBuddyMember } from '../constants/members';
import { SESSION_POLICIES, sessionGroupsFor } from '../lib/workflowSessions';
import type {
  TaskSummary, WorkflowLaunchOptions, WorkflowRoles, WorkflowSessionOptions, WorkflowStageId,
  WorkflowSessionPolicy, WorkflowStageModelOptions,
} from '../types/hub';
import { clearStageModel } from './WorkflowStageModels';
import './WorkflowSessionFields.css';

export function useWorkflowSettings(roles: WorkflowRoles, geminiSlot?: TaskSummary['geminiSlot'], initial?: WorkflowLaunchOptions) {
  const [sessions, setSessions] = useState<WorkflowSessionOptions>(() => ({
    sessionPolicy: initial?.sessionPolicy ?? 'stage', sessionGroups: initial?.sessionGroups,
  }));
  const [models, setModels] = useState<WorkflowStageModelOptions>(() => ({
    ...(initial?.stageModels && { stageModels: initial.stageModels }),
    ...(initial?.stageEfforts && { stageEfforts: initial.stageEfforts }),
  }));
  const previous = useRef({ roles: { ...roles, ...initial?.roles }, geminiSlot });
  useEffect(() => {
    const before = previous.current;
    previous.current = { roles, geminiSlot };
    const changed = WORKFLOW_STAGES.filter(({ id }) => roles[id] !== before.roles[id]).map(({ id }) => id);
    const resetModels = WORKFLOW_STAGES.filter(({ id }) => changed.includes(id)
      || (roles[id] === 'gemini' && before.geminiSlot !== geminiSlot));
    if (changed.length) setSessions(old => ({ ...old, sessionGroups: sessionGroupsFor(roles, old.sessionGroups, changed) }));
    if (resetModels.length) setModels(old => resetModels.reduce((opts, { id }) => clearStageModel(opts, id), old));
  }, [roles, geminiSlot]);

  return {
    sessions, setSessions, models, setModels,
    options: {
      ...models, sessionPolicy: sessions.sessionPolicy ?? 'stage',
      ...(sessions.sessionPolicy === 'custom' && { sessionGroups: sessionGroupsFor(roles, sessions.sessionGroups) }),
    },
    reset() {
      setSessions({ sessionPolicy: 'stage' });
      setModels({});
    },
  };
}

export function WorkflowSessionFields({ roles, value, onChange, disabled }: {
  roles: WorkflowRoles;
  value: WorkflowSessionOptions;
  onChange: (options: WorkflowSessionOptions) => void;
  disabled?: boolean;
}) {
  const policy = value.sessionPolicy ?? 'stage';
  const groups = sessionGroupsFor(roles, value.sessionGroups);
  const members = [...new Set(Object.values(roles))];
  const changeGroup = (stage: WorkflowStageId, target: string) => {
    const next = { ...groups, [stage]: target };
    // Merging the first seat of a group also moves the other seats in that group.
    for (const { id } of WORKFLOW_STAGES) if (groups[id] === stage) next[id] = target;
    onChange({ sessionPolicy: policy, sessionGroups: sessionGroupsFor(roles, next) });
  };
  const repeated = members.filter(member => !isWorkBuddyMember(member))
    .map(member => ({ member, seats: WORKFLOW_STAGES.filter(({ id }) => roles[id] === member) }))
    .filter(({ seats }) => seats.length > 1);
  return (
    <fieldset className="wf-session-fields" disabled={disabled}>
      <legend>会话策略</legend>
      <div className="wf-session-buttons">
        {(Object.keys(SESSION_POLICIES) as WorkflowSessionPolicy[]).map(id => (
          <button type="button" key={id} aria-pressed={policy === id}
            onClick={() => onChange({ ...value, sessionPolicy: id })}>{SESSION_POLICIES[id].name}</button>
        ))}
      </div>
      <p>{SESSION_POLICIES[policy].hint}</p>
      {policy !== 'shared' && (members.includes('codex') || members.includes('deepseek')) &&
        <p>客户端上报上下文占用达到 85% 时，工作台会在已交接后换新会话，带上摘要和证据索引。</p>}
      {policy === 'custom' && (!repeated.length
        ? <p>同一助手负责多个岗位时，可在这里选择共用会话的岗位。</p>
        : repeated.map(({ member, seats }) => (
          <div className="wf-session-member" key={member}>
            <div className="wf-session-groups">
              <strong>{getMemberProfile(member).name}</strong>
              {seats.filter(({ id }) => !groups[id]).map(({ id }) => (
                <span key={id}>{seats.filter(s => (groups[s.id] ?? s.id) === id).map(s => s.label).join(' + ')}</span>
              ))}
            </div>
            <div className="wf-session-choices">
              {seats.slice(1).map(({ id, label, order }) => (
                <label key={id}>{label}
                  <select aria-label={label + '会话'} value={groups[id] ?? id}
                    onChange={event => changeGroup(id, event.target.value)}>
                    <option value={id}>新建一组</option>
                    {seats.filter(s => s.order < order && !groups[s.id]).map(s => (
                      <option key={s.id} value={s.id}>与{s.label}同组</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </div>
        )))}
      {members.some(isWorkBuddyMember) && <p>WorkBuddy 的会话由桌面端管理。</p>}
    </fieldset>
  );
}
