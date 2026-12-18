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
  Network,
  Pencil,
  Paperclip,
  X,
  Plus,
  RefreshCw,
  SendHorizontal,
  ShieldAlert,
  Target,
  UsersRound,
  WifiOff,
} from 'lucide-react';
import { detectLeadingMention, type HubDataAdapter } from '../api/hubAdapter';
import { ConversationTools, MessageActions, MessageBody, useConversation, adjacent, dayKey, clock } from './ConversationReading';
import { ArrowDown } from 'lucide-react';
import { formatInboxTime } from '../lib/inboxTime';
import {
  ALL_ASSISTANTS,
  ASSISTANT_ROSTER,
  WORKBUDDY_MEMBERS,
  isWorkBuddyMember,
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
  DemoLedgerStage,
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
import { DispatchIssues } from './DispatchStatus';
import { DispatchModelSettings } from './DispatchModelSettings';
import type { ReasoningLevel, SaveTaskModel } from '../types/hub';
import { CloudTrace } from './CloudTrace';
import { ClearSolo, DispatchBrief } from './DispatchBrief';
import { DelegationSettings } from './DelegationSettings';
import { DeliveryReading, type LoadReceipt } from './DeliveryReading';
import type { DelegationApi } from '../api/delegations';
import { tierName, type Delegation, type DelegationOptions, type GeminiReadback } from '../api/delegations';
import { InlineComposer, messageWithoutAddress } from './InlineComposer';
import { composeRoute, conversationRoute, insertAddress, shortName } from '../lib/conversationRoute';
import { ParallelAddress, ParallelProgress, directBatchesByHandoff } from './ParallelAddress';
import type { PickReference } from './ProjectFileList';
import { receiptDecisionDisplay, receiptTransitionLabel } from '../lib/workflowPresentation';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import { modelIdLabel } from '../lib/modelId';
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
import { WorkBuddyHistory } from './WorkBuddyHistory';
import { GeminiAssistantComposer } from './GeminiAssistantComposer';
import type { GeminiAssistantApi } from '../api/geminiAssistant';
import type { WorkBuddyTask, WorkBuddyTaskApi } from '../api/workBuddyTask';
import type { WorkBuddyMap, WorkBuddyMember } from '../types/hub';

interface TimelinePanelProps {
  readReceipt?:LoadReceipt;
  saveSolo?:(scope:import('../types/hub').SoloScope|null)=>Promise<void>;
  cloudPreview?:DelegationApi['cloudPreview'];
  confirmCloudStop?:DelegationApi['confirmCloudStop'];
  geminiAssistant?: GeminiAssistantApi;
  onPickReference?: PickReference;
  onUpdateAttachments?: (directory:string,files:string[])=>void;
  modelFocus?: AssistantMemberId;
  onModelFocus?: (member:AssistantMemberId)=>void;
  supportsParallel?:boolean;
  bridgeTasks?: WorkBuddyMap<WorkBuddyTask | null>;
  bridgeTaskApis?: WorkBuddyMap<WorkBuddyTaskApi | undefined>;
  onOpenAssistantConnections?: (member: WorkBuddyMember) => void;
  onOpenProjectLinks?: () => void;
  sourceMode: DataSourceMode;
  demoLedgerStage: DemoLedgerStage;
  onChangeLedgerStage: (stage: DemoLedgerStage) => void;
  onAdvanceDemoWorkflow?: () => void;
  health: HubHealthInfo;
  project: ProjectSummary | null;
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
  draftRecovery?:ReturnType<typeof import('../hooks/useDraftRecovery').useDraftRecovery>;
  onAcceptRecovery?:()=>void;
  onUpdateDraft: (draft: string) => void;
  onTogglePin?:(id:AssistantMemberId)=>void;
  onUpdateCaptureToGoal: (capture: boolean) => void;
  onUpdateModelChoice?: (choice: string | null | undefined, effort?: ReasoningLevel | null) => void;
  onUpdateTaskMemberModel?: SaveTaskModel;
  onOpenTaskModels?: () => void;
  onOpenTaskExecutionPermissions?: () => void;
  modelCapabilities?: RunnerModelCapabilities | null;
  modelCapabilitiesLoading?: boolean;
  modelCapabilitiesError?: string | null;
  onRefreshDispatchModels?: () => void;
  onSendMessage: () => Promise<boolean>;
  supportsDelegation?:boolean;
  geminiReadback?:GeminiReadback;
  onCards?:(member:AssistantMemberId)=>void;
  directBatches?:Delegation[];
  onOpenBatch?:(id:string)=>void;
  onQuickDispatch?: (recipient: AssistantMemberId, options?:DelegationOptions) => Promise<boolean>;
  runnableMembers?: AssistantMemberId[];
  onControlTask?: (request: TaskControlRequest) => Promise<void>;
  onOpenWorkflowModal: () => void;
  onOpenTeam?: () => void;
  workflowArmed: boolean;
  armedWorkBuddyBlocked?: WorkBuddyMember;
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
  onSwitchToDemo: () => void;
  onOpenOverview: () => void;
  onManageTask?: (task: TaskSummary) => void;
  onEditGoal?: (task: TaskSummary) => void;
  onOpenProjectDrawer: () => void;
  onStartNew?: () => void;
  onBrowseModels?: () => void;
  onOpenInbox: (member: MemberId, handoffId?: string) => void;
  onOpenEvidence: (evidence: EvidenceRef) => void;
}

type FoldLimitOption = 80 | 120 | 200 | 320 | 0;

const DEFAULT_FOLD_LIMIT = 320;
const FOLD_LIMIT_STORAGE_KEY = 'our_future_msg_fold_limit_v1';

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
    if (raw === '80') return 80;
    if (raw === '200') return 200;
    if (raw === '120') return 120;
    return DEFAULT_FOLD_LIMIT;
  } catch {
    return DEFAULT_FOLD_LIMIT;
  }
}

function exceedsFoldLimit(text: string, limit: number): boolean {
  if (limit === 320) return text.length > limit || text.split(/\r\n?|\n|\u2028|\u2029/, 9).length > 8;
  return text.length > limit || /[\r\n\u2028\u2029]/u.test(text);
}

