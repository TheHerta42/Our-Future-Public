import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookmarkCheck,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  FolderOpen,
  GitBranch,
  Info,
  KeyRound,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  SendHorizontal,
  ShieldAlert,
  Target,
  WifiOff,
} from 'lucide-react';
import { detectLeadingMention, type HubDataAdapter } from '../api/hubAdapter';
import {
  ALL_ASSISTANTS,
  MEMBER_PROFILES,
  WORKFLOW_STAGES,
  canSendGroupMessage,
  getMemberProfile,
  getTaskOwnerLabel,
  getTimelineStatusLabel,
} from '../constants/members';
import type { ComposerScopeState } from '../hooks/useConsoleState';
import {
  dispatchAttemptFailed,
  isToolRecord,
  isWorkflowInterrupted,
  mergeTimelineEvents,
  statusRailLabel,
  type RequirementState,
} from '../lib/optimizations';
import type {
  AssistantMemberId,
  DataSourceMode,
  EvidenceRef,
  ExecutionRun,
  HubHealthInfo,
  MemberId,
  ProjectSummary,
  PublicTimelineEvent,
  RunnerModelCapabilities,
  TaskControlRequest,
  TaskSummary,
  WorkflowInfo,
} from '../types/hub';
import { DispatchStatus } from './DispatchStatus';
import { DispatchModelSettings } from './DispatchModelSettings';
import { receiptDecisionDisplay, receiptTransitionLabel } from '../lib/workflowPresentation';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { MemberBadge, MemberEmblem } from './MemberBadge';
import { TaskSessions } from './TaskSessions';
import { WorkflowDecision } from './WorkflowDecision';
import { HandoffDecisions } from './HandoffDecisions';
import { WorkflowProgress } from './WorkflowProgress';
import {
  WorkflowAdjustmentForm, WorkflowControlBar, workflowControlAnchor, workflowMessageSources,
  workflowRequirementLabel, type WorkflowAdjustmentChoice, type WorkflowAdjustmentDraft,
} from './WorkflowControls';
import { DeferWorkflowMessage, WorkflowRevisionPanel } from './WorkflowRevisions';
import {
  WorkflowAssistanceHistory, WorkflowDelegationForm,
  type WorkflowDelegationChoice, type WorkflowDelegationDraft, type WorkflowModelLookup,
} from './WorkflowDelegation';
import './TimelinePanel.css';

