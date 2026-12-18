import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkbench } from './useWorkbench';
import {useDraftRecovery} from './useDraftRecovery';
import { rememberDrafts, restoreDrafts, rememberLocation, lastLocation } from '../lib/composerDrafts';
import { conversationRoute } from '../lib/conversationRoute';
import type { ParallelDispatch } from '../types/hub';
import { readTeamLink } from '../lib/teamLink';
import { useWorkBuddyTask } from './useWorkBuddyTask';
import { useTaskInboxes } from './useTaskInboxes';
import { useWorkbenchNotices } from './useWorkbenchNotices';
import {
  HubAdapterError,
  HttpHubAdapter,
  MockHubAdapter,
  detectLeadingMention,
  type HubDataAdapter,
  type ModelCapabilityOptions,
  type RecordManagement,
} from '../api/hubAdapter';
import {
  ASSISTANT_ROSTER,
  canSendGroupMessage,
  getDispatchRecipient,
  getMemberProfile,
  isAssistantMemberId,
  isWorkBuddyMember,
  WORKBUDDY_MEMBERS,
} from '../constants/members';
import {
  adoptLateDraft,
  confirmRequirement,
  createRequirementState,
  editRequirementDraft,
  markTidyRequested,
  nativeRunAwaitingClaim,
  receiveTidyDraft,
  type RequirementState,
} from '../lib/optimizations';
import {
  getDesktopBridge,
  pickDirectoryViaDesktop,
  sendDesktopNotification,
} from '../utils/desktopBridge';
import { pickDirectoryViaBrowser } from '../utils/directoryPicker';
import type {
  AssistantMemberId,
  AuthorizedEvidencePayload,
  CreateProjectRequest,
  CreateTaskRequest,
  DataSourceMode,
  DemoLedgerStage,
  DirectoryPickResult,
  EvidenceRef,
  ExecutionRun,
  HubHealthInfo,
  InboxHandoffDetail,
  MemberConnectionInfo,
  MemberId,
  ProjectSummary,
  PublicTimelineEvent,
  QuickDispatchRequest,
  RunnerModelCapabilities,
  TaskSummary,
  UpdateTaskMemberModelRequest,
  ReasoningLevel,
  WorkflowInfo,
  WorkflowLaunchOptions,
} from '../types/hub';

export type RightDrawerTab = 'overview' | 'inbox';

export interface EvidenceViewerState {
  isOpen: boolean;
  evidenceRef: EvidenceRef | null;
  loading: boolean;
  payload: AuthorizedEvidencePayload | null;
  error: string | null;
}

export interface PendingGroupSend {
  expectedGeminiSlot?:'edge'|'chrome';
  parallel?: ParallelDispatch;
  delegation?: import('../api/delegations').DelegationOptions;
  requestId: string;
  text: string;
  recipient?: AssistantMemberId;
  captureToGoal: boolean;
  expectedVersion: string;
  expectedRevision?: number;
  /** undefined 沿用事项设置，null 显式选用客户端默认。 */
  modelChoice?: string | null;
  effortChoice?: ReasoningLevel | null;
}

export interface ComposerScopeState {
  addressOnly?: boolean;
  recovered?: boolean;
  pinned?: AssistantMemberId;
  attachments?: { directory: string; files: string[] };
  modelFocus?: AssistantMemberId;
  choices?: Partial<Record<AssistantMemberId, {model?:string|null; effort?:ReasoningLevel|null}>>;
  draft: string;
  captureToGoal: boolean;
  pendingRequest: PendingGroupSend | null;
  sending: boolean;
  error: string | null;
  uncertain: boolean;
  modelChoice?: string | null;
  effortChoice?: ReasoningLevel | null;
}

function composerFocus(text:string, preferred?: AssistantMemberId) {
  const route=conversationRoute(text);
  return preferred && route.all.includes(preferred) ? preferred : route.reviewer ?? route.members[0];
}

function parallelRequest(current:ComposerScopeState): ParallelDispatch | undefined {
  const {members,reviewer,all}=conversationRoute(current.draft);
  if (all.length < 2 && !current.attachments?.files.length) return;
  const models: NonNullable<ParallelDispatch['models']> = {};
  const efforts: NonNullable<ParallelDispatch['efforts']> = {};
  for (const member of all) {
    const pick = current.choices?.[member];
    if (pick?.model !== undefined) models[member] = pick.model;
    if (pick?.effort !== undefined) efforts[member] = pick.effort;
  }
  return {members,reviewer,models,efforts,...(current.attachments?.files.length && {
    directory:current.attachments.directory,projectFiles:current.attachments.files,
  })};
}

export interface UseConsoleStateOptions {
  adapterOverride?: HubDataAdapter;
  initialHubUrl?: string;
  initialSourceMode?: DataSourceMode;
  disableAutoHubProbe?: boolean;
  disablePersistence?: boolean;
}

interface PersistedConsoleState {
  sourceMode: DataSourceMode;
  hubUrl: string;
  projectId: string | null;
  taskId: string | null;
}

interface TimelineSnapshot {
  adapter: HubDataAdapter;
  projectId: string;
  taskId: string;
  afterEventId?: string;
}

const STORAGE_KEY = 'our_future_console_state_v1';
const SIDEBAR_WIDTH_KEY = 'our_future_sidebar_width_v1';
const WORKFLOW_ARM_KEY = 'our_future_workflow_arm_v1';
const WORKFLOW_VIEW_KEY = 'our_future_workflow_view_v1';
const REQUIREMENT_KEY = 'our_future_requirement_v1';
const INBOX_FOCUS_KEY = 'our_future_inbox_focus_v1';
export const DEFAULT_SIDEBAR_WIDTH = 300;
export const MIN_SIDEBAR_WIDTH = 240;
export const MAX_SIDEBAR_WIDTH = 680;

export type { WorkflowLaunchOptions } from '../types/hub';

// Keep a previously armed launch reproducible, while only forwarding launch fields.
function launchSettings(options: WorkflowLaunchOptions): WorkflowLaunchOptions {
  const { roles, autoFinalize, sessionPolicy = 'stage', sessionGroups, stageModels, stageEfforts } = options;
  return { roles, autoFinalize, sessionPolicy,
    ...(sessionPolicy === 'custom' && { sessionGroups }),
    ...(stageModels && { stageModels }), ...(stageEfforts && { stageEfforts }) };
}

interface ArmedWorkflow {
  taskKey: string;
  options: WorkflowLaunchOptions;
  inputVersion?: string;
  scopeKey?: string;
}

interface WorkflowLaunchRequest {
  projectId: string;
  taskId: string;
  requestId: string;
  expectedVersion: string;
  options: WorkflowLaunchOptions;
  operatorInput?: string;
}

interface WorkflowLaunchFailure extends WorkflowLaunchRequest {
  retryable: boolean;
  message: string;
}

interface PersistedInboxFocus {
  projectId: string;
  taskId: string;
  member: MemberId;
  handoffId: string | null;
  drawerOpen: boolean;
  tab: RightDrawerTab;
}

function readInboxFocus(disabled?: boolean): PersistedInboxFocus | null {
  if (disabled || typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(INBOX_FOCUS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedInboxFocus>;
    if (
      typeof parsed.projectId !== 'string' ||
      typeof parsed.taskId !== 'string' ||
      (parsed.member !== 'user' && !isAssistantMemberId(parsed.member))
    ) {
      return null;
    }
    return {
      projectId: parsed.projectId,
      taskId: parsed.taskId,
      member: parsed.member,
      handoffId: typeof parsed.handoffId === 'string' ? parsed.handoffId : null,
      drawerOpen: parsed.drawerOpen === true,
      tab: parsed.tab === 'inbox' ? 'inbox' : 'overview',
    };
  } catch {
    return null;
  }
}

function readArmedWorkflow(disabled?: boolean): ArmedWorkflow | null {
  if (disabled || typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(WORKFLOW_ARM_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ArmedWorkflow>;
    if (typeof parsed.taskKey !== 'string' || !parsed.taskKey) return null;
    return { taskKey: parsed.taskKey, options: parsed.options ?? {}, inputVersion: parsed.inputVersion, scopeKey: parsed.scopeKey };
  } catch {
    return null;
  }
}

function readWorkflowViewOverrides(disabled?: boolean): Record<string, boolean> {
  if (disabled || typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(WORKFLOW_VIEW_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, value]) => typeof value === 'boolean')
        .map(([key, value]) => [key, value as boolean]),
    );
  } catch {
    return {};
  }
}

function readRequirementStore(disabled?: boolean): Record<string, RequirementState> {
  if (disabled || typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(REQUIREMENT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, RequirementState>;
  } catch {
    return {};
  }
}

function clampSidebarWidth(value: number): number {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(value)));
}

