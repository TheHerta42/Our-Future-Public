import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { formatInboxTime } from '../lib/inboxTime';
import { modelIdLabel } from '../lib/modelId';
import {
  AlertCircle,
  BookmarkCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Inbox,
  Info,
  MessageSquare,
  PanelRight,
  RefreshCw,
  ShieldCheck,
  Target,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  ALL_ASSISTANTS,
  ASSISTANT_ROSTER,
  WORKBUDDY_MEMBERS,
  isWorkBuddyMember,
  INBOX_KIND_LABEL,
  getMemberProfile,
  getTaskModeLabel,
  getTaskOwnerLabel,
  getTaskStatusLabel,
  getTimelineStatusLabel,
  isAssistantMemberId,
} from '../constants/members';
import type { RightDrawerTab } from '../hooks/useConsoleState';
import type { RequirementState } from '../lib/optimizations';
import type {
  AssistantMemberId,
  EvidenceRef,
  ExecutionRun,
  InboxEntrySummary,
  InboxHandoffDetail,
  MemberId,
  ProjectSummary,
  SessionBusyOrigin,
  TaskSummary,
  TaskControlRequest,
  WorkflowInfo,
} from '../types/hub';
import { MemberBadge, MemberEmblem } from './MemberBadge';
import { ReceiptCard, ReceiptOverview } from './ReceiptCard';
import {CloudTrace,InboxPending} from './CloudTrace';
import { receiptDecisionDisplay } from '../lib/workflowPresentation';
import { TaskModelEditor, type LoadModelCapabilities, type SaveTaskModel } from './TaskModelFields';
import { TaskPermissionEditor, type ExecutionPermissionsApi } from './TaskExecutionPermissions';
import { WorkflowProgress } from './WorkflowProgress';
import { workflowRequirementLabel } from './WorkflowControls';
import '../styles/inspector-sections.css';

const MODEL_SOURCE_LABELS: Record<ExecutionRun['modelSource'], string> = {
  acp_confirmed: 'ACP 已确认',
  acp_default: '系统默认',
  client_reported: '客户端上报',
  unreported: '未上报',
};

const SESSION_BUSY_LABELS: Record<SessionBusyOrigin, string> = {
  acp_write_handle: 'DeepSeek ACP 报告写入句柄已被占用',
  deepseek_desktop_bridge: 'DeepSeek 桌面桥接报告会话忙碌',
};

const RUN_STATE_LABELS: Record<string, string> = {
  pending: '待执行',
  starting: '等待启动确认',
  running: '执行中',
  in_progress: '执行中',
  closing: '正在结束',
  reconciling: '等待核对',
  paused: '已暂停',
  interrupted: '已中断',
  cancelled: '已取消',
  ended: '本次运行已结束',
  finished: '已完成',
  blocked: '受阻',
  failed: '失败',
  waiting_approval: '待批准',
};

function InspectorSection({
  title, icon: Icon, badge, testId, children,
}: {
  title: string;
  icon: LucideIcon;
  badge?: string | number;
  testId?: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  return (
    <section className="inspector-card inspector-disclosure" data-testid={testId} aria-label={title}>
      <h3>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((previous) => !previous)}
        >
          <Icon size={14} aria-hidden="true" />
          <span>{title}</span>
          {badge !== undefined && <span className="sidebar-count">{badge}</span>}
          <ChevronRight size={15} className="inspector-chevron" aria-hidden="true" />
        </button>
      </h3>
      <div id={contentId} hidden={!expanded} className="inspector-section-content">
        {expanded && children}
      </div>
    </section>
  );
}

const RUN_PAGE_SIZE = 5;