interface TimelinePanelProps {
  sourceMode: DataSourceMode;
  health: HubHealthInfo;
  project: ProjectSummary | null;
  noProjects: boolean;
  projectDirectory: string | null;
  task: TaskSummary | null;
  tasksLoading: boolean;
  awaitingNativeClaim?: ExecutionRun;
  timeline: PublicTimelineEvent[];
  timelineLoading: boolean;
  timelineError: string | null;
  getTaskSessions?: HubDataAdapter['getTaskSessions'];
  getWorkflowModels?: WorkflowModelLookup;
  workflowInfo: WorkflowInfo | null;
  selectedHandoffId: string | null;
  composerState: ComposerScopeState;
  onUpdateDraft: (draft: string) => void;
  onUpdateCaptureToGoal: (capture: boolean) => void;
  onUpdateModelChoice?: (choice: string | null | undefined) => void;
  onUpdateTaskMemberModel?: (member: AssistantMemberId, model: string | null) => Promise<void>;
  onOpenTaskModels?: () => void;
  onOpenTaskExecutionPermissions?: () => void;
  modelCapabilities?: RunnerModelCapabilities | null;
  modelCapabilitiesLoading?: boolean;
  onSendMessage: () => Promise<boolean>;
  onQuickDispatch?: (recipient: AssistantMemberId) => Promise<boolean>;
  runnableMembers?: AssistantMemberId[];
  onControlTask?: (request: TaskControlRequest) => Promise<void>;
  onOpenWorkflowModal: () => void;
  workflowArmed: boolean;
  workflowDailyView: boolean;
  canConfigureWorkflow: boolean;
  onDisarmWorkflow: () => void;
  onSwitchWorkflowView: (daily: boolean) => void;
  onInterruptWorkflow: () => Promise<void>;
  onSaveInterruptSupplement: () => Promise<void>;
  onResumeWorkflow: () => Promise<void>;
  onRerunWorkflow: () => void;
  workflowLaunchError?: string | null;
  onRetryWorkflowLaunch?: () => Promise<void> | void;
  requirement: RequirementState | null;
  onOpenMessageModal: (
    event: PublicTimelineEvent,
    jumpTargetMember: MemberId | null,
  ) => void;
  onRefresh: () => void;
  onOpenOverview: () => void;
  onManageTask?: (task: TaskSummary) => void;
  onEditGoal?: (task: TaskSummary) => void;
  onOpenProjectDrawer: () => void;
  onOpenInbox: (member: MemberId, handoffId?: string) => void;
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

type FoldLimitOption = 80 | 120 | 200 | 0;

const DEFAULT_FOLD_LIMIT = 80;
const FOLD_LIMIT_STORAGE_KEY = 'our_future_public_msg_fold_limit_v1';

function WithdrawHandoffButton({ event, handoffId, onControl, onRefresh }: {
  event: PublicTimelineEvent;
  handoffId: string;
  onControl: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
}) {
  const [state, setState] = useState<'ready' | 'sending' | 'withdrawn'>('ready');
  const [error, setError] = useState('');
  async function withdraw() {
    if (state !== 'ready' || !event.inputVersion) return;
    setError('');
    setState('sending');
    try {
      await onControl({ projectId: event.projectId, taskId: event.taskId, action: 'withdraw_handoff',
        handoffId, expectedVersion: event.inputVersion, requestId: `withdraw-${handoffId}` });
      setState('withdrawn');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤回失败，请刷新后重试。');
      setState('ready');
    }
    onRefresh();
  }
  return <>
    <button type="button" className="timeline-row-action" disabled={state !== 'ready'}
      aria-label={`撤回给${getMemberProfile(event.recipient ?? 'user').name}的这条交办`}
      onClick={() => void withdraw()}>
      {state === 'withdrawn' ? '已撤回' : state === 'sending' ? '撤回中…' : '撤回交办'}
    </button>
    {error && <span role="alert">{error}</span>}
  </>;
}

function readInitialFoldLimit(): FoldLimitOption {
  if (typeof window === 'undefined') return DEFAULT_FOLD_LIMIT;
  try {
    const raw = window.sessionStorage.getItem(FOLD_LIMIT_STORAGE_KEY);
    if (raw === '0') return 0;
    if (raw === '200') return 200;
    if (raw === '120') return 120;
    return DEFAULT_FOLD_LIMIT;
  } catch {
    return DEFAULT_FOLD_LIMIT;
  }
}

function exceedsFoldLimit(text: string, limit: number): boolean {
  return text.length > limit || /[\r\n\u2028\u2029]/u.test(text);
}

function buildFoldPreview(text: string, limit: number): string {
  const singleLine = text.replace(/\s*[\r\n\u2028\u2029]+\s*/gu, ' ').trim();
  if (singleLine.length > limit) {
    return `${singleLine.slice(0, limit).trimEnd().replace(/[\uD800-\uDBFF]$/, '')}…`;
  }
  return singleLine;
}

export function TimelinePanel({
  sourceMode,
  noProjects,
  health,
  project,
  projectDirectory,
  task,
  tasksLoading,
  awaitingNativeClaim,
  timeline,
  timelineLoading,
  timelineError,
  getTaskSessions,
  getWorkflowModels,
  workflowInfo,
  selectedHandoffId,
  composerState,
  onUpdateDraft,
  onUpdateCaptureToGoal,
  onUpdateModelChoice,
  onUpdateTaskMemberModel,
  onOpenTaskModels,
  onOpenTaskExecutionPermissions,
  modelCapabilities,
  modelCapabilitiesLoading,
  onSendMessage,
  onQuickDispatch,
  runnableMembers,
  onControlTask,
  onOpenWorkflowModal,
  workflowArmed,
  workflowDailyView,
  canConfigureWorkflow,
  onDisarmWorkflow,
  onSwitchWorkflowView,
  onInterruptWorkflow,
  onSaveInterruptSupplement,
  onResumeWorkflow,
  onRerunWorkflow,
  workflowLaunchError,
  onRetryWorkflowLaunch,
  requirement,
  onOpenMessageModal,
  onRefresh,
  onOpenOverview,
  onManageTask,
  onEditGoal,
  onOpenProjectDrawer,
  onOpenInbox,
  onOpenEvidence,
}: TimelinePanelProps) {
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>(
    {},
  );
  const [expandedBodies, setExpandedBodies] = useState<Record<string, boolean>>(
    {},
  );
  const [foldLimit, setFoldLimit] = useState<FoldLimitOption>(() =>
    readInitialFoldLimit(),
  );
  const [dispatchDraftToConfirm, setDispatchDraftToConfirm] = useState<string | null>(null);
  const [workflowDraft, setWorkflowDraft] = useState<WorkflowAdjustmentDraft | null>(null);
  const [delegationDraft, setDelegationDraft] = useState<(WorkflowDelegationDraft & { scope: string; generation: number }) | null>(null);
  const workflowDraftCounter = useRef(0);
  const dispatchConfirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const feedRef = useRef<HTMLElement | null>(null);
  const followLatest = useRef(true);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const feedScope = JSON.stringify([sourceMode, project?.projectId, task?.taskId]);
  const [retryConfirmation, setRetryConfirmation] = useState<{ scope: string; marks: Map<string, string> } | null>(null);
  const lastFeed = useRef({ scope: '', tailId: '' });

  useEffect(() => {
    setDispatchDraftToConfirm(null);
  }, [project?.projectId, task?.taskId, sourceMode, composerState.draft]);

  useEffect(() => {
    if (dispatchDraftToConfirm !== null) dispatchConfirmButtonRef.current?.focus();
  }, [dispatchDraftToConfirm]);

  useLayoutEffect(() => {
    setExpandedBodies({});
    setExpandedNotes({});
    followLatest.current = true;
  }, [feedScope]);

  const handleChangeFoldLimit = (nextLimit: FoldLimitOption) => {
    setFoldLimit(nextLimit);
    setExpandedBodies({});
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage.setItem(FOLD_LIMIT_STORAGE_KEY, String(nextLimit));
      } catch {
        // 忽略存储限制
      }
    }
  };

  const toggleNote = (eventId: string) => {
    setExpandedNotes((prev) => ({ ...prev, [eventId]: !prev[eventId] }));
  };

  const handleInsertMention = (memberId: AssistantMemberId) => {
    const tag = `@${MEMBER_PROFILES[memberId].name} `;
    const trimmed = composerState.draft.trimStart();
    if (trimmed.startsWith(tag)) {
      composerInputRef.current?.focus();
      return;
    }
    onUpdateDraft(`${tag}${composerState.draft}`);
    composerInputRef.current?.focus();
  };

  const capturedGoals = Array.isArray(task?.capturedGoals)
    ? task.capturedGoals
    : [];
  const supportsGoalCapture = Boolean(task?.supportsGoalCapture);
  const allowedToSend = canSendGroupMessage(task);
  const mentionTarget = detectLeadingMention(composerState.draft);
  const quickTarget = onQuickDispatch && task?.allowedActions.includes('quick_dispatch') &&
    mentionTarget && project?.activeMembers.includes(mentionTarget)
    ? mentionTarget : null;
  const directTarget = quickTarget && runnableMembers?.includes(quickTarget) ? quickTarget : null;
  const taskModel = quickTarget ? task?.memberModels?.[quickTarget] : undefined;
  const modelCandidates = modelCapabilities?.managed && modelCapabilities.switchSupported
    ? modelCapabilities.candidates ?? [] : [];
  const draftModel = composerState.modelChoice;
  const pendingRecipient = composerState.pendingRequest?.recipient;
  const awaitingDispatchRetry = composerState.uncertain && Boolean(pendingRecipient);

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!composerState.draft.trim() || composerState.sending || !allowedToSend || awaitingDispatchRetry) {
      return;
    }
    if (directTarget && onQuickDispatch) await onQuickDispatch(directTarget);
    else await onSendMessage();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const canInteractComposer =
    Boolean(task) && allowedToSend && !composerState.sending;
  const canConfirmDispatch = canInteractComposer && !composerState.uncertain;
  const showingDispatchConfirmation = dispatchDraftToConfirm === composerState.draft;

  const isWorkflowCompleted = workflowInfo?.status === 'completed';
  async function controlDispatch(request: TaskControlRequest) {
    if (!onControlTask) return;
    await onControlTask(request);
    if (request.action !== 'retry_dispatch' && request.action !== 'recover') return;
    const failure = [...timeline].reverse().find(event =>
      event.handoffId === request.handoffId && dispatchAttemptFailed(event));
    if (failure) {
      const timestamp = new Date().toISOString();
      setRetryConfirmation(previous => ({ scope: feedScope,
        marks: new Map(previous?.scope === feedScope ? previous.marks : []).set(failure.eventId, timestamp) }));
    }
  }
  const visibleTimeline = useMemo(
    () => mergeTimelineEvents(timeline, retryConfirmation?.scope === feedScope ? retryConfirmation.marks : undefined, awaitingNativeClaim),
    [timeline, retryConfirmation, feedScope, awaitingNativeClaim],
  );
  const toolRecords = useMemo(() => timeline.filter(event => event.projectId === task?.projectId
    && event.taskId === task?.taskId && isToolRecord(event)), [timeline, task?.projectId, task?.taskId]);
  const tailId = visibleTimeline[visibleTimeline.length - 1]?.eventId ?? '';
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed || !tailId || timelineLoading) return;
    const previous = lastFeed.current;
    if (previous.scope !== feedScope || (previous.tailId !== tailId && followLatest.current)) {
      feed.scrollTop = Math.max(0, feed.scrollHeight - feed.clientHeight);
    }
    lastFeed.current = { scope: feedScope, tailId };
  }, [feedScope, tailId, timelineLoading]);
  const workflowInterrupted = isWorkflowInterrupted(workflowInfo, task);
  const showWorkflowStepper =
    task?.mode === 'workflow' && !workflowDailyView;
  const visibleWorkflow = showWorkflowStepper && workflowInfo && task
    && (!workflowInfo.inputVersion || workflowInfo.inputVersion === task.currentVersion)
    ? workflowInfo : null;
  const controllableWorkflow = !task?.archivedAt && visibleWorkflow?.currentHandoffId ? visibleWorkflow : null;
  const messageSources = task ? workflowMessageSources(visibleTimeline, task) : [];
  const messageSourceIds = new Set(messageSources.map(event => event.eventId));
  const currentDraft = workflowDraft?.scope === feedScope ? workflowDraft : null;
  const currentDelegation = delegationDraft?.scope === feedScope ? delegationDraft : null;
  const workflowMembers = ALL_ASSISTANTS.filter(member => project?.activeMembers.includes(member));

  function openWorkflowAdjustment(choice: WorkflowAdjustmentChoice) {
    if (!task || !controllableWorkflow) return;
    setDelegationDraft(null);
    setWorkflowDraft({ ...choice, anchor: workflowControlAnchor(task, controllableWorkflow), scope: feedScope,
      generation: ++workflowDraftCounter.current });
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-workflow-adjustment-focus]')?.focus());
  }

  function openWorkflowDelegation(choice: WorkflowDelegationChoice, menu?: HTMLButtonElement) {
    if (!task || !controllableWorkflow) return;
    menu?.closest('details')?.removeAttribute('open');
    setWorkflowDraft(null);
    setDelegationDraft({ ...choice, anchor: workflowControlAnchor(task, controllableWorkflow), scope: feedScope,
      generation: ++workflowDraftCounter.current });
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-workflow-adjustment-focus]')?.focus());
  }

  return (
    <main className="desk-stage" aria-label="公开群协作空间">
      {health.connectionStatus === 'auth_required' && (
        <div
          className="desk-banner desk-banner-warn"
          role="alert"
          data-testid="auth-required-banner"
        >
          <div className="connection-banner-body">
            <KeyRound size={16} aria-hidden="true" />
            <div>
              <strong>需要重新建立本机操作者会话（HTTP 401）</strong>
              <p>
                {health.errorMessage ??
                  '本机 Hub 健康检查已连通，但当前浏览器缺少有效操作者会话。请复制 Hub 终端给出的启动链接（/open?token=...）重新打开控制台。'}
              </p>
            </div>
          </div>
          <div className="banner-actions">
            <button type="button" className="ink-button" onClick={onRefresh}>
              <RefreshCw size={13} aria-hidden="true" />
              <span>重新检测会话</span>
            </button>
          </div>
        </div>
      )}

      {health.connectionStatus === 'disconnected' && (
        <div className="desk-banner desk-banner-danger" role="alert">
          <div className="connection-banner-body">
            <WifiOff size={16} aria-hidden="true" />
            <div>
              <strong>当前与 Hub 失去连接</strong>
              <p>
                {health.errorMessage ??
                  '连接已断开，未确认的操作不会显示为成功。请恢复连接后刷新。'}
              </p>
            </div>
          </div>
          <button type="button" className="ink-button" onClick={onRefresh}>
            <RefreshCw size={13} aria-hidden="true" />
            <span>重新连接并刷新</span>
          </button>
        </div>
      )}

      {tasksLoading && !task ? (
        <section className="stage-placeholder" role="status" aria-live="polite">
          <div className="skeleton-header" />
          <div className="skeleton-card tall" />
          <div className="skeleton-card" />
          <p className="loading-caption">正在载入公开群对话与事项…</p>
        </section>
      ) : !project ? (
        <section className="stage-empty" data-testid={health.connectionStatus === 'connected' && noProjects ? 'no-projects-state' : undefined}>
          <FolderOpen size={30} aria-hidden="true" />
          <h2>
            {health.connectionStatus === 'auth_required'
              ? '请先建立操作者会话以读取真实项目'
              : '先在左侧打开或新建一个合作项目'}
          </h2>
          <p>
            {health.connectionStatus === 'auth_required'
              ? '请使用 Hub 终端给出的启动链接进入项目列表。'
              : '可在左侧项目栏按分类标签筛选或新建项目，也可以点左上角随时展开/收起左侧栏。'}
          </p>
          <button
            type="button"
            className="ink-button"
            onClick={
              health.connectionStatus === 'auth_required'
                ? onRefresh
                : onOpenProjectDrawer
            }
          >
            {health.connectionStatus === 'auth_required'
              ? '重新检测会话'
              : '展开项目与事项栏'}
          </button>
        </section>
      ) : !task ? (
        <section className="stage-empty" data-testid="empty-project-state">
          <FolderOpen size={30} aria-hidden="true" />
          <h2>「{project.title}」还是空项目</h2>
          <p>
            这个项目还没有协作事项和公开群记录。可在左侧 L2 事项栏直接点击「新建事项」发起协作。
          </p>
          {projectDirectory && <div className="workspace-pill">协作目录 {projectDirectory}</div>}
          <button
            type="button"
            className="ink-button"
            onClick={onOpenProjectDrawer}
          >
            切换或展开左侧项目栏
          </button>
        </section>
      ) : (
        <div className="desk-workspace" data-project-id={project.projectId}>
          {/* 顶部紧致结构化信息与模式切换条 */}
          <div className="desk-context-bar">
            <div className="desk-goal-line">
              <span className="desk-label-block">
                <Target size={11} aria-hidden="true" />
                <span>我的需求</span>
              </span>
              <span className="desk-context-version">版本 <strong>{task.currentVersion}</strong></span>
              <p className="desk-goal-text" title={task.goal || undefined}>{task.goal || '还没有事项目标'}</p>
              {requirement?.confirmedText && requirement.confirmedText === task.goal ? (
                <span className="desk-micro-badge is-accent">
                  已确认 · 第 {requirement.confirmedRevision} 版
                </span>
              ) : requirement?.draftText.trim() && requirement.draftText.trim() !== task.goal ? (
                <span className="desk-micro-badge">有未确认草稿</span>
              ) : null}
              {capturedGoals.length > 0 && (
                <span className="desk-micro-badge is-accent">
                  <BookmarkCheck size={11} aria-hidden="true" />
                  <span>已收录 +{capturedGoals.length} 条发言</span>
                </span>
              )}
              <div className="desk-kv-strip">
                <span>{getTaskOwnerLabel(task)} <strong>{getMemberProfile(task.currentOwner).name}</strong></span>
                <span>参与 <strong>{task.participants.map(m => getMemberProfile(m).name).join(' · ') || '—'}</strong></span>
              </div>
              {onEditGoal && task.revision !== undefined && (
                <button type="button" className="desk-inline-link" onClick={() => onEditGoal(task)}>
                  <Pencil size={12} aria-hidden="true" />
                  <span>{task.goal ? '编辑目标' : '添加目标'}</span>
                </button>
              )}
              <button
                type="button"
                className="desk-inline-link"
                onClick={onOpenOverview}
              >
                <span>整理我的需求</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            </div>

            <div className="desk-mode-bar">
              <div
                className="mode-switch-group"
                role="group"
                aria-label="当前事项协作模式"
              >
                <button
                  type="button"
                  className={`mode-switch-btn ${task.mode === 'daily' || workflowDailyView ? 'is-active' : ''}`}
                  aria-pressed={task.mode === 'daily' || workflowDailyView}
                  onClick={() => {
                    if (task.mode === 'workflow') onSwitchWorkflowView(true);
                  }}
                >
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>日常模式</span>
                </button>
                <button
                  type="button"
                  className={`mode-switch-btn is-workflow ${task.mode === 'workflow' && !workflowDailyView ? 'is-active' : ''}`}
                  aria-pressed={task.mode === 'workflow' && !workflowDailyView}
                  disabled={task.mode === 'daily' && !canConfigureWorkflow}
                  onClick={() => {
                    if (task.mode === 'workflow') {
                      onSwitchWorkflowView(false);
                    } else {
                      onOpenWorkflowModal();
                    }
                  }}
                >
                  <GitBranch size={12} aria-hidden="true" />
                  <span>
                    {task.mode === 'workflow'
                      ? workflowDailyView
                        ? '回到工作流视图'
                        : isWorkflowCompleted
                          ? '工作流模式（已完成）'
                          : '工作流模式（六步进行中）'
                      : '启动六步工作流'}
                  </span>
                </button>
              </div>

              {onManageTask && task.revision !== undefined && (
                <button type="button" className="desk-inline-link" onClick={() => onManageTask(task)}>
                  <Pencil size={12} aria-hidden="true" />
                  <span>管理事项</span>
                </button>
              )}
              {getTaskSessions && (
                <TaskSessions
                  key={JSON.stringify([project.projectId, task.taskId])}
                  projectId={project.projectId}
                  taskId={task.taskId}
                  load={getTaskSessions}
                />
              )}
              {toolRecords.length > 0 && (
                <details key={'tools-' + feedScope} className="task-tool-records">
                  <summary>工具记录（{toolRecords.length}）</summary>
                  <ol>{toolRecords.map(record => (
                    <li key={record.eventId}>
                      <div className="tool-record-meta">
                        <span>{getMemberProfile(record.sender).name}</span>
                        <span>{getTimelineStatusLabel(record.status)}</span>
                        <time dateTime={record.createdAt}>{Number.isFinite(Date.parse(record.createdAt))
                          ? new Date(record.createdAt).toLocaleString('zh-CN', { hour12: false }) : record.createdAt}</time>
                      </div>
                      <p>{record.summary}</p>
                      {record.activityDetail && <p>{record.activityDetail}</p>}
                    </li>
                  ))}</ol>
                </details>
              )}
            </div>
          </div>

          {/* 六步工作流进度轨（可中断，不阻塞日常发言） */}
          {showWorkflowStepper && (
            <section
              className="timeline-workflow"
              data-testid="workflow-stepper"
            >
              <WorkflowProgress task={task} workflow={workflowInfo} controls={onControlTask && controllableWorkflow ? actions => (
                <WorkflowControlBar key={workflowControlAnchor(task, controllableWorkflow)}
                  task={task} workflow={controllableWorkflow} onControl={onControlTask}
                  onRefresh={onRefresh} onAdjust={openWorkflowAdjustment}
                  actions={actions}
                  extraActions={controllableWorkflow.status === 'active' && (
                    <>
                      {workflowMembers.length > 1 && <button type="button" className="timeline-row-action"
                        onClick={event => openWorkflowDelegation({ kind: 'assist' }, event.currentTarget)}>请人协助</button>}
                      <button type="button" className="timeline-row-action"
                        onClick={event => openWorkflowDelegation({ kind: 'retarget' }, event.currentTarget)}>更换接手人或模型</button>
                    </>
                  )} />
              ) : undefined} actions={<>
                {workflowInterrupted ? (
                  <>
                    <button
                      type="button"
                      className="ghost-mini-btn is-retry"
                      onClick={() => void onResumeWorkflow()}
                    >
                      基于补充内容继续这一轮
                    </button>
                    <button
                      type="button"
                      className="ghost-mini-btn is-retry"
                      disabled={!canConfigureWorkflow}
                      onClick={onRerunWorkflow}
                    >
                      用补充内容重跑新一轮
                    </button>
                  </>
                ) : !isWorkflowCompleted && !controllableWorkflow?.pendingAdjustment && (
                  <button
                    type="button"
                    className="ghost-mini-btn"
                    onClick={() => void onInterruptWorkflow()}
                  >
                    中断工作流
                  </button>
                )}
                <button
                  type="button"
                  className="ghost-mini-btn"
                  onClick={() => onSwitchWorkflowView(true)}
                >
                  切回日常
                </button>
              </>} />
              {visibleWorkflow && (
                <WorkflowAssistanceHistory task={task} workflow={visibleWorkflow}
                  onControl={task.archivedAt ? undefined : onControlTask}
                  onRefresh={onRefresh} onOpenInbox={onOpenInbox}
                  onAdopt={onControlTask && controllableWorkflow &&
                    ['active', 'held', 'needs_review'].includes(controllableWorkflow.status)
                    ? assistanceId => openWorkflowDelegation({ kind: 'adopt', assistanceId }) : undefined} />
              )}
            </section>
          )}

          {visibleWorkflow && <WorkflowRevisionPanel key={feedScope} task={task} workflow={visibleWorkflow}
            onControl={onControlTask} onRefresh={onRefresh} onOpenEvidence={onOpenEvidence} />}

          {workflowInterrupted && (
            <div
              className="desk-strip desk-strip-warn"
              role="status"
              data-testid="workflow-interrupted-banner"
            >
              <AlertTriangle size={13} aria-hidden="true" />
              <div>
                <span>工作流已中断，等待你的补充要求。</span>
                {workflowInfo?.waitingInput ? (
                  <div className="interrupted-input">
                    <details key={feedScope} className="timeline-supplement">
                      <summary>已保存的补充要求</summary>
                      <p>{workflowInfo.waitingInput}</p>
                    </details>
                    <button
                      type="button"
                      className="desk-inline-link"
                      onClick={() =>
                        onUpdateDraft(workflowInfo.waitingInput ?? '')
                      }
                    >
                      填回输入框
                    </button>
                  </div>
                ) : null}
                <div className="interrupted-input">
                  <strong>补充要求：</strong>
                  <span>
                    {composerState.draft.trim()
                      ? '把输入框里的内容保存到本轮中断记录，刷新后仍可重跑。'
                      : '先在输入框写下补充要求，再点「保存补充要求」。'}
                  </span>
                  <button
                    type="button"
                    className="ghost-mini-btn is-retry"
                    disabled={!composerState.draft.trim()}
                    onClick={() => void onSaveInterruptSupplement()}
                  >
                    保存补充要求
                  </button>
                </div>
              </div>
            </div>
          )}

          {task.versionBanner && (
            <div className="desk-strip desk-strip-warn" role="note">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>{task.versionBanner}</span>
            </div>
          )}

          {workflowInfo && (
            <WorkflowDecision
              key={`${task.projectId}:${task.taskId}:${task.currentVersion}:${workflowInfo.step}:${workflowInfo.waitingReceiptId ?? ''}`}
              task={task}
              workflow={workflowInfo}
              onControl={onControlTask}
              onRefresh={onRefresh}
            />
          )}

          {onControlTask && <HandoffDecisions task={task} onControl={onControlTask} onRefresh={onRefresh}
            onOpenReceipt={decision => onOpenInbox(decision.member, decision.handoffId)} />}

          {awaitingNativeClaim && (
            <section className="desk-strip" role="status" aria-label="原生交办领取状态">
              <Clock3 size={14} aria-hidden="true" />
              <div>
                <strong>Hub 已启动派发，等待 Antigravity 领取</strong>
                <p>交接 {awaitingNativeClaim.handoffId} · {new Date(awaitingNativeClaim.startedAt ?? awaitingNativeClaim.createdAt).toLocaleString('zh-CN')}</p>
                <p>若长时间未领取，请打开 Antigravity 中该事项的原会话，查看本轮是否报错。</p>
              </div>
            </section>
          )}

          {(!controllableWorkflow?.pendingAdjustment ||
            task.dispatch?.handoffId !== controllableWorkflow.currentHandoffId) && <DispatchStatus
            key={task.dispatch?.runId ?? task.dispatch?.handoffId ?? task.taskId}
            task={task}
            timeline={timeline}
            onOpenTaskModels={onOpenTaskModels}
            onOpenTaskExecutionPermissions={onOpenTaskExecutionPermissions}
            onControl={onControlTask && controlDispatch}
            onRefresh={onRefresh}
          />}

          {/* 公开协作群主体流（高密度消息流 + 独立状态条 + 长消息折叠） */}
          <section
            ref={feedRef}
            onScroll={(event) => {
              const feed = event.currentTarget;
              followLatest.current = feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 48;
            }}
            className="desk-feed"
            aria-label="公开群时间线"
            data-testid="public-timeline"
          >
            <div className="desk-feed-header">
              <div className="desk-feed-header-left">
                <span className="desk-section-title">公开协作群</span>
              </div>

              <div className="desk-feed-header-right">
                <div
                  className="fold-length-control"
                  role="group"
                  aria-label="长消息自动折叠长度"
                >
                  <span className="fold-control-label">折叠：</span>
                  {([80, 120, 200, 0] as const).map((limit) => (
                    <button
                      key={limit}
                      type="button"
                      className={`fold-opt-btn ${foldLimit === limit ? 'is-active' : ''}`}
                      aria-pressed={foldLimit === limit}
                      onClick={() => handleChangeFoldLimit(limit)}
                    >
                      {limit === 0 ? '不折叠' : `${limit}字`}
                    </button>
                  ))}
                </div>

              </div>
            </div>

            {timelineLoading ? (
              <div
                className="loading-stack feed-pad"
                role="status"
                aria-live="polite"
              >
                <div className="skeleton-card" />
                <div className="skeleton-card" />
                <span className="loading-caption">正在载入公开时间线…</span>
              </div>
            ) : timelineError ? (
              <div
                className="inline-alert inline-alert-error feed-margin"
                role="alert"
              >
                <ShieldAlert size={16} aria-hidden="true" />
                <span>{timelineError}</span>
              </div>
            ) : visibleTimeline.length === 0 ? (
              <div className="empty-mini empty-mini-box feed-margin">
                当前事项还没有公开群消息，可以在下方输入内容或输入 @助手名称 派发任务。
              </div>
            ) : (
              <ol className="transcript-list">
                {visibleTimeline.map((event) => {
                  const profile = getMemberProfile(event.sender);

                  // 专属工作状态条：与普通消息行完全不同的轻量遥测条样式
                  if (event.historicalDispatch) {
                    return <li key={event.eventId} className="transcript-status-row" data-event-id={event.eventId} data-event-type="dispatch-history">
                      <details>
                        <summary>历史派发记录 · {profile.name} · {event.createdAt}</summary>
                        <p>{event.summary}</p>
                        {event.activityDetail && <p>{event.activityDetail}</p>}
                      </details>
                    </li>;
                  }
                  if (event.eventType === 'status') {
                    const phase =
                      event.activityPhase ??
                      (event.status === 'completed' ? 'done' : 'working');
                    const detailOpen = Boolean(expandedNotes[event.eventId]);
                    const detailId = `activity-detail-${event.eventId}`;
                    return (
                      <li
                        key={event.eventId}
                        className={`transcript-status-row phase-${phase} ${profile.accentClass}`}
                        data-event-id={event.eventId}
                        data-event-type="status"
                        data-activity-phase={phase}
                      >
                        <div className="status-rail-inner">
                          <span
                            className={`status-indicator is-${phase}`}
                            aria-hidden="true"
                          >
                            {phase === 'done' ? (
                              <CheckCircle2 size={12} />
                            ) : (
                              <span className="status-pulse-dot" />
                            )}
                          </span>
                          <span
                            className={`status-mini-avatar ${profile.accentClass}`}
                            aria-hidden="true"
                          >
                            <MemberEmblem memberId={event.sender} />
                          </span>
                          <strong className="status-rail-label">
                            {statusRailLabel(event)}
                          </strong>
                          {event.activityDetail && (
                            <button
                              type="button"
                              className="timeline-row-action"
                              aria-expanded={detailOpen}
                              aria-controls={detailId}
                              aria-label={`${detailOpen ? '收起' : '展开'}${profile.name}的状态说明`}
                              title={detailOpen ? '收起状态说明' : '展开状态说明'}
                              onClick={() => toggleNote(event.eventId)}
                            >
                              {detailOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            </button>
                          )}
                        </div>
                        <time className="status-rail-time">
                          {event.createdAt}
                        </time>
                        {event.status === 'tool_blocked' && <p className="timeline-activity-detail">{event.summary}</p>}
                        {event.activityDetail && (
                          <p id={detailId} className="timeline-activity-detail" hidden={!detailOpen}>
                            {event.activityDetail}
                          </p>
                        )}
                      </li>
                    );
                  }

                  const isUser = event.sender === 'user';
                  const stage = event.workflowStage && event.recipient
                    ? WORKFLOW_STAGES.find(({ id }) => id === event.workflowStage)
                    : undefined;
                  const stageOnly = stage && event.summary.trim() === stage.label;
                  const isHighlighted =
                    Boolean(event.handoffId) &&
                    event.handoffId === selectedHandoffId;
                  const noteExpanded = Boolean(expandedNotes[event.eventId]);
                  const isLongMessage = exceedsFoldLimit(event.summary, DEFAULT_FOLD_LIMIT);
                  const foldByDefault = foldLimit !== 0 && exceedsFoldLimit(event.summary, foldLimit);
                  const bodyExpanded = expandedBodies[event.eventId] ?? !foldByDefault;
                  const folded = isLongMessage && !bodyExpanded;
                  const displayBody = folded
                    ? buildFoldPreview(event.summary, foldLimit || DEFAULT_FOLD_LIMIT)
                    : event.summary;

                  let jumpTargetMember: MemberId | null = null;
                  if (event.handoffId && !event.isSupersededVersion && event.status !== 'superseded') {
                    if (event.eventType === 'receipt') {
                      if (event.deliverTo === 'user') jumpTargetMember = 'user';
                      else if (event.sender !== 'user') jumpTargetMember = event.sender;
                    } else if (event.recipient && event.recipient !== 'user') {
                      jumpTargetMember = event.recipient;
                    }
                  }
                  const inboxLabel = jumpTargetMember === 'user'
                    ? '查看我的收件箱'
                    : jumpTargetMember && `查看${getMemberProfile(jumpTargetMember).name}收件箱详情`;
                  const receipt = event.eventType === 'receipt' && event.status !== 'superseded' && !event.isSupersededVersion
                    ? event.receiptPreview : undefined;
                  const decision = receiptDecisionDisplay(receipt, event, task, workflowInfo);
                  const statusTone = decision?.tone ?? (receipt?.outcome === 'return' ? 'return' : event.status);
                  const adopted = workflowInfo?.requirements?.find(requirement => requirement.messageEventId === event.eventId)
                    ?? event.workflowRequirement;
                  const canReference = Boolean(onControlTask && controllableWorkflow && messageSourceIds.has(event.eventId));
                  const canAdopt = canReference && !adopted
                    && ['active', 'held', 'needs_review'].includes(controllableWorkflow?.status ?? '');
                  const returnFromReport = receipt?.receiptId && onControlTask && controllableWorkflow?.returnTargets?.includes('execute')
                    && (receipt.stage === 'supervise' || receipt.stage === 'approve')
                    && (event.handoffId === controllableWorkflow.currentHandoffId
                      || controllableWorkflow.recentChatter?.some(item => item.receiptId === receipt.receiptId));
                  const returnTarget = canReference ? controllableWorkflow?.returnTargets?.[0] : returnFromReport ? 'execute' : undefined;
                  const deferred = event.deferredMessageId || visibleWorkflow?.deferredMessages?.find(item => item.messageEventId === event.eventId);
                  const canDefer = !deferred && !task.archivedAt && Boolean(visibleWorkflow && onControlTask && messageSourceIds.has(event.eventId));

                  return (
                    <li
                      key={event.eventId}
                      className={`transcript-row ${profile.accentClass} ${stageOnly ? 'is-stage-only' : ''} ${
                        isUser ? 'is-user' : ''
                      } ${event.isSupersededVersion ? 'is-superseded' : ''} ${
                        isHighlighted ? 'is-highlighted' : ''
                      }`}
                      data-event-id={event.eventId}
                      data-handoff-id={event.handoffId ?? ''}
                    >
                      <div className="row-gutter" aria-hidden="true">
                        <span className={`row-seal ${profile.accentClass}`}>
                          <MemberEmblem memberId={event.sender} />
                        </span>
                      </div>

                      <div className="row-main">
                        <div className="row-head">
                          <div className="row-actors">
                            <strong className="row-sender-name">
                              {profile.name}
                            </strong>
                            {isLongMessage && (
                              <>
                                <button
                                  type="button"
                                  className="timeline-row-action"
                                  aria-expanded={bodyExpanded}
                                  aria-controls={`message-body-${event.eventId}`}
                                  data-testid={`toggle-message-body-${event.eventId}`}
                                  onClick={() => setExpandedBodies((prev) => ({
                                    ...prev,
                                    [event.eventId]: !bodyExpanded,
                                  }))}
                                >
                                  {bodyExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                                  {bodyExpanded ? '收起全文' : '展开全文'}
                                </button>
                                <button
                                  type="button"
                                  className="timeline-row-action"
                                  aria-label="独立窗口查看全文"
                                  title="独立窗口查看全文"
                                  data-testid={`open-message-modal-${event.eventId}`}
                                  onClick={() => onOpenMessageModal(event, jumpTargetMember)}
                                >
                                  <Maximize2 size={12} aria-hidden="true" />
                                  <span>独立窗口</span>
                                </button>
                              </>
                            )}

                            {event.recipient && (stage || !isUser) && (
                              <span
                                className="row-route"
                                role={stage ? 'group' : undefined}
                                aria-label={stage ? `${stage.label}阶段负责人：${getMemberProfile(event.recipient).name}` : undefined}
                              >
                                {stage && <strong className="row-stage-name">{stage.label}</strong>}
                                <ArrowRight size={11} aria-hidden="true" />
                                <MemberBadge
                                  memberId={event.recipient}
                                  size="sm"
                                />
                              </span>
                            )}

                            {event.eventType === 'receipt' &&
                              event.deliverTo && (
                                <span className="receipt-deliver-chip">
                                  回执交回：
                                  {getMemberProfile(event.deliverTo).name}
                                </span>
                              )}

                            {event.capturedToGoal && (
                              <span className="captured-inline-chip">
                                <BookmarkCheck size={11} aria-hidden="true" />
                                <span>已收录至项目目标</span>
                              </span>
                            )}
                          </div>

                          <div className="row-meta-right">
                            {adopted && <span className="status-pill status-info">{workflowRequirementLabel(adopted.status)}</span>}
                            {deferred && <span className="status-pill status-info">已留到下一轮</span>}
                            {(canAdopt || returnTarget || canDefer) && (
                              <details className="workflow-action-menu timeline-workflow-menu">
                                <summary className="timeline-row-action" aria-label={returnFromReport ? '报告操作' : '消息操作'}>
                                  <MoreHorizontal size={15} aria-hidden="true" />
                                </summary>
                                <div className="workflow-action-menu-body">
                                  {canAdopt && <button type="button" className="timeline-row-action"
                                    onClick={click => {
                                      click.currentTarget.closest('details')?.removeAttribute('open');
                                      openWorkflowAdjustment({ action: 'add_workflow_requirement', source: event });
                                    }}>用于本棒</button>}
                                  {returnTarget && <button type="button" className="timeline-row-action"
                                    onClick={click => {
                                      click.currentTarget.closest('details')?.removeAttribute('open');
                                      openWorkflowAdjustment({ action: 'return_workflow_stage', target: returnTarget,
                                        ...(returnFromReport ? { report: event } : { source: event }) });
                                    }}>退回{WORKFLOW_STAGES.find(step => step.id === returnTarget)?.label}</button>}
                                  {canDefer && visibleWorkflow && onControlTask && <DeferWorkflowMessage
                                    task={task} workflow={visibleWorkflow} message={event}
                                    onControl={onControlTask} onRefresh={onRefresh} />}
                                </div>
                              </details>
                            )}
                            {event.canWithdraw && event.handoffId && onControlTask &&
                              task.allowedActions.includes('quick_dispatch') && (
                                <WithdrawHandoffButton event={event} handoffId={event.handoffId}
                                  onControl={onControlTask} onRefresh={onRefresh} />
                              )}
                            {event.collapsibleNote && (
                              <button
                                type="button"
                                className="timeline-row-action"
                                aria-expanded={noteExpanded}
                                onClick={() => toggleNote(event.eventId)}
                              >
                                {noteExpanded ? '收起复核依据' : '展开复核依据'}
                              </button>
                            )}
                            {event.isSupersededVersion && event.inputVersion && (
                              <span className="version-chip">
                                {event.inputVersion}
                              </span>
                            )}
                            <span
                              className={`status-pill status-${statusTone}`}
                            >
                              {decision?.label ?? (receipt ? receiptTransitionLabel(receipt) : getTimelineStatusLabel(event.status))}
                            </span>
                            <time className="row-time">{event.createdAt}</time>
                          </div>
                          {jumpTargetMember && inboxLabel && (
                            <button
                              type="button"
                              className="timeline-inbox-arrow"
                              aria-label={inboxLabel}
                              title={inboxLabel}
                              onClick={() => onOpenInbox(jumpTargetMember, event.handoffId)}
                            >
                              <ArrowUpRight size={15} aria-hidden="true" />
                            </button>
                          )}
                        </div>

                        {!stageOnly && (
                          <p
                            className={`row-body-text ${folded ? 'is-folded' : ''}`}
                            id={`message-body-${event.eventId}`}
                            data-testid={`message-body-${event.eventId}`}
                            data-folded={folded ? 'single-line' : undefined}
                            style={
                              folded
                                ? {
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                  }
                                : undefined
                            }
                          >
                            {displayBody}
                          </p>
                        )}

                        {event.collapsibleNote && noteExpanded && (
                          <div className="collapsible-note-content">
                            {event.collapsibleNote}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {currentDraft && onControlTask && (
            <WorkflowAdjustmentForm key={currentDraft.generation} task={task} workflow={controllableWorkflow} draft={currentDraft}
              events={messageSources} onControl={onControlTask} onRefresh={onRefresh}
              onClose={() => setWorkflowDraft(null)}
              onRetarget={() => {
                if (controllableWorkflow) setWorkflowDraft({
                  ...currentDraft, anchor: workflowControlAnchor(task, controllableWorkflow),
                  ...(currentDraft.action === 'return_workflow_stage' ? { report: undefined } : {}),
                });
              }} />
          )}
          {currentDelegation && visibleWorkflow && onControlTask && (
            <WorkflowDelegationForm key={currentDelegation.generation} draft={currentDelegation} task={task}
              workflow={visibleWorkflow} members={workflowMembers} getModels={getWorkflowModels}
              onOpenTaskModels={onOpenTaskModels} onControl={onControlTask} onRefresh={onRefresh}
              onClose={() => setDelegationDraft(null)} />
          )}
          {/* 底部齐边紧凑发言栏（含 @成员快捷插入） */}
          <form
            className="desk-composer"
            onSubmit={(e) => void handleSubmit(e)}
            aria-label="公开群发言输入框"
          >
            {composerState.error && (
              <div
                className={`composer-error ${composerState.uncertain ? 'is-uncertain' : ''}`}
                role="alert"
              >
                <div className="composer-error-text">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{composerState.error}</span>
                </div>
                {composerState.uncertain && (
                  <div className="composer-error-actions">
                    <button
                      type="button"
                      className="ghost-mini-btn"
                      onClick={onRefresh}
                    >
                      刷新核对
                    </button>
                    {composerState.pendingRequest && (
                      <button
                        type="button"
                        className="ghost-mini-btn is-retry"
                        onClick={() => {
                          if (pendingRecipient) void onQuickDispatch?.(pendingRecipient);
                          else void onSendMessage();
                        }}
                        disabled={composerState.sending}
                      >
                        重试（同编号）
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="composer-grid">
              <textarea
                ref={composerInputRef}
                rows={2}
                value={composerState.draft}
                onChange={(e) => onUpdateDraft(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
                disabled={!canInteractComposer}
                placeholder={
                  !allowedToSend
                    ? '当前事项暂未开放群发言权限'
                      : '输入消息。用 @助手 在本事项的会话里追问。'
                }
                aria-label="在公开群发言"
              />

              <div className="composer-action-rail">
                <button
                  type="submit"
                  className="send-submit-btn"
                  disabled={!canInteractComposer || !composerState.draft.trim() || awaitingDispatchRetry}
                >
                  <span>
                    {composerState.sending
                      ? '提交中…'
                      : composerState.uncertain && composerState.pendingRequest && !pendingRecipient
                        ? '重试发送'
                      : directTarget ? `发送给${MEMBER_PROFILES[directTarget].name}` : '发送'}
                  </span>
                  <SendHorizontal size={13} aria-hidden="true" />
                </button>
              </div>
            </div>

            {((canConfigureWorkflow && (!showWorkflowStepper || !workflowInterrupted)) || workflowLaunchError || workflowInterrupted) && (
              <div className="composer-workflow-bar">
                {canConfigureWorkflow && (!showWorkflowStepper || !workflowInterrupted) ? (
                  workflowArmed ? (
                    <>
                      <span className="composer-workflow-note">
                        已启用：下一条成功发言会触发一轮工作流
                      </span>
                      <button
                        type="button"
                        className="ghost-mini-btn"
                        onClick={onOpenWorkflowModal}
                      >
                        修改岗位
                      </button>
                      <button
                        type="button"
                        className="ghost-mini-btn"
                        onClick={onDisarmWorkflow}
                      >
                        撤销启动
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ghost-mini-btn is-retry"
                        onClick={onOpenWorkflowModal}
                      >
                        <GitBranch size={12} aria-hidden="true" />
                        <span>启动工作流</span>
                      </button>
                      <span className="composer-workflow-note">
                        启用后等你下一条发言执行一轮，可随时撤销
                      </span>
                    </>
                  )
                ) : null}
                {workflowLaunchError && (
                  <>
                    <span className="composer-workflow-error" role="alert">
                      {onRetryWorkflowLaunch ? '工作流启动未确认：' : ''}{workflowLaunchError}
                    </span>
                    {onRetryWorkflowLaunch && <button
                      type="button"
                      className="ghost-mini-btn is-retry"
                      onClick={() => void onRetryWorkflowLaunch()}
                    >
                      重试启动（同一轮）
                    </button>}
                  </>
                )}
                {workflowInterrupted && (
                  <span className="composer-workflow-interrupted">
                    已中断 / 待操作者指示
                  </span>
                )}
              </div>
            )}

            <div className="composer-status-line">
              <div className="composer-left-tools">
                <div
                  className="mention-quick-bar"
                  role="group"
                  aria-label="快捷提及成员"
                >
                  {ALL_ASSISTANTS.map((memberId) => (
                    <button
                      key={memberId}
                      type="button"
                      className={`mention-quick-chip ${MEMBER_PROFILES[memberId].accentClass}`}
                      disabled={!canInteractComposer}
                      onClick={() => handleInsertMention(memberId)}
                    >
                      @{MEMBER_PROFILES[memberId].name}
                    </button>
                  ))}
                </div>

                {quickTarget && onQuickDispatch && canConfirmDispatch && onUpdateModelChoice && (
                  modelCandidates.length > 0 || taskModel || draftModel ? (
                    <DispatchModelSettings key={feedScope + quickTarget} member={quickTarget}
                      candidates={modelCandidates} taskModel={taskModel} choice={draftModel}
                      onChange={onUpdateModelChoice} onSave={onUpdateTaskMemberModel} />
                  ) : modelCapabilities && !modelCapabilitiesLoading ? (
                    <span
                      className="model-choice-unavailable-note"
                      data-testid="model-switch-unsupported"
                      title={modelAvailabilityNote(modelCapabilities)}
                    >
                      <Info size={12} aria-hidden="true" />
                      <span>
                        {modelAvailabilityNote(modelCapabilities) ?? '本次沿用客户端默认模型'}
                      </span>
                    </span>
                  ) : null
                )}

                {quickTarget && !directTarget && onQuickDispatch && canConfirmDispatch && (
                  <div className="quick-dispatch-actions">
                    {showingDispatchConfirmation ? (
                      <>
                        <button
                          ref={dispatchConfirmButtonRef}
                          type="button"
                          className="ghost-mini-btn is-retry"
                          onClick={() => {
                            setDispatchDraftToConfirm(null);
                            void onQuickDispatch(quickTarget);
                          }}
                        >
                          确认派给{MEMBER_PROFILES[quickTarget].name}
                        </button>
                        <button
                          type="button"
                          className="ghost-mini-btn"
                          onClick={() => {
                            setDispatchDraftToConfirm(null);
                            composerInputRef.current?.focus();
                          }}
                        >
                          取消派发
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ghost-mini-btn"
                        onClick={() => setDispatchDraftToConfirm(composerState.draft)}
                      >
                        派给{MEMBER_PROFILES[quickTarget].name}…
                      </button>
                    )}
                  </div>
                )}

                {supportsGoalCapture ? (
                  <label className="capture-goal-toggle">
                    <input
                      type="checkbox"
                      checked={composerState.captureToGoal}
                      onChange={(e) => onUpdateCaptureToGoal(e.target.checked)}
                      disabled={!canInteractComposer}
                    />
                    <BookmarkCheck size={12} aria-hidden="true" />
                    <span>同步收录到项目目标</span>
                  </label>
                ) : (
                  <details className="goal-capture-help" data-testid="goal-capture-unavailable-note">
                    <summary>发言说明</summary>
                    <p>当前 Hub 仅记录普通群消息，暂未开放自动收录为项目目标。</p>
                  </details>
                )}
              </div>

              <span className="composer-mode-hint">
                将通过本机 Hub 确认写入
              </span>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
