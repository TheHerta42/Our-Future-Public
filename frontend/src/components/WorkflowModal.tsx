import { useEffect, useRef, useState, type FormEvent } from 'react';
import { GitBranch, X } from 'lucide-react';
import {
  ALL_ASSISTANTS,
  DEFAULT_WORKFLOW_ROLES,
  MEMBER_PROFILES,
  WORKFLOW_STAGES,
  WORKBUDDY_MEMBERS,
  isWorkBuddyMember,
} from '../constants/members';
import type {
  AssistantMemberId,
  TaskSummary,
  WorkflowLaunchOptions,
  WorkflowRoles,
  WorkflowStageId,
  WorkBuddyMap,
} from '../types/hub';
import type { LoadModelCapabilities } from './TaskModelFields';
import { useWorkflowSettings, WorkflowSessionFields } from './WorkflowSessionFields';
import { WorkflowStageModels } from './WorkflowStageModels';
import type { WorkBuddyWorkflowCapability } from '../api/workBuddyPairing';

interface WorkflowModalProps {
  mode: 'arm' | 'edit' | 'rerun' | 'planned';
  plannedBrief?:string;
  initialOptions?: WorkflowLaunchOptions;
  getProjectModelCapabilities?: LoadModelCapabilities;
  task: TaskSummary;
  projectMembers?: AssistantMemberId[];
  runnableMembers?: AssistantMemberId[];
  bridges?: WorkBuddyMap<WorkBuddyWorkflowCapability | null>;
  onClose: () => void;
  onConfirm: (options: WorkflowLaunchOptions & {
    roles: WorkflowRoles;
    autoFinalize: boolean;
  }) => void | Promise<void>;
}