function buildFoldPreview(text: string, limit: number): string {
  if (limit === 320) return text.slice(0, 320).split(/\r\n?|\n|\u2028|\u2029/, 6).join('\n').trimEnd().replace(/[\uD800-\uDBFF]$/, '') + '…';
  const singleLine = text.replace(/\s*[\r\n\u2028\u2029]+\s*/gu, ' ').trim();
  if (singleLine.length > limit) {
    return `${singleLine.slice(0, limit).trimEnd().replace(/[\uD800-\uDBFF]$/, '')}…`;
  }
  return singleLine;
}

export function TimelinePanel({
  geminiAssistant, onPickReference, onUpdateAttachments, modelFocus, onModelFocus, supportsParallel,
  readReceipt, saveSolo, cloudPreview, confirmCloudStop,
  bridgeTasks = {},
  bridgeTaskApis = {},
  onOpenAssistantConnections,
  onOpenProjectLinks,
  sourceMode,
  demoLedgerStage,
  onChangeLedgerStage,
  onAdvanceDemoWorkflow,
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
  composerState,draftRecovery,onAcceptRecovery,
  onUpdateDraft, onTogglePin,
  onUpdateCaptureToGoal,
  onUpdateModelChoice,
  onUpdateTaskMemberModel,
  onOpenTaskModels,
  onOpenTaskExecutionPermissions,
  modelCapabilities,
  modelCapabilitiesLoading,
  modelCapabilitiesError,
  onRefreshDispatchModels,
  onSendMessage,
  onQuickDispatch, supportsDelegation, geminiReadback, onCards, directBatches, onOpenBatch,
  runnableMembers,
  onControlTask,
  onOpenWorkflowModal,
  onOpenTeam,
  workflowArmed,
  armedWorkBuddyBlocked,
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
  onSwitchToDemo,
  onOpenOverview,
  onManageTask,
  onEditGoal,
  onOpenProjectDrawer,
  onStartNew,
  onBrowseModels,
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
  const [management,setManagement]=useState<{key:string;value:DelegationOptions;reviewer?:AssistantMemberId|null}>();
  const [dispatchDraftToConfirm, setDispatchDraftToConfirm] = useState<string | null>(null);
  const [workflowDraft, setWorkflowDraft] = useState<WorkflowAdjustmentDraft | null>(null);
  const [delegationDraft, setDelegationDraft] = useState<(WorkflowDelegationDraft & { scope: string; generation: number }) | null>(null);
  const workflowDraftCounter = useRef(0);
  const dispatchConfirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const feedRef = useRef<HTMLElement | null>(null);
  const followLatest = useRef(true);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const feedScope = JSON.stringify([sourceMode, health.endpointLabel, project?.projectId, task?.taskId]);
  const [retryConfirmation, setRetryConfirmation] = useState<{ scope: string; marks: Map<string, string> } | null>(null);
  const lastFeed = useRef({ scope: '', tailId: '' });
  const [locate, setLocate] = useState<{ scope: string; id: string }>();
  const [unseen, setUnseen] = useState(0);
  const [scrolled, setScrolled] = useState(false);
  const [focusMode, setFocusMode] = useState(false);

  useEffect(() => {
    setDispatchDraftToConfirm(null);
  }, [project?.projectId, task?.taskId, sourceMode, composerState.draft]);

  useEffect(() => {
    if (dispatchDraftToConfirm !== null) dispatchConfirmButtonRef.current?.focus();
  }, [dispatchDraftToConfirm]);

  useLayoutEffect(() => {
    setExpandedBodies({});
    setExpandedNotes({});
    setFocusMode(false);
    setLocate(undefined);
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

  const [fileDialog, setFileDialog]=useState<{scope:string;cloud:boolean}|null>(null);
  const fileScope=JSON.stringify([feedScope,task?.currentVersion,projectDirectory]);
  const canMulti=Boolean(supportsParallel && onQuickDispatch && task?.mode==='daily' && task.allowedActions.includes('quick_dispatch'));
  const route=conversationRoute(composerState.draft);
  const grouped=route.all.length>1;
  const attachments=composerState.attachments;
  const hasFiles=!!attachments?.files.length;
  const fixedRoute=grouped || hasFiles;
  const handleInsertMention = (memberId: AssistantMemberId) => {
    onUpdateDraft(insertAddress(composerState.draft,memberId,canMulti));
    composerInputRef.current?.focus();
  };

  const capturedGoals = Array.isArray(task?.capturedGoals)
    ? task.capturedGoals
    : [];
  const supportsGoalCapture = Boolean(task?.supportsGoalCapture);
  const allowedToSend = canSendGroupMessage(task);
  const legacyCloud=/^\s*\/云端文件交办(?:\s+|$)/.exec(composerState.draft);
  const excluded=project?.excludedMembers ?? [];
  const lockedSolo=task?.mode==='daily' && !workflowArmed ? task.soloScope : null;
  const canAssignCloud = Boolean(geminiAssistant && !excluded.includes('gemini') && task?.mode === 'daily' && allowedToSend);
  const cloudMention = !!legacyCloud || fileDialog?.scope===fileScope && fileDialog.cloud;
  const showFiles = cloudMention && canAssignCloud || fileDialog?.scope===fileScope && !fileDialog.cloud && canMulti;
  const modelTarget=modelFocus ?? route.reviewer ?? route.members[0];
  const mentionTarget = detectLeadingMention(composerState.draft);
  const dispatchableBridges = WORKBUDDY_MEMBERS.filter(member => !excluded.includes(member) && bridgeTasks[member]?.canDispatch);
  // Desktop chips also open their connection flow. An unpaired chip may hold
  // a local draft, but cannot submit or fall back to a public group message.
  const availableMentions = ASSISTANT_ROSTER.filter(member => !excluded.includes(member)).filter(member => isWorkBuddyMember(member) ||
    !runnableMembers || project?.activeMembers.includes(member) && runnableMembers.includes(member));
  const quickTarget = onQuickDispatch && task?.allowedActions.includes('quick_dispatch') &&
    mentionTarget && (isWorkBuddyMember(mentionTarget) ? dispatchableBridges.includes(mentionTarget)
      : availableMentions.includes(mentionTarget) && project?.activeMembers.includes(mentionTarget)) ? mentionTarget : null;
  const directTarget = quickTarget && (isWorkBuddyMember(quickTarget) || runnableMembers?.includes(quickTarget)) ? quickTarget : null;
  const policyKey=JSON.stringify([feedScope,task?.currentVersion,grouped?'group':quickTarget]);
  const savedOptions=management?.key===policyKey && (!fixedRoute || management.value.management==='free') ? management.value : undefined;
  let policy:DelegationOptions|undefined=lockedSolo?{management:'free',delegationMode:'solo',delegationScope:lockedSolo}:savedOptions ??
    (supportsDelegation && task?.mode==='daily' && !workflowArmed ? {management:'free' as const} : undefined);
  // Keep instructions when adding a handoff. Never send a worker's private
  // instructions to a new recipient or carry them into a different role.
  if (grouped && savedOptions && !lockedSolo) {
    const unchanged=route.all.filter(id=>(management?.reviewer===id)===(route.reviewer===id));
    policy={...savedOptions,
      duties:Object.fromEntries(unchanged.flatMap(id=>savedOptions.duties?.[id]?[[id,savedOptions.duties[id]]]:[])),
      difficulty:Object.fromEntries(unchanged.flatMap(id=>savedOptions.difficulty?.[id]?[[id,savedOptions.difficulty[id]]]:[]))};
  }
  useEffect(()=>{if(!composerState.draft.trim()) setManagement(undefined);},[composerState.draft]);
  const unavailableWorkBuddy = isWorkBuddyMember(mentionTarget) && !directTarget;
  const unavailableNative = !!(mentionTarget && !isWorkBuddyMember(mentionTarget) && runnableMembers &&
    !availableMentions.includes(mentionTarget) && task?.allowedActions.includes('quick_dispatch'));
  const availableRecipients=availableMentions.filter(id=>isWorkBuddyMember(id) ? dispatchableBridges.includes(id) :
    project?.activeMembers.includes(id) && (!runnableMembers || runnableMembers.includes(id)));
  const missing=route.all.filter(id=>!availableRecipients.includes(id));
  const denied=route.all.filter(id=>excluded.includes(id));
  const waitingCloud=task?.cloudRoute?.pendingCheck && route.all.includes('gemini');
  const routeWarning=denied.length?denied.map(shortName).join('、')+' 已在本项目中排除，未发出。可到「管理项目」调整。':
    grouped && lockedSolo?'本事项固定独立完成。请只点名一位，或解除固定后再分工。':
    waitingCloud?'所选云端账号有交办待核对，暂不发送新任务。可在云端账号中选择空闲账号，或新建事项绑定另一账号。':
    route.invalid?'请补全点名，或删除未完成的 @。':
    !fixedRoute?'':!canMulti?'请在主控制台的项目对话里使用多人点名。':
    workflowArmed?'下一条消息将启动工作流。先撤销启动，再单独派发。':
    !route.members.length?'请先点名接收文件的助手。':
    hasFiles && attachments?.directory!==projectDirectory?'项目目录已更换，请重新选择文件。':
    grouped && policy?.delegationBudget && route.all.length>policy.delegationBudget?'交办上限低于当前点名人数，请在分工里调整或减少点名。':
    missing.length?missing.map(shortName).join('、')+' 当前无法接单，整组尚未发出。':
    !directTarget?'正在核对本轮接收人，暂不能派发。':'';
  const disconnected=sourceMode==='hub' && health.connectionStatus!=='connected';
  const blockedAddress = !!composerState.recovered || disconnected || unavailableNative || unavailableWorkBuddy || !!routeWarning;
  const taskModel = modelTarget ? task?.memberModels?.[modelTarget] : undefined;
  const modelCandidates = modelCapabilities?.managed && modelCapabilities.probed && modelCapabilities.switchSupported
    ? modelCapabilities.candidates ?? [] : [];
  const draftModel = composerState.modelChoice;
  const pendingRecipient = composerState.pendingRequest?.recipient;
  const awaitingDispatchRetry = composerState.uncertain && Boolean(pendingRecipient);

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!composerState.draft.trim() || composerState.sending || !allowedToSend || awaitingDispatchRetry || blockedAddress || showFiles || cloudMention) {
      return;
    }
    const sent = directTarget && onQuickDispatch ? await onQuickDispatch(directTarget,policy) : await onSendMessage();
    if (sent) { setManagement(undefined); reading.clear(); latest(); }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const canInteractComposer =
    Boolean(task) && allowedToSend && !composerState.sending;
  const canConfirmDispatch = canInteractComposer && !composerState.uncertain && !disconnected && !composerState.recovered;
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
  const reading = useConversation(feedScope, visibleTimeline);
  const { filtered, filterKey } = reading;
  const batchById=useMemo(()=>directBatchesByHandoff(directBatches,task?.projectId,task?.taskId),
    [directBatches,task?.projectId,task?.taskId]);
  const tailId = filtered[filtered.length - 1]?.eventId ?? '';
  function latest() {
    const feed = feedRef.current;
    if (feed) feed.scrollTop = Math.max(0, feed.scrollHeight - feed.clientHeight);
    followLatest.current = true;
    setUnseen(0); setScrolled(false);
  }
  useLayoutEffect(() => {
    if (!feedRef.current || timelineLoading) return;
    const previous = lastFeed.current;
    if (filterKey !== previous.scope) {
      if (reading.active) {
        feedRef.current.scrollTop = 0;
        followLatest.current = false;
        setUnseen(0); setScrolled(false);
      } else latest();
    } else if (tailId && tailId !== previous.tailId) {
      const at = filtered.findIndex(row => row.eventId === previous.tailId);
      if (followLatest.current) latest();
      else if (at >= 0) setUnseen(n => n + filtered.length - at - 1);
    }
    lastFeed.current = { scope: filterKey, tailId };
  }, [filterKey, tailId, filtered, reading.active, timelineLoading]);
  useLayoutEffect(() => {
    const feed = feedRef.current;
    if (!feed || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => { if (followLatest.current) latest(); });
    observer.observe(feed);
    return () => observer.disconnect();
  }, [feedScope, Boolean(task)]);
  useLayoutEffect(() => {
    if (!locate || locate.scope !== feedScope || reading.active || timelineLoading) return;
    const node = Array.from(feedRef.current?.querySelectorAll<HTMLElement>('[data-event-id]') ?? [])
      .find(row => row.dataset.eventId === locate.id);
    if (!node) { setLocate(undefined); return; }
    followLatest.current = false;
    node.scrollIntoView?.({ block: 'center' });
    node.classList.add('was-located');
    const timer = setTimeout(() => { node.classList.remove('was-located'); setLocate(undefined); }, 2000);
    return () => { node.classList.remove('was-located'); clearTimeout(timer); };
  }, [locate, feedScope, reading.active, timelineLoading]);
  function quoteEvent(event: PublicTimelineEvent) {
    const excerpt = Array.from(event.summary.trim().replace(/\s+/g, ' '));
    const quote = '> ' + getMemberProfile(event.sender).name + '：' + excerpt.slice(0, 180).join('') + (excerpt.length > 180 ? '…' : '');
    const current = composerState.draft;
    onUpdateDraft((current ? current.trimEnd() + '\n\n' : '') + quote + '\n');
    requestAnimationFrame(() => {
      const input = composerInputRef.current;
      input?.focus(); if (input) input.setSelectionRange(input.value.length, input.value.length);
    });
  }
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
  const nativeWorkflowMembers = ALL_ASSISTANTS.filter(member => project?.activeMembers.includes(member));
  const workflowMembers: AssistantMemberId[] = [...nativeWorkflowMembers, ...WORKBUDDY_MEMBERS.filter(member => bridgeTasks[member]?.canAssignWorkflow)];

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
              <strong>需要重新登录本机工作台</strong>
              <p>
                {health.errorMessage ??
                  '单击托盘图标或双击桌面「主工作台」即可重新打开。'}
              </p>
            </div>
          </div>
          <div className="banner-actions">
            <button
              type="button"
              className="subtle-button"
              onClick={onSwitchToDemo}
            >
              切至样例模式
            </button>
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
        <section className="stage-empty">
          <FolderOpen size={30} aria-hidden="true" />
          <h2>
            {health.connectionStatus === 'auth_required'
              ? '请先建立操作者会话以读取真实项目'
              : '先在左侧打开或新建一个合作项目'}
          </h2>
          <p>
            {health.connectionStatus === 'auth_required'
              ? '在原来的浏览器中打开主工作台后，可以回到这里点「重新检测会话」。'
              : '可在左侧项目栏按分类标签筛选或新建项目，也可以点左上角随时展开/收起左侧栏。'}
          </p>
          {health.connectionStatus==='auth_required' ?
            <button type="button" className="ink-button" onClick={onRefresh}>重新检测会话</button> :
            <div className="project-welcome-actions">
              {onStartNew && <button type="button" className="ink-button" onClick={onStartNew}><Plus size={15}/>创建合作项目</button>}
              <button type="button" className="ghost-mini-btn" onClick={onOpenProjectDrawer}>展开项目与事项栏</button>
            </div>}
        </section>
      ) : !task ? (
        <section className="stage-empty project-welcome" data-testid="empty-project-state">
          <div className="project-welcome-mark" aria-hidden="true">
            <span><MessageSquare size={18}/></span><span><FolderOpen size={27}/></span><span><Network size={18}/></span>
          </div>
          <h2>从「{project.title}」开始协作</h2>
          <p>{onBrowseModels?'还没有事项。可以先查看助手连接和模型，或直接新建事项。':
            '还没有事项。新建一条事项，开始项目对话或工作流。'}</p>
          <div className="project-welcome-actions">
            {onStartNew && <button type="button" className="ink-button" onClick={onStartNew}>
              <Plus size={16} aria-hidden="true"/>新建第一条事项</button>}
            {onBrowseModels && <button type="button" className="welcome-secondary" onClick={onBrowseModels}>
              <Network size={16} aria-hidden="true"/>查看助手与模型</button>}
            {!onStartNew && <button type="button" className="ghost-mini-btn" onClick={onOpenProjectDrawer}>
              切换或展开左侧项目栏</button>}
          </div>
          {projectDirectory && <div className="project-welcome-path">
            <FolderOpen size={13} aria-hidden="true"/><span>协作目录</span><b title={projectDirectory}>{projectDirectory}</b></div>}
        </section>
      ) : (
        <div className={`desk-workspace ${focusMode ? 'focus-reading' : ''}`} data-project-id={project.projectId}>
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
                  aria-label={supportsDelegation && canMulti?'自由模式':'项目对话'}
                  title={canMulti ? "项目对话 · 点名一位让她自由安排，或连续 @ 多位助手分工接力" : "直接交流，或点名负责人调度"}
                  aria-pressed={task.mode === 'daily' || workflowDailyView}
                  onClick={() => {
                    if (task.mode === 'workflow') onSwitchWorkflowView(true);
                  }}
                >
                  <MessageSquare size={12} aria-hidden="true" />
                  <span>{supportsDelegation && canMulti?'自由模式':'项目对话'}</span>
                </button>
                {(task.mode==='workflow' || !onOpenTeam) && <button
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
                </button>}
                {onOpenTeam && (
                  <button type="button" className="mode-switch-btn team-entrance" aria-haspopup="dialog" aria-label="专业协作"
                    aria-keyshortcuts="Control+Shift+K" title="和总策划确认目标，岗位可自定或由总策划安排 (Ctrl+Shift+K)" onClick={onOpenTeam}>
                    <UsersRound size={13} aria-hidden="true" />
                    <span>专业协作</span>
                    {task.awaitingTeamReply && <span className="team-reply-dot">待你确认</span>}
                    {task.teamActivity && <span className="team-activity">{task.teamActivity}</span>}
                  </button>
                )}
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
                      {nativeWorkflowMembers.some(member => controllableWorkflow.step && member !== controllableWorkflow.roles[controllableWorkflow.step]) && <button type="button" className="timeline-row-action"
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
              {visibleWorkflow && !['completed', 'cancelled'].includes(visibleWorkflow.status) &&
                WORKBUDDY_MEMBERS.filter(member => Object.values(visibleWorkflow.roles).includes(member) && !bridgeTasks[member]?.canAssignWorkflow)
                  .map(member => <p key={member} className="popover-hint" role="status">{MEMBER_PROFILES[member].name} · {bridgeTasks[member]?.workflowUnavailableReason ||
                    'Hub 当前未确认本事项的工作流权限。'} 本轮已分配的岗位保留原负责人。</p>)}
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
              members={workflowMembers}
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

          {task.cloudRoute?.last?.state==='running' && !task.cloudRoute.last.receiptSaved &&
            <CloudTrace data={task.cloudRoute.last} brief/>}
          <DispatchIssues task={task} timeline={timeline} cloudPreview={cloudPreview} confirmCloudStop={confirmCloudStop} geminiReadback={geminiReadback} blockedHandoff={controllableWorkflow?.pendingAdjustment
            ? controllableWorkflow.currentHandoffId : undefined}
            onOpenTaskModels={onOpenTaskModels}
            onOpenTaskExecutionPermissions={onOpenTaskExecutionPermissions}
            onControl={onControlTask && controlDispatch}
            onRefresh={onRefresh} />

          {/* 公开协作群主体流（高密度消息流 + 独立状态条 + 长消息折叠） */}
          <div className="reading-frame">
          <section
            ref={feedRef}
            onScroll={(event) => {
              const feed = event.currentTarget;
              followLatest.current = feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 48;
              setScrolled(!followLatest.current);
              if (followLatest.current) setUnseen(0);
            }}
            className={`desk-feed ${reading.compact ? 'density-compact' : ''}`}
            aria-label="公开群时间线"
            data-testid="public-timeline"
          >
            <div className="desk-feed-header">
              <button type="button" className="reading-focus" onClick={() => setFocusMode(v => !v)}
                aria-pressed={focusMode} title="收起或展开上方目标与协作设置">{focusMode ? '显示事项栏' : '专注阅读'}</button>
              <ConversationTools reading={reading}>
                <div
                  className="fold-length-control"
                  role="group"
                  aria-label="长消息自动折叠长度"
                >

                  {([320, 80, 120, 200, 0] as const).map((limit) => (
                    <button
                      key={limit}
                      type="button"
                      className={`fold-opt-btn ${foldLimit === limit ? 'is-active' : ''}`}
                      aria-pressed={foldLimit === limit}
                      onClick={() => handleChangeFoldLimit(limit)}
                    >
                      {limit === 320 ? '智能' : limit === 0 ? '不折叠' : `${limit}字`}
                    </button>
                  ))}
                </div>

              </ConversationTools>
              <div className="desk-feed-header-right">
                {sourceMode === 'demo' && (
                  <div
                    className="demo-quick-switch"
                    role="group"
                    aria-label="核账示例状态切换"
                  >
                    <button
                      type="button"
                      className={`demo-mini-btn ${demoLedgerStage === 'queued' ? 'is-active' : ''}`}
                      onClick={() => onChangeLedgerStage('queued')}
                      aria-pressed={demoLedgerStage === 'queued'}
                    >
                      <Clock3 size={11} aria-hidden="true" />
                      <span>1. 待核对（Codex已交办）</span>
                    </button>
                    <button
                      type="button"
                      className={`demo-mini-btn ${demoLedgerStage === 'completed' ? 'is-active' : ''}`}
                      onClick={() => onChangeLedgerStage('completed')}
                      aria-pressed={demoLedgerStage === 'completed'}
                    >
                      <CheckCircle2 size={11} aria-hidden="true" />
                      <span>2. 已完成（Antigravity已回执）</span>
                    </button>
                    {onAdvanceDemoWorkflow && controllableWorkflow?.status === 'active' && <button
                      type="button" className="demo-mini-btn" onClick={onAdvanceDemoWorkflow}
                      disabled={tasksLoading || timelineLoading}>
                      <ArrowRight size={11} aria-hidden="true" />
                      {controllableWorkflow.currentHandoffStarted ? '演示提交本棒回执' : '演示领取本棒'}
                    </button>}
                  </div>
                )}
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
            ) : filtered.length === 0 ? (
              <div className="empty-conversation">
                <MessageSquare size={24} aria-hidden="true"/>
                {reading.active ? <><strong>{reading.view === 'saved' && !reading.query ? '还没有收藏的消息' : '没有符合条件的消息'}</strong>
                    <button type="button" onClick={reading.clear}>查看全部消息</button></> :
                  <><strong>{task.title}</strong>
                    <p>{canMulti ? '@ 一位助手说清目标，协作者可按人物卡自由协作。也可连续 @，分别交代后指定谁来接手。' : '在下方发言，或点名助手。需要规划分工时，打开「专业协作」。'}</p>
                    {canInteractComposer && <button type="button" onClick={() => composerInputRef.current?.focus()}>写第一条消息</button>}</>}
              </div>
            ) : (
              <ol className="transcript-list">
                {filtered.map((event, index) => {
                  const previous = filtered[index - 1];
                  const day = dayKey(event.createdAt);
                  const label = day && (!previous || day !== dayKey(previous.createdAt)) ? day : undefined;
                  const profile = getMemberProfile(event.sender);

                  const batch = !reading.active && event.handoffId && batchById.get(event.handoffId);
                  if (batch && onOpenBatch && !event.isSupersededVersion && !reading.ids.has(event.eventId) &&
                      event.handoffId !== selectedHandoffId && !locate && !visibleWorkflow) {
                    if (event.eventType==='handoff') {
                      if (event.handoffId!==batch.assignments[0]?.id) return null;
                      return <li key={event.eventId} className="transcript-status-row" data-day={label}
                        data-event-id={event.eventId} data-handoff-id={event.handoffId} data-event-type="direct">
                        <ParallelProgress batch={batch} open={onOpenBatch}/>
                      </li>;
                    }
                    if (event.eventType==='status' && event.status==='completed' &&
                        (!event.activityDetail || event.activityDetail==='已提交回执') &&
                        batch.state==='completed' && !event.historicalDispatch) return null;
                  }

                  // 专属工作状态条：与普通消息行完全不同的轻量遥测条样式
                  if (event.historicalDispatch) {
                    return <li key={event.eventId} className="transcript-status-row" data-day={label} data-event-id={event.eventId} data-event-type="dispatch-history">
                      <details>
                        <summary>历史派发记录 · {profile.name} · {formatInboxTime(event.createdAt)}</summary>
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
                        data-activity-phase={phase} data-day={label}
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
                        <time className="status-rail-time" dateTime={event.createdAt} title={`北京时间 ${formatInboxTime(event.createdAt)}`}>
                          {formatInboxTime(event.createdAt)}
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
                  const isLongMessage = exceedsFoldLimit(event.summary, foldLimit === 320 ? 320 : 80);
                  const foldByDefault = foldLimit !== 0 && exceedsFoldLimit(event.summary, foldLimit);
                  const bodyExpanded = expandedBodies[event.eventId] ?? (!foldByDefault || Boolean(reading.query.trim()));
                  const singleLine = foldLimit !== 320;
                  const folded = isLongMessage && !bodyExpanded;
                  const displayBody = folded
                    ? buildFoldPreview(event.summary, foldLimit || 80)
                    : event.summary;

                  let jumpTargetMember: MemberId | null = null;
                  if (event.handoffId && event.status !== 'superseded') {
                    if (event.eventType === 'receipt') {
                      jumpTargetMember = event.deliverTo ?? (event.sender !== 'user' ? event.sender : null);
                    } else if (!event.isSupersededVersion && event.recipient && event.recipient !== 'user') {
                      jumpTargetMember = event.recipient;
                    }
                  }
                  const inboxLabel = jumpTargetMember === 'user'
                    ? '查看我的收件箱'
                    : jumpTargetMember && `查看${getMemberProfile(jumpTargetMember).name}收件箱详情`;
                  const receipt = event.eventType === 'receipt' && event.status !== 'superseded' && !event.isSupersededVersion
                    ? event.receiptPreview : undefined;
                  const decision = receiptDecisionDisplay(receipt, event, task, workflowInfo);
                  const issue = (event.eventType === 'message' || event.eventType === 'handoff') && event.handoffId &&
                    (event.status === 'queued' || event.status === 'claimed' || event.status==='reconciling')
                    ? (task?.dispatchIssues ?? (task?.dispatch ? [task.dispatch] : []))
                      .find(item => item.handoffId === event.handoffId) : undefined;
                  const issueLabel = issue?.notSent ? '未发送' : issue?.state === 'failed' ? '派发受阻'
                    : issue?.state === 'needs_check' ? '待核对' : issue?.state === 'model_blocked' ? '待调整模型'
                      : issue?.state === 'authentication_required' ? '待登录' : undefined;
                  const statusTone = decision?.tone ?? (issueLabel ? 'failed' : receipt?.outcome === 'return' ? 'return' : event.status);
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
                      data-day={label} data-message-type={event.eventType}
                      className={`transcript-row ${!reading.active && adjacent(previous, event) ? 'same-speaker' : ''} ${profile.accentClass} ${stageOnly ? 'is-stage-only' : ''} ${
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
                                  className="timeline-row-action fold-toggle"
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
                                  className="timeline-row-action pop-out"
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
                            <span className="row-sender-engine">
                              {profile.engineLabel}
                            </span>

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
                              className={`status-pill status-${statusTone}`} data-status={event.status}
                            >
                              {decision?.label ?? issueLabel ?? (receipt ? receiptTransitionLabel(receipt) : getTimelineStatusLabel(event.status))}
                            </span>
                            <time className="row-time" dateTime={event.createdAt} title={`北京时间 ${formatInboxTime(event.createdAt)}`}>{clock(event.createdAt)}</time>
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
                            <MessageActions event={event} saved={reading.ids.has(event.eventId)}
                              toggle={() => reading.toggle(event.eventId)}
                              locate={reading.active ? () => {
                                reading.clear(); setLocate({ scope: feedScope, id: event.eventId });
                                setExpandedBodies(previous => ({ ...previous, [event.eventId]: true }));
                              } : undefined}
                              quote={canInteractComposer && !composerState.uncertain && !cloudMention ? () => quoteEvent(event) : undefined}/>
                          </div>
                        </div>

                        {!stageOnly && (
                          <div
                            className={`row-body-text ${folded ? 'is-folded' : ''}`}
                            id={`message-body-${event.eventId}`}
                            data-testid={`message-body-${event.eventId}`}
                            data-folded={folded ? singleLine ? 'single-line' : 'preview' : undefined}
                            style={
                              folded && singleLine
                                ? {
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                  }
                                : undefined
                            }
                          >
                            {folded ? displayBody : <MessageBody text={displayBody}/>}
                          </div>
                        )}

                        {event.deliverTo==='user' && receipt?.bodyLength && event.handoffId && readReceipt && task &&
                          <DeliveryReading key={feedScope+event.handoffId+receipt.receiptId} event={event} load={readReceipt} taskName={task.title}/>}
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
          {(scrolled || unseen > 0) && <button type="button" className="jump-latest" onClick={latest}>
            <ArrowDown size={14}/>{unseen ? `${unseen} 条新消息` : '回到最新'}</button>}
          </div>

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
              workflow={visibleWorkflow} members={currentDelegation.kind === 'assist' ? nativeWorkflowMembers : workflowMembers} getModels={getWorkflowModels}
              onOpenTaskModels={onOpenTaskModels} onControl={onControlTask} onRefresh={onRefresh}
              onClose={() => setDelegationDraft(null)} />
          )}
          {/* 底部齐边紧凑发言栏（含 @成员快捷插入） */}
          <div className="desk-history-row">{task && WORKBUDDY_MEMBERS.map(member => {
            const history = bridgeTasks[member];
            const api = bridgeTaskApis[member];
            return history?.deliveries.length && api ? <WorkBuddyHistory key={feedScope + member} member={member} task={history} api={api}
              projectId={task.projectId} taskId={task.taskId} refresh={onRefresh} /> : null;
          })}</div>
          {showFiles && task && <GeminiAssistantComposer key={fileScope} task={task} api={geminiAssistant}
            directory={projectDirectory} picker={onPickReference} cloud={cloudMention}
            initialFiles={!cloudMention && attachments?.directory===projectDirectory?attachments?.files:undefined}
            recipients={route.members.map(shortName).join('、')}
            prompt={legacyCloud?composerState.draft.slice(legacyCloud[0].length):messageWithoutAddress(composerState.draft)}
            onSent={()=>{onUpdateDraft('');setFileDialog({scope:fileScope,cloud:true});}}
            onAttach={files=>{onUpdateAttachments?.(projectDirectory ?? '',files);setFileDialog(null);composerInputRef.current?.focus();}}
            onClose={()=>{if(legacyCloud) onUpdateDraft(composerState.draft.slice(legacyCloud[0].length));setFileDialog(null);}}/>}
          <form
            className="desk-composer inline-composer"
            onSubmit={(e) => void handleSubmit(e)}
            aria-label="公开群发言输入框"
          >
            {draftRecovery?.offer && <div className="recover-draft">
              <span>另一标签页有本事项未发的文字。</span>
              <button type="button" className="subtle-button" onClick={draftRecovery.offer.load}>取回草稿</button>
            </div>}
            {draftRecovery?.notice && <small role="status">{draftRecovery.notice}</small>}
            {composerState.recovered && <div className="recover-draft" role="status">
              <span>已取回文字。单条设置未保留，请核对收件人、协作方式和模型。</span>
              <button className="subtle-button" type="button" onClick={onAcceptRecovery}>已核对，继续编辑</button>
            </div>}
            {disconnected && <small role="status">暂不能发送。重连后文字仍在，不会自动发出。</small>}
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

            {hasFiles && <div className="chat-attach-strip">
              <button type="button" disabled={!canConfirmDispatch} title={attachments!.files.join('\n')}
                onClick={()=>setFileDialog({scope:fileScope,cloud:false})}>
                <Paperclip size={14}/><span>{attachments!.files[0]}</span>
                {attachments!.files.length>1?' 等 '+attachments!.files.length+' 份':''} · 只读</button>
              <button type="button" aria-label="移除全部附件" disabled={!canConfirmDispatch}
                onClick={()=>onUpdateAttachments?.('',[])}><X size={14}/></button>
              <span>发送时分享所选文本</span>
            </div>}
            <InlineComposer key={feedScope} inputRef={composerInputRef} draft={composerState.draft} grouped={grouped}
              sending={composerState.sending}
              disabled={!canInteractComposer} members={availableMentions} direct={directTarget} blocked={blockedAddress || awaitingDispatchRetry}
              solo={!!lockedSolo} summary={task && supportsDelegation && directTarget && !workflowArmed && modelTarget && !grouped &&
                <DispatchBrief key={policyKey} member={directTarget} task={task} policy={policy} files={hasFiles}
                  choice={draftModel} effort={composerState.effortChoice} caps={modelCapabilities} available={availableRecipients.filter(m=>m!=='gemini' || !task.cloudRoute?.pendingCheck ||
                 (policy?.dualCloud && project?.cloudSlots?.held?.length===1))}/>}
              free={!!supportsDelegation && canMulti && !workflowArmed && !lockedSolo} pinned={composerState.pinned}
              onTogglePin={supportsDelegation && canMulti && !workflowArmed && !fixedRoute ? onTogglePin : undefined}
              onChange={onUpdateDraft} onSelect={handleInsertMention} onKeyDown={handleTextareaKeyDown}>
              <div className="composer-action-rail">
                <button
                  type="submit"
                  className="send-submit-btn"
                  title="回车发送，Shift + Enter 换行"
                  onClick={() => composerInputRef.current?.focus({ preventScroll: true })}
                  disabled={!canInteractComposer || !messageWithoutAddress(composerState.draft).trim() || awaitingDispatchRetry || blockedAddress || Boolean(cloudMention)}
                >
                  <span>
                    {composerState.sending
                      ? '提交中…'
                      : composerState.uncertain && composerState.pendingRequest && !pendingRecipient
                        ? '重试发送'
                      : grouped ? '派发给 '+route.members.length+' 位' : directTarget ? `发送给${MEMBER_PROFILES[directTarget].name}` : '发送'}
                  </span>
                  <SendHorizontal size={13} aria-hidden="true" />
                </button>
              </div>
            </InlineComposer>
            {grouped && canMulti && !lockedSolo && <ParallelAddress key={policyKey} options={policy} onOptions={value=>setManagement({key:policyKey,value,reviewer:route.reviewer})} text={composerState.draft} disabled={!canConfirmDispatch}
              available={availableRecipients} onChange={onUpdateDraft} hasFiles={hasFiles}
              label={route.all.includes('gemini') ? (task?.cloudRoute?.slot ?? task?.geminiSlot)==='chrome'?'云端 · 账号二 Chrome':(task?.cloudRoute?.slot ?? task?.geminiSlot)==='edge'?'云端 · 账号一 Edge':'云端 · 默认账号':undefined}/>}
            {routeWarning && <div className="route-warning" role="status">{routeWarning}
              {!denied.length && missing.length>0 && onOpenProjectLinks && <button type="button" className="desk-inline-link" onClick={onOpenProjectLinks}>查看连接</button>}</div>}

            <div className="composer-accessories">
            {(!fixedRoute || workflowArmed || workflowLaunchError || workflowInterrupted) &&
              ((canConfigureWorkflow && (!showWorkflowStepper || !workflowInterrupted)) || workflowLaunchError || workflowInterrupted) && (
              <div className="composer-workflow-bar">
                {canConfigureWorkflow && (!showWorkflowStepper || !workflowInterrupted) ? (
                  workflowArmed ? (
                    <>
                      <span className="composer-workflow-note">
                        {armedWorkBuddyBlocked
                          ? MEMBER_PROFILES[armedWorkBuddyBlocked].name + ' · ' + (bridgeTasks[armedWorkBuddyBlocked]?.workflowUnavailableReason || 'Hub 当前未确认工作流权限。') + ' 岗位设置已保留，恢复权限或修改岗位后可启动。'
                          : '已启用：下一条成功发言会触发一轮工作流'}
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
                        title="启用后下一条发言会触发工作流，可以撤销"
                      >
                        <GitBranch size={12} aria-hidden="true" />
                        <span>启动工作流</span>
                      </button>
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
                  {availableMentions.map((memberId) => (
                    <button
                      key={memberId}
                      type="button"
                      className={`mention-quick-chip ${MEMBER_PROFILES[memberId].accentClass}`}
                      disabled={!canInteractComposer || awaitingDispatchRetry}
                      aria-pressed={route.all.includes(memberId)}
                      title={isWorkBuddyMember(memberId) && !dispatchableBridges.includes(memberId)
                        ? '先点名，再连接桌面助手' : `点名${MEMBER_PROFILES[memberId].name}`}
                      aria-label={`@${MEMBER_PROFILES[memberId].name}`}
                      onClick={() => handleInsertMention(memberId)}
                    >
                      @{memberId === 'workbuddy' ? 'WorkBuddy' : memberId === 'workbuddy-intl' ? 'WB 国际' : MEMBER_PROFILES[memberId].name}
                    </button>
                  ))}
                  {task?.goal?.trim() && !messageWithoutAddress(composerState.draft).trim() && !cloudMention &&
                    <button type="button" className="mention-quick-chip" disabled={!canInteractComposer}
                      title="把事项目标填进输入框，编辑后再发送" onClick={() => {
                        onUpdateDraft(composeRoute(route.members,route.reviewer,task.goal));
                        composerInputRef.current?.focus();
                      }}>带入目标</button>}
                  {onCards && canMulti && !workflowArmed && <button className="mention-quick-chip" type="button"
                    title="设置助手分工偏好、模型和思考强度" onClick={()=>onCards(route.reviewer ?? quickTarget ?? 'codex')}>人物卡</button>}
                  {canMulti && projectDirectory && <button type="button" className="mention-quick-chip attach-trigger"
                    disabled={!canConfirmDispatch || workflowArmed} aria-label="附上项目文件" title="给点名的助手附上只读文本"
                    onClick={()=>setFileDialog({scope:fileScope,cloud:false})}><Paperclip size={14}/> 附文件</button>}
                  {canAssignCloud && !fixedRoute && (!mentionTarget || mentionTarget==='gemini') &&
                    <button type="button" className="mention-quick-chip attach-trigger" disabled={!canConfirmDispatch}
                      aria-label="Gemini · 指定文件交办" title="单独交给Gemini，可指定写回的文件"
                      onClick={()=>setFileDialog({scope:fileScope,cloud:true})}>云端文件交办</button>}
                </div>

                {supportsDelegation && task?.mode==='daily' && quickTarget && !fixedRoute && !workflowArmed &&
                  <DelegationSettings key={policyKey} member={quickTarget} options={policy}
                    fixedSolo={lockedSolo} saveSolo={task.soloScope!==undefined?saveSolo:undefined}
                    members={[...(project?.activeMembers??[]).filter(m=>!runnableMembers || runnableMembers.includes(m)),...dispatchableBridges]}
                    disabled={!canInteractComposer || awaitingDispatchRetry}
                    onChange={value=>setManagement({key:policyKey,value})}/>}
                {lockedSolo && saveSolo && (!quickTarget || fixedRoute) && <ClearSolo key={feedScope} clear={async()=>{await saveSolo(null);setManagement(undefined);}} disabled={!canConfirmDispatch}/>}
                {!denied.length && !grouped && unavailableNative && mentionTarget && <span role="status">
                  {MEMBER_PROFILES[mentionTarget].name}尚未连接这个项目。{onOpenProjectLinks &&
                    <button type="button" className="ghost-mini-btn" onClick={onOpenProjectLinks}>查看连接</button>}
                </span>}
                {!denied.length && !grouped && unavailableWorkBuddy && <span role="status">
                  {bridgeTasks[mentionTarget]?.localVerified === false
                    ? <>本机设备待核对，请在中转站检查 {MEMBER_PROFILES[mentionTarget].name} 的项目配对。</>
                    : bridgeTasks[mentionTarget]?.paired
                    ? '此助手当前无法在本事项接收交办。'
                    : <>请先连接 {MEMBER_PROFILES[mentionTarget].name}。 {onOpenAssistantConnections &&
                      <button type="button" className="ghost-mini-btn" onClick={() => onOpenAssistantConnections(mentionTarget)}>助手连接</button>}</>}
                </span>}
                {cloudMention && !canAssignCloud && <span role="status">请在连接到本机 Hub 的日常事项中交办给Gemini。</span>}
                {grouped && canMulti && modelTarget && onModelFocus && <label className="chat-model-who">模型
                  <select aria-label="调整哪位助手的模型" disabled={!canConfirmDispatch} value={modelTarget}
                    onChange={e=>onModelFocus(e.target.value as AssistantMemberId)}>
                    {route.all.map(id=><option key={id} value={id}>{shortName(id)}{id===route.reviewer?' · 接手':''}</option>)}
                  </select></label>}
                {quickTarget && modelTarget && onQuickDispatch && canConfirmDispatch && onUpdateModelChoice && (
                  modelCandidates.length > 0 || modelCapabilities?.reasoning?.length ? (
                    <DispatchModelSettings key={feedScope + modelTarget} member={modelTarget}
                      candidates={modelCandidates} taskModel={taskModel} choice={draftModel} demo={sourceMode === 'demo'}
                      capabilities={modelCapabilities} taskEffort={task?.memberEfforts?.[modelTarget]}
                      effortChoice={composerState.effortChoice}
                      tierLabel={fixedRoute && policy?.management==='free' ? tierName[policy.difficulty?.[modelTarget] ?? 'normal'] : undefined}
                      onChange={onUpdateModelChoice} onSave={onUpdateTaskMemberModel}
                      onRefresh={onRefreshDispatchModels} />
                  ) : modelCapabilitiesLoading ? (
                    <span role="status" className="model-choice-unavailable-note">正在读取模型…</span>
                  ) : modelCapabilities || modelCapabilitiesError || onRefreshDispatchModels ? (
                    <span
                      className="model-choice-unavailable-note"
                      data-testid="model-switch-unsupported"
                      title={modelCapabilitiesError ?? modelAvailabilityNote(modelCapabilities)}
                    >
                      <Info size={12} aria-hidden="true" />
                      <span>
                        {modelTarget === 'gemini' && modelCapabilities?.defaultModel &&
                          <strong>网页当前模型 · {modelIdLabel(modelCapabilities.defaultModel)}　</strong>}
                        {modelCapabilitiesError || modelAvailabilityNote(modelCapabilities) || '本次沿用客户端默认模型'}
                      </span>
                      {onRefreshDispatchModels && <button type="button" className="desk-inline-link"
                        onClick={onRefreshDispatchModels}>重新读取模型</button>}
                    </span>
                  ) : null
                )}

                {quickTarget && !directTarget && !fixedRoute && !route.invalid && onQuickDispatch && canConfirmDispatch && (
                  <div className="quick-dispatch-actions">
                    {showingDispatchConfirmation ? (
                      <>
                        <button
                          ref={dispatchConfirmButtonRef}
                          type="button"
                          className="ghost-mini-btn is-retry"
                          onClick={() => {
                            setDispatchDraftToConfirm(null);
                            void onQuickDispatch(quickTarget,policy).then(sent=>{if(sent) setManagement(undefined);});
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
                        disabled={!messageWithoutAddress(composerState.draft).trim()}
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
                ) : null}
              </div>

              {sourceMode === 'demo' && <span className="composer-mode-hint">仅演示</span>}
            </div>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}
