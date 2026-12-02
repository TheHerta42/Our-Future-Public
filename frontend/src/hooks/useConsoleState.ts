import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkbench } from './useWorkbench';
import { useTaskInboxes } from './useTaskInboxes';
import { useWorkbenchNotices } from './useWorkbenchNotices';
import {
  HubAdapterError,
  HttpHubAdapter,
  detectLeadingMention,
  type HubDataAdapter,
  type AdapterCallOptions,
  type RecordManagement,
} from '../api/hubAdapter';
import {
  ALL_ASSISTANTS,
  canSendGroupMessage,
  getDispatchRecipient,
  getMemberProfile,
  isAssistantMemberId,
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
  WorkflowInfo,
  WorkflowRoles,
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
  requestId: string;
  text: string;
  recipient?: AssistantMemberId;
  captureToGoal: boolean;
  expectedVersion: string;
  expectedRevision?: number;
  /** undefined 沿用事项设置，null 显式选用客户端默认。 */
  modelChoice?: string | null;
}

export interface ComposerScopeState {
  draft: string;
  captureToGoal: boolean;
  pendingRequest: PendingGroupSend | null;
  sending: boolean;
  error: string | null;
  uncertain: boolean;
  modelChoice?: string | null;
}

export interface UseConsoleStateOptions {
  adapterOverride?: HubDataAdapter;
  initialHubUrl?: string;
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

const STORAGE_KEY = 'our_future_public_console_state_v1';
const SIDEBAR_WIDTH_KEY = 'our_future_public_sidebar_width_v1';
const WORKFLOW_ARM_KEY = 'our_future_public_workflow_arm_v1';
const WORKFLOW_VIEW_KEY = 'our_future_public_workflow_view_v1';
const REQUIREMENT_KEY = 'our_future_public_requirement_v1';
const INBOX_FOCUS_KEY = 'our_future_public_inbox_focus_v1';
export const DEFAULT_SIDEBAR_WIDTH = 504;
export const MIN_SIDEBAR_WIDTH = 240;
export const MAX_SIDEBAR_WIDTH = 680;

export interface WorkflowLaunchOptions {
  roles?: Partial<WorkflowRoles>;
  autoFinalize?: boolean;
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
  disabled?: boolean,
): PersistedConsoleState | null {
  if (disabled || typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedConsoleState>;
    if (parsed.sourceMode !== 'hub') {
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
      task.currentOwner === 'antigravity' ||
      task.currentOwner === 'codex' ||
      task.currentOwner === 'deepseek'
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
  const persistedInitial = useRef<PersistedConsoleState | null>(
    options.adapterOverride
      ? null
      : readPersistedState(disablePersistence),
  ).current;

  const sourceMode: DataSourceMode = 'hub';

  const initialHubUrl =
    options.initialHubUrl ??
    (fromHubLaunch ? '' : undefined) ??
    persistedInitial?.hubUrl ??
    import.meta.env.VITE_HUB_BASE_URL ??
    '';

  const [hubUrl, setHubUrl] = useState<string>(initialHubUrl);
  const [adapter, setAdapter] = useState<HubDataAdapter>(() => options.adapterOverride ?? new HttpHubAdapter(initialHubUrl));
  const getTaskSessions = useMemo(() => adapter.getTaskSessions?.bind(adapter), [adapter]);

  const [health, setHealth] = useState<HubHealthInfo>(() => ({
    sourceMode,
    connectionStatus: 'reconnecting',
    endpointLabel: adapter.endpointLabel,
  }));

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoading, setProjectsLoading] = useState<boolean>(true);
  const [projectsError, setProjectsError] = useState<string | null>(null);

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    persistedInitial?.projectId ?? null,
  );
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [tasksLoading, setTasksLoading] = useState<boolean>(false);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    persistedInitial?.taskId ?? null,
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
  >({});

  // 左侧项目与事项面板默认固定停靠展开（支持拖动边界调节宽度，点击左上角收起），右侧详情面板按需展开
  const initialInboxFocusRef = useRef(readInboxFocus(disablePersistence));
  const [projectDrawerOpen, setProjectDrawerOpen] = useState<boolean>(true);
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
    async (member: AssistantMemberId, options?: AdapterCallOptions): Promise<RunnerModelCapabilities | null> =>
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
  const workbench = useWorkbench(adapter, selectedProjectId, syncTick, health.connectionStatus === 'connected');
  const usesOperatorNotices = useWorkbenchNotices(adapter, selectedProjectId, selectedTaskId, workbench.pendingApprovals,
    refreshOffscreenTask);
  const [approvalAttention, setApprovalAttention] = useState(0);

  const activeProjectIdRef = useRef<string | null>(
    persistedInitial?.projectId ?? null,
  );
  const activeTaskIdRef = useRef<string | null>(
    persistedInitial?.taskId ?? null,
  );
  const activeInboxMemberRef = useRef<MemberId>(
    initialInboxFocusRef.current?.member ?? 'antigravity',
  );
  const activeHandoffIdRef = useRef<string | null>(
    initialInboxFocusRef.current?.handoffId ?? null,
  );
  const handoffDetailRef = useRef<InboxHandoffDetail | null>(null);
  const activeSendsRef = useRef(new Set<string>());
  const activeAdapterRef = useRef(adapter);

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
    if (!fromHubLaunch) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('source')) return;
    url.searchParams.delete('source');
    window.history.replaceState(window.history.state, '', url);
  }, [fromHubLaunch]);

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


  useEffect(() => {
    if (options.adapterOverride) {
      setAdapter(options.adapterOverride);
    }
  }, [options.adapterOverride]);

  const switchDataSource = useCallback(
    (customHubUrl?: string) => {
      abortProjectScopedRequests();

      const rawUrl = (customHubUrl ?? hubUrl).trim();
      const currentOrigin =
        typeof window !== 'undefined' ? window.location.origin : '';
      const normalizedUrl = rawUrl === currentOrigin ? '' : rawUrl;

      if (customHubUrl !== undefined) {
        setHubUrl(normalizedUrl);
      }

      setAdapter(new HttpHubAdapter(normalizedUrl));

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
    [abortProjectScopedRequests, closeEvidenceViewer, hubUrl],
  );

  const refreshAll = useCallback(() => {
    setHealth((prev) => ({ ...prev, connectionStatus: 'reconnecting' }));
    setSyncTick((n) => n + 1);
  }, []);

  // 1. Load Hub Health + Projects list (区分 200 健康 + 401 操作者会话缺失)
  useEffect(() => {
    const controller = new AbortController();
    const reqSeq = ++projectsSeqRef.current;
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
            setHealth(healthInfo);
          }

          setProjectsError(message);
          setProjectsLoading(false);
          return;
        }

        setHealth(healthInfo);
        setProjects(projectResult.data);
        setProjectsLoading(false);

        const currentPid = activeProjectIdRef.current;
        const stillExists =
          currentPid !== null &&
          projectResult.data.some((p) => p.projectId === currentPid);

        if (!stillExists) {
          const firstProject = projectResult.data[0] ?? null;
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
        setProjectsError(
          error instanceof Error ? error.message : '无法读取项目列表。',
        );
        setProjectsLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [adapter, syncTick]);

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
          const nextTask = scopedTasks[0] ?? null;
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
      !adapter.watchPublicTimeline || !timelineSnapshot ||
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
  }, [adapter, selectedProjectId, selectedTaskId, timelineSnapshot]);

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
        closeEvidenceViewer();
      }

      if (handoffId) {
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

  const mentionedMember = detectLeadingMention(currentComposerState.draft);
  const probeScope = useMemo(() => selectedProjectId && selectedTaskId && mentionedMember
    ? { adapter, projectId: selectedProjectId, taskId: selectedTaskId, member: mentionedMember }
    : null, [adapter, selectedProjectId, selectedTaskId, mentionedMember]);
  const [modelProbe, setModelProbe] = useState<{
    scope: NonNullable<typeof probeScope>;
    capabilities: RunnerModelCapabilities | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (!probeScope) return;
    const scope = probeScope;
    const controller = new AbortController();
    const options = { signal: controller.signal };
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
  }, [probeScope, getProjectModelCapabilities]);
  const scopedModelProbe = modelProbe?.scope === probeScope ? modelProbe : null;

  const updateDraft = useCallback(
    (nextDraft: string) => {
      if (!composerScopeKey) return;
      setComposerByScope((prev) => {
        const current = prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
        const shouldInvalidatePending =
          current.pendingRequest !== null &&
          nextDraft.trim() !== current.pendingRequest.text;
        return {
          ...prev,
          [composerScopeKey]: {
            ...current,
            draft: nextDraft,
            modelChoice: detectLeadingMention(current.draft) === detectLeadingMention(nextDraft) ? current.modelChoice : undefined,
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

  const updateModelChoice = useCallback(
    (nextChoice: string | null | undefined) => {
      if (!composerScopeKey) return;
      setComposerByScope((prev) => {
        const current = prev[composerScopeKey] ?? EMPTY_COMPOSER_STATE;
        // 模型选择变化作废未确认发送（避免请求模型与用户意图不一致）
        const shouldInvalidatePending =
          current.pendingRequest !== null &&
          current.pendingRequest.modelChoice !== nextChoice;
        return {
          ...prev,
          [composerScopeKey]: {
            ...current,
            modelChoice: nextChoice,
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
  const pendingModelChanges = useMemo(() => new Map<string, UpdateTaskMemberModelRequest>(), [adapter]);
  const updateTaskMemberModel = useCallback(async (member: AssistantMemberId, model: string | null) => {
    if (!adapter.updateTaskMemberModel || !selectedTask || selectedTask.revision === undefined ||
        activeAdapterRef.current !== adapter || activeProjectIdRef.current !== selectedTask.projectId ||
        activeTaskIdRef.current !== selectedTask.taskId) {
      throw new HubAdapterError('CONFLICT', '请在当前事项中重新选择模型。');
    }
    const { projectId, taskId, revision } = selectedTask;
    const key = JSON.stringify([projectId, taskId, member]);
    let request = pendingModelChanges.get(key);
    if (!request || request.model !== model || request.expectedRevision !== revision) {
      request = { projectId, taskId, member, model, expectedRevision: revision, requestId: createRequestId() };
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
  const { mailboxes, counts: inboxCountsByMember, total: totalInboxCount } =
    useTaskInboxes(adapter, selectedProject, selectedTaskId, syncTick + streamSyncTick);
  const awaitingNativeClaim = nativeRunAwaitingClaim(selectedTask, executionRuns, mailboxes.antigravity.entries);
  const queuedNativeHandoffs = mailboxes.antigravity.entries?.filter(entry =>
    entry.kind === 'assignment' && entry.status === 'queued' && entry.inputVersion === selectedTask?.currentVersion
    && entry.handoffId !== selectedTask?.dispatch?.handoffId).map(entry => entry.handoffId).join(',') ?? '';
  const watchNativeStart = sourceMode === 'hub' && health.connectionStatus === 'connected'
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
    if (!entries || !handoffId || !selectedProject || !selectedTaskId ||
      activeProjectIdRef.current !== selectedProjectId || activeTaskIdRef.current !== selectedTaskId ||
      activeInboxMemberRef.current !== inboxMember || entries.some(entry => entry.handoffId === handoffId)) return;
    activeHandoffIdRef.current = null;
    handoffDetailRef.current = null;
    setSelectedHandoffId(null);
    setHandoffDetail(null);
    setDetailError(null);
  }, [activeMailbox, inboxMember, selectedProject, selectedProjectId, selectedTaskId]);

  const activeTaskKey = selectedTask
    ? `${selectedTask.projectId}::${selectedTask.taskId}`
    : null;
  const armedOptions = activeTaskKey && armedWorkflow?.taskKey === activeTaskKey
    && (!armedWorkflow.scopeKey || armedWorkflow.scopeKey === composerScopeKey)
    && (!armedWorkflow.inputVersion || armedWorkflow.inputVersion === selectedTask?.currentVersion) ? armedWorkflow.options : undefined;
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
        roles: options.roles, autoFinalize: options.autoFinalize, ...(operatorInput && { operatorInput }) });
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

  const sendGroupMessage = useCallback(async (recipient?: AssistantMemberId): Promise<boolean> => {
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
    if (!trimmed || current.sending || activeSendsRef.current.has(scopeKey)) {
      return false;
    }

    if (recipient && (
      !adapter.sendQuickDispatch ||
      !task.allowedActions.includes('quick_dispatch') ||
      !selectedProject?.activeMembers.includes(recipient) ||
      detectLeadingMention(trimmed) !== recipient
    )) return false;
    if (current.uncertain && current.pendingRequest?.recipient !== recipient) return false;

    const effectiveCapture = !recipient && task.supportsGoalCapture && current.captureToGoal;

    // 相同发送方式、草稿、收录选项和模型选择的重试沿用原编号。
    const canReusePending =
      current.pendingRequest !== null &&
      current.pendingRequest.text === trimmed &&
      current.pendingRequest.recipient === recipient &&
      current.pendingRequest.captureToGoal === effectiveCapture &&
      current.pendingRequest.modelChoice === (recipient ? current.modelChoice : undefined);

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
        };

    activeSendsRef.current.add(scopeKey);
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
      if (recipient && adapter.sendQuickDispatch) {
        await adapter.sendQuickDispatch({
          ...request, kind: 'quick_dispatch', recipient,
          ...(pendingRequest.modelChoice !== undefined && { requestedModel: pendingRequest.modelChoice }),
        });
      } else {
        await adapter.sendPublicGroupMessage({
          ...request, kind: 'group', captureToGoal: effectiveCapture ? true : undefined,
        });
      }

      setComposerByScope((prev) => ({
        ...prev,
        [scopeKey]: {
          ...(prev[scopeKey] ?? EMPTY_COMPOSER_STATE),
          draft: '',
          modelChoice: undefined,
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
      if (armAtSend && armAtSend === armedWorkflowRef.current && armAtSend.taskKey === activeTaskKey
        && (!armAtSend.scopeKey || armAtSend.scopeKey === scopeKey) && canConfigureWorkflow
        && (!armAtSend.inputVersion || armAtSend.inputVersion === pendingRequest.expectedVersion)
        && activeAdapterRef.current === adapter) {
        persistArmedWorkflow(null);
        void submitWorkflowLaunch({ projectId, taskId, requestId: createRequestId(),
          expectedVersion: pendingRequest.expectedVersion, options: armAtSend.options });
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
  }, [activeTaskKey, adapter, canConfigureWorkflow, composerByScope, hubUrl, persistArmedWorkflow, selectedProject, selectedTask, sourceMode, submitWorkflowLaunch]);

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
    async (request: CreateTaskRequest): Promise<TaskSummary> => {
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
      setTimeline([]);
      setTimelineLoading(true);
      setWorkflowInfo(null);
      setSyncTick((n) => n + 1);
      return created;
    },
    [adapter],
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
    const candidates = timeline.filter((event, index) => {
      if (pending.eventId && index <= anchorIndex) return false;
      if (event.sender !== ownerId) return false;
      if (event.eventType !== 'message' &&
        !(event.eventType === 'receipt' && pending.handoffId && event.handoffId === pending.handoffId)) return false;
      if (event.eventId === current.lastTidyDraftEventId) return false;
      if (!event.summary.includes('整理稿')) return false;
      return event.summary.trim().length > 0;
    });
    const latest = candidates[candidates.length - 1];
    if (!latest) return;

    setRequirements((prev) => {
      const state = prev[activeTaskKey];
      if (!state) return prev;
      return {
        ...prev,
        [activeTaskKey]: {
          ...receiveTidyDraft(state, latest.summary),
          lastTidyDraftEventId: latest.eventId,
        },
      };
    });
  }, [activeTaskKey, requirements, selectedTask, timeline]);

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
    if (!isAssistantMemberId(recipient) || !selectedProject?.activeMembers.includes(recipient)) {
      throw new HubAdapterError('HTTP_ERROR', '请选择项目中的助手来整理需求。');
    }
    if (!activeRequirement.draftText.trim()) throw new HubAdapterError('HTTP_ERROR', '请先填写需求草稿。');
    if (!adapter.sendQuickDispatch || !selectedTask.allowedActions.includes('quick_dispatch')) {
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
      receipt = await adapter.sendQuickDispatch(request);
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
  }, [activeRequirement, activeTaskKey, adapter, hubUrl, selectedProject, selectedTask, sourceMode]);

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
        roles: opts.roles,
        autoFinalize: opts.autoFinalize,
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

  // 1b. Load per-assistant connection telemetry when supported by Hub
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

  // 聚合「我 ↔ 本机 Hub ↔ 三助手」连接情况：优先使用后端上报，缺失时诚实推断，绝不伪造在线状态
  const memberConnections = useMemo<MemberConnectionInfo[]>(() => {
    if (health.connectionStatus === 'disconnected') {
      return ALL_ASSISTANTS.map((memberId) => ({
        memberId,
        state: 'disconnected',
        channelLabel: 'Hub 已断开',
        detail: `本机 Hub 当前不可达，暂无法连接${getMemberProfile(memberId).name}。`,
        inferred: true,
      }));
    }
    if (health.connectionStatus === 'auth_required') {
      return ALL_ASSISTANTS.map((memberId) => ({
        memberId,
        state: 'auth_required',
        channelLabel: '需建立会话 (401)',
        detail: '请先通过本机 Hub 启动链接建立操作者会话后再检测助手连接。',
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
        (evt.sender === 'codex' ||
          evt.sender === 'antigravity' ||
          evt.sender === 'deepseek')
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

    return ALL_ASSISTANTS.map((memberId) => {
      const profile = getMemberProfile(memberId);
      const fromServer = reportedById.get(memberId);

      if (authBlockedMember === memberId && dispatchIssue) {
        return {
          memberId,
          state: 'auth_required',
          channelLabel: fromServer?.channelLabel ?? '自动执行器',
          detail: `请检查 ${profile.engineLabel} 的账号登录或模型凭证（交接 ${dispatchIssue.handoffId}）。`,
          lastSeenAt: dispatchIssue.attemptedAt,
          inferred: !fromServer,
        };
      }

      if (fromServer) {
        return fromServer;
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
        channelLabel: 'Hub 暂未上报心跳',
        detail: `本机 Hub 已连通，但暂未提供 ${profile.name}的实时在线心跳；待后端接入 /api/v1/system/members 后自动显示真实状态。`,
        inferred: true,
      };
    });
  }, [
    health.connectionStatus,
    health.members,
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
    switchDataSource,
    refreshAll,
    controlTask: adapter.controlTask?.bind(adapter),
    canCreateProject: Boolean(adapter.createProject),
    canCreateTask: Boolean(adapter.createTask),
    canEditProjectTags: Boolean(adapter.updateProjectTags),
    createProject,
    createTask,
    recordManagement,
    updateProjectTags,
    pickProjectDirectory,
    startWorkflowForActiveTask,
    armWorkflowForActiveTask,
    disarmWorkflow,
    armedOptions,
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

    timeline,
    timelineLoading,
    timelineError,
    workflowInfo,
    workflowLoading,
    composerState: currentComposerState,
    updateDraft,
    updateCaptureToGoal,
    updateModelChoice,
    sendGroupMessage,
    canQuickDispatch: Boolean(adapter.sendQuickDispatch),
    getProjectModelCapabilities,
    updateTaskMemberModel: adapter.updateTaskMemberModel && selectedTask?.memberModels ? updateTaskMemberModel : undefined,
    modelCapabilities: scopedModelProbe?.capabilities ?? null,
    modelCapabilitiesLoading: Boolean(probeScope && !scopedModelProbe),
    modelCapabilitiesError: scopedModelProbe?.error ?? null,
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
    openMemberInboxForHandoff,

    evidenceViewer,
    openEvidenceRef,
    closeEvidenceViewer,
  };
}