export function WorkflowModal({
  mode,
  plannedBrief,
  initialOptions,
  getProjectModelCapabilities,
  task,
  projectMembers = ALL_ASSISTANTS,
  runnableMembers,
  bridges = {},
  onClose,
  onConfirm,
}: WorkflowModalProps) {
  const [roles, setRoles] = useState<WorkflowRoles>(() => {
    const roles = { ...DEFAULT_WORKFLOW_ROLES, ...initialOptions?.roles };
    const ready = runnableMembers?.filter(member => !isWorkBuddyMember(member) &&
      (!projectMembers.length || projectMembers.includes(member)));
    if (ready?.length) {
      for (const stage of WORKFLOW_STAGES) {
        if (!initialOptions?.roles?.[stage.id] && !ready.includes(roles[stage.id])) roles[stage.id] = ready[0];
      }
    }
    return roles;
  });
  const [autoFinalize, setAutoFinalize] = useState(initialOptions?.autoFinalize ?? (mode !== 'edit'));
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const modal=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(mode!=='planned') return;
    const previous=document.activeElement;
    const root=modal.current;
    root?.querySelector<HTMLElement>('button:enabled')?.focus({preventScroll:true});
    return ()=>{if(previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});};
  },[mode]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [submitting, onClose]);

  const nativeMembers = (projectMembers.length ? projectMembers : ALL_ASSISTANTS).filter(member => !isWorkBuddyMember(member));
  const roleMembers: AssistantMemberId[] = [...nativeMembers, ...WORKBUDDY_MEMBERS];
  const selectedRoles = Object.fromEntries(WORKFLOW_STAGES.map(({ id }) =>
    [id, isWorkBuddyMember(roles[id]) || roleMembers.includes(roles[id]) ? roles[id] : nativeMembers[0]],
  )) as WorkflowRoles;
  const settings = useWorkflowSettings(selectedRoles, task.geminiSlot, initialOptions);
  const blockedMembers = WORKBUDDY_MEMBERS.filter(member => Object.values(selectedRoles).includes(member) && !bridges[member]?.canAssignWorkflow);
  const blockedWorkBuddy = blockedMembers.length > 0;
  const unreadyMembers = runnableMembers && [...new Set(Object.values(selectedRoles))]
    .filter(member => !isWorkBuddyMember(member) && !runnableMembers.includes(member));

  const updateRole = (stage: WorkflowStageId, member: AssistantMemberId) => {
    setRoles((prev) => ({ ...prev, [stage]: member }));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting || blockedWorkBuddy || unreadyMembers?.length) return;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm({ roles: selectedRoles, autoFinalize, ...settings.options });
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : '启动工作流失败，请稍后重试。',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={'modal-backdrop'+(mode==='planned'?' team-flow-backdrop':'')}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="arch-modal wf-launch"
        ref={modal}
        onKeyDown={event=>{
          if(mode!=='planned' || event.key!=='Tab') return;
          const nodes=[...event.currentTarget.querySelectorAll<HTMLElement>('button:enabled,textarea:enabled,select:enabled,input:enabled,summary')]
            .filter(el=>!el.closest('details:not([open])') || el.tagName==='SUMMARY');
          if(document.activeElement===(event.shiftKey?nodes[0]:nodes.at(-1))){
            event.preventDefault();
            (event.shiftKey?nodes.at(-1):nodes[0])?.focus();
          }
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflow-modal-title"
        data-testid="workflow-launch-modal"
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <GitBranch size={16} aria-hidden="true" />
            <div>
              <h3 id="workflow-modal-title">{mode==='planned'?'确认六步工作流':mode === 'edit' ? '修改本轮工作流岗位' : mode === 'rerun' ? '设置重跑工作流的岗位' : '为当前事项启用六步工作流'}</h3>
              <span className="modal-subtitle">
                {task.title}（{task.currentVersion}） · {mode==='planned'?'沿用事项的执行授权，确认后立即开始起草':mode === 'rerun' ? '确认后使用补充要求开始新一轮' : '下一条发言发送成功后，按以下分工启动'}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭启动工作流弹窗"
          >
            <X size={15} />
            <span>取消</span>
          </button>
        </div>

        <form className="modal-body" onSubmit={(e) => void handleSubmit(e)}>
          {mode==='planned' && <section className="team-flow-brief" aria-label="本次工作流目标"><b>来自总策划讨论</b><p>{plannedBrief}</p></section>}
          {error && (
            <div className="inline-alert inline-alert-error" role="alert">
              {error}
            </div>
          )}

          <div className="workflow-role-grid">
            {WORKFLOW_STAGES.map((stage) => (
              <label key={stage.id} className="workflow-role-row">
                <span className="wf-step-num">0{stage.order}</span>
                <div className="wf-step-desc">
                  <strong>{stage.label}</strong>
                  <span>{stage.duty}</span>
                </div>
                <select
                  value={selectedRoles[stage.id]} disabled={submitting}
                  onChange={(e) =>
                    updateRole(stage.id, e.target.value as AssistantMemberId)
                  }
                  aria-label={`${stage.label}负责人`}
                >
                  {roleMembers.map((memberId) => (
                    <option key={memberId} value={memberId}
                      disabled={isWorkBuddyMember(memberId) ? !bridges[memberId]?.canAssignWorkflow
                        : !!runnableMembers && !runnableMembers.includes(memberId)}>
                      {MEMBER_PROFILES[memberId].name}{isWorkBuddyMember(memberId)
                        ? bridges[memberId]?.canAssignWorkflow ? '' : '（当前不可派）'
                        : runnableMembers && !runnableMembers.includes(memberId) ? '（未连接）' : `（${MEMBER_PROFILES[memberId].engineLabel}）`}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          {blockedMembers.map(member => <p key={member} className="inline-alert" role="status">{MEMBER_PROFILES[member].name} · {bridges[member]?.workflowUnavailableReason ||
            'Hub 当前未授权此助手承担本事项岗位。'} 请恢复授权或另选负责人。</p>)}
          {!blockedWorkBuddy && WORKBUDDY_MEMBERS.some(member => !bridges[member]?.canAssignWorkflow) && <p className="popover-hint">
            在顶栏「助手连接」可查看桌面助手的项目连接状态。
          </p>}
          {Boolean(unreadyMembers?.length) && (
            <p className="popover-hint" role="status">
              {unreadyMembers?.map((member) => MEMBER_PROFILES[member].name).join('、')}尚未就绪。请更换岗位负责人，或先到「助手项目关联」连接。
            </p>
          )}

          <WorkflowSessionFields roles={selectedRoles} value={settings.sessions}
            onChange={settings.setSessions} disabled={submitting} />
          <WorkflowStageModels roles={selectedRoles} task={task} load={getProjectModelCapabilities}
            value={settings.models} onChange={settings.setModels} disabled={submitting} />

          <label className="wf-option-check">
            <input
              type="checkbox"
              checked={autoFinalize} disabled={submitting}
              onChange={(e) => setAutoFinalize(e.target.checked)}
            />
            <span>
              启用快通：第 2 步评议提交「无异议」且定稿人已授权时，自动定稿并进入执行
            </span>
          </label>

          <div className="modal-footer-actions">
            <button
              type="button"
              className="subtle-button"
              onClick={onClose}
              disabled={submitting}
            >
              {mode === 'arm' ? '继续使用日常模式' : '取消'}
            </button>
            <button
              type="submit"
              className="ink-button"
              disabled={submitting || blockedWorkBuddy || !!unreadyMembers?.length}
            >
              <GitBranch size={14} aria-hidden="true" />
              <span>{submitting ? '正在提交…' : mode==='planned'?'确认目标并启动六步工作流':mode === 'edit' ? '保存岗位设置' : mode === 'rerun' ? '按此分工重跑' : '启用，等我下一条发言触发'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