function durationLabel(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

function RunDurations({ run }: { run: ExecutionRun }) {
  if (!run.queuedAt) return null;
  const queued = Date.parse(run.queuedAt);
  const dispatched = Date.parse(run.createdAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
  const unconfirmed = run.unconfirmedAt ? Date.parse(run.unconfirmedAt) : end;
  const started = run.startedAt ? Date.parse(run.startedAt) : unconfirmed;
  const budget = run.budgetPausedAt ? dispatched - Date.parse(run.budgetPausedAt) : 0;
  const durations = [
    { label: '排队及等待启动', ms: started - queued - budget },
    { label: '预算暂停至派发', ms: budget },
    { label: '确认运行', ms: unconfirmed - started },
    { label: '等待核对', ms: end - unconfirmed },
  ];
  return <>{durations.filter(item => item.ms > 0).map(item => (
    <div className="execution-run-row" key={item.label}><dt>{item.label}</dt><dd>{durationLabel(item.ms)}</dd></div>
  ))}</>;
}

function RunHistory({ runs }: { runs: ExecutionRun[] }) {
  const [limit, setLimit] = useState(RUN_PAGE_SIZE);
  const visibleRuns = runs.slice(-limit).reverse();
  return (
    <>
      <ol className="execution-run-list">
        {visibleRuns.map((run) => {
          const requested = modelIdLabel(run.requestedModel ?? '系统默认');
          const effective = modelIdLabel(run.effectiveModel ?? '未上报');
          const sessionBusyOrigin = run.metadata?.sessionBusyOrigin;
          const usage = run.metadata?.contextAtDispatch;
          const mismatch =
            run.requestedModel !== null &&
            run.effectiveModel !== null &&
            run.requestedModel !== run.effectiveModel;
          return (
            <li
              key={run.runId}
              className="execution-run-item"
              data-testid={`run-${run.runId}`}
            >
              <div className="execution-run-head">
                <MemberBadge memberId={run.recipient} size="sm" />
                <span className={`status-pill run-state-${run.state}`}>
                  {run.errorCode === 'provider_session_busy' && !run.startedAt ? '会话忙，本次未启动' : RUN_STATE_LABELS[run.state] ?? run.state}
                </span>
                <time dateTime={run.createdAt} className="execution-run-time" title="北京时间">
                  {formatInboxTime(run.createdAt)}
                </time>
              </div>
              <dl className="execution-run-models">
                <RunDurations run={run} />
                <div className="execution-run-row">
                  <dt>请求模型</dt>
                  <dd data-testid={`run-requested-${run.runId}`}>{requested}</dd>
                </div>
                <div className="execution-run-row">
                  <dt>生效模型</dt>
                  <dd data-testid={`run-effective-${run.runId}`}>
                    {effective}
                    {mismatch ? (
                      <span
                        className="model-mismatch-tag"
                        data-testid={`run-mismatch-${run.runId}`}
                      >
                        与请求不一致
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div className="execution-run-row">
                  <dt>来源</dt>
                  <dd data-testid={`run-source-${run.runId}`}>
                    {MODEL_SOURCE_LABELS[run.modelSource]}
                  </dd>
                </div>
                {run.cloud && <div className="execution-run-row cloud-details"><dt>网页与回执</dt><dd>
                  <CloudTrace data={run.cloud} hold={run.unconfirmedAt}/>
                </dd></div>}
                {run.errorCode ? (
                  <div className="execution-run-row">
                    <dt>错误码</dt>
                    <dd data-testid={`run-error-${run.runId}`}>{run.errorCode==='gemini_reply_timeout'?'等待云端回复超时':run.errorCode}</dd>
                  </div>
                ) : null}
                {sessionBusyOrigin && (
                  <div className="execution-run-row">
                    <dt>占用报告</dt>
                    <dd>{SESSION_BUSY_LABELS[sessionBusyOrigin]}</dd>
                  </div>
                )}
                {usage && (
                  <div className="execution-run-row">
                    <dt>派单前上下文</dt>
                    <dd>{(usage.pressureTokens / usage.contextWindow * 100).toFixed(1)}% · {usage.pressureTokens.toLocaleString()} / {usage.contextWindow.toLocaleString()} tokens（DSH 上次请求）</dd>
                  </div>
                )}
              </dl>
            </li>
          );
        })}
      </ol>
      {limit < runs.length && (
        <button
          type="button"
          className="subtle-button inspector-more-runs"
          onClick={() => setLimit((previous) => previous + RUN_PAGE_SIZE)}
        >
          显示更早的运行（还有 {runs.length - limit} 条）
        </button>
      )}
    </>
  );
}

function ConfirmGoalButton({ disabled, onConfirm }: { disabled: boolean; onConfirm?: () => void | Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!onConfirm || saving) return;
    setError(null);
    setSaving(true);
    try {
      await onConfirm();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '请稍后重试。');
    } finally {
      setSaving(false);
    }
  };
  return <>
    <button type="button" className="ink-button" onClick={() => void submit()} disabled={disabled || saving || !onConfirm}>
      <CheckCircle2 size={13} aria-hidden="true" />
      <span>{saving ? '正在保存目标…' : '确认这是我的目标'}</span>
    </button>
    {error && <p className="goal-archive-tip goal-archive-notice" role="alert">目标保存失败，草稿已保留。{error}</p>}
  </>;
}

interface RightInspectorDrawerProps {
  isOpen: boolean;
  activeTab: RightDrawerTab;
  onSelectTab: (tab: RightDrawerTab) => void;
  isModalBlockingEscape?: boolean;
  onClose: () => void;
  project: ProjectSummary | null;
  task: TaskSummary | null;
  workflowInfo?: WorkflowInfo | null;
  getProjectModelCapabilities?: LoadModelCapabilities;
  onUpdateTaskMemberModel?: SaveTaskModel;
  executionPermissionsApi?: ExecutionPermissionsApi;
  textReassignmentMembers?: AssistantMemberId[];
  projectDirectory?: string | null;
  executionPermissionsRefreshKey?: string;
  onControlTask?: (request: TaskControlRequest) => Promise<void>;
  onOpenWorkflowDecision?: (receiptId?: string) => void;
  tasks?: TaskSummary[];
  onSelectTask?: (taskId: string) => void;
  activeMember: MemberId;
  inboxJump?: number;
  delegationPreview?: ReactNode;
  onSelectMember: (member: MemberId) => void;
  entries: InboxEntrySummary[];
  inboxCountsByMember: Partial<Record<MemberId, number | null>>;
  loading: boolean;
  error: string | null;
  selectedHandoffId: string | null;
  detail: InboxHandoffDetail | null;
  detailLoading: boolean;
  detailError: string | null;
  onToggleHandoff: (handoffId: string) => void;
  onOpenEvidence: (evidence: EvidenceRef) => void;
  onRefresh: () => void;
  /** 逐次运行的公开结构（请求/生效模型、来源、状态）；null 表示尚未加载 */
  executionRuns?: ExecutionRun[] | null;
  executionRunsLoading?: boolean;
  executionRunsError?: string | null;
  /** 「整理我的需求」当前版本的草稿与确认状态 */
  requirement?: RequirementState | null;
  onUpdateRequirementDraft?: (text: string) => void;
  onConfirmRequirement?: () => void | Promise<void>;
  onRequestRequirementTidy?: () => Promise<void> | void;
  onAdoptLateRequirement?: () => void;
}

export function RightInspectorDrawer({
  isOpen,
  activeTab,
  onSelectTab,
  isModalBlockingEscape = false,
  onClose,
  project,
  task,
  workflowInfo,
  getProjectModelCapabilities,
  onUpdateTaskMemberModel,
  executionPermissionsApi,
  textReassignmentMembers,
  projectDirectory,
  executionPermissionsRefreshKey = '',
  onControlTask,
  onOpenWorkflowDecision,
  tasks = [],
  onSelectTask,
  activeMember,
  inboxJump, delegationPreview,
  onSelectMember,
  entries,
  inboxCountsByMember,
  loading,
  error,
  selectedHandoffId,
  detail,
  detailLoading,
  detailError,
  onToggleHandoff,
  onOpenEvidence,
  onRefresh,
  executionRuns = null,
  executionRunsLoading = false,
  executionRunsError = null,
  requirement = null,
  onUpdateRequirementDraft,
  onConfirmRequirement,
  onRequestRequirementTidy,
  onAdoptLateRequirement,
}: RightInspectorDrawerProps) {
  const [technicalOpen, setTechnicalOpen] = useState<Record<string, boolean>>(
    {},
  );
  const [tidyPending, setTidyPending] = useState(false);
  const [tidyError, setTidyError] = useState<string | null>(null);
  const selectedCard = useRef<HTMLButtonElement>(null);
  const targetVisible = entries.some(entry => entry.handoffId === selectedHandoffId) && !loading;
  const targetLoaded = Boolean(detail && detail.handoffId === selectedHandoffId && detail.recipient === activeMember);
  useLayoutEffect(() => {
    if (isOpen && activeTab === 'inbox' && targetVisible) {
      selectedCard.current?.scrollIntoView?.({ block: 'start', inline: 'nearest' });
    }
  }, [selectedHandoffId, activeMember, targetVisible, targetLoaded, isOpen, activeTab, inboxJump]);

  useEffect(() => {
    if (!isOpen || isModalBlockingEscape) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isModalBlockingEscape, onClose]);

  if (!isOpen) {
    return null;
  }

  const capturedGoals = Array.isArray(task?.capturedGoals)
    ? task.capturedGoals
    : [];
  const participants = Array.isArray(task?.participants) ? task.participants : [];
  const allowedActions = Array.isArray(task?.allowedActions)
    ? task.allowedActions
    : [];

  const tabMembers: MemberId[] = ['user', ...ASSISTANT_ROSTER];
  const nativeMembers = (project?.activeMembers ?? ALL_ASSISTANTS).filter(member => !isWorkBuddyMember(member));
  const newestReceipt = entries.findIndex(item => item.submittedAt || item.receiptPreview || item.recipient === 'user');

  const defaultInboxTarget: MemberId = participants.includes(
    'antigravity',
  )
    ? 'antigravity'
    : (participants[0] ?? 'antigravity');

  const evidenceAuthorization = detail?.evidence.find(
    (ev) => ev.authorization,
  )?.authorization;
  const evidenceNeedsScope = Boolean(
    detail?.evidence.some((ev) => !ev.authorization),
  );

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />

      <aside
        className="arch-drawer arch-drawer-right"
        aria-label="事项数据与个人收件箱面板"
        data-testid="inbox-drawer"
      >
        <div className="drawer-header">
          <div className="drawer-header-title">
            {activeTab === 'overview' ? (
              <PanelRight size={17} aria-hidden="true" />
            ) : (
              <Inbox size={17} aria-hidden="true" />
            )}
            <div>
              <h2>
                {activeTab === 'overview' ? '事项数据与目标' : '事项收件箱'}
              </h2>
              <p className="drawer-subtitle">
                项目 {project ? project.title : '未选择项目'} · 事项{' '}
                {task ? task.title : '未选择'}
              </p>
            </div>
          </div>

          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭侧边面板并返回公开群"
            title="收起 (Esc)"
          >
            <X size={15} />
            <span>返回</span>
          </button>
        </div>

        <div
          className="inspector-primary-tabs"
          role="tablist"
          aria-label="切换事项概览或成员收件箱"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'overview'}
            className={`inspector-tab ${activeTab === 'overview' ? 'is-active' : ''}`}
            onClick={() => onSelectTab('overview')}
          >
            <Target size={14} aria-hidden="true" />
            <span>事项数据与目标</span>
            {capturedGoals.length > 0 && (
              <span className="tab-badge">+{capturedGoals.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'inbox'}
            className={`inspector-tab ${activeTab === 'inbox' ? 'is-active' : ''}`}
            onClick={() => onSelectTab('inbox')}
          >
            <Inbox size={14} aria-hidden="true" />
            <span>收件箱</span>
          </button>
        </div>

        {activeTab === 'overview' ? (
          <div className="drawer-scroll-body" data-testid="overview-panel">
            {!task ? (
              <div className="empty-mini empty-mini-box">
                当前项目尚未选中协作事项。
              </div>
            ) : (
              <Fragment key={JSON.stringify([project?.projectId, task.taskId])}>
                <section className="inspector-card">
                  <div className="inspector-card-head">
                    <span className="mode-badge">
                      {getTaskModeLabel(task.mode)}
                    </span>
                    <span className={`status-pill status-${task.status}`}>
                      {getTaskStatusLabel(task)}
                    </span>
                    <span className="version-chip">
                      当前输入版本：{task.currentVersion}
                    </span>
                  </div>

                  <h3 className="inspector-task-title">{task.title}</h3>

                  <dl className="inspector-meta-list">
                    <div className="inspector-meta-row">
                      <dt>{getTaskOwnerLabel(task)}</dt>
                      <dd>
                        <MemberBadge memberId={task.currentOwner} showEngine />
                      </dd>
                    </div>
                    <div className="inspector-meta-row">
                      <dt>结果回给</dt>
                      <dd>
                        <MemberBadge
                          memberId={task.resultRecipient}
                          showEngine
                        />
                      </dd>
                    </div>
                    <div className="inspector-meta-row">
                      <dt>参与成员（仅本事项）</dt>
                      <dd className="participants-list">
                        {participants.length > 0 ? (
                          participants.map((memberId) => (
                            <MemberBadge
                              key={memberId}
                              memberId={memberId}
                              size="sm"
                            />
                          ))
                        ) : (
                          <span className="empty-mini">暂无指定成员</span>
                        )}
                      </dd>
                    </div>
                  </dl>

                  <TaskModelEditor key={JSON.stringify([task.projectId, task.taskId])}
                    members={[...nativeMembers, ...WORKBUDDY_MEMBERS.filter(member =>
                      textReassignmentMembers?.includes(member) || task.memberModels?.[member])]}
                    models={task.memberModels} efforts={task.memberEfforts} geminiSlot={task.geminiSlot ?? undefined}
                    load={getProjectModelCapabilities}
                    onSave={task.archivedAt || project?.archivedAt ? undefined : onUpdateTaskMemberModel} />
                  {executionPermissionsApi && <TaskPermissionEditor key={JSON.stringify([task.projectId, task.taskId])}
                    directory={projectDirectory}
                    task={task} members={nativeMembers} textReassignmentMembers={textReassignmentMembers} api={executionPermissionsApi}
                    disabled={Boolean(task.archivedAt || project?.archivedAt)} refreshKey={executionPermissionsRefreshKey}
                    onControl={onControlTask} onRefresh={onRefresh} />}

                  <div className="inspector-actions-row">
                    <button
                      type="button"
                      className="subtle-button"
                      disabled={!allowedActions.includes('refresh')}
                      onClick={onRefresh}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span>刷新状态</span>
                    </button>
                    <button
                      type="button"
                      className="ink-button"
                      disabled={!allowedActions.includes('open_inbox')}
                      onClick={() => {
                        onSelectMember(defaultInboxTarget);
                        onSelectTab('inbox');
                      }}
                    >
                      <Inbox size={14} aria-hidden="true" />
                      <span>打开收件箱</span>
                    </button>
                  </div>
                </section>

                <section
                  className="inspector-card"
                  aria-label="整理我的需求与已收录要求"
                  data-testid="captured-goals-panel"
                >
                  <div className="drawer-section-head">
                    <Target size={14} aria-hidden="true" />
                    <h3>整理我的需求</h3>
                    <span className="sidebar-count">
                      {requirement ? `第 ${requirement.revision} 版` : '—'}
                    </span>
                  </div>

                  <p className="goal-archive-tip">
                    确认草稿后，会更新这个事项的目标。
                  </p>

                  {requirement?.confirmedText && (
                    <InspectorSection title="已确认目标" icon={CheckCircle2} badge={`第 ${requirement.confirmedRevision} 版`}>
                      <p className="inspector-outcome-text">{requirement.confirmedText}</p>
                    </InspectorSection>
                  )}

                  <label className="requirement-editor">
                    <span>当前需求草稿</span>
                    <textarea
                      rows={4}
                      value={requirement?.draftText ?? task.goal}
                      onChange={(event) =>
                        onUpdateRequirementDraft?.(event.target.value)
                      }
                      aria-label="整理我的需求草稿"
                    />
                  </label>

                  <div className="requirement-actions">
                    <ConfirmGoalButton
                      disabled={!requirement?.draftText.trim()}
                      onConfirm={onConfirmRequirement}
                    />
                    {isAssistantMemberId(task.currentOwner) && onRequestRequirementTidy && (
                      <button
                        type="button"
                        className="subtle-button"
                        disabled={tidyPending || !requirement?.draftText.trim()}
                        onClick={() => {
                          setTidyError(null);
                          setTidyPending(true);
                          Promise.resolve().then(onRequestRequirementTidy)
                            .catch((error: unknown) =>
                              setTidyError(
                                error instanceof Error
                                  ? error.message
                                  : '请负责人整理失败，请稍后重试。',
                              ),
                            )
                            .finally(() => setTidyPending(false));
                        }}
                      >
                        <span>
                          {tidyPending
                            ? '正在请负责人整理…'
                            : `@${getMemberProfile(task.currentOwner).name} 帮我整理`}
                        </span>
                      </button>
                    )}
                  </div>

                  {tidyError ? (
                    <p className="goal-archive-tip goal-archive-notice" role="alert">
                      {tidyError}
                    </p>
                  ) : null}

                  {requirement?.pendingTidy && !requirement.confirmedText ? (
                    <p className="requirement-pending">
                      已请负责人按第 {requirement.pendingTidy.baseRevision}{' '}
                      版草稿整理，整理稿返回前以你确认的版本为准。
                    </p>
                  ) : null}

                  {requirement?.lateDraft ? (
                    <div className="requirement-late" role="note">
                      <AlertCircle size={14} aria-hidden="true" />
                      <div>
                        <strong>收到一份晚到的整理稿（仅供核对）</strong>
                        <p>{requirement.lateDraft.text}</p>
                        <button
                          type="button"
                          className="ghost-mini-btn"
                          onClick={onAdoptLateRequirement}
                        >
                          拿来作为新草稿
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {capturedGoals.length > 0 ? (
                    <InspectorSection title="已收录的发言" icon={BookmarkCheck} badge={capturedGoals.length}>
                      <ol className="goal-archive-list">
                        {capturedGoals.map((entry, idx) => (
                          <li
                            key={entry.id}
                            className="goal-archive-item is-captured"
                          >
                            <div className="goal-archive-meta">
                              <span className="goal-origin-tag is-user">
                                <BookmarkCheck size={12} aria-hidden="true" />
                                <span>收录 #{idx + 1} · 你的发言</span>
                              </span>
                              <span>{entry.createdAt}</span>
                            </div>
                            <p>{entry.text}</p>
                          </li>
                        ))}
                      </ol>
                    </InspectorSection>
                  ) : null}

                  {task.goal && requirement && task.goal !== requirement.confirmedText && task.goal !== requirement.draftText ? (
                    <InspectorSection title="当前目标" icon={Target}>
                      <p className="goal-archive-tip">{task.goal}</p>
                    </InspectorSection>
                  ) : !task.goal && capturedGoals.length === 0 ? (
                    <p className="goal-archive-tip">这个事项还没有目标。</p>
                  ) : null}
                  {!task.supportsGoalCapture && (
                    <p className="goal-archive-tip goal-archive-notice">
                      <Info size={13} aria-hidden="true" />
                      <span>当前 Hub 的群发言不会自动收录为目标。</span>
                    </p>
                  )}
                </section>
                {task.latestOutcome && (
                  <InspectorSection title="最近回执" icon={CheckCircle2} badge={task.currentVersion}>
                    <p className="inspector-outcome-text">{task.latestOutcome}</p>
                  </InspectorSection>
                )}

                <InspectorSection title="逐次运行与模型核对" icon={ShieldCheck}
                  badge={executionRunsError ? '读取失败' : executionRuns?.length ?? '—'} testId="execution-runs-panel">
                  {executionRunsLoading && !executionRuns ? (
                    <p className="goal-archive-tip">正在读取运行记录…</p>
                  ) : executionRunsError ? (
                    <p className="goal-archive-tip goal-archive-notice" role="alert">
                      <AlertCircle size={13} aria-hidden="true" />
                      <span>{executionRunsError}</span>
                    </p>
                  ) : !executionRuns || executionRuns.length === 0 ? (
                    <p className="goal-archive-tip">
                      这个事项还没有运行记录。
                    </p>
                  ) : (
                    <RunHistory runs={executionRuns} />
                  )}
                </InspectorSection>

                <InspectorSection title="事项会话" icon={MessageSquare} badge={tasks.length} testId="task-sessions-panel">
                  <ul className="task-session-list">
                    {tasks.map((item) => (
                      <li key={item.taskId}>
                        <button
                          type="button"
                          className={`task-session-item ${item.taskId === task?.taskId ? 'is-active' : ''}`}
                          aria-current={item.taskId === task?.taskId ? 'true' : undefined}
                          onClick={() => onSelectTask?.(item.taskId)}
                        >
                          <span className="task-session-title">{item.title}</span>
                          <span className="task-session-meta">
                            {getTaskModeLabel(item.mode)} ·{' '}
                            {getTaskStatusLabel(item)}
                          </span>
                        </button>
                      </li>
                    ))}
                    {tasks.length === 0 ? (
                      <li className="empty-mini">本项目还没有事项会话。</li>
                    ) : null}
                  </ul>
                </InspectorSection>
              </Fragment>
            )}
          </div>
        ) : (
          <>
            <WorkflowProgress task={task} workflow={workflowInfo} />
            <div
              className="inbox-member-tabs"
              role="tablist"
              aria-label="按成员查看收件箱"
            >
              {tabMembers.map((memberId) => {
                const isSelected = memberId === activeMember;
                const profile = getMemberProfile(memberId);
                const isOperator = memberId === 'user';
                const tabName = isOperator ? '我的' : memberId === 'workbuddy' ? 'WB 国内' :
                  memberId === 'workbuddy-intl' ? 'WB 国际' : profile.name;
                const memberCount = inboxCountsByMember[memberId] ?? (isWorkBuddyMember(memberId) && !(memberId in inboxCountsByMember) ? 0 : null);
                return (
                  <button
                    key={memberId}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-label={`${isOperator ? '我的收件箱' : profile.name + '收件箱'} ${memberCount ?? '加载中'}`}
                    title={`${isOperator ? '我的' : profile.name}收件箱 · ${memberCount ?? '加载中'}`}
                    className={`member-tab ${isSelected ? 'is-selected' : ''} ${profile.accentClass} ${isOperator ? 'is-operator-tab' : ''}`}
                    onClick={() => onSelectMember(memberId)}
                  >
                    <span
                      className={`member-tab-seal ${profile.accentClass}`}
                      aria-hidden="true"
                    >
                      <MemberEmblem memberId={memberId} />
                    </span>
                    <span className="member-tab-name">
                      {tabName}
                    </span>
                    <span className={`member-tab-count ${memberCount !== null && memberCount > 0 ? 'has-items' : ''}`}>
                      {memberCount !== null && memberCount > 999 ? '999+' : memberCount ?? '—'}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="drawer-scroll-body">
              {task && (activeMember==='user'||activeMember==='gemini') && <InboxPending task={task}/>}
              {activeMember==='user' && delegationPreview}
              {!project ? (
                <div className="empty-mini">请先选择合作项目。</div>
              ) : loading ? (
                <div className="loading-stack" role="status" aria-live="polite">
                  <div className="skeleton-card" />
                  <div className="skeleton-card" />
                  <span className="loading-caption">
                    正在读取{getMemberProfile(activeMember).name}在本事项的收件箱…
                  </span>
                </div>
              ) : error ? (
                <div className="inline-alert inline-alert-error" role="alert">
                  <AlertCircle size={16} aria-hidden="true" />
                  <span>{error}</span>
                </div>
              ) : entries.length === 0 ? (
                <div className="empty-mini empty-mini-box">
                  <Inbox size={20} aria-hidden="true" />
                  <div>
                    <strong>
                      {activeMember === 'user'
                        ? '当前事项还没有待你核对的结果'
                        : `${getMemberProfile(activeMember).name}在本事项暂无收件`}
                    </strong>
                    <p>
                      {activeMember === 'user'
                        ? '成员提交回执后，需要你核对的内容会统一出现在这里，不会散落在各成员收件箱。'
                        : '收件箱按项目与事项独立：切换事项后只显示该事项的交接。'}
                    </p>
                  </div>
                </div>
              ) : (
                <ul className="inbox-list" role="list">
                  {entries.map((entry, index) => {
                    const isExpanded = entry.handoffId === selectedHandoffId;
                    const worker = entry.assignedTo ?? entry.receiptPreview?.memberId ?? (entry.recipient !== 'user' ? entry.recipient : undefined);
                    const destination = entry.deliverTo ?? (entry.recipient === 'user' ? 'user' : undefined);
                    const returned = Boolean(entry.submittedAt || entry.receiptPreview || entry.recipient === 'user');
                    const when = entry.submittedAt || entry.createdAt;
                    const deliveryKey = JSON.stringify([entry.projectId, entry.taskId, activeMember, entry.handoffId]);
                    const matchedDetail =
                      isExpanded &&
                      detail &&
                      detail.handoffId === entry.handoffId &&
                      detail.taskId === entry.taskId &&
                      detail.projectId === entry.projectId
                        ? detail
                        : null;

                    return (
                      <li
                        key={entry.handoffId}
                        className={`inbox-card ${isExpanded ? 'is-expanded' : ''}`}
                        data-handoff-id={entry.handoffId}
                      >
                        <button
                          type="button"
                          className="inbox-card-trigger"
                          ref={isExpanded ? selectedCard : undefined}
                          aria-expanded={isExpanded}
                          onClick={() => {
                            onToggleHandoff(entry.handoffId);
                          }}
                        >
                          <div className="inbox-envelope-route">
                            <strong>{returned
                              ? worker && destination ? `${getMemberProfile(worker).name}交回给${getMemberProfile(destination).name}` : '交接回执'
                              : `${getMemberProfile(entry.sender).name}${entry.kind === 'notice' ? '通知' : '派给'}${getMemberProfile(entry.recipient).name}`}</strong>
                            {returned && index === newestReceipt &&
                              <span className="inbox-latest">最新回执</span>}
                          </div>
                          <div className="inbox-envelope-meta">
                            {returned && worker && <span>{getMemberProfile(entry.sender).name}派给{getMemberProfile(worker).name}</span>}
                            {when && <time dateTime={when} title={`北京时间 ${formatInboxTime(when)}`}>{entry.submittedAt ? '送达' : '派发'} {formatInboxTime(when)}</time>}
                          </div>
                          {entry.receiptPreview ? (
                            <div className="inbox-card-top">
                              <ReceiptOverview receipt={entry.receiptPreview}
                                decision={receiptDecisionDisplay(entry.receiptPreview, entry, task, workflowInfo)} />
                              <span className="expand-chevron" aria-hidden="true">
                                {isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                              </span>
                            </div>
                          ) : (
                            <>
                              <div className="inbox-card-top">
                                <span className={`kind-pill kind-${entry.kind}`}>
                                  {activeMember === 'user'
                                    ? '交回给我'
                                    : INBOX_KIND_LABEL[entry.kind]}
                                </span>
                                <span
                                  className={`status-pill status-${entry.status}`}
                                >
                                  {getTimelineStatusLabel(entry.status)}
                                </span>
                                <span className="expand-chevron" aria-hidden="true">
                                  {isExpanded ? (
                                    <ChevronDown size={15} />
                                  ) : (
                                    <ChevronRight size={15} />
                                  )}
                                </span>
                              </div>

                              <div className="inbox-card-title-row">
                                <strong>{entry.taskTitle}</strong>
                              </div>

                              <div className="inbox-card-meta">
                                <span>附件 {entry.evidenceCount}</span>
                              </div>
                            </>
                          )}
                        </button>

                        {isExpanded && (
                          <div
                            className="inbox-detail-panel"
                            data-testid={`inbox-detail-${entry.handoffId}`}
                          >
                            {detailLoading && !matchedDetail ? (
                              <div
                                className="loading-stack compact"
                                role="status"
                                aria-live="polite"
                              >
                                <div className="skeleton-line" />
                                <div className="skeleton-line short" />
                                <span className="loading-caption">
                                  正在通过独立详情接口读取定向正文…
                                </span>
                              </div>
                            ) : detailError && !matchedDetail ? (
                              <div
                                className="inline-alert inline-alert-error"
                                role="alert"
                              >
                                {detailError}
                              </div>
                            ) : matchedDetail?.receipt ? (
                              <ReceiptCard
                                key={deliveryKey} openDelivery
                                detail={matchedDetail} receipt={matchedDetail.receipt} preview={entry.receiptPreview}
                                task={task} workflow={workflowInfo} onOpenDecision={onOpenWorkflowDecision}
                                onOpenEvidence={onOpenEvidence}
                              />
                            ) : matchedDetail ? (
                              <>
                                <div className="detail-natural-strip">
                                  <div>
                                    <strong>
                                      {getMemberProfile(matchedDetail.sender).name}
                                      发来一件
                                      {matchedDetail.kind === 'notice'
                                        ? '回执知会'
                                        : '交办'}
                                    </strong>
                                    <p>
                                      还没有回执，正文与依据如下。
                                      原始编号默认收起，需要时再展开。
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    className="text-toggle-button"
                                    aria-expanded={Boolean(
                                      technicalOpen[matchedDetail.handoffId],
                                    )}
                                    onClick={() =>
                                      setTechnicalOpen((prev) => ({
                                        ...prev,
                                        [matchedDetail.handoffId]:
                                          !prev[matchedDetail.handoffId],
                                      }))
                                    }
                                  >
                                    <span>
                                      {technicalOpen[matchedDetail.handoffId]
                                        ? '收起技术详情'
                                        : '技术详情'}
                                    </span>
                                  </button>
                                </div>

                                {technicalOpen[matchedDetail.handoffId] ? (
                                  <div className="detail-verify-strip">
                                    <span>
                                      交接编号：
                                      <code>{matchedDetail.handoffId}</code>
                                    </span>
                                    <span>
                                      收到顺序：第 {matchedDetail.sequence} 封
                                    </span>
                                    <span>
                                      输入版本：{matchedDetail.inputVersion}
                                    </span>
                                    <span>
                                      发送人编号：
                                      <code>{matchedDetail.sender}</code>
                                    </span>
                                    <span>
                                      收件人编号：
                                      <code>{matchedDetail.recipient}</code>
                                    </span>
                                  </div>
                                ) : null}

                                <div className="detail-authorization-box">
                                  <ShieldCheck size={14} aria-hidden="true" />
                                  <div>
                                    <strong>授权说明（打开证据前）</strong>
                                    {evidenceAuthorization ? (
                                      <>
                                        <p>
                                          授权对象：
                                          {evidenceAuthorization.subject === 'user'
                                            ? '你（操作者）'
                                            : '指定成员'}
                                          ；允许动作：
                                          {evidenceAuthorization.actions.join('、')}
                                          ；适用范围：本事项「
                                          {entry.taskTitle}」（
                                          {evidenceAuthorization.taskId}）。
                                        </p>
                                        <span
                                          className={`authorization-effective ${
                                            evidenceAuthorization.granted
                                              ? 'is-granted'
                                              : 'is-denied'
                                          }`}
                                        >
                                          实际生效：
                                          {evidenceAuthorization.granted
                                            ? '只读打开（已授权）'
                                            : '不可用'}
                                        </span>
                                      </>
                                    ) : (
                                      <p className="authorization-gap">
                                        授权范围待补：这份旧证据没有记录授权对象、允许动作与适用范围，暂按当前事项只读处理。
                                      </p>
                                    )}
                                    {evidenceNeedsScope && evidenceAuthorization ? (
                                      <span className="authorization-gap">
                                        另有旧证据缺少授权范围记录，已标为待补。
                                      </span>
                                    ) : null}
                                  </div>
                                </div>

                                <div className="detail-body-box">
                                  <div className="detail-section-label">
                                    定向正文
                                  </div>
                                  <p className="detail-body-text">
                                    {matchedDetail.body}
                                  </p>
                                </div>

                                {Boolean(matchedDetail.requirements?.length) && (
                                  <div className="detail-body-box">
                                    <div className="detail-section-label">交接要求</div>
                                    <ul>
                                      {matchedDetail.requirements?.map(requirement => <li key={requirement.requirementId}>
                                        <strong>{workflowRequirementLabel(requirement.status)}</strong>
                                        <p className="detail-body-text">{requirement.text}</p>
                                        {requirement.note && <p className="detail-body-text">{requirement.note}</p>}
                                      </li>)}
                                    </ul>
                                  </div>
                                )}

                                <div className="detail-evidence-box">
                                  <div className="detail-section-label">
                                    证据链（哪份材料支持什么结论）
                                  </div>
                                  {matchedDetail.evidence.length === 0 ? (
                                    <p className="empty-mini">
                                      本封交接未附带证据文件。
                                    </p>
                                  ) : (
                                    <ul className="evidence-list">
                                      {matchedDetail.evidence.map((ev) => {
                                        const isAuthorized =
                                          ev.accessStatus === 'authorized';
                                        return (
                                          <li
                                            key={ev.id}
                                            className={`evidence-item ${
                                              isAuthorized
                                                ? 'is-authorized'
                                                : 'is-unavailable'
                                            }`}
                                          >
                                            <div className="evidence-info">
                                              <div className="evidence-name-row">
                                                <FileText
                                                  size={15}
                                                  aria-hidden="true"
                                                />
                                                <span className="evidence-name">
                                                  {ev.name}
                                                </span>
                                                <span
                                                  className={`evidence-status-tag ${
                                                    isAuthorized
                                                      ? 'tag-ok'
                                                      : 'tag-warn'
                                                  }`}
                                                >
                                                  {isAuthorized ? (
                                                    <>
                                                      <ShieldCheck
                                                        size={12}
                                                        aria-hidden="true"
                                                      />
                                                      <span>已授权</span>
                                                    </>
                                                  ) : (
                                                    <>
                                                      <AlertCircle
                                                        size={12}
                                                        aria-hidden="true"
                                                      />
                                                      <span>暂不可用</span>
                                                    </>
                                                  )}
                                                </span>
                                              </div>
                                              <p className="evidence-natural">
                                                {ev.summary ??
                                                  '说明待补：这条旧证据只有文件名/编号，尚未记录它支持的具体结论。'}
                                              </p>
                                              {ev.summary && ev.version ? (
                                                <span className="evidence-basis">
                                                  依据版本 {ev.version}
                                                </span>
                                              ) : null}
                                              {technicalOpen[
                                                matchedDetail.handoffId
                                              ] && ev.sha256 ? (
                                                <span className="evidence-hash">
                                                  SHA-256：{ev.sha256.slice(0, 16)}…
                                                </span>
                                              ) : null}
                                              {technicalOpen[
                                                matchedDetail.handoffId
                                              ] ? (
                                                <span className="evidence-hash">
                                                  证据编号：{ev.id}
                                                </span>
                                              ) : null}
                                              {!isAuthorized &&
                                                ev.unavailableReason && (
                                                  <p className="evidence-unavailable-note">
                                                    {ev.unavailableReason}
                                                  </p>
                                                )}
                                            </div>

                                            <button
                                              type="button"
                                              className={`evidence-open-btn ${
                                                isAuthorized
                                                  ? 'is-authorized'
                                                  : 'is-unavailable'
                                              }`}
                                              onClick={() => onOpenEvidence(ev)}
                                            >
                                              <span>
                                                {isAuthorized
                                                  ? '打开授权证据'
                                                  : '查看不可用原因'}
                                              </span>
                                              <ExternalLink
                                                size={13}
                                                aria-hidden="true"
                                              />
                                            </button>
                                          </li>
                                        );
                                      })}
                                    </ul>
                                  )}
                                </div>

                              </>
                            ) : null}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}