function readPersistedSidebarWidth(disabled?: boolean): number {
  if (disabled || typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH;
  try {
    const raw = window.sessionStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    const num = Number(raw);
    if (!Number.isFinite(num)) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(num);
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

const EMPTY_COMPOSER_STATE: ComposerScopeState = {
  draft: '',
  captureToGoal: true,
  pendingRequest: null,
  sending: false,
  error: null,
  uncertain: false,
};

function readPersistedState(
  disabled?: boolean, localLaunch?: boolean,
): PersistedConsoleState | null {
  if (disabled || typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return localLaunch ? lastLocation() : null;
    const parsed = JSON.parse(raw) as Partial<PersistedConsoleState>;
    if (localLaunch && (parsed.sourceMode!=='hub' || parsed.hubUrl)) return lastLocation();
    if (parsed.sourceMode !== 'demo' && parsed.sourceMode !== 'hub') {
      return null;
    }
    return {
      sourceMode: parsed.sourceMode,
      hubUrl: typeof parsed.hubUrl === 'string' ? parsed.hubUrl : '',
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : null,
      taskId: typeof parsed.taskId === 'string' ? parsed.taskId : null,
    };
  } catch {
    return null;
  }
}

function writePersistedState(
  state: PersistedConsoleState,
  disabled?: boolean,
): void {
  if (disabled || typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 隐私模式或存储配额受限时静默忽略
  }
}

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function pickDefaultInboxMember(
  project: ProjectSummary | undefined,
  task: TaskSummary | undefined,
): AssistantMemberId {
  if (task) {
    if (
      isAssistantMemberId(task.currentOwner)
    ) {
      return task.currentOwner;
    }
    if (task.participants.includes('antigravity')) {
      return 'antigravity';
    }
    if (task.participants[0]) {
      return task.participants[0];
    }
  }
  if (project?.activeMembers.includes('antigravity')) {
    return 'antigravity';
  }
  return project?.activeMembers[0] ?? 'antigravity';
}

export function buildComposerScopeKey(
  sourceMode: DataSourceMode,
  hubUrl: string,
  projectId: string | null,
  taskId: string | null,
): string | null {
  if (!projectId || !taskId) return null;
  return `${sourceMode}::${hubUrl || 'same-origin'}::${projectId}::${taskId}`;
}

export function useConsoleState(options: UseConsoleStateOptions = {}) {
  const disablePersistence =
    options.disablePersistence ?? Boolean(options.adapterOverride);
  const [fromHubLaunch] = useState(() => !options.adapterOverride &&
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('source') === 'hub');
  const [linkedTeam] = useState(() => fromHubLaunch && !options.initialHubUrl ? readTeamLink(window.location.href) : undefined);
  const persistedInitial = useRef<PersistedConsoleState | null>(
    options.adapterOverride
      ? null
      : readPersistedState(disablePersistence,fromHubLaunch && !options.initialHubUrl),
  ).current;

  const mockAdapterRef = useRef<MockHubAdapter>(
    new MockHubAdapter({ ledgerStage: 'queued', delayMs: 0, disconnected: false }),
  );

  const initialSourceMode: DataSourceMode =
    options.adapterOverride?.sourceMode ??
    options.initialSourceMode ??
    (fromHubLaunch ? 'hub' : undefined) ??
    persistedInitial?.sourceMode ??
    'demo';

  const initialHubUrl =
    options.initialHubUrl ??
    (fromHubLaunch ? '' : undefined) ??
    persistedInitial?.hubUrl ??
    import.meta.env.VITE_HUB_BASE_URL ??
    '';

  const [sourceMode, setSourceMode] = useState<DataSourceMode>(initialSourceMode);
  const [hubUrl, setHubUrl] = useState<string>(initialHubUrl);
  const [demoLedgerStage, setDemoLedgerStageState] =
    useState<DemoLedgerStage>('queued');
  const [demoDelayMs, setDemoDelayMsState] = useState<number>(0);
  const [demoDisconnected, setDemoDisconnectedState] = useState<boolean>(false);

  const [adapter, setAdapter] = useState<HubDataAdapter>(() => {
    if (options.adapterOverride) return options.adapterOverride;
    if (initialSourceMode === 'hub') {
      return new HttpHubAdapter(initialHubUrl);
    }
    return mockAdapterRef.current;
  });
  const getTaskSessions = useMemo(() => adapter.getTaskSessions?.bind(adapter), [adapter]);

  const [health, setHealth] = useState<HubHealthInfo>(() => ({
    sourceMode: initialSourceMode,
    connectionStatus: 'connected',
    endpointLabel:
      options.adapterOverride?.endpointLabel ??
      (initialSourceMode === 'hub'
        ? initialHubUrl ||
          (typeof window !== 'undefined' ? window.location.origin : '同源本机 Hub')
        : mockAdapterRef.current.endpointLabel),
  }));

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState<boolean>(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    linkedTeam?.projectId ?? persistedInitial?.projectId ?? null,
  );
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [tasksLoading, setTasksLoading] = useState<boolean>(false);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    linkedTeam?.taskId ?? persistedInitial?.taskId ?? null,
  );
  const [timeline, setTimeline] = useState<PublicTimelineEvent[]>([]);
  const [timelineLoading, setTimelineLoading] = useState<boolean>(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [timelineSnapshot, setTimelineSnapshot] = useState<TimelineSnapshot | null>(null);
  const timelineSnapshotRef = useRef<TimelineSnapshot | null>(null);
  const [workflowSnapshot, setWorkflowInfo] = useState<{
    adapter: HubDataAdapter;
    projectId: string;
    taskId: string;
    info: WorkflowInfo | null;
  } | null>(null);
  const workflowInfo = workflowSnapshot?.adapter === adapter && workflowSnapshot.projectId === selectedProjectId &&
    workflowSnapshot.taskId === selectedTaskId ? workflowSnapshot.info : null;
  const [workflowLoading, setWorkflowLoading] = useState<boolean>(false);

  // 按「数据源 + 项目 + 事项」严格隔离草稿、收录选项与待重试请求编号
  const [composerByScope, setComposerByScope] = useState<
    Record<string, ComposerScopeState>
  >(() => disablePersistence ? {} : restoreDrafts(EMPTY_COMPOSER_STATE));
  useEffect(() => {
    if (!disablePersistence) rememberDrafts(composerByScope);
  }, [composerByScope, disablePersistence]);

  // 左侧项目与事项面板默认固定停靠展开（支持拖动边界调节宽度，点击左上角收起），右侧详情面板按需展开
  const initialInboxFocusRef = useRef(readInboxFocus(disablePersistence));
  const [projectDrawerOpen, setProjectDrawerOpen] = useState<boolean>(() =>
    typeof window === 'undefined' || !window.matchMedia?.('(max-width: 960px)').matches);
  const [sidebarWidth, setSidebarWidthState] = useState<number>(() =>
    readPersistedSidebarWidth(disablePersistence),
  );
  const [rightDrawerOpen, setRightDrawerOpen] = useState<boolean>(
    () => initialInboxFocusRef.current?.drawerOpen ?? false,
  );
  const [rightDrawerTab, setRightDrawerTab] = useState<RightDrawerTab>(
    () => initialInboxFocusRef.current?.tab ?? 'overview',
  );

  const setSidebarWidth = useCallback(
    (nextWidth: number) => {
      const clamped = clampSidebarWidth(nextWidth);
      setSidebarWidthState(clamped);
      if (!disablePersistence && typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped));
        } catch {
          // 忽略存储配额受限
        }
      }
    },
    [disablePersistence],
  );

  const [inboxMember, setInboxMember] = useState<MemberId>(
    () => initialInboxFocusRef.current?.member ?? 'antigravity',
  );
  const [inboxJumpRefresh, setInboxJumpRefresh] = useState(0);
  const [serverMemberConnections, setServerMemberConnections] = useState<
    MemberConnectionInfo[] | null
  >(null);

  // 「启动工作流」待触发态：只绑定当前事项，首条成功发言触发一轮。
  const [armedWorkflow, setArmedWorkflowState] = useState<ArmedWorkflow | null>(
    () => readArmedWorkflow(disablePersistence),
  );
  const armedWorkflowRef = useRef<ArmedWorkflow | null>(
    readArmedWorkflow(disablePersistence),
  );
  const [workflowViewOverrides, setWorkflowViewOverrides] = useState<
    Record<string, boolean>
  >(() => readWorkflowViewOverrides(disablePersistence));
  const [workflowLaunchFailure, setWorkflowLaunchFailure] =
    useState<WorkflowLaunchFailure | null>(null);
  const [startingWorkflows, setStartingWorkflows] = useState<Set<string>>(() => new Set());

  // 「整理我的需求」：同一份带版本号的需求草稿，操作者确认后形成当前目标。
  const [requirements, setRequirements] = useState<
    Record<string, RequirementState>
  >(() => readRequirementStore(disablePersistence));

  const [selectedHandoffId, setSelectedHandoffId] = useState<string | null>(
    () => initialInboxFocusRef.current?.handoffId ?? null,
  );
  const [handoffDetail, setHandoffDetail] = useState<InboxHandoffDetail | null>(
    null,
  );
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailFetchTick, setDetailFetchTick] = useState<number>(0);

  const [evidenceViewer, setEvidenceViewer] = useState<EvidenceViewerState>({
    isOpen: false,
    evidenceRef: null,
    loading: false,
    payload: null,
    error: null,
  });

  const getProjectModelCapabilities = useCallback(
    async (member: AssistantMemberId, options?: ModelCapabilityOptions): Promise<RunnerModelCapabilities | null> =>
      (selectedProjectId && adapter.getProjectModelCapabilities)
        ? adapter.getProjectModelCapabilities(selectedProjectId, member, options) : null,
    [adapter, selectedProjectId],
  );

  // 逐次运行记录按适配器、项目和事项定位，同一事项刷新时保留已显示的记录。
  const executionRunScope = useMemo(
    () => ({ adapter, projectId: selectedProjectId, taskId: selectedTaskId }),
    [adapter, selectedProjectId, selectedTaskId],
  );
  const [executionRunState, setExecutionRunState] = useState<{
    scope: typeof executionRunScope;
    runs: ExecutionRun[] | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const scopedExecutionRuns =
    executionRunState?.scope === executionRunScope ? executionRunState : null;
  const executionRuns = scopedExecutionRuns?.runs ?? null;
  const executionRunsLoading = scopedExecutionRuns?.loading ??
    Boolean(selectedProjectId && selectedTaskId && adapter.listExecutionRuns);
  const executionRunsError = scopedExecutionRuns?.error ?? null;

  const [syncTick, setSyncTick] = useState<number>(0);
  const [streamSyncTick, setStreamSyncTick] = useState(0);
  const [runPollTick, setRunPollTick] = useState(0);
  const refreshOffscreenTask = useCallback(() => setStreamSyncTick((tick) => tick + 1), []);
  // HTTP/1.1 每个控制台会开两个长连接。后台网页让出连接，避免新页的保存和派发一直排队。
  const checkedAt=useRef(0);
  const [showLiveUpdates, setShowLiveUpdates] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibilityChange = () => {
      const visible = !document.hidden;
      setShowLiveUpdates(visible);
      if (visible && (adapter.watchPublicTimeline || adapter.watchOperatorNotices)) {
        if (adapter.sourceMode==='hub' && Date.now()-checkedAt.current>60000) {
          checkedAt.current=Date.now();
          setSyncTick(n=>n+1);
        } else refreshOffscreenTask();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [adapter, refreshOffscreenTask]);
  const watchNotices = showLiveUpdates || Boolean(getDesktopBridge()?.notify);
  const workbench = useWorkbench(adapter, selectedProjectId, syncTick, health.connectionStatus === 'connected', watchNotices);
  const usesOperatorNotices = useWorkbenchNotices(adapter, selectedProjectId, selectedTaskId, workbench.pendingApprovals,
    refreshOffscreenTask, watchNotices);
  const [approvalAttention, setApprovalAttention] = useState(0);

  const activeProjectIdRef = useRef<string | null>(
    linkedTeam?.projectId ?? persistedInitial?.projectId ?? null,
  );
  const activeTaskIdRef = useRef<string | null>(
    linkedTeam?.taskId ?? persistedInitial?.taskId ?? null,
  );
  const activeInboxMemberRef = useRef<MemberId>(
    initialInboxFocusRef.current?.member ?? 'antigravity',
  );
  const activeHandoffIdRef = useRef<string | null>(
    initialInboxFocusRef.current?.handoffId ?? null,
  );
  const handoffDetailRef = useRef<InboxHandoffDetail | null>(null);
  const userSwitchedSourceRef = useRef<boolean>(false);
  const activeSendsRef = useRef(new Set<string>());
  const activeAdapterRef = useRef(adapter);
  const mentionTimersRef = useRef<number[]>([]);

  const clearMentionTimers = useCallback(() => {
    for (const id of mentionTimersRef.current) {
      window.clearTimeout(id);
    }
    mentionTimersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      clearMentionTimers();
    };
  }, [clearMentionTimers]);

  const projectsSeqRef = useRef(0);
  const tasksSeqRef = useRef(0);
  const timelineSeqRef = useRef(0);
  const workflowSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const evidenceSeqRef = useRef(0);

  const tasksAbortRef = useRef<AbortController | null>(null);
  const timelineAbortRef = useRef<AbortController | null>(null);
  const workflowAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const evidenceAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    handoffDetailRef.current = handoffDetail;
  }, [handoffDetail]);

  useEffect(() => {
    activeAdapterRef.current = adapter;
  }, [adapter]);

  useEffect(() => {
    if (!fromHubLaunch || linkedTeam) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('source')) return;
    url.searchParams.delete('source');
    window.history.replaceState(window.history.state, '', url);
  }, [fromHubLaunch, linkedTeam]);

  const closeEvidenceViewer = useCallback(() => {
    evidenceAbortRef.current?.abort();
    evidenceSeqRef.current += 1;
    setEvidenceViewer({
      isOpen: false,
      evidenceRef: null,
      loading: false,
      payload: null,
      error: null,
    });
  }, []);

  const persistArmedWorkflow = useCallback(
    (next: ArmedWorkflow | null) => {
      armedWorkflowRef.current = next;
      setArmedWorkflowState(next);
      if (disablePersistence || typeof window === 'undefined') return;
      try {
        if (next) {
          window.sessionStorage.setItem(
            WORKFLOW_ARM_KEY,
            JSON.stringify(next),
          );
        } else {
          window.sessionStorage.removeItem(WORKFLOW_ARM_KEY);
        }
      } catch {
        // 忽略存储限制
      }
    },
    [disablePersistence],
  );

  // 逐次运行记录：随事项切换与同步节拍刷新（静默失败不影响主界面）
  useEffect(() => {
    const { adapter, projectId, taskId } = executionRunScope;
    if (!projectId || !taskId || !adapter.listExecutionRuns) {
      setExecutionRunState(null);
      return;
    }
    const controller = new AbortController();
    setExecutionRunState((current) => ({
      scope: executionRunScope,
      runs: current?.scope === executionRunScope ? current.runs : null,
      loading: true,
      error: null,
    }));
    adapter
      .listExecutionRuns(projectId, taskId, { signal: controller.signal })
      .then((runs) => {
        if (controller.signal.aborted) return;
        setExecutionRunState({ scope: executionRunScope, runs, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setExecutionRunState({
          scope: executionRunScope,
          runs: null,
          loading: false,
          error: error instanceof Error ? error.message : '运行记录读取失败',
        });
      });
    return () => controller.abort();
  }, [executionRunScope, syncTick, streamSyncTick, runPollTick]);

  const abortProjectScopedRequests = useCallback(() => {
    tasksAbortRef.current?.abort();
    timelineAbortRef.current?.abort();
    workflowAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    evidenceAbortRef.current?.abort();
    tasksSeqRef.current += 1;
    timelineSeqRef.current += 1;
    workflowSeqRef.current += 1;
    detailSeqRef.current += 1;
    evidenceSeqRef.current += 1;
  }, []);

  // 持久化当前数据源、项目与事项，刷新浏览器后自动恢复
  useEffect(() => {
    if (options.adapterOverride) return;
    writePersistedState(
      {
        sourceMode,
        hubUrl,
        projectId: selectedProjectId,
        taskId: selectedTaskId,
      },
      disablePersistence,
    );
  }, [
    disablePersistence,
    hubUrl,
    options.adapterOverride,
    selectedProjectId,
    selectedTaskId,
    sourceMode,
  ]);

  // 显式 Hub 入口已使用同源适配器，再次探测会清空刚定位的项目和事项。
  useEffect(() => {
    if (
      fromHubLaunch ||
      options.adapterOverride ||
      options.disableAutoHubProbe ||
      options.initialSourceMode !== undefined ||
      persistedInitial !== null ||
      typeof window === 'undefined' ||
      typeof fetch !== 'function'
    ) {
      return;
    }
    const protocol = window.location?.protocol ?? '';
    if (protocol !== 'http:' && protocol !== 'https:') {
      return;
    }

    const controller = new AbortController();
    const probeSameOriginHub = async () => {
      try {
        const healthRes = await fetch('/api/v1/health', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!healthRes.ok) return;
        const ct = healthRes.headers.get('content-type') ?? '';
        if (!ct.includes('application/json')) return;
        const healthJson = (await healthRes.json()) as Record<string, unknown>;
        if (typeof healthJson?.version !== 'string') return;

        // 确认是否有有效操作者会话，或是否正由 Hub 同源托管生产前端
        const projectsRes = await fetch('/api/v1/projects', {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (controller.signal.aborted || userSwitchedSourceRef.current) return;

        const shouldEnterRealHub =
          projectsRes.ok ||
          (projectsRes.status === 401 && import.meta.env.PROD);

        if (shouldEnterRealHub) {
          abortProjectScopedRequests();
          activeProjectIdRef.current = null;
          activeTaskIdRef.current = null;
          activeHandoffIdRef.current = null;
          handoffDetailRef.current = null;
          setSourceMode('hub');
          setHubUrl('');
          setAdapter(new HttpHubAdapter(''));
          setSelectedProjectId(null);
          setSelectedTaskId(null);
          setTasks([]);
          setTimeline([]);
          setSelectedHandoffId(null);
          setHandoffDetail(null);
          setSyncTick((n) => n + 1);
        }
      } catch {
        // 无同源 Hub 时保持默认样例模式，不打扰用户
      }
    };

    void probeSameOriginHub();
    return () => controller.abort();
  }, [
    abortProjectScopedRequests,
    fromHubLaunch,
    options.adapterOverride,
    options.disableAutoHubProbe,
    options.initialSourceMode,
    persistedInitial,
  ]);

  useEffect(() => {
    if (options.adapterOverride) {
      setAdapter(options.adapterOverride);
      setSourceMode(options.adapterOverride.sourceMode);
    }
  }, [options.adapterOverride]);

  const switchDataSource = useCallback(
    (nextMode: DataSourceMode, customHubUrl?: string) => {
      userSwitchedSourceRef.current = true;
      clearMentionTimers();
      abortProjectScopedRequests();

      const rawUrl = (customHubUrl ?? hubUrl).trim();
      const currentOrigin =
        typeof window !== 'undefined' ? window.location.origin : '';
      const normalizedUrl =
        nextMode === 'hub'
          ? rawUrl === currentOrigin
            ? ''
            : rawUrl
          : hubUrl;

      if (customHubUrl !== undefined) {
        setHubUrl(normalizedUrl);
      }

      setSourceMode(nextMode);
      if (nextMode === 'demo') {
        setAdapter(mockAdapterRef.current);
      } else {
        setAdapter(new HttpHubAdapter(normalizedUrl));
      }

      activeProjectIdRef.current = null;
      activeTaskIdRef.current = null;
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;

      setSelectedProjectId(null);
      setTasks([]);
      setTasksError(null);
      setSelectedTaskId(null);
      setTimeline([]);
      setTimelineError(null);
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      setDetailError(null);
      closeEvidenceViewer();
      setSyncTick((n) => n + 1);
    },
    [abortProjectScopedRequests, clearMentionTimers, closeEvidenceViewer, hubUrl],
  );

  const setDemoLedgerStage = useCallback((stage: DemoLedgerStage) => {
    mockAdapterRef.current.updateConfig({ ledgerStage: stage });
    setDemoLedgerStageState(stage);
    setSyncTick((n) => n + 1);
  }, []);

  const advanceDemoWorkflow = useCallback(() => {
    if (adapter.sourceMode !== 'demo' || !selectedProjectId || !selectedTaskId || !adapter.advanceDemoWorkflow) return;
    adapter.advanceDemoWorkflow(selectedProjectId, selectedTaskId);
    setSyncTick((tick) => tick + 1);
  }, [adapter, selectedProjectId, selectedTaskId]);

  const setDemoDelayMs = useCallback((delayMs: number) => {
    mockAdapterRef.current.updateConfig({ delayMs });
    setDemoDelayMsState(delayMs);
  }, []);

  const setDemoDisconnected = useCallback((disconnected: boolean) => {
    mockAdapterRef.current.updateConfig({ disconnected });
    setDemoDisconnectedState(disconnected);
    setSyncTick((n) => n + 1);
  }, []);

  const refreshAll = useCallback(() => {
    setHealth((prev) => ({ ...prev, connectionStatus: 'reconnecting' }));
    setSyncTick((n) => n + 1);
  }, []);

  useEffect(()=>{
    if(adapter.sourceMode!=='hub') return;
    // Internet connectivity is a hint. A local Hub can work offline.
    function check(){
      if(document.hidden || Date.now()-checkedAt.current<2500) return;
      checkedAt.current=Date.now();
      setSyncTick(n=>n+1);
    }
    const resume=(e:PageTransitionEvent)=>{if(e.persisted) check();};
    const onFocus=()=>{if(health.connectionStatus==='disconnected') check();};
    window.addEventListener('online',check);
    window.addEventListener('offline',check);
    window.addEventListener('pageshow',resume);
    window.addEventListener('focus',onFocus);
    return ()=>{
      window.removeEventListener('online',check);
      window.removeEventListener('offline',check);
      window.removeEventListener('pageshow',resume);
      window.removeEventListener('focus',onFocus);
    };
  },[adapter,health.connectionStatus]);

  // 1. Load Hub Health + Projects list (区分 200 健康 + 401 操作者会话缺失)
  useEffect(() => {
    const controller = new AbortController();
    const reqSeq = ++projectsSeqRef.current;
    checkedAt.current=Date.now();
    setProjectsLoading(true);
    setProjectsError(null);

    Promise.all([
      adapter.checkHealth({ signal: controller.signal }),
      adapter
        .listProjects({ signal: controller.signal })
        .then((data) => ({ ok: true as const, data }))
        .catch((error: unknown) => ({ ok: false as const, error })),
    ])
      .then(([healthInfo, projectResult]) => {
        if (controller.signal.aborted || reqSeq !== projectsSeqRef.current) {
          return;
        }

        if (!projectResult.ok) {
          const err = projectResult.error;
          const isAuthRequired =
            err instanceof HubAdapterError && err.code === 'AUTH_REQUIRED';
          const message =
            err instanceof Error ? err.message : '加载项目列表失败。';

          if (isAuthRequired && healthInfo.connectionStatus === 'connected') {
            setHealth({
              ...healthInfo,
              connectionStatus: 'auth_required',
              errorMessage: message,
            });
          } else {
            setHealth({...healthInfo,connectionStatus:'disconnected',errorMessage:message});
          }

          setProjectsError(message);
          setProjectsLoading(false);
          return;
        }

        setHealth(healthInfo);
        const projectList = projectResult.data.filter(p => p.projectId !== 'our-future-daily' || p.taskCount !== 0);
        setProjects(projectList);
        setProjectsLoading(false);

        const currentPid = activeProjectIdRef.current;
        const stillExists =
          currentPid !== null &&
          projectList.some((p) => p.projectId === currentPid);

        if (!stillExists) {
          const firstProject = projectList[0] ?? null;
          const nextPid = firstProject?.projectId ?? null;
          activeProjectIdRef.current = nextPid;
          activeTaskIdRef.current = null;
          setSelectedProjectId(nextPid);
          setSelectedTaskId(null);
          if (firstProject) {
            const focus = readInboxFocus(disablePersistence);
            const defaultMember =
              focus && focus.projectId === firstProject.projectId
                ? focus.member
                : pickDefaultInboxMember(firstProject, undefined);
            activeInboxMemberRef.current = defaultMember;
            setInboxMember(defaultMember);
          }
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || reqSeq !== projectsSeqRef.current) {
          return;
        }
        if (error instanceof HubAdapterError && error.code === 'ABORTED') {
          return;
        }
        setHealth(previous=>({...previous,connectionStatus:'disconnected'}));
        setProjectsError(
          error instanceof Error ? error.message : '无法读取项目列表。',
        );
        setProjectsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [adapter, syncTick]);

  const lastTaskKey = (project: string) => 'workbench.lastTask.' + JSON.stringify([sourceMode, hubUrl, project]);
  useEffect(() => {
    if (disablePersistence || !selectedProjectId || !selectedTaskId || !tasks.some(task =>
      task.projectId === selectedProjectId && task.taskId === selectedTaskId)) return;
    try { sessionStorage.setItem(lastTaskKey(selectedProjectId), selectedTaskId); } catch { /* optional */ }
  }, [selectedProjectId, selectedTaskId, tasks, disablePersistence, sourceMode, hubUrl]);

  // 2. Load tasks for active project
  useEffect(() => {
    tasksAbortRef.current?.abort();
    if (!selectedProjectId) {
      setTasks([]);
      setTasksLoading(false);
      setTasksError(null);
      return;
    }

    const projectId = selectedProjectId;
    const controller = new AbortController();
    tasksAbortRef.current = controller;
    const reqSeq = ++tasksSeqRef.current;

    setTasksLoading(true);
    setTasksError(null);

    adapter
      .listProjectTasks(projectId, { signal: controller.signal })
      .then((nextTasks) => {
        if (
          controller.signal.aborted ||
          reqSeq !== tasksSeqRef.current ||
          activeProjectIdRef.current !== projectId
        ) {
          return;
        }
        const scopedTasks = nextTasks.filter((t) => t.projectId === projectId);
        setTasks(scopedTasks);
        setTasksLoading(false);

        const currentTid = activeTaskIdRef.current;
        const stillExists =
          currentTid !== null &&
          scopedTasks.some((t) => t.taskId === currentTid);

        if (!stillExists) {
          let previousId: string | null = null;
          try { if (!disablePersistence) previousId = sessionStorage.getItem(lastTaskKey(projectId)); } catch { /* optional */ }
          const nextTask = scopedTasks.find(task => task.taskId === previousId) ?? scopedTasks[0] ?? null;
          const nextTid = nextTask?.taskId ?? null;
          activeTaskIdRef.current = nextTid;
          setSelectedTaskId(nextTid);
          if (nextTid) {
            setTimelineLoading(true);
          } else {
            setTimeline([]);
            setTimelineLoading(false);
            setTimelineError(null);
          }
        }
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          reqSeq !== tasksSeqRef.current ||
          activeProjectIdRef.current !== projectId
        ) {
          return;
        }
        if (error instanceof HubAdapterError && error.code === 'ABORTED') {
          return;
        }
        if (error instanceof HubAdapterError && error.code === 'AUTH_REQUIRED') {
          setHealth((prev) => ({
            ...prev,
            connectionStatus: 'auth_required',
            errorMessage: error.message,
          }));
        }
        setTasksError(
          error instanceof Error ? error.message : '载入事项列表失败。',
        );
        setTasksLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [adapter, selectedProjectId, syncTick, streamSyncTick]);

  // 3. Load public timeline for active (projectId, taskId)
  useEffect(() => {
    timelineAbortRef.current?.abort();
    if (!selectedProjectId || !selectedTaskId) {
      timelineSnapshotRef.current = null;
      setTimelineSnapshot(null);
      setTimeline([]);
      setTimelineLoading(false);
      setTimelineError(null);
      return;
    }

    const projectId = selectedProjectId;
    const taskId = selectedTaskId;
    const controller = new AbortController();
    timelineAbortRef.current = controller;
    const reqSeq = ++timelineSeqRef.current;

    const previous = timelineSnapshotRef.current;
    const firstSnapshot =
      previous?.adapter !== adapter || previous.projectId !== projectId || previous.taskId !== taskId;
    if (firstSnapshot) {
      timelineSnapshotRef.current = null;
      setTimelineSnapshot(null);
      setTimelineLoading(true);
    }
    setTimelineError(null);

    adapter
      .getPublicTimeline(projectId, taskId, { signal: controller.signal })
      .then((events) => {
        if (
          controller.signal.aborted ||
          reqSeq !== timelineSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId
        ) {
          return;
        }
        const scopedEvents = events.filter(
          (e) => e.projectId === projectId && e.taskId === taskId,
        );
        if (firstSnapshot) {
          const snapshot: TimelineSnapshot = {
            adapter,
            projectId,
            taskId,
            afterEventId: scopedEvents.at(-1)?.eventId,
          };
          timelineSnapshotRef.current = snapshot;
          setTimelineSnapshot(snapshot);
        }
        setTimeline(scopedEvents);
        setTimelineLoading(false);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          reqSeq !== timelineSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId
        ) {
          return;
        }
        if (error instanceof HubAdapterError && error.code === 'ABORTED') {
          return;
        }
        setTimelineError(
          error instanceof Error ? error.message : '载入公开时间线失败。',
        );
        setTimelineLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [adapter, selectedProjectId, selectedTaskId, syncTick, streamSyncTick]);

  // 流事件触发同一批快照读取，同步旧消息、事项阶段和收件箱状态。
  useEffect(() => {
    if (
      !showLiveUpdates || !adapter.watchPublicTimeline || !timelineSnapshot ||
      timelineSnapshot.adapter !== adapter ||
      timelineSnapshot.projectId !== selectedProjectId ||
      timelineSnapshot.taskId !== selectedTaskId
    ) return;

    const { projectId, taskId, afterEventId } = timelineSnapshot;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = adapter.watchPublicTimeline(projectId, taskId, afterEventId, (event) => {
      if (event.projectId !== projectId || event.taskId !== taskId || refreshTimer !== undefined) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (activeAdapterRef.current !== adapter || activeProjectIdRef.current !== projectId || activeTaskIdRef.current !== taskId) return;
        setStreamSyncTick((tick) => tick + 1);
      }, 100);
    });

    return () => {
      clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [adapter, selectedProjectId, selectedTaskId, timelineSnapshot, showLiveUpdates]);

  // 3b. Load workflow state for active (projectId, taskId)
  useEffect(() => {
    workflowAbortRef.current?.abort();
    if (!selectedProjectId || !selectedTaskId || !adapter.getWorkflow) {
      setWorkflowInfo(null);
      setWorkflowLoading(false);
      return;
    }

    const projectId = selectedProjectId;
    const taskId = selectedTaskId;
    const controller = new AbortController();
    workflowAbortRef.current = controller;
    const reqSeq = ++workflowSeqRef.current;

    setWorkflowLoading(true);

    adapter
      .getWorkflow(projectId, taskId, { signal: controller.signal })
      .then((info) => {
        if (
          controller.signal.aborted ||
          reqSeq !== workflowSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId
        ) {
          return;
        }
        setWorkflowInfo({ adapter, projectId, taskId, info });
        setWorkflowLoading(false);
      })
      .catch(() => {
        if (
          controller.signal.aborted ||
          reqSeq !== workflowSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId
        ) {
          return;
        }
        setWorkflowInfo(null);
        setWorkflowLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [adapter, selectedProjectId, selectedTaskId, syncTick, streamSyncTick]);

  // 5. Load specific handoff detail scoped by (projectId, taskId, recipient)
  useEffect(() => {
    detailAbortRef.current?.abort();
    if (!selectedProjectId || !selectedTaskId || !selectedHandoffId) {
      handoffDetailRef.current = null;
      setHandoffDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    const projectId = selectedProjectId;
    const taskId = selectedTaskId;
    const member = inboxMember;
    const isOperator = member === 'user';
    const handoffId = selectedHandoffId;
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const reqSeq = ++detailSeqRef.current;

    const alreadyHasMatchingDetail =
      handoffDetailRef.current?.projectId === projectId &&
      handoffDetailRef.current?.taskId === taskId &&
      handoffDetailRef.current?.recipient === member &&
      handoffDetailRef.current?.handoffId === handoffId;

    if (!alreadyHasMatchingDetail) {
      setDetailLoading(true);
    }
    setDetailError(null);

    const request = isOperator
      ? adapter.getOperatorInboxDetail
        ? adapter.getOperatorInboxDetail(projectId, handoffId, {
            taskId,
            signal: controller.signal,
          })
        : Promise.reject(
            new HubAdapterError(
              'NOT_FOUND',
              '当前数据源尚不支持「我的收件箱」详情。',
            ),
          )
      : adapter.getInboxHandoffDetail(projectId, member, handoffId, {
          taskId,
          signal: controller.signal,
        });

    request
      .then((detail) => {
        if (
          controller.signal.aborted ||
          reqSeq !== detailSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId ||
          activeInboxMemberRef.current !== member ||
          activeHandoffIdRef.current !== handoffId
        ) {
          return;
        }
        if (
          detail.projectId !== projectId ||
          detail.taskId !== taskId ||
          detail.recipient !== member
        ) {
          return;
        }
        handoffDetailRef.current = detail;
        setHandoffDetail(detail);
        setDetailLoading(false);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          reqSeq !== detailSeqRef.current ||
          activeProjectIdRef.current !== projectId ||
          activeTaskIdRef.current !== taskId ||
          activeInboxMemberRef.current !== member ||
          activeHandoffIdRef.current !== handoffId
        ) {
          return;
        }
        if (error instanceof HubAdapterError && error.code === 'ABORTED') {
          return;
        }
        setDetailError(
          error instanceof Error ? error.message : '读取交接定向正文失败。',
        );
        setDetailLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    adapter,
    selectedProjectId,
    selectedTaskId,
    inboxMember,
    selectedHandoffId,
    detailFetchTick,
    syncTick,
    streamSyncTick,
  ]);

  // 刷新页面后恢复操作者收件箱的选中成员与条目；事项不一致时清空定位避免串扰。
  useEffect(() => {
    if (!selectedProjectId || !selectedTaskId) return;
    const focus = readInboxFocus(disablePersistence);
    if (
      focus &&
      (focus.projectId !== selectedProjectId || focus.taskId !== selectedTaskId) &&
      activeHandoffIdRef.current
    ) {
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      setDetailError(null);
    }
  }, [disablePersistence, selectedProjectId, selectedTaskId]);

  useEffect(() => {
    if (disablePersistence || typeof window === 'undefined') return;
    try {
      if (!selectedProjectId || !selectedTaskId) {
        return;
      }
      window.sessionStorage.setItem(
        INBOX_FOCUS_KEY,
        JSON.stringify({
          projectId: selectedProjectId,
          taskId: selectedTaskId,
          member: inboxMember,
          handoffId: selectedHandoffId,
          drawerOpen: rightDrawerOpen,
          tab: rightDrawerTab,
        } satisfies PersistedInboxFocus),
      );
    } catch {
      // 忽略存储限制
    }
  }, [
    disablePersistence,
    inboxMember,
    rightDrawerOpen,
    rightDrawerTab,
    selectedHandoffId,
    selectedProjectId,
    selectedTaskId,
  ]);

  const selectProject = useCallback(
    (nextProjectId: string) => {
      if (nextProjectId === activeProjectIdRef.current) {
        return;
      }
      abortProjectScopedRequests();

      const nextProject = projects.find((p) => p.projectId === nextProjectId);
      const nextMember = pickDefaultInboxMember(nextProject, undefined);

      activeProjectIdRef.current = nextProjectId;
      activeTaskIdRef.current = null;
      activeInboxMemberRef.current = nextMember;
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;

      setSelectedProjectId(nextProjectId);
      setTasks([]);
      setTasksError(null);
      setSelectedTaskId(null);
      setTimeline([]);
      setTimelineError(null);
      setWorkflowInfo(null);
      setInboxMember(nextMember);
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      setDetailError(null);
      closeEvidenceViewer();
    },
    [abortProjectScopedRequests, closeEvidenceViewer, projects],
  );

  const selectTask = useCallback((nextTaskId: string) => {
    if (nextTaskId === activeTaskIdRef.current) {
      return;
    }
    timelineAbortRef.current?.abort();
    workflowAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    timelineSeqRef.current += 1;
    workflowSeqRef.current += 1;
    detailSeqRef.current += 1;
    activeTaskIdRef.current = nextTaskId;
    activeHandoffIdRef.current = null;
    handoffDetailRef.current = null;
    setSelectedTaskId(nextTaskId);
    setTimeline([]);
    setTimelineLoading(true);
    setTimelineError(null);
    setWorkflowInfo(null);
    setSelectedHandoffId(null);
    setHandoffDetail(null);
    setDetailError(null);
  }, []);

  const selectInboxMember = useCallback(
    (nextMember: MemberId) => {
      if (nextMember === activeInboxMemberRef.current) {
        return;
      }
      detailAbortRef.current?.abort();
      detailSeqRef.current += 1;

      activeInboxMemberRef.current = nextMember;
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;
      setInboxMember(nextMember);
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      setDetailError(null);
      // FE-02：切换成员后立即收起原成员的证据预览弹窗
      closeEvidenceViewer();
    },
    [closeEvidenceViewer],
  );

  const toggleInboxHandoff = useCallback((handoffId: string) => {
    if (activeHandoffIdRef.current === handoffId) {
      detailAbortRef.current?.abort();
      detailSeqRef.current += 1;
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      setDetailError(null);
      return;
    }
    activeHandoffIdRef.current = handoffId;
    handoffDetailRef.current = null;
    setSelectedHandoffId(handoffId);
    setHandoffDetail(null);
    setDetailError(null);
    setDetailFetchTick((n) => n + 1);
  }, []);

  const openOverviewPanel = useCallback(() => {
    setRightDrawerTab('overview');
    setRightDrawerOpen(true);
  }, []);

  const openMemberInboxForHandoff = useCallback(
    (member: MemberId, handoffId?: string) => {
      setRightDrawerTab('inbox');
      setRightDrawerOpen(true);

      const memberChanged = member !== activeInboxMemberRef.current;
      if (memberChanged) {
        detailAbortRef.current?.abort();
        detailSeqRef.current += 1;
        activeInboxMemberRef.current = member;
        setInboxMember(member);
        if (!handoffId) {
          activeHandoffIdRef.current = null;
          handoffDetailRef.current = null;
          setSelectedHandoffId(null);
          setHandoffDetail(null);
          setDetailError(null);
        }
        closeEvidenceViewer();
      }

      if (handoffId) {
        setInboxJumpRefresh(value => value + 1);
        const sameHandoffWithCachedDetail =
          !memberChanged &&
          activeHandoffIdRef.current === handoffId &&
          handoffDetailRef.current?.projectId === activeProjectIdRef.current &&
          handoffDetailRef.current?.recipient === member &&
          handoffDetailRef.current?.handoffId === handoffId;

        activeHandoffIdRef.current = handoffId;
        setSelectedHandoffId(handoffId);
        setDetailError(null);

        // FE-01：同一交接第二次打开保留有效详情并刷新校验，绝不清成空态
        if (!sameHandoffWithCachedDetail) {
          handoffDetailRef.current = null;
          setHandoffDetail(null);
        }
        setDetailFetchTick((n) => n + 1);
      }
    },
    [closeEvidenceViewer],
  );

  // Scoped composer helpers
  const composerScopeKey = buildComposerScopeKey(
    sourceMode,
    hubUrl,
    selectedProjectId,
    selectedTaskId,
  );

  const currentComposerState: ComposerScopeState =
    (composerScopeKey && composerByScope[composerScopeKey]) ||
    EMPTY_COMPOSER_STATE;

  const togglePin = useCallback((member:AssistantMemberId)=>{
    if(!composerScopeKey) return;
    setComposerByScope(prev=>{
      const current=prev[composerScopeKey];
      if (!current || current.sending || current.uncertain || detectLeadingMention(current.draft)!==member) return prev;
      return {...prev,[composerScopeKey]:{...current,pinned:current.pinned===member?undefined:member}};
    });
  },[composerScopeKey]);

  const updateDraft = useCallback(
    (nextDraft: string) => {
      if (!composerScopeKey) return;
      setComposerByScope((prev) => {
        const current = prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
        const shouldInvalidatePending =
          current.pendingRequest !== null &&
          nextDraft.trim() !== current.pendingRequest.text;
        const participants=conversationRoute(nextDraft).all;
        const choices=Object.fromEntries(Object.entries(current.choices ?? {})
          .filter(([member])=>participants.includes(member as AssistantMemberId)));
        const focus=composerFocus(nextDraft,current.modelFocus);
        return {
          ...prev,
          [composerScopeKey]: {
            ...current,
            draft: nextDraft,
            recovered:nextDraft.trim()?current.recovered:false,
            pinned:participants.length===1 && participants[0]===current.pinned ? current.pinned : undefined,
            attachments: current.draft.trim() && !nextDraft.trim() ? undefined : current.attachments,
            addressOnly: false,
            modelFocus: current.modelFocus && participants.includes(current.modelFocus) ? current.modelFocus : undefined,
            choices,
            modelChoice: focus ? choices[focus]?.model : undefined,
            effortChoice: focus ? choices[focus]?.effort : undefined,
            pendingRequest: shouldInvalidatePending
              ? null
              : current.pendingRequest,
            error: shouldInvalidatePending ? null : current.error,
            uncertain: shouldInvalidatePending ? false : current.uncertain,
          },
        };
      });
    },
    [composerScopeKey],
  );

  const updateCaptureToGoal = useCallback(
    (nextCapture: boolean) => {
      if (!composerScopeKey) return;
      setComposerByScope((prev) => {
        const current = prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
        const shouldInvalidatePending =
          current.pendingRequest !== null &&
          !current.pendingRequest.recipient &&
          nextCapture !== current.pendingRequest.captureToGoal;
        return {
          ...prev,
          [composerScopeKey]: {
            ...current,
            captureToGoal: nextCapture,
            pendingRequest: shouldInvalidatePending
              ? null
              : current.pendingRequest,
            error: shouldInvalidatePending ? null : current.error,
            uncertain: shouldInvalidatePending ? false : current.uncertain,
          },
        };
      });
    },
    [composerScopeKey],
  );

  const updateAttachments=useCallback((directory:string,files:string[])=>{
    if (!composerScopeKey) return;
    setComposerByScope(prev=>{
      const current=prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
      if (current.uncertain || current.sending) return prev;
      return {...prev,[composerScopeKey]:{...current,attachments:files.length?{directory,files}:undefined,
        error:null,pendingRequest:null}};
    });
  },[composerScopeKey]);
  const setModelFocus=useCallback((member:AssistantMemberId)=>{
    if (!composerScopeKey) return;
    setComposerByScope(prev=>{
      const current=prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
      if (current.sending || current.uncertain || !conversationRoute(current.draft).all.includes(member)) return prev;
      const choice=current.choices?.[member];
      return {...prev,[composerScopeKey]:{...current,modelFocus:member,addressOnly:false,
        modelChoice:choice?.model, effortChoice:choice?.effort}};
    });
  },[composerScopeKey]);

  const updateModelChoice = useCallback(
    (nextChoice: string | null | undefined, effort?: ReasoningLevel | null) => {
      if (!composerScopeKey) return;
      setComposerByScope((prev) => {
        const current = prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
        // 模型选择变化作废未确认发送（避免请求模型与用户意图不一致）
        const member=composerFocus(current.draft,current.modelFocus);
        if (!member || current.sending || current.uncertain) return prev;
        const shouldInvalidatePending =
          current.pendingRequest !== null &&
          (current.pendingRequest.modelChoice !== nextChoice || current.pendingRequest.effortChoice !== effort);
        return {
          ...prev,
          [composerScopeKey]: {
            ...current,
            modelChoice: nextChoice,
            choices: {...current.choices,[member]:{model:nextChoice,effort}},
            effortChoice: effort,
            pendingRequest: shouldInvalidatePending
              ? null
              : current.pendingRequest,
            error: shouldInvalidatePending ? null : current.error,
            uncertain: shouldInvalidatePending ? false : current.uncertain,
          },
        };
      });
    },
    [composerScopeKey],
  );

  const selectedProject =
    projects.find((p) => p.projectId === selectedProjectId) ?? null;
  const selectedTask =
    tasks.find((t) => t.taskId === selectedTaskId) ?? null;
  const sameConsole=!disablePersistence && !options.adapterOverride && sourceMode==='hub' && !hubUrl &&
    !!selectedProject && !!selectedTask && selectedTask.projectId===selectedProject.projectId &&
    !projectsError && !tasksError && health.connectionStatus==='connected';
  useEffect(()=>{
    if(!sameConsole || !selectedTaskId || !selectedProjectId) return;
    const save=()=>{ if(!document.hidden) rememberLocation(selectedProjectId,selectedTaskId); };
    save();
    document.addEventListener('visibilitychange',save);
    return ()=>document.removeEventListener('visibilitychange',save);
  },[sameConsole,selectedProjectId,selectedTaskId]);

  const draftRecovery=useDraftRecovery(sameConsole ? composerScopeKey : null,currentComposerState,
    ()=>!composerScopeKey || activeSendsRef.current.has(composerScopeKey),saved=>{
      if(!composerScopeKey || activeSendsRef.current.has(composerScopeKey)) return;
      setComposerByScope(prev=>{
        const now=prev[composerScopeKey];
        if(now && (now.draft || now.sending || now.pendingRequest || now.error || now.uncertain || now.attachments?.files.length)) return prev;
        return {...prev,[composerScopeKey]:{...EMPTY_COMPOSER_STATE,...saved,recovered:true}};
      });
    });
  const acceptRecovery=()=>{
    if(!composerScopeKey) return;
    setComposerByScope(prev=>prev[composerScopeKey]?.recovered ?
      {...prev,[composerScopeKey]:{...prev[composerScopeKey],recovered:false}}:prev);
  };

  const readReceipt=useCallback(async (event:PublicTimelineEvent,signal:AbortSignal)=>{
    const {projectId,taskId,handoffId,inputVersion,receiptPreview}=event;
    if(!adapter.getOperatorInboxDetail || !handoffId || event.eventType!=='receipt' || event.deliverTo!=='user' ||
       activeAdapterRef.current!==adapter || activeProjectIdRef.current!==projectId || activeTaskIdRef.current!==taskId)
      throw Error('请在原事项中查看交付内容。');
    const detail=await adapter.getOperatorInboxDetail(projectId,handoffId,{taskId,signal});
    const r=detail.receipt;
    if(activeAdapterRef.current!==adapter || activeTaskIdRef.current!==taskId || activeProjectIdRef.current!==projectId ||
      detail.recipient!=='user' || detail.handoffId!==handoffId || detail.projectId!==projectId || detail.taskId!==taskId ||
      !r?.body || r.deliverTo!=='user' || r.verifiedVersion!==inputVersion || detail.inputVersion!==inputVersion ||
      (r.handoffId && r.handoffId!==handoffId) || (r.memberId ?? detail.assignedTo)!==event.sender ||
      (receiptPreview?.receiptId && receiptPreview.receiptId!==r.receiptId) || [...r.body].length!==receiptPreview?.bodyLength)
      throw Error('回执或版本已变化，请刷新当前事项。');
    return r.body;
  },[adapter]);
  const saveSolo=useCallback(async (scope:import('../types/hub').SoloScope|null)=>{
    if(!adapter.recordManagement?.setTaskSolo || !selectedTask || activeAdapterRef.current!==adapter ||
      activeTaskIdRef.current!==selectedTask.taskId || activeProjectIdRef.current!==selectedTask.projectId)
      throw Error('事项已切换，请重新选择。');
    try {
      const updated=await adapter.recordManagement.setTaskSolo(selectedTask,scope);
      if(updated.soloScope!==scope) throw Error('工作台未确认本次更新。');
      if(activeAdapterRef.current===adapter && activeProjectIdRef.current===selectedTask.projectId) {
        setTasks(list=>list.map(t=>t.projectId===updated.projectId && t.taskId===updated.taskId &&
          (t.revision??0)<=(updated.revision??0)?updated:t));
      }
    } finally { if(activeAdapterRef.current===adapter) setSyncTick(n=>n+1); }
  },[selectedTask,adapter]);
  const pendingModelChanges = useMemo(() => new Map<string, UpdateTaskMemberModelRequest>(), [adapter]);
  const updateTaskMemberModel = useCallback(async (member: AssistantMemberId, model: string | null, effort?: ReasoningLevel | null) => {
    if (!adapter.updateTaskMemberModel || !selectedTask || selectedTask.revision === undefined ||
        activeAdapterRef.current !== adapter || activeProjectIdRef.current !== selectedTask.projectId ||
        activeTaskIdRef.current !== selectedTask.taskId) {
      throw new HubAdapterError('CONFLICT', '请在当前事项中重新选择模型。');
    }
    const { projectId, taskId, revision } = selectedTask;
    const key = JSON.stringify([projectId, taskId, member]);
    let request = pendingModelChanges.get(key);
    if (!request || request.model !== model || request.effort !== effort || request.expectedRevision !== revision) {
      request = { projectId, taskId, member, model, ...(effort !== undefined && {effort}), expectedRevision: revision, requestId: createRequestId() };
      pendingModelChanges.set(key, request);
    }
    try {
      const updated = await adapter.updateTaskMemberModel(request);
      if (pendingModelChanges.get(key) === request) pendingModelChanges.delete(key);
      if (activeAdapterRef.current !== adapter || activeProjectIdRef.current !== projectId || activeTaskIdRef.current !== taskId) return;
      setTasks(prev => prev.map(task => task.projectId === projectId && task.taskId === taskId &&
        (task.revision ?? 0) <= (updated.revision ?? 0) ? updated : task));
      setSyncTick(tick => tick + 1);
    } catch (error) {
      if (error instanceof HubAdapterError && error.status && error.status < 500) {
        if (pendingModelChanges.get(key) === request) pendingModelChanges.delete(key);
        if (error.status === 409 && activeAdapterRef.current === adapter && activeProjectIdRef.current === projectId) {
          setSyncTick(tick => tick + 1);
        }
      }
      throw error;
    }
  }, [adapter, pendingModelChanges, selectedTask]);
  const inboxRefresh = syncTick + streamSyncTick + inboxJumpRefresh;
  const workBuddyTask = useWorkBuddyTask(adapter.workBuddyTasks, selectedProjectId, selectedTaskId, syncTick + streamSyncTick);
  const internationalTask = useWorkBuddyTask(adapter.workBuddyIntlTasks, selectedProjectId, selectedTaskId, syncTick + streamSyncTick);
  const bridgeTasks = useMemo(() => ({ workbuddy: workBuddyTask, 'workbuddy-intl': internationalTask }), [workBuddyTask, internationalTask]);
  const mentionedMember = composerFocus(currentComposerState.draft,currentComposerState.modelFocus);
  const canProbeMention = !currentComposerState.recovered && !(mentionedMember==='gemini' && selectedTask?.cloudRoute?.pendingCheck) &&
    (!mentionedMember || !selectedProject?.excludedMembers?.includes(mentionedMember)) && (!currentComposerState.addressOnly || mentionedMember === 'codex') && (isWorkBuddyMember(mentionedMember) ? bridgeTasks[mentionedMember]?.canDispatch === true :
    !workbench.projectConnectionsError && (!workbench.projectConnections || workbench.projectConnections.manualDispatch ||
      workbench.projectConnections.apps.some(app => app.member === mentionedMember && app.runnable)));
  const composerGeminiSlot = mentionedMember === 'gemini' ? selectedTask?.cloudRoute?.slot ?? selectedTask?.geminiSlot ?? undefined : undefined;
  const probeScope = useMemo(() => selectedProjectId && selectedTaskId && mentionedMember && canProbeMention
    ? { adapter, projectId: selectedProjectId, taskId: selectedTaskId, member: mentionedMember, geminiSlot: composerGeminiSlot }
    : null, [adapter, selectedProjectId, selectedTaskId, mentionedMember, canProbeMention, composerGeminiSlot]);
  const [modelProbe, setModelProbe] = useState<{
    scope: NonNullable<typeof probeScope>;
    capabilities: RunnerModelCapabilities | null;
    error: string | null;
  } | null>(null);
  const [modelRefresh, setModelRefresh] = useState<{ scope: NonNullable<typeof probeScope> } | null>(null);
  const refreshDispatchModels = useCallback(() => {
    if (!probeScope) return;
    setModelProbe(null);
    setModelRefresh({ scope: probeScope });
  }, [probeScope]);
  useEffect(() => {
    if (!probeScope) return;
    const scope = probeScope;
    const controller = new AbortController();
    const options = { signal: controller.signal, geminiSlot: scope.geminiSlot,
      ...(modelRefresh?.scope === scope && { refresh: true }) };
    async function load() {
      try {
        let capabilities = await getProjectModelCapabilities(scope.member, options);
        // 老版 Hub 只有按事项读取Antigravity模型的入口。
        if (!capabilities && !controller.signal.aborted && scope.member === 'antigravity' && scope.adapter.getRunnerModelCapabilities) {
          capabilities = await scope.adapter.getRunnerModelCapabilities(scope.projectId, scope.taskId, options);
        }
        if (!controller.signal.aborted) setModelProbe({ scope, capabilities, error: null });
      } catch (cause) {
        if (!controller.signal.aborted) setModelProbe({ scope, capabilities: null,
          error: cause instanceof Error ? cause.message : '模型能力探测失败' });
      }
    }
    void load();
    return () => controller.abort();
  }, [probeScope, getProjectModelCapabilities, modelRefresh]);
  const scopedModelProbe = modelProbe?.scope === probeScope ? modelProbe : null;
  const { mailboxes, counts: inboxCountsByMember, total: totalInboxCount } =
    useTaskInboxes(adapter, selectedProject, selectedTaskId, inboxRefresh, Boolean(workBuddyTask?.paired || workBuddyTask?.deliveries.length),
      Boolean(internationalTask?.paired || internationalTask?.deliveries.length));
  const awaitingNativeClaim = nativeRunAwaitingClaim(selectedTask, executionRuns, mailboxes.antigravity.entries);
  const queuedNativeHandoffs = mailboxes.antigravity.entries?.filter(entry =>
    entry.kind === 'assignment' && entry.status === 'queued' && entry.inputVersion === selectedTask?.currentVersion
    && entry.handoffId !== selectedTask?.dispatch?.handoffId).map(entry => entry.handoffId).join(',') ?? '';
  const watchNativeStart = showLiveUpdates && sourceMode === 'hub' && health.connectionStatus === 'connected'
    && Boolean(adapter.listExecutionRuns && !selectedTask?.archivedAt && !awaitingNativeClaim && queuedNativeHandoffs);
  useEffect(() => {
    if (!watchNativeStart) return;
    // A native launch can start after the queue event without emitting a separate timeline event.
    const timers = [1500, 5000, 15000, 45000].map(ms => setTimeout(() => setRunPollTick(tick => tick + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, [watchNativeStart, queuedNativeHandoffs, executionRunScope]);
  const activeMailbox = mailboxes[inboxMember];
  const inboxEntries = activeMailbox.entries ?? [];
  const inboxError = activeMailbox.error;
  const inboxLoading = activeMailbox.entries === null && !inboxError;

  useEffect(() => {
    const entries = activeMailbox.entries;
    const handoffId = activeHandoffIdRef.current;
    if (activeMailbox.refresh !== inboxRefresh || !entries || !handoffId || !selectedProject || !selectedTaskId ||
      activeProjectIdRef.current !== selectedProjectId || activeTaskIdRef.current !== selectedTaskId ||
      activeInboxMemberRef.current !== inboxMember || entries.some(entry => entry.handoffId === handoffId)) return;
    activeHandoffIdRef.current = null;
    handoffDetailRef.current = null;
    setSelectedHandoffId(null);
    setHandoffDetail(null);
    setDetailError(null);
  }, [activeMailbox, inboxRefresh, inboxMember, selectedProject, selectedProjectId, selectedTaskId]);

  const activeTaskKey = selectedTask
    ? `${selectedTask.projectId}::${selectedTask.taskId}`
    : null;
  const armedOptions = activeTaskKey && armedWorkflow?.taskKey === activeTaskKey
    && (!armedWorkflow.scopeKey || armedWorkflow.scopeKey === composerScopeKey)
    && (!armedWorkflow.inputVersion || armedWorkflow.inputVersion === selectedTask?.currentVersion) ? armedWorkflow.options : undefined;
  const armedWorkBuddyBlocked = WORKBUDDY_MEMBERS.find(member =>
    Object.values(armedOptions?.roles ?? {}).includes(member) && bridgeTasks[member]?.canAssignWorkflow !== true);
  const canConfigureWorkflow = Boolean(selectedTask && !selectedTask.archivedAt && adapter.controlTask
    && !startingWorkflows.has(activeTaskKey ?? '') && !currentComposerState.sending
    && !(workflowLaunchFailure?.retryable && workflowLaunchFailure.projectId === selectedTask.projectId && workflowLaunchFailure.taskId === selectedTask.taskId)
    && (workflowInfo ? ['completed', 'interrupted', 'cancelled'].includes(workflowInfo.status)
      : selectedTask.mode === 'daily' && selectedTask.allowedActions.includes('start_workflow')));

  const switchWorkflowView = useCallback(
    (daily: boolean, taskKey = activeTaskKey) => {
      if (!taskKey) return;
      setWorkflowViewOverrides((prev) => {
        const next = { ...prev };
        if (daily) next[taskKey] = true;
        else delete next[taskKey];
        if (!disablePersistence && typeof window !== 'undefined') {
          try {
            window.sessionStorage.setItem(
              WORKFLOW_VIEW_KEY,
              JSON.stringify(next),
            );
          } catch {
            // 忽略存储限制
          }
        }
        return next;
      });
    },
    [activeTaskKey, disablePersistence],
  );

  const submitWorkflowLaunch = useCallback(async (request: WorkflowLaunchRequest) => {
    if (!adapter.controlTask) return;
    const { projectId, taskId, requestId, expectedVersion, options, operatorInput } = request;
    const taskKey = `${projectId}::${taskId}`;
    setStartingWorkflows(prev => new Set(prev).add(taskKey));
    try {
      await adapter.controlTask({ projectId, taskId, requestId, expectedVersion, action: 'start_workflow',
        ...launchSettings(options), ...(operatorInput && { operatorInput }) });
      if (activeAdapterRef.current === adapter) {
        setWorkflowLaunchFailure(prev => prev?.projectId === projectId && prev.taskId === taskId ? null : prev);
        switchWorkflowView(false, taskKey);
      }
    } catch (error) {
      if (activeAdapterRef.current === adapter) {
        const retryable = !(error instanceof HubAdapterError && error.status && error.status >= 400 && error.status < 500
          && error.status !== 408 && error.status !== 429);
        setWorkflowLaunchFailure({ ...request, retryable,
          message: error instanceof Error ? error.message : '工作流启动未确认，请重试。' });
      }
    } finally {
      if (activeAdapterRef.current === adapter) setSyncTick(tick => tick + 1);
      setStartingWorkflows(prev => { const next = new Set(prev); next.delete(taskKey); return next; });
    }
  }, [adapter, switchWorkflowView]);

  const sendGroupMessage = useCallback(async (recipient?: AssistantMemberId, options?: import('../api/delegations').DelegationOptions): Promise<boolean> => {
    const projectId = activeProjectIdRef.current;
    const taskId = activeTaskIdRef.current;
    const task = selectedTask;
    const scopeKey = buildComposerScopeKey(sourceMode, hubUrl, projectId, taskId);

    if (!projectId || !taskId || !task || !scopeKey || !canSendGroupMessage(task)) {
      return false;
    }

    const armAtSend = armedWorkflowRef.current;
    const current = composerByScope[scopeKey] ?? EMPTY_COMPOSER_STATE;
    const trimmed = current.draft.trim();
    if (!trimmed || current.recovered || current.sending || activeSendsRef.current.has(scopeKey) ||
        (sourceMode==='hub' && health.connectionStatus!=='connected' && !current.uncertain)) {
      return false;
    }

    if (recipient && (
      !adapter.sendQuickDispatch ||
      !task.allowedActions.includes('quick_dispatch') ||
      (isWorkBuddyMember(recipient) ? !bridgeTasks[recipient]?.canDispatch : !selectedProject?.activeMembers.includes(recipient)) ||
      detectLeadingMention(trimmed) !== recipient
    )) return false;
    const mention = detectLeadingMention(trimmed);
    if (isWorkBuddyMember(mention) && recipient !== mention) return false;
    if (current.uncertain && current.pendingRequest?.recipient !== recipient) return false;

    const parallel=current.uncertain ? current.pendingRequest?.parallel : parallelRequest(current);
    if (parallel && (!recipient || !adapter.supportsParallelDispatch || task.mode!=='daily' ||
        !current.uncertain && (conversationRoute(trimmed).invalid || armAtSend?.taskKey===activeTaskKey))) return false;
    if(!current.uncertain && (conversationRoute(trimmed).all.some(m=>selectedProject?.excludedMembers?.includes(m)) ||
       (task.soloScope && parallel && (parallel.members.length>1 || parallel.reviewer)))) return false;
    const delegation=recipient && task.mode==='daily' ? (current.uncertain ? current.pendingRequest?.delegation : task.soloScope ?
      {delegationMode:'solo' as const,management:'free' as const,delegationScope:task.soloScope} : options) : undefined;
    const sendsCloud=recipient==='gemini' || parallel?.members.includes('gemini') || parallel?.reviewer==='gemini';
    if(sendsCloud && !current.uncertain && task.cloudRoute?.pendingCheck) return false;
    const expectedGeminiSlot=current.uncertain ? current.pendingRequest?.expectedGeminiSlot :
      sendsCloud ? task.cloudRoute?.slot ?? task.geminiSlot ?? undefined : undefined;
    const effectiveCapture = !recipient && task.supportsGoalCapture && current.captureToGoal;

    // 相同发送方式、草稿、收录选项和模型选择的重试沿用原编号。
    const canReusePending =
      current.pendingRequest !== null &&
      current.pendingRequest.text === trimmed &&
      current.pendingRequest.expectedGeminiSlot===expectedGeminiSlot &&
      JSON.stringify(current.pendingRequest.delegation)===JSON.stringify(delegation) &&
      JSON.stringify(current.pendingRequest.parallel)===JSON.stringify(parallel) &&
      current.pendingRequest.recipient === recipient &&
      current.pendingRequest.captureToGoal === effectiveCapture &&
      current.pendingRequest.modelChoice === (recipient ? current.modelChoice : undefined) &&
      current.pendingRequest.effortChoice === (recipient ? current.effortChoice : undefined);

    const pendingRequest: PendingGroupSend = canReusePending
      ? current.pendingRequest!
      : {
          requestId: createRequestId(),
          text: trimmed,
          recipient,
          captureToGoal: effectiveCapture,
          expectedVersion: task.currentVersion,
          expectedRevision: task.revision,
          modelChoice: recipient ? current.modelChoice : undefined,
          effortChoice: recipient ? current.effortChoice : undefined,
          ...(expectedGeminiSlot && {expectedGeminiSlot}),
          ...(delegation && {delegation}),
          ...(parallel && {parallel}),
        };

    activeSendsRef.current.add(scopeKey);
    // A navigation may happen before React commits the pending-send state.
    if (!disablePersistence) rememberDrafts(composerByScope, scopeKey);
    setComposerByScope((prev) => ({
      ...prev,
      [scopeKey]: {
        ...(prev[scopeKey] ?? EMPTY_COMPOSER_STATE),
        pendingRequest,
        sending: true,
        error: null,
        uncertain: false,
      },
    }));

    try {
      const request = {
        projectId,
        taskId,
        requestId: pendingRequest.requestId,
        text: trimmed,
        expectedVersion: pendingRequest.expectedVersion,
        expectedRevision: pendingRequest.expectedRevision,
      };
      const receipt = recipient && adapter.sendQuickDispatch
        ? await adapter.sendQuickDispatch({
            ...request, kind: 'quick_dispatch', recipient,
            ...(pendingRequest.expectedGeminiSlot && {expectedGeminiSlot:pendingRequest.expectedGeminiSlot}),
            ...(pendingRequest.parallel && {parallel:pendingRequest.parallel}),
            ...(pendingRequest.delegation && {delegation:pendingRequest.delegation}),
            ...(!parallel && pendingRequest.modelChoice !== undefined && { requestedModel: pendingRequest.modelChoice }),
            ...(!parallel && pendingRequest.effortChoice !== undefined && { requestedEffort: pendingRequest.effortChoice }),
          })
        : await adapter.sendPublicGroupMessage({
            ...request, kind: 'group', captureToGoal: effectiveCapture ? true : undefined,
          });

      const keep=!parallel && recipient && recipient===current.pinned && !armAtSend && task.mode==='daily' ? recipient : undefined;
      setComposerByScope((prev) => ({
        ...prev,
        [scopeKey]: {
          ...(prev[scopeKey] ?? EMPTY_COMPOSER_STATE),
          draft: keep ? '@'+getMemberProfile(keep).name+' ' : '',
          addressOnly: !!keep,
          pinned: keep,
          choices: undefined,
          modelFocus: undefined,
          attachments: undefined,
          modelChoice: undefined,
          effortChoice: undefined,
          pendingRequest: null,
          sending: false,
          error: null,
          uncertain: false,
        },
      }));

      // 发送回执已确认。读取失败有独立的时间线状态。
      if (activeAdapterRef.current === adapter && activeProjectIdRef.current === projectId) {
        setSyncTick((n) => n + 1);
      }

      // 「启动工作流」精确触发：只由本事项首条成功提交的发言触发一轮。
      if (!parallel && !isWorkBuddyMember(recipient) && !armedWorkBuddyBlocked && armAtSend && armAtSend === armedWorkflowRef.current && armAtSend.taskKey === activeTaskKey
        && (!armAtSend.scopeKey || armAtSend.scopeKey === scopeKey) && canConfigureWorkflow
        && (!armAtSend.inputVersion || armAtSend.inputVersion === pendingRequest.expectedVersion)
        && activeAdapterRef.current === adapter) {
        persistArmedWorkflow(null);
        void submitWorkflowLaunch({ projectId, taskId, requestId: createRequestId(),
          expectedVersion: pendingRequest.expectedVersion, options: armAtSend.options });
      }

      // 仅在本地样例适配器中，模拟 @助手 从“正在工作/正在验收”到“工作完毕”的实时状态条流转
      if (
        adapter === mockAdapterRef.current &&
        receipt.simulatedFollowUp &&
        typeof window !== 'undefined'
      ) {
        const mentionTarget = detectLeadingMention(trimmed);
        if (mentionTarget) {
          const timerId = window.setTimeout(() => {
            mentionTimersRef.current = mentionTimersRef.current.filter(
              (id) => id !== timerId,
            );
            mockAdapterRef.current.completeDemoMentionWork(
              projectId,
              taskId,
              pendingRequest.requestId,
              mentionTarget,
            );
            if (
              activeAdapterRef.current === mockAdapterRef.current &&
              activeProjectIdRef.current === projectId
            ) {
              setSyncTick((n) => n + 1);
            }
          }, 900);
          mentionTimersRef.current.push(timerId);
        }
      }

      return true;
    } catch (error) {
      const isConflict =
        error instanceof HubAdapterError && error.code === 'CONFLICT';
      const isAuth =
        error instanceof HubAdapterError && error.code === 'AUTH_REQUIRED';
      const isUncertain =
        error instanceof HubAdapterError &&
        (error.code === 'DISCONNECTED' ||
          (error.code === 'HTTP_ERROR' && (!recipient || !error.status || error.status >= 500)) ||
          error.code === 'INVALID_RESPONSE');

      if (isAuth && activeAdapterRef.current === adapter) {
        setHealth((prev) => ({
          ...prev,
          connectionStatus: 'auth_required',
          errorMessage: error.message,
        }));
      }

      if (isConflict && activeAdapterRef.current === adapter && activeProjectIdRef.current === projectId) {
        setSyncTick((n) => n + 1);
      }

      const msg = isUncertain
        ? `未能确认后端回执（${error.message}）。可先刷新核对，或点击重试沿用原请求编号。`
        : error instanceof Error
          ? error.message
          : '发送未确认，请稍后重试。';

      setComposerByScope((prev) => ({
        ...prev,
        [scopeKey]: {
          ...(prev[scopeKey] ?? EMPTY_COMPOSER_STATE),
          pendingRequest: isConflict ? null : pendingRequest,
          sending: false,
          error: msg,
          uncertain: isUncertain,
        },
      }));
      return false;
    } finally {
      activeSendsRef.current.delete(scopeKey);
    }
  }, [activeTaskKey, adapter, armedWorkBuddyBlocked, canConfigureWorkflow, health.connectionStatus, composerByScope, disablePersistence, hubUrl, persistArmedWorkflow, selectedProject, selectedTask, sourceMode, submitWorkflowLaunch, bridgeTasks]);

  const openEvidenceRef = useCallback(
    (evidenceRef: EvidenceRef) => {
      const projectId = activeProjectIdRef.current;
      if (!projectId) return;

      evidenceAbortRef.current?.abort();
      const controller = new AbortController();
      evidenceAbortRef.current = controller;
      const reqSeq = ++evidenceSeqRef.current;

      if (evidenceRef.accessStatus !== 'authorized') {
        setEvidenceViewer({
          isOpen: true,
          evidenceRef,
          loading: false,
          payload: null,
          error:
            evidenceRef.unavailableReason ??
            '证据暂不可用：后端未授权打开或原文件不可访问。',
        });
        return;
      }

      setEvidenceViewer({
        isOpen: true,
        evidenceRef,
        loading: true,
        payload: null,
        error: null,
      });

      adapter
        .openEvidence(projectId, evidenceRef.id, { signal: controller.signal })
        .then((payload) => {
          if (
            controller.signal.aborted ||
            reqSeq !== evidenceSeqRef.current ||
            activeProjectIdRef.current !== projectId
          ) {
            return;
          }
          if (payload.projectId !== projectId) {
            return;
          }
          setEvidenceViewer({
            isOpen: true,
            evidenceRef,
            loading: false,
            payload,
            error: null,
          });
        })
        .catch((error: unknown) => {
          if (
            controller.signal.aborted ||
            reqSeq !== evidenceSeqRef.current ||
            activeProjectIdRef.current !== projectId
          ) {
            return;
          }
          if (error instanceof HubAdapterError && error.code === 'ABORTED') {
            return;
          }
          setEvidenceViewer({
            isOpen: true,
            evidenceRef,
            loading: false,
            payload: null,
            error:
              error instanceof Error
                ? error.message
                : '证据暂不可用，请稍后重试。',
          });
        });
    },
    [adapter],
  );

  const createProject = useCallback(
    async (request: CreateProjectRequest): Promise<ProjectSummary> => {
      if (!adapter.createProject) {
        throw new HubAdapterError(
          'HTTP_ERROR',
          '当前数据源暂不支持新建项目。',
        );
      }
      const created = await adapter.createProject(request);
      abortProjectScopedRequests();
      const nextMember = pickDefaultInboxMember(created, undefined);
      activeProjectIdRef.current = created.projectId;
      activeTaskIdRef.current = null;
      activeInboxMemberRef.current = nextMember;
      activeHandoffIdRef.current = null;
      handoffDetailRef.current = null;
      setProjects((prev) =>
        prev.some((p) => p.projectId === created.projectId)
          ? prev
          : [...prev, created],
      );
      setSelectedProjectId(created.projectId);
      setSelectedTaskId(null);
      setTasks([]);
      setTimeline([]);
      setWorkflowInfo(null);
      setInboxMember(nextMember);
      setSelectedHandoffId(null);
      setHandoffDetail(null);
      closeEvidenceViewer();
      setSyncTick((n) => n + 1);
      return created;
    },
    [abortProjectScopedRequests, adapter, closeEvidenceViewer],
  );

  const createTask = useCallback(
    async (request: CreateTaskRequest, addressOwner = false): Promise<TaskSummary> => {
      if (!adapter.createTask) {
        throw new HubAdapterError(
          'HTTP_ERROR',
          '当前数据源暂不支持新建事项。',
        );
      }
      const created = await adapter.createTask(request);
      if (activeAdapterRef.current !== adapter || activeProjectIdRef.current !== created.projectId) return created;
      activeProjectIdRef.current = created.projectId;
      activeTaskIdRef.current = created.taskId;
      setSelectedProjectId(created.projectId);
      setSelectedTaskId(created.taskId);
      if (addressOwner && created.currentOwner !== 'user' && !request.launchMembers && !request.workflow) {
        const scope = buildComposerScopeKey(sourceMode, hubUrl, created.projectId, created.taskId);
        const address = '@' + getMemberProfile(created.currentOwner).name + ' ';
        if (scope) setComposerByScope(prev => prev[scope] ? prev :
          {...prev, [scope]: {...EMPTY_COMPOSER_STATE, draft:address, addressOnly:true}});
      }
      setTimeline([]);
      setTimelineLoading(true);
      setWorkflowInfo(null);
      setSyncTick((n) => n + 1);
      return created;
    },
    [adapter, sourceMode, hubUrl],
  );

  const activeRequirement = activeTaskKey
    ? requirements[activeTaskKey] ??
      createRequirementState(selectedTask?.goal ?? '')
    : null;
  const workflowDailyView = Boolean(
    activeTaskKey && workflowViewOverrides[activeTaskKey],
  );

  useEffect(() => {
    if (!activeTaskKey || !selectedTask) return;
    const key = activeTaskKey;
    const goal = selectedTask.goal;
    setRequirements((prev) => {
      const draft = prev[key];
      if (!draft) return { ...prev, [key]: createRequirementState(goal) };
      const sameConfirmation = draft.confirmedText === null || draft.confirmedText === goal;
      if (draft.baseText === goal && sameConfirmation) return prev;
      const edited = draft.draftText !== draft.baseText && draft.draftText !== draft.confirmedText;
      // 老版本会在 Hub 保存失败后也留下已确认文字；把它保留在编辑框供重试。
      const unverified = !sameConfirmation && draft.baseText === goal;
      return { ...prev, [key]: {
        ...draft,
        baseText: goal,
        draftText: edited || unverified ? draft.draftText : goal,
        confirmedText: sameConfirmation ? draft.confirmedText : null,
        confirmedRevision: sameConfirmation ? draft.confirmedRevision : 0,
      } };
    });
  }, [activeTaskKey, selectedTask]);

  // 负责人整理稿：操作者 @负责人 之后，负责人发在群里的消息作为整理稿。
  useEffect(() => {
    if (!selectedTask || !activeTaskKey) return;
    const current = requirements[activeTaskKey];
    const pending = current?.pendingTidy;
    if (!current || !pending) return;

    const anchorIndex = pending.eventId
      ? timeline.findIndex((event) => event.eventId === pending.eventId)
      : -1;
    if (pending.eventId && anchorIndex < 0) return;

    // 旧请求也按当时实际点名的助手匹配。交办后事项负责人可能已经变化。
    const ownerId = pending.recipient ?? (anchorIndex >= 0
      ? detectLeadingMention(timeline[anchorIndex].summary) : null);
    if (!isAssistantMemberId(ownerId)) {
      // 旧版可能在群里发过“@你”并留下等待标记；没有助手领取这次整理。
      if (anchorIndex >= 0 && !pending.handoffId && timeline[anchorIndex].sender === 'user') {
        setRequirements((prev) => {
          const state = prev[activeTaskKey];
          return state?.pendingTidy === pending
            ? { ...prev, [activeTaskKey]: { ...state, pendingTidy: null } } : prev;
        });
      }
      return;
    }
    const bridgeReply = isWorkBuddyMember(ownerId) && pending.handoffId
      ? bridgeTasks[ownerId]?.deliveries.find(delivery => delivery.handoffId === pending.handoffId && delivery.state === 'completed')?.reply
      : null;
    const candidates = timeline.filter((event, index) => {
      if (pending.eventId && index <= anchorIndex) return false;
      if (event.sender !== ownerId) return false;
      if (event.eventType !== 'message' &&
        !(event.eventType === 'receipt' && pending.handoffId && event.handoffId === pending.handoffId)) return false;
      if (event.eventId === current.lastTidyDraftEventId) return false;
      const content = event.eventType === 'receipt' ? bridgeReply ?? event.summary : event.summary;
      return content.includes('整理稿');
    });
    const latest = candidates[candidates.length - 1];
    if (!latest) return;

    setRequirements((prev) => {
      const state = prev[activeTaskKey];
      if (!state) return prev;
      return {
        ...prev,
        [activeTaskKey]: {
          ...receiveTidyDraft(state, latest.eventType === 'receipt' ? bridgeReply ?? latest.summary : latest.summary),
          lastTidyDraftEventId: latest.eventId,
        },
      };
    });
  }, [activeTaskKey, bridgeTasks, requirements, selectedTask, timeline]);

  useEffect(() => {
    if (disablePersistence || typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(REQUIREMENT_KEY, JSON.stringify(requirements));
    } catch {
      // 忽略存储限制
    }
  }, [disablePersistence, requirements]);

  const updateRequirementDraft = useCallback(
    (text: string) => {
      if (!activeTaskKey) return;
      setRequirements((prev) => ({
        ...prev,
        [activeTaskKey]: editRequirementDraft(
          prev[activeTaskKey] ?? createRequirementState(selectedTask?.goal ?? ''),
          text,
        ),
      }));
    },
    [activeTaskKey, selectedTask?.goal],
  );

  const savingGoals = useRef(new Set<string>());
  const confirmActiveRequirement = useCallback(async (): Promise<void> => {
    if (!activeTaskKey || !selectedTask || !activeRequirement || !adapter.updateTaskGoal) {
      throw new HubAdapterError('HTTP_ERROR', '当前事项无法保存目标。');
    }
    const goal = activeRequirement.draftText.trim();
    if (!goal) throw new HubAdapterError('HTTP_ERROR', '请先填写需求草稿。');
    if (savingGoals.current.has(activeTaskKey)) throw new HubAdapterError('HTTP_ERROR', '正在保存这个事项的目标。');
    savingGoals.current.add(activeTaskKey);
    try {
      const updated = await adapter.updateTaskGoal(selectedTask.projectId, selectedTask.taskId, goal, {
        expectedRevision: selectedTask.revision,
      });
      if (updated.projectId !== selectedTask.projectId || updated.taskId !== selectedTask.taskId || updated.goal !== goal) {
        throw new HubAdapterError('INVALID_RESPONSE', '工作台返回的目标与本次提交不一致。');
      }
      if (activeAdapterRef.current !== adapter) return;
      setRequirements(prev => {
        const draft = prev[activeTaskKey] ?? activeRequirement;
        const confirmed = confirmRequirement(draft, goal);
        if (draft.draftText !== activeRequirement.draftText) confirmed.draftText = draft.draftText;
        return { ...prev, [activeTaskKey]: confirmed };
      });
      setTasks(prev => prev.map(task => task.projectId === updated.projectId &&
        task.taskId === updated.taskId && (task.revision ?? 0) <= (updated.revision ?? 0)
        ? { ...task, goal: updated.goal, revision: updated.revision } : task));
      setSyncTick(n => n + 1);
    } catch (error) {
      if (activeAdapterRef.current === adapter && error instanceof HubAdapterError && error.status === 409) {
        setSyncTick(n => n + 1);
      }
      throw error;
    } finally {
      savingGoals.current.delete(activeTaskKey);
    }
  }, [activeRequirement, activeTaskKey, adapter, selectedTask]);

  const adoptLateRequirement = useCallback(() => {
    if (!activeTaskKey) return;
    setRequirements((prev) => {
      const current = prev[activeTaskKey];
      return current
        ? { ...prev, [activeTaskKey]: adoptLateDraft(current) }
        : prev;
    });
  }, [activeTaskKey]);

  const tidyRequests = useRef(new Map<string, QuickDispatchRequest>());
  const requestRequirementTidy = useCallback(async (): Promise<void> => {
    if (!selectedTask || !activeTaskKey || !activeRequirement) {
      throw new HubAdapterError('HTTP_ERROR', '请先选择事项。');
    }
    const recipient = selectedTask.currentOwner;
    if (!isAssistantMemberId(recipient) || (isWorkBuddyMember(recipient)
      ? !bridgeTasks[recipient]?.canDispatch
      : !selectedProject?.activeMembers.includes(recipient))) {
      throw new HubAdapterError('HTTP_ERROR', '请选择项目中的助手来整理需求。');
    }
    if (!activeRequirement.draftText.trim()) throw new HubAdapterError('HTTP_ERROR', '请先填写需求草稿。');
    if (adapter.sourceMode !== 'demo' && (!adapter.sendQuickDispatch || !selectedTask.allowedActions.includes('quick_dispatch'))) {
      throw new HubAdapterError('HTTP_ERROR', '当前事项无法向助手派发整理请求。');
    }
    const owner = getMemberProfile(recipient).name;
    const text = `@${owner} 请按下面这份需求草稿帮我整理成可执行目标，在公开回复或回执摘要中以「整理稿：」开头：\n${activeRequirement.draftText}`;
    const scope = buildComposerScopeKey(sourceMode, hubUrl, selectedTask.projectId, selectedTask.taskId)!;
    const previous = tidyRequests.current.get(scope);
    const request: QuickDispatchRequest = previous && previous.text === text &&
      previous.recipient === recipient && previous.expectedVersion === selectedTask.currentVersion ? previous : {
      projectId: selectedTask.projectId,
      taskId: selectedTask.taskId,
      requestId: createRequestId(),
      kind: 'quick_dispatch',
      recipient,
      text,
      expectedVersion: selectedTask.currentVersion,
      expectedRevision: selectedTask.revision,
    };
    tidyRequests.current.set(scope, request);
    let receipt;
    try {
      receipt = adapter.sendQuickDispatch
        ? await adapter.sendQuickDispatch(request)
        : await adapter.sendPublicGroupMessage({ ...request, kind: 'group' });
      tidyRequests.current.delete(scope);
    } catch (error) {
      if (error instanceof HubAdapterError && error.status && error.status < 500) {
        tidyRequests.current.delete(scope);
        setSyncTick((n) => n + 1);
      }
      throw error;
    }
    setRequirements((prev) => {
      const current =
        prev[activeTaskKey] ??
        createRequirementState(selectedTask.goal);
      return {
        ...prev,
        [activeTaskKey]: markTidyRequested(current, receipt.eventId, undefined, { recipient, handoffId: receipt.handoffId }),
      };
    });
    setSyncTick((n) => n + 1);
  }, [activeRequirement, activeTaskKey, adapter, bridgeTasks, hubUrl, selectedProject, selectedTask, sourceMode]);

  const armWorkflowForActiveTask = useCallback(
    (opts: WorkflowLaunchOptions): void => {
      if (!activeTaskKey || !composerScopeKey || !selectedTask || !canConfigureWorkflow) return;
      persistArmedWorkflow({ taskKey: activeTaskKey, scopeKey: composerScopeKey, inputVersion: selectedTask.currentVersion, options: opts });
    },
    [activeTaskKey, composerScopeKey, selectedTask, canConfigureWorkflow, persistArmedWorkflow],
  );

  const disarmWorkflow = useCallback((): void => {
    persistArmedWorkflow(null);
  }, [persistArmedWorkflow]);

  const startWorkflowForActiveTask = useCallback(
    async (opts: WorkflowLaunchOptions = {}): Promise<void> => {
      if (!selectedTask || !adapter.controlTask) {
        throw new HubAdapterError(
          'HTTP_ERROR',
          '当前数据源暂不支持启动工作流。',
        );
      }
      await adapter.controlTask({
        projectId: selectedTask.projectId,
        taskId: selectedTask.taskId,
        action: 'start_workflow',
        requestId: createRequestId(),
        expectedVersion: selectedTask.currentVersion,
        expectedRevision: selectedTask.revision,
        ...launchSettings(opts),
      });
      if (activeTaskKey) switchWorkflowView(false);
      setSyncTick((n) => n + 1);
    },
    [activeTaskKey, adapter, selectedTask, switchWorkflowView],
  );

  const interruptActiveWorkflow = useCallback(async (): Promise<void> => {
    if (!selectedTask || !adapter.controlTask) {
      throw new HubAdapterError('HTTP_ERROR', '当前数据源暂不支持中断工作流。');
    }
    const supplement = currentComposerState?.draft?.trim() || undefined;
    await adapter.controlTask({
      projectId: selectedTask.projectId,
      taskId: selectedTask.taskId,
      action: 'interrupt',
      requestId: createRequestId(),
      expectedVersion: selectedTask.currentVersion,
      ...(supplement ? { operatorInput: supplement } : {}),
    });
    setSyncTick((n) => n + 1);
  }, [adapter, currentComposerState?.draft, selectedTask]);

  const saveInterruptSupplement = useCallback(async (): Promise<void> => {
    if (!selectedTask || !adapter.controlTask) return;
    const supplement = currentComposerState?.draft?.trim();
    if (!supplement) return;
    await adapter.controlTask({
      projectId: selectedTask.projectId,
      taskId: selectedTask.taskId,
      action: 'interrupt',
      requestId: createRequestId(),
      expectedVersion: selectedTask.currentVersion,
      operatorInput: supplement,
    });
    setSyncTick((n) => n + 1);
  }, [adapter, currentComposerState?.draft, selectedTask]);

  const resumeInterruptedWorkflow = useCallback(async (): Promise<void> => {
    if (!selectedTask || !adapter.controlTask) {
      throw new HubAdapterError('HTTP_ERROR', '当前数据源暂不支持继续工作流。');
    }
    await adapter.controlTask({
      projectId: selectedTask.projectId,
      taskId: selectedTask.taskId,
      action: 'resume',
      requestId: createRequestId(),
      expectedVersion: selectedTask.currentVersion,
      expectedRevision: selectedTask.revision,
    });
    setSyncTick((n) => n + 1);
  }, [adapter, selectedTask]);

  const rerunInterruptedWorkflow = useCallback(async (opts: WorkflowLaunchOptions): Promise<void> => {
    if (!selectedTask || !adapter.controlTask) {
      throw new HubAdapterError('HTTP_ERROR', '当前数据源暂不支持重跑工作流。');
    }
    const supplement =
      workflowInfo?.waitingInput?.trim() ||
      currentComposerState?.draft?.trim() ||
      undefined;
    if (armedWorkflowRef.current?.taskKey === activeTaskKey) persistArmedWorkflow(null);
    await submitWorkflowLaunch({ projectId: selectedTask.projectId, taskId: selectedTask.taskId,
      requestId: createRequestId(), expectedVersion: selectedTask.currentVersion, options: opts, operatorInput: supplement });
  }, [activeTaskKey, adapter, currentComposerState.draft, persistArmedWorkflow, selectedTask, submitWorkflowLaunch, workflowInfo?.waitingInput]);

  const retryWorkflowLaunch = useCallback(async () => {
    if (workflowLaunchFailure?.retryable) await submitWorkflowLaunch(workflowLaunchFailure);
  }, [submitWorkflowLaunch, workflowLaunchFailure]);

  const activeWorkflowLaunchFailure =
    selectedTask &&
    workflowLaunchFailure &&
    workflowLaunchFailure.projectId === selectedTask.projectId &&
    workflowLaunchFailure.taskId === selectedTask.taskId
      ? workflowLaunchFailure
      : null;

  const updateProjectTags = useCallback(
    async (projectId: string, tags: string[]): Promise<string[]> => {
      const cleaned = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
      const saved = adapter.updateProjectTags
        ? await adapter.updateProjectTags(projectId, cleaned)
        : cleaned;
      const updated = adapter.recordManagement
        ? await adapter.listProjects().then((items) => items.find((project) => project.projectId === projectId)).catch(() => undefined)
        : undefined;
      if (activeAdapterRef.current === adapter) {
        setProjects((prev) => prev.map((project) => project.projectId === projectId
          ? updated ?? { ...project, tags: [...saved] }
          : project));
        if (adapter.recordManagement && !updated) setSyncTick((value) => value + 1);
      }
      return saved;
    },
    [adapter],
  );

  const pickProjectDirectory = useCallback(
    async (initialPath?: string): Promise<DirectoryPickResult> => {
      // 1. 桌面端 Electron 原生目录选择窗口：直接获取完整 Windows 盘符绝对路径
      const desktopResult = await pickDirectoryViaDesktop(initialPath);
      if (desktopResult) {
        return desktopResult;
      }
      // 2. 真实本机 Hub 原生目录接口（若后端已实现）
      if (adapter.pickDirectory) {
        const nativeResult = await adapter.pickDirectory({ initialPath });
        if (nativeResult) {
          return nativeResult;
        }
      }
      // 3. 普通浏览器环境兜底
      return await pickDirectoryViaBrowser();
    },
    [adapter],
  );

  // 1b. Load per-assistant connection telemetry when supported by Hub / Demo
  useEffect(() => {
    if (!adapter.listMemberConnections) {
      setServerMemberConnections(null);
      return;
    }
    const controller = new AbortController();
    adapter
      .listMemberConnections({ signal: controller.signal })
      .then((list) => {
        if (controller.signal.aborted || activeAdapterRef.current !== adapter) {
          return;
        }
        setServerMemberConnections(list);
      })
      .catch(() => {
        if (controller.signal.aborted || activeAdapterRef.current !== adapter) {
          return;
        }
        setServerMemberConnections(null);
      });
    return () => controller.abort();
  }, [adapter, syncTick]);

  // 桌面端：响应系统通知点击，自动定位到对应项目与事项
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onFocusTask !== 'function') return;
    return bridge.onFocusTask(({ projectId, taskId, openApprovals }) => {
      if (projectId && projectId !== activeProjectIdRef.current) {
        selectProject(projectId);
      }
      if (taskId) {
        selectTask(taskId);
      }
      if (openApprovals) setApprovalAttention((count) => count + 1);
    });
  }, [selectProject, selectTask]);

  // 桌面端后台常驻时：当窗口不在前台且有新的「工作完毕」或「需登录授权」事件时，发一条 Windows 原生通知
  const observedNoticeKeysRef = useRef<Set<string>>(new Set());
  const desktopSnapshotRef = useRef<TimelineSnapshot | null>(null);
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (
      usesOperatorNotices || !bridge || !timelineSnapshot || timelineSnapshot.adapter !== adapter ||
      timelineSnapshot.projectId !== selectedTask?.projectId ||
      timelineSnapshot.taskId !== selectedTask.taskId
    ) return;

    const firstSnapshot = desktopSnapshotRef.current !== timelineSnapshot;
    desktopSnapshotRef.current = timelineSnapshot;
    const shouldNotify = !firstSnapshot && (document.hidden || !document.hasFocus());
    const scope = buildComposerScopeKey(sourceMode, hubUrl, selectedTask.projectId, selectedTask.taskId);
    const observed = observedNoticeKeysRef.current;

    if (selectedTask.dispatch?.state === 'authentication_required') {
      const key = `${scope}::auth::${selectedTask.dispatch.handoffId}::${selectedTask.dispatch.attemptedAt}`;
      if (!observed.has(key)) {
        observed.add(key);
        if (shouldNotify) void sendDesktopNotification({
          title: 'Our Future · 需要登录授权',
          body: `事项「${selectedTask.title}」自动派发受阻，点击返回处理授权。`,
          projectId: selectedTask.projectId,
          taskId: selectedTask.taskId,
        });
      }
    }

    for (const event of timeline) {
      if (event.eventType !== 'status' || event.activityPhase !== 'done') continue;
      const key = `${scope}::done::${event.eventId}`;
      if (!observed.has(key)) {
        observed.add(key);
        if (shouldNotify) void sendDesktopNotification({
          title: `Our Future · ${event.summary}`,
          body:
            event.activityDetail ||
            `事项「${selectedTask.title}」已有新进展，点击查看。`,
          projectId: event.projectId,
          taskId: event.taskId,
        });
      }
    }
  }, [adapter, hubUrl, selectedTask, sourceMode, timeline, timelineSnapshot, usesOperatorNotices]);

  // Hub reports take precedence over statuses inferred from the selected task.
  const memberConnections = useMemo<MemberConnectionInfo[]>(() => {
    if (health.connectionStatus === 'disconnected') {
      return ASSISTANT_ROSTER.map((memberId) => ({
        memberId,
        state: 'disconnected',
        channelLabel: 'Hub 已断开',
        detail: `本机 Hub 当前不可达，暂无法连接${getMemberProfile(memberId).name}。`,
        inferred: true,
      }));
    }
    if (health.connectionStatus === 'auth_required') {
      return ASSISTANT_ROSTER.map((memberId) => ({
        memberId,
        state: 'auth_required',
        channelLabel: '需建立会话 (401)',
        detail: '请先从托盘或桌面重新打开主工作台，再检测助手连接。',
        inferred: true,
      }));
    }

    const reported = serverMemberConnections ?? health.members ?? null;
    const reportedById = new Map<AssistantMemberId, MemberConnectionInfo>();
    if (reported) {
      for (const item of reported) {
        reportedById.set(item.memberId, item);
      }
    }

    // 检查当前事项是否有最新派发异常或工作状态条
    const activePhaseByMember = new Map<
      AssistantMemberId,
      { phase: string; summary: string; detail?: string; time?: string }
    >();
    for (const evt of timeline) {
      if (
        evt.eventType === 'status' &&
        isAssistantMemberId(evt.sender)
      ) {
        activePhaseByMember.set(evt.sender, {
          phase: evt.activityPhase ?? 'working',
          summary: evt.summary,
          detail: evt.activityDetail,
          time: evt.createdAt,
        });
      }
    }

    const dispatchIssue = selectedTask?.dispatch;
    const authBlockedMember = dispatchIssue?.state === 'authentication_required'
      ? getDispatchRecipient(dispatchIssue, timeline) : undefined;

    return ASSISTANT_ROSTER.map((memberId) => {
      const profile = getMemberProfile(memberId);
      const fromServer = reportedById.get(memberId);

      if (authBlockedMember === memberId && dispatchIssue) {
        return {
          memberId,
          state: 'auth_required',
          channelLabel: fromServer?.channelLabel ?? '自动执行器',
          detail: `请检查 ${profile.name} 的账号登录或模型凭证（交接 ${dispatchIssue.handoffId}）。`,
          lastSeenAt: dispatchIssue.attemptedAt,
          inferred: !fromServer,
        };
      }

      if (isWorkBuddyMember(memberId) && bridgeTasks[memberId]?.localVerified === false) {
        return { memberId, state: 'disconnected', channelLabel: '本项目设备待核对',
          detail: '已保存配对，但本机设备未通过验证。请在中转站核对。', inferred: false };
      }
      if (fromServer) {
        return fromServer;
      }

      if (isWorkBuddyMember(memberId)) {
        const bridge = bridgeTasks[memberId];
        const working = bridge?.deliveries.some(delivery => ['sending', 'awaiting_reply'].includes(delivery.state));
        return {
          memberId,
          state: working ? 'working' : 'unconfigured',
          channelLabel: bridge?.paired ? '项目已连接' : '项目连接',
          detail: working ? '正在处理本事项的交办。' : bridge?.paired ? '交办等待对应桌面会话领取。'
            : selectedProjectId ? '' : '选择项目后连接此助手。',
          inferred: true,
        };
      }

      const liveStatus = activePhaseByMember.get(memberId);
      if (
        liveStatus &&
        (liveStatus.phase === 'working' || liveStatus.phase === 'reviewing')
      ) {
        return {
          memberId,
          state: 'working',
          channelLabel: '活跃任务推断',
          detail: liveStatus.detail || liveStatus.summary,
          lastSeenAt: liveStatus.time,
          inferred: true,
        };
      }

      return {
        memberId,
        state: 'unconfigured',
        channelLabel: '暂未取得状态',
        detail: `工作台尚未取得 ${profile.name}（${profile.engineLabel}）的连接状态，可在中转站刷新。`,
        inferred: true,
      };
    });
  }, [
    bridgeTasks,
    health.connectionStatus,
    health.members,
    selectedProjectId,
    selectedTask?.dispatch,
    serverMemberConnections,
    timeline,
  ]);

  const recordManagement = useMemo<RecordManagement | undefined>(() => {
    const management = adapter.recordManagement;
    if (!management) return undefined;
    async function refreshAfter<T>(mutation: Promise<T>): Promise<T> {
      const saved = await mutation;
      if (activeAdapterRef.current === adapter) setSyncTick((value) => value + 1);
      return saved;
    }
    return {
      listArchivedProjects: (options) => management.listArchivedProjects(options),
      listArchivedTasks: (projectId, options) => management.listArchivedTasks(projectId, options),
      editProject: (project, changes) => refreshAfter(management.editProject(project, changes)),
      setProjectArchived: (project, archived) => refreshAfter(management.setProjectArchived(project, archived)),
      editTask: (task, title) => refreshAfter(management.editTask(task, title)),
      ...(management.setTaskSolo && {setTaskSolo:(task,scope)=>refreshAfter(management.setTaskSolo!(task,scope))}),
      setTaskArchived: (task, archived) => refreshAfter(management.setTaskArchived(task, archived)),
      setGoal: (task, goal) => refreshAfter(management.setGoal(task, goal)),
    };
  }, [adapter]);

  return {
    ...workbench,
    approvalAttention,
    sourceMode,
    hubUrl,
    health,
    memberConnections,
    demoLedgerStage,
    demoDelayMs,
    demoDisconnected,
    switchDataSource,
    setDemoLedgerStage,
    advanceDemoWorkflow: adapter.sourceMode === 'demo' && adapter.advanceDemoWorkflow ? advanceDemoWorkflow : undefined,
    setDemoDelayMs,
    setDemoDisconnected,
    refreshAll,
    controlTask: adapter.controlTask?.bind(adapter),
    canCreateProject: Boolean(adapter.createProject),
    canCreateTask: Boolean(adapter.createTask),
    canEditProjectTags: Boolean(adapter.updateProjectTags),
    createProject,
    createTask,
    recordManagement,
    readReceipt:adapter.getOperatorInboxDetail?readReceipt:undefined,
    saveSolo:adapter.recordManagement?.setTaskSolo?saveSolo:undefined,
    updateProjectTags,
    pickProjectDirectory,
    startWorkflowForActiveTask,
    armWorkflowForActiveTask,
    disarmWorkflow,
    armedOptions,
    armedWorkBuddyBlocked,
    canConfigureWorkflow,
    workflowDailyView,
    switchWorkflowView,
    interruptActiveWorkflow,
    saveInterruptSupplement,
    resumeInterruptedWorkflow,
    rerunInterruptedWorkflow,
    workflowLaunchError: activeWorkflowLaunchFailure?.message ?? null,
    retryWorkflowLaunch: activeWorkflowLaunchFailure?.retryable ? retryWorkflowLaunch : undefined,
    requirement: activeRequirement,
    updateRequirementDraft,
    confirmActiveRequirement,
    requestRequirementTidy,
    adoptLateRequirement,

    projects,
    projectsLoading,
    projectsError,
    selectedProjectId,
    selectedProject,
    selectProject,

    tasks,
    tasksLoading,
    tasksError,
    selectedTaskId,
    selectedTask,
    selectTask,
    getTaskSessions,
    station: adapter.station,
    delegations:adapter.delegations,
    inboxRefresh,
    team: adapter.team,
    linkedTeam,
    createRequestId,
    onTeamChanged: () => setSyncTick(tick => tick + 1),

    timeline,
    timelineLoading,
    timelineError,
    workflowInfo,
    workflowLoading,
    composerState: currentComposerState, draftRecovery, acceptRecovery,
    modelFocus:mentionedMember,
    setModelFocus,
    updateAttachments,
    supportsParallelDispatch:adapter.supportsParallelDispatch,
    updateDraft,
    togglePin,
    updateCaptureToGoal,
    updateModelChoice,
    sendGroupMessage,
    bridgeTasks,
    bridgeTaskApis: { workbuddy: adapter.workBuddyTasks, 'workbuddy-intl': adapter.workBuddyIntlTasks },
    geminiAssistant: adapter.geminiAssistant,
    geminiAccounts: adapter.geminiAccounts,
    canQuickDispatch: Boolean(adapter.sendQuickDispatch),
    getProjectModelCapabilities,
    updateTaskMemberModel: adapter.updateTaskMemberModel && selectedTask?.memberModels ? updateTaskMemberModel : undefined,
    modelCapabilities: scopedModelProbe?.capabilities ?? null,
    modelCapabilitiesLoading: Boolean(probeScope && !scopedModelProbe),
    modelCapabilitiesError: scopedModelProbe?.error ?? null,
    refreshDispatchModels: probeScope ? refreshDispatchModels : undefined,
    executionRuns,
    awaitingNativeClaim,
    executionRunsLoading,
    executionRunsError,

    projectDrawerOpen,
    setProjectDrawerOpen,
    sidebarWidth,
    setSidebarWidth,
    rightDrawerOpen,
    setRightDrawerOpen,
    rightDrawerTab,
    setRightDrawerTab,
    openOverviewPanel,

    inboxMember,
    selectInboxMember,
    inboxEntries,
    inboxCountsByMember,
    totalInboxCount,
    inboxLoading,
    inboxError,
    selectedHandoffId,
    handoffDetail,
    detailLoading,
    detailError,
    toggleInboxHandoff,
    inboxJumpRefresh,
    openMemberInboxForHandoff,

    evidenceViewer,
    openEvidenceRef,
    closeEvidenceViewer,
  };
}
