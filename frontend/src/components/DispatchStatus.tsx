import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { HubAdapterError } from '../api/hubAdapter';
import { getDispatchRecipient, getMemberProfile } from '../constants/members';
import type { PublicTimelineEvent, TaskControlRequest, TaskDispatchIssue, TaskSummary } from '../types/hub';
import { TASK_PERMISSIONS_UNSUPPORTED_REASON } from './TaskExecutionPermissions';

const DISPATCH_LABELS: Record<TaskDispatchIssue['state'], string> = {
  authentication_required: '运行账号需要登录或更新凭证',
  failed: '自动派发失败',
  waiting_approval: '派发等待批准',
  needs_check: '派发结果待核对',
  model_blocked: '模型切换受阻',
};

const DISPATCH_ACTION_LABELS = {
  recover: '确认上次已停止并重派',
  retry_dispatch: '重试派发',
  start_once: '仅启动本次',
  reset_automatic_budget: '恢复自动启动次数',
};

type DispatchAction = keyof typeof DISPATCH_ACTION_LABELS;

const SESSION_DETAILS: Record<string, string> = {
  provider_connection_lost: '助手与工作台的连接已中断。请核对原会话和已有改动后再决定是否重新派发。',
  provider_session_busy: '原会话当前无法写入。会话释放后，可重试这条交办。',
  provider_timeout: '上次运行超时，尚未收到完成回执。',
  provider_quota_exhausted: '当前模型的可用额度已用完。',
  provider_rate_limited: '客户端暂时限制了请求频率，可以稍后重试或切换模型。',
  model_unavailable: '当前连接已无法使用所选模型。',
  model_switch_rejected: '客户端未能切换到所选模型。',
  provider_session_resume_failed: '客户端未能恢复该事项的原会话。',
  provider_thread_resume_failed: 'Codex未能打开这个事项的原会话。可重试这条交办。',
  provider_session_resume_unsupported: '当前客户端或运行器暂不支持续接此会话。',
  provider_task_session_scope_changed: '当前目录与原会话的目录不一致。',
  provider_task_session_conflict: '客户端返回的编号与这个事项的原会话不一致。',
  dispatch_budget_paused: '已达到自动启动上限。可单独启动这条交办。',
  native_sidecar_resume_unavailable: 'Antigravity 的本机连接暂未加载会话续接。',
  native_sidecar_conversation_mismatch: 'Antigravity 未能核对原会话和所属目录。',
  native_sidecar_conversation_busy: 'Antigravity 的原会话仍在处理上一轮。',
  native_agent_terminated: 'Antigravity 报告本轮因错误终止，工作台未收到有效回执。',
  native_turn_ended_without_receipt: 'Antigravity 的本轮运行已结束，工作台未收到有效回执。',
  provider_native_receipt_timeout: '等待 Antigravity 回执已超时。请打开该事项的原会话，核对本轮是否已经停止。',
};

interface DispatchStatusProps {
  task: TaskSummary;
  timeline?: readonly PublicTimelineEvent[];
  onControl?: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
  onOpenTaskModels?: () => void;
  onOpenTaskExecutionPermissions?: () => void;
}

