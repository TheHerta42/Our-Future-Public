import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { getMemberProfile, isWorkBuddyMember, WORKFLOW_STAGES } from '../constants/members';
import { SESSION_POLICIES, sessionGroupsFor } from '../lib/workflowSessions';
import { modelIdLabel } from '../lib/modelId';
import type { TaskSummary, WorkflowInfo } from '../types/hub';
import { workflowHandoffLabel } from './WorkflowControls';
import './WorkflowProgress.css';

import { effortNames } from './ReasoningSelect';
const sentenceBreak = /[。！？!?]+[”’」』）)]*|\.(?=\s|$)|[\r\n\u2028\u2029]/u;

function firstSentence(message: string) {
  const text = message.trim();
  const end = sentenceBreak.exec(text);
  return end ? text.slice(0, end.index + end[0].length).trim() : text;
}

function progressStatus(task: TaskSummary, workflow: WorkflowInfo | undefined) {
  if (!workflow) return '进度待同步';
  if (workflow.status === 'completed') return '已完成';
  if (workflow.status === 'cancelled') return '已取消';
  if (workflow.status === 'needs_review') return '等用户拍板';
  if (workflow.status === 'held' || workflow.status === 'stopping') return '';
  if (workflow.status === 'interrupted') return '等待补充';
  if (task.status === 'pausing') return '正在暂停';
  if (task.status === 'paused') return '已暂停';
  if (task.status === 'needs_check') return '需核对状态';
  if (!workflow.step) return '进度待同步';
  return '';
}

export function WorkflowProgress({ task, workflow, controls, actions }: {
  task: TaskSummary | null;
  workflow?: WorkflowInfo | null;
  controls?: (actions: ReactNode) => ReactNode;
  actions?: ReactNode;
}) {
  if (!task || task.mode !== 'workflow') return null;
  const info = workflow && (!workflow.inputVersion || workflow.inputVersion === task.currentVersion)
    ? workflow : undefined;
  const completed = info?.status === 'completed';
  const currentStep = completed || info?.status === 'cancelled' ? null : info?.step;
  const currentIndex = WORKFLOW_STAGES.findIndex(stage => stage.id === currentStep);
  const status = progressStatus(task, info);
  const latest = info?.recentChatter?.at(-1);
  const groups = info?.sessionPolicy === 'custom' ? sessionGroupsFor(info.roles, info.sessionGroups) : {};
  const handoff = info && controls ? workflowHandoffLabel(info) : '';

  return (
    <section className="workflow-progress" aria-label="六步工作流进度">
      <details key={JSON.stringify([task.projectId, task.taskId, info?.workflowId])}>
        <summary className="workflow-progress-heading" title="查看各阶段职责与分工">
          <span className="workflow-progress-steps" role="list" aria-label="工作流阶段">
            {WORKFLOW_STAGES.map((stage, index) => (
              <span key={stage.id} role="listitem" className="workflow-progress-item">
                {index > 0 && <ChevronRight size={11} aria-hidden="true" />}
                <span
                  className={completed || index < currentIndex ? 'is-done' : undefined}
                  aria-current={stage.id === currentStep ? 'step' : undefined}
                >
                  {stage.label}
                </span>
              </span>
            ))}
          </span>
          <span className="workflow-progress-state">
            {info && currentStep && info.status === 'active' && (
              <strong>{getMemberProfile(info.roles[currentStep]).name}</strong>
            )}
            {status && <span>{status}</span>}
            <ChevronDown className="workflow-progress-chevron" size={12} aria-hidden="true" />
          </span>
          {handoff && <span className="workflow-handoff-label" role={info?.pendingAdjustment || info?.status === 'held' ? 'status' : undefined}>{handoff}</span>}
        </summary>
        {info ? <>
          <p className="workflow-session-summary">
            会话策略 · {SESSION_POLICIES[info.sessionPolicy ?? 'shared'].name}
            {Object.values(info.roles).some(isWorkBuddyMember) && ' · WorkBuddy 的会话由桌面端管理'}
          </p>
          <dl className="workflow-role-list">
            {WORKFLOW_STAGES.map(stage => {
              const member = info.roles[stage.id];
              const anchor = WORKFLOW_STAGES.find(s => s.id === groups[stage.id]);
              const model = info.stageModels?.[stage.id];
              const effort = info.stageEfforts?.[stage.id];
              const overrides = [
                anchor && '与' + anchor.label + '同组',
                model && (model === 'default' ? '客户端默认' : modelIdLabel(model)),
                effort && '思考强度' + effortNames[effort],
              ].filter(Boolean);
              return (
                <div key={stage.id}>
                  <dt>{stage.label} · {getMemberProfile(member).name}</dt>
                  <dd>{stage.duty}</dd>
                  {overrides.length > 0 && <dd className="workflow-role-options">{overrides.join(' · ')}</dd>}
                </div>
              );
            })}
          </dl>
        </> : <p className="workflow-roles-pending">尚未取得本轮的岗位分工。</p>}
        {latest && (
          <p className="workflow-progress-summary">
            {latest.outcome === 'return' && <small>退回意见</small>}
            <span>{getMemberProfile(latest.memberId).name}：</span>
            {firstSentence(latest.message)}
          </p>
        )}
      </details>
      {(info && controls?.(actions)) || (actions && <div className="workflow-control-buttons" role="group" aria-label="工作流操作">{actions}</div>)}
    </section>
  );
}
