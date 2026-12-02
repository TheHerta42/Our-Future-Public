import { useEffect, useState, type FormEvent } from 'react';
import { GitBranch, X } from 'lucide-react';
import {
  ALL_ASSISTANTS,
  DEFAULT_WORKFLOW_ROLES,
  MEMBER_PROFILES,
  WORKFLOW_STAGES,
} from '../constants/members';
import type {
  AssistantMemberId,
  TaskSummary,
  WorkflowRoles,
  WorkflowStageId,
} from '../types/hub';
import type { WorkflowLaunchOptions } from '../hooks/useConsoleState';

interface WorkflowModalProps {
  mode: 'arm' | 'edit' | 'rerun';
  initialOptions?: WorkflowLaunchOptions;
  task: TaskSummary;
  projectMembers?: AssistantMemberId[];
  runnableMembers?: AssistantMemberId[];
  onClose: () => void;
  onConfirm: (options: {
    roles: WorkflowRoles;
    autoFinalize: boolean;
  }) => void | Promise<void>;
}

export function WorkflowModal({
  mode,
  initialOptions,
  task,
  projectMembers = ALL_ASSISTANTS,
  runnableMembers,
  onClose,
  onConfirm,
}: WorkflowModalProps) {
  const [roles, setRoles] = useState<WorkflowRoles>(() => ({ ...DEFAULT_WORKFLOW_ROLES, ...initialOptions?.roles }));
  const [autoFinalize, setAutoFinalize] = useState(initialOptions?.autoFinalize ?? (mode !== 'edit'));
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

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

  const roleMembers = projectMembers.length ? projectMembers : ALL_ASSISTANTS;
  const selectedRoles = Object.fromEntries(WORKFLOW_STAGES.map(({ id }) =>
    [id, roleMembers.includes(roles[id]) ? roles[id] : roleMembers[0]],
  )) as WorkflowRoles;
  const unreadyMembers = runnableMembers && [...new Set(Object.values(selectedRoles))]
    .filter(member => !runnableMembers.includes(member));

  const updateRole = (stage: WorkflowStageId, member: AssistantMemberId) => {
    setRoles((prev) => ({ ...prev, [stage]: member }));
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm({ roles: selectedRoles, autoFinalize });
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
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        className="arch-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflow-modal-title"
        data-testid="workflow-launch-modal"
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <GitBranch size={16} aria-hidden="true" />
            <div>
              <h3 id="workflow-modal-title">{mode === 'edit' ? '修改本轮工作流岗位' : mode === 'rerun' ? '设置重跑工作流的岗位' : '为当前事项启用六步工作流'}</h3>
              <span className="modal-subtitle">
                {task.title}（{task.currentVersion}） · {mode === 'rerun' ? '确认后使用补充要求开始新一轮' : '下一条发言发送成功后，按以下分工启动'}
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
                  value={selectedRoles[stage.id]}
                  onChange={(e) =>
                    updateRole(stage.id, e.target.value as AssistantMemberId)
                  }
                  aria-label={`${stage.label}负责人`}
                >
                  {roleMembers.map((memberId) => (
                    <option key={memberId} value={memberId}>
                      {MEMBER_PROFILES[memberId].name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          {Boolean(unreadyMembers?.length) && (
            <p className="popover-hint" role="status">
              {unreadyMembers?.map((member) => MEMBER_PROFILES[member].name).join('、')}尚未就绪，轮到时将等待。可在「三助手项目关联」查看。
            </p>
          )}

          <label className="wf-option-check">
            <input
              type="checkbox"
              checked={autoFinalize}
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
              disabled={submitting}
            >
              <GitBranch size={14} aria-hidden="true" />
              <span>{submitting ? '正在提交…' : mode === 'edit' ? '保存岗位设置' : mode === 'rerun' ? '按此分工重跑' : '启用，等我下一条发言触发'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