export function DispatchStatus({ task, timeline = [], onControl, onRefresh, onOpenTaskModels, onOpenTaskExecutionPermissions }: DispatchStatusProps) {
  const [useTaskModel, setUseTaskModel] = useState(true);
  const [feedback, setFeedback] = useState<{
    busy?: DispatchAction;
    error?: string;
    confirmed?: { action: DispatchAction; revision: number };
  }>({});
  const pending = useRef<TaskControlRequest | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const issue = task.dispatch;
  if (!issue) return null;

  const sessionBusy = issue.detail === 'provider_session_busy';
  const recipient = (issue.state === 'authentication_required' || sessionBusy) && getDispatchRecipient(issue, timeline);
  const authRecipient = issue.state === 'authentication_required' && recipient;
  const authProfile = authRecipient && getMemberProfile(authRecipient);
  const issueLabel = authProfile
    ? `请登录 ${authProfile.name} 或更新凭证`
    : DISPATCH_LABELS[issue.state];
  const waitingForSession = sessionBusy && issue.state === 'needs_check' &&
    !issue.canRetry && !issue.canRecover;
  const permissionsUnsupported = issue.detail === TASK_PERMISSIONS_UNSUPPORTED_REASON;
  const canControl = Boolean(onControl) && task.revision !== undefined && !task.archivedAt;
  const canResetBudget = canControl && issue.detail === 'dispatch_budget_paused' &&
    task.allowedActions.includes('reset_automatic_budget');
  const modelIssue = issue.state === 'model_blocked' || issue.detail.startsWith('model_') ||
    issue.detail === 'provider_quota_exhausted' || issue.detail === 'provider_rate_limited';
  const canChangeModel = !permissionsUnsupported && modelIssue && canControl && Boolean(onOpenTaskModels);

  const action = issue.canRecover ? 'recover' : issue.canStartOnce ? 'start_once' : 'retry_dispatch';
  const startOnce = action === 'start_once';
  const canAct = !waitingForSession && !permissionsUnsupported && canControl && (issue.canRetry || issue.canRecover || issue.canStartOnce) &&
    task.allowedActions.includes(action);
  const lastAttempt = new Date(issue.attemptedAt ?? '');
  const sessionDetail = Object.hasOwn(SESSION_DETAILS, issue.detail) ? SESSION_DETAILS[issue.detail] : undefined;
  const issueHandoffId = issue.handoffId;
  const confirmed = feedback.confirmed?.revision === task.revision ? feedback.confirmed?.action : undefined;
  const disabled = Boolean(feedback.busy || confirmed);

  async function submit(requestAction: DispatchAction) {
    const resetBudget = requestAction === 'reset_automatic_budget';
    const handoffId = resetBudget ? undefined : issueHandoffId;
    if (!onControl || task.revision === undefined || inFlight.current || disabled ||
      !(resetBudget ? canResetBudget : canAct && handoffId && requestAction === action)) return;
    let request = pending.current;
    if (!request || request.handoffId !== handoffId || request.action !== requestAction ||
      request.expectedVersion !== task.currentVersion || request.expectedRevision !== task.revision) {
      request = {
        projectId: task.projectId,
        taskId: task.taskId,
        action: requestAction,
        ...(canChangeModel && useTaskModel && (requestAction === 'retry_dispatch' || requestAction === 'recover')
          && { useTaskModel: true }),
        ...(requestAction === 'recover' && { discardRunningClaim: true as const }),
        ...(handoffId && { handoffId }),
        expectedVersion: task.currentVersion,
        expectedRevision: task.revision,
        requestId: globalThis.crypto?.randomUUID?.() ?? `dispatch-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    }
    pending.current = request;
    inFlight.current = true;
    setFeedback({ busy: requestAction });
    try {
      await onControl(request);
      pending.current = null;
      if (!mounted.current) return;
      setFeedback({ confirmed: { action: requestAction, revision: task.revision } });
      onRefresh();
    } catch (error) {
      const conflict = error instanceof HubAdapterError && (error.code === 'CONFLICT' || error.status === 409);
      if (conflict) pending.current = null;
      if (!mounted.current) return;
      if (conflict) {
        const latestVersion = error.current?.currentVersion;
        const latestOwner = error.current?.currentOwner;
        const details = [
          typeof latestVersion === 'string' ? `版本 ${latestVersion}` : '',
          typeof latestOwner === 'string' ? `负责人 ${getMemberProfile(latestOwner).name}` : '',
        ].filter(Boolean).join('，');
        setFeedback({
          error: details ? `事项状态已变化。当前为${details}，请确认后重试。`
            : '事项状态已变化。请查看最新版本与负责人，再决定是否重试。',
        });
        onRefresh();
      } else {
        setFeedback({ error: error instanceof Error ? error.message : '尚未确认这次派发操作。' });
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <section className="salon-version-strip dispatch-issue-strip" aria-label="自动派发状态">
      <AlertTriangle size={15} aria-hidden="true" />
      <div className="dispatch-issue-context">
        <strong>{confirmed && confirmed !== 'reset_automatic_budget' ? '已重新排队，等待领取'
          : permissionsUnsupported ? '当前通道不支持事项执行权限'
          : waitingForSession ? '等待原会话释放' : startOnce ? '派发等待手动启动' : issueLabel}</strong>
        <details className="dispatch-attempt-details">
          <summary>派发详情</summary>
          {Number.isFinite(lastAttempt.valueOf()) && (
            <time dateTime={issue.attemptedAt}>{lastAttempt.toLocaleString('zh-CN')} · </time>
          )}
          交接 {issueHandoffId}
        </details>
        {waitingForSession ? <span>这条交办已保留，原会话释放后将自动续接。</span>
          : !confirmed && sessionDetail && <span>{sessionDetail}</span>}
        {sessionBusy && <span>先在「事项会话」核对原会话。若上一轮仍在执行，等它结束后再查看状态。</span>}
        {sessionBusy && recipient === 'deepseek' && (
          <details>
            <summary>DeepSeek已停止，还在等待怎么办</summary>
            <ol>
              <li>在 Windows 托盘右键 Our Future，查看「Hub 状态」。核对托盘显示的地址与当前控制台使用的 Hub 地址。</li>
              <li>端口正确但仍占用时，先确认 DeepSeek Harness 里没有其他运行中的会话，再用它的托盘菜单「退出 DeepSeek Harness」。切换页面后进程仍可能持有原会话。</li>
              <li>{waitingForSession ? '保持工作台打开，等下一轮自动重试，再点「刷新事项状态」。' : '原会话释放后，在当前事项点「重试派发」。'}</li>
            </ol>
          </details>
        )}
        {permissionsUnsupported && <span>当前助手的连接无法执行这类事项。可在「事项数据与目标 → 执行权限」把这条交办改派给Codex或DeepSeek。</span>}
        {permissionsUnsupported && canControl && onOpenTaskExecutionPermissions && (
          <button type="button" className="desk-inline-link" onClick={onOpenTaskExecutionPermissions}>打开执行权限</button>
        )}
        {canResetBudget && <span>保留运行记录，恢复本事项的可用次数。仅因次数限制暂停且可派发的交办会重新排队。</span>}
        {canChangeModel && (
          <div className="dispatch-model-recovery" data-testid="dispatch-guidance">
            <button type="button" className="desk-inline-link" onClick={onOpenTaskModels}
              disabled={Boolean(feedback.busy)}>更改事项默认模型</button>
            {canAct && !startOnce && <label>重试时使用
              <select value={useTaskModel ? 'task' : 'last'}
                disabled={disabled || pending.current?.expectedRevision === task.revision}
                onChange={event => setUseTaskModel(event.target.value === 'task')}>
                <option value="task">当前事项默认模型</option>
                <option value="last">这条派发的模型设置</option>
              </select>
            </label>}
          </div>
        )}
        {feedback.error && <span role="alert">{feedback.error}</span>}
        {confirmed && <span role="status">{confirmed === 'reset_automatic_budget' ? '已恢复本事项的自动启动次数。'
          : confirmed === 'start_once' ? '已提交本次启动请求，等待领取。' : '已提交重试请求，等待执行回执。'}</span>}
      </div>
      {waitingForSession && (
        <button type="button" className="subtle-button" onClick={onRefresh}>刷新事项状态</button>
      )}
      {canAct && (
        <button
          type="button"
          className="ink-button"
          disabled={disabled}
          onClick={() => void submit(action)}
        >
          <RefreshCw size={13} aria-hidden="true" />
          {feedback.busy === action ? (startOnce ? '正在请求启动…' : '正在请求重试…') : DISPATCH_ACTION_LABELS[action]}
        </button>
      )}
      {canResetBudget && (
        <button type="button" className="subtle-button" disabled={disabled} onClick={() => void submit('reset_automatic_budget')}>
          {feedback.busy === 'reset_automatic_budget' ? '正在恢复次数…' : DISPATCH_ACTION_LABELS.reset_automatic_budget}
        </button>
      )}
    </section>
  );
}
