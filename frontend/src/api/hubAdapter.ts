import {readCard,readDelegations, type DelegationApi, type GeminiSavedReply} from './delegations';
import { readStation, type StationApi } from './station';
import { DEFAULT_WORKFLOW_ROLES, getMemberProfile, isAssistantMemberId, isWorkBuddyMember, WORKFLOW_STAGES } from '../constants/members';
import { buildDemoDataset } from '../mocks/demoData';
import { readWorkBuddyInvitation, readWorkBuddyState, type WorkBuddyPairingApi } from './workBuddyPairing';
import { readWorkBuddyTask, readPreview, type WorkBuddyReadback, type WorkBuddyTaskApi } from './workBuddyTask';
import { readGeminiJobs, type GeminiAssistantApi } from './geminiAssistant';
import { conversationRoute, firstAddress } from '../lib/conversationRoute';
import { readGeminiAccountsSnapshot, type GeminiAccountsApi } from './geminiAccounts';
import { readTeamReadiness, readTeamView, teamPath, type TeamApi, readRosters, rosterPath } from './team';
import type {
  AssistantMemberId,
  WorkBuddyMember,
  AuthorizedEvidencePayload,
  CapturedGoalEntry,
  CreateProjectRequest,
  CreateTaskRequest,
  CreateWorkspaceRequest,
  DataSourceMode,
  DemoLedgerStage,
  DirectoryPickResult,
  ExecutionPermissionsRequest,
  ExecutionPermissionsSnapshot,
  EvidenceRef,
  HubHealthInfo,
  InboxEntrySummary,
  InboxHandoffDetail,
  MemberConnectionInfo,
  OperatorNotice,
  ProjectConnections,
  ProjectSummary,
  ProjectTestCommand,
  PublicTimelineEvent,
  QuickDispatchRequest,
  ReceiptOutcome,
  ReceiptTransition,
  RunnerModelCapabilities,
  SendGroupMessageRequest,
  SendGroupMessageResult,
  TaskControlRequest,
  TaskSessionReference,
  TaskSummary,
  UpdateTaskMemberModelRequest,
  WorkbenchApproval,
  WorkbenchApprovalDecision,
  WorkflowInfo,
  WorkflowAssistance,
  WorkflowRequirement,
  WorkflowStageId,
  WorkspaceSummary,
} from '../types/hub';
import {
  normalizeEvidencePayload,
  normalizeExecutionRunList,
  normalizeInboxDetail,
  normalizeInboxList,
  normalizeMemberConnections,
  normalizeProject,
  normalizeProjectConnections,
  normalizeProjectList,
  normalizeRunnerCapabilities,
  normalizeSendMessageResult,
  normalizeTask,
  normalizeTaskList,
  normalizeTimelineEvent,
  normalizeTimelineList,
  normalizeWorkbenchApprovals,
  normalizeWorkflowInfo,
  normalizeWorkspace,
  normalizeWorkspaceList,
} from './normalize';

export type HubErrorCode =
  | 'DISCONNECTED'
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'ABORTED'
  | 'NOT_FOUND'
  | 'EVIDENCE_UNAVAILABLE'
  | 'INVALID_RESPONSE'
  | 'HTTP_ERROR';

export class HubAdapterError extends Error {
  readonly code: HubErrorCode;
  readonly status?: number;
  readonly serverCode?: string;
  readonly current?: Record<string, unknown>;

  constructor(
    code: HubErrorCode,
    message: string,
    extra?: { status?: number; serverCode?: string; current?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'HubAdapterError';
    this.code = code;
    this.status = extra?.status;
    this.serverCode = extra?.serverCode;
    this.current = extra?.current;
  }
}

export interface AdapterCallOptions {
  signal?: AbortSignal;
}

export interface ModelCapabilityOptions extends AdapterCallOptions {
  refresh?: boolean;
  geminiSlot?: 'edge' | 'chrome';
}

export interface RecordManagement {
  listArchivedProjects(options?: AdapterCallOptions): Promise<ProjectSummary[]>;
  listArchivedTasks(projectId: string, options?: AdapterCallOptions): Promise<TaskSummary[]>;
  editProject(project: ProjectSummary, changes: { title: string; description: string;excludedMembers?:AssistantMemberId[] }): Promise<ProjectSummary>;
  setProjectArchived(project: ProjectSummary, archived: boolean): Promise<ProjectSummary>;
  editTask(task: TaskSummary, title: string): Promise<TaskSummary>;
  setTaskSolo?(task:TaskSummary,scope:import('../types/hub').SoloScope|null):Promise<TaskSummary>;
  setTaskArchived(task: TaskSummary, archived: boolean): Promise<TaskSummary>;
  setGoal(task: TaskSummary, goal: string | null): Promise<TaskSummary>;
}

/** 收件箱查询必须带上事项维度，确保 (projectId, taskId, recipient) 强隔离。 */
export interface InboxScopeOptions extends AdapterCallOptions {
  taskId?: string;
}

export interface HubDataAdapter {
  readonly sourceMode: DataSourceMode;
  readonly endpointLabel: string;
  readonly recordManagement?: RecordManagement;
  readonly station?: StationApi;
  readonly delegations?: DelegationApi;
  readonly workBuddyPairing?: WorkBuddyPairingApi;
  readonly workBuddyTasks?: WorkBuddyTaskApi;
  readonly workBuddyIntlPairing?: WorkBuddyPairingApi;
  readonly workBuddyIntlTasks?: WorkBuddyTaskApi;
  readonly geminiAssistant?: GeminiAssistantApi;
  readonly supportsParallelDispatch?: boolean;
  readonly geminiAccounts?: GeminiAccountsApi;
  readonly team?: TeamApi;
  checkHealth(options?: AdapterCallOptions): Promise<HubHealthInfo>;
  listMemberConnections?(
    options?: AdapterCallOptions,
  ): Promise<MemberConnectionInfo[] | null>;
  listProjects(options?: AdapterCallOptions): Promise<ProjectSummary[]>;
  createProject?(
    request: CreateProjectRequest,
    options?: AdapterCallOptions,
  ): Promise<ProjectSummary>;
  listWorkspaces?(options?: AdapterCallOptions): Promise<WorkspaceSummary[] | null>;
  createWorkspace?(request: CreateWorkspaceRequest, options?: AdapterCallOptions): Promise<WorkspaceSummary>;
  renameWorkspace?(workspaceId: string, name: string, options?: AdapterCallOptions): Promise<WorkspaceSummary>;
  updateProjectTags?(
    projectId: string,
    tags: string[],
    options?: AdapterCallOptions,
  ): Promise<string[]>;
  pickDirectory?(
    options?: AdapterCallOptions & { initialPath?: string; kind?: 'file' | 'directory' },
  ): Promise<DirectoryPickResult | null>;
  listProjectTestCommands?(projectId: string, options?: AdapterCallOptions): Promise<ProjectTestCommand[]>;
  getExecutionPermissions?(projectId: string, taskId: string, options?: AdapterCallOptions): Promise<ExecutionPermissionsSnapshot>;
  addExecutionPermissions?(projectId: string, taskId: string, request: ExecutionPermissionsRequest): Promise<ExecutionPermissionsSnapshot>;
  revokeExecutionPermission?(projectId: string, taskId: string, id: string): Promise<ExecutionPermissionsSnapshot>;
  getProjectConnections?(projectId: string, options?: AdapterCallOptions): Promise<ProjectConnections>;
  associateProject?(projectId: string, directory?: string): Promise<ProjectConnections>;
  confirmProjectConnection?(projectId: string, member: AssistantMemberId): Promise<ProjectConnections>;
  connectProjectDirectory?(projectId: string, directory: string, expectedDirectory: string | null): Promise<ProjectConnections>;
  authorizeProjectDirectory?(projectId: string, member: AssistantMemberId, expectedDirectory: string): Promise<ProjectConnections>;
  listWorkbenchApprovals?(options?: AdapterCallOptions): Promise<WorkbenchApproval[]>;
  decideWorkbenchApproval?(id: string, decision: WorkbenchApprovalDecision): Promise<void>;
  listProjectTasks(
    projectId: string,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary[]>;
  createTask?(
    request: CreateTaskRequest,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary>;
  updateTaskMemberModel?(request: UpdateTaskMemberModelRequest): Promise<TaskSummary>;
  /** 操作者确认「整理我的需求」后，把目标写回当前事项 */
  updateTaskGoal?(
    projectId: string,
    taskId: string,
    goal: string,
    options?: AdapterCallOptions & { expectedRevision?: number },
  ): Promise<TaskSummary>;
  getWorkflow?(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<WorkflowInfo | null>;
  advanceDemoWorkflow?(projectId: string, taskId: string): void;
  getPublicTimeline(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<PublicTimelineEvent[]>;
  getTaskSessions?(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<TaskSessionReference[]>;
  watchPublicTimeline?(
    projectId: string,
    taskId: string,
    afterEventId: string | undefined,
    onEvent: (event: PublicTimelineEvent) => void,
  ): () => void;
  watchOperatorNotices?(onNotice: (notice: OperatorNotice) => void, onUnavailable: () => void): () => void;
  listMemberInbox(
    projectId: string,
    recipient: AssistantMemberId,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]>;
  getInboxHandoffDetail(
    projectId: string,
    recipient: AssistantMemberId,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail>;
  /** 操作者「我的收件箱」：只包含需要操作者核对的结果回执 */
  listOperatorInbox?(
    projectId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]>;
  getOperatorInboxDetail?(
    projectId: string,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail>;
  openEvidence(
    projectId: string,
    evidenceId: string,
    options?: AdapterCallOptions,
  ): Promise<AuthorizedEvidencePayload>;
  sendPublicGroupMessage(
    request: SendGroupMessageRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult>;
  sendQuickDispatch?(
    request: QuickDispatchRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult>;
  controlTask?(request: TaskControlRequest): Promise<void>;
  /** 逐次运行的安全公开结构（请求/生效模型、来源、状态与错误码） */
  listExecutionRuns?(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<import('../types/hub').ExecutionRun[]>;
  getProjectModelCapabilities?(
    projectId: string,
    member: AssistantMemberId,
    options?: ModelCapabilityOptions,
  ): Promise<RunnerModelCapabilities | null>;
  /** 旧接口按事项查询Antigravity的模型能力。 */
  getRunnerModelCapabilities?(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<import('../types/hub').RunnerModelCapabilities | null>;
}

export interface MockHubAdapterConfig {
  ledgerStage: DemoLedgerStage;
  delayMs: number;
  disconnected: boolean;
}

export function detectLeadingMention(text: string): AssistantMemberId | null {
  return conversationRoute(text).members[0] ?? firstAddress(text);
}

const LOCAL_PROJECT_TAGS_KEY = 'our_future_project_tags_v1';

function readLocalProjectTags(): Record<string, string[]> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(LOCAL_PROJECT_TAGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string[]> = Object.create(null);
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        result[k] = v
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeLocalProjectTags(projectId: string, tags?: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    const map: Record<string, string[]> = Object.assign(Object.create(null), readLocalProjectTags());
    if (tags === undefined) delete map[projectId];
    else map[projectId] = tags;
    window.localStorage.setItem(LOCAL_PROJECT_TAGS_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new HubAdapterError('ABORTED', '请求已取消'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new HubAdapterError('ABORTED', '请求已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 本地样例数据适配器：支持新建项目、新建日常事项、日常升级六步工作流，
 * 并与真实 Hub 共用 kind: "group" 请求与 requestId 幂等语义。
 */
export class MockHubAdapter implements HubDataAdapter {
  readonly sourceMode = 'demo' as const;
  readonly endpointLabel = '本地样例适配器（Demo Fixture）';
  private config: MockHubAdapterConfig;
  private customProjects: ProjectSummary[] = [];
  private customTagsByProject = new Map<string, string[]>();
  private customTasksByProject = new Map<string, TaskSummary[]>();
  private taskModelUpdates = new Map<string, Pick<TaskSummary, 'memberModels' | 'memberEfforts' | 'revision'>>();
  private modelUpdateReceipts = new Map<string, UpdateTaskMemberModelRequest>();
  private workflowsByTask = new Map<string, WorkflowInfo>();
  private workflowControls = new Map<string, string>();
  private workflowHandoffs = new Map<string, InboxHandoffDetail>();
  private workflowArtifacts = new Map<string, AuthorizedEvidencePayload>();
  private deferredDemoMessages = new Map<string, string>();
  private appendedEventsByTask = new Map<string, PublicTimelineEvent[]>();
  private capturedGoalsByTask = new Map<string, CapturedGoalEntry[]>();
  private goalByTask = new Map<string, string>();
  private sentByRequestId = new Map<
    string,
    { fingerprint: string; result: SendGroupMessageResult }
  >();

  constructor(initialConfig: Partial<MockHubAdapterConfig> = {}) {
    this.config = {
      ledgerStage: initialConfig.ledgerStage ?? 'queued',
      delayMs: initialConfig.delayMs ?? 0,
      disconnected: initialConfig.disconnected ?? false,
    };
  }

  updateConfig(patch: Partial<MockHubAdapterConfig>): void {
    this.config = { ...this.config, ...patch };
  }

  getConfig(): MockHubAdapterConfig {
    return { ...this.config };
  }

  private async guardRequest(options?: AdapterCallOptions): Promise<void> {
    await waitWithAbort(this.config.delayMs, options?.signal);
    if (options?.signal?.aborted) {
      throw new HubAdapterError('ABORTED', '请求已取消');
    }
    if (this.config.disconnected) {
      throw new HubAdapterError(
        'DISCONNECTED',
        '当前处于模拟 Hub 断线状态，未能确认最新数据。请恢复连接后重新刷新。',
      );
    }
  }

  async checkHealth(options?: AdapterCallOptions): Promise<HubHealthInfo> {
    await waitWithAbort(Math.min(this.config.delayMs, 150), options?.signal);
    if (this.config.disconnected) {
      return {
        sourceMode: 'demo',
        connectionStatus: 'disconnected',
        endpointLabel: '本地样例适配器（已模拟断开）',
        errorMessage: '模拟 Hub 连接已断开，未确认操作不会显示成功。',
      };
    }
    return {
      sourceMode: 'demo',
      connectionStatus: 'connected',
      endpointLabel: this.endpointLabel,
      hubVersion: 'demo-batch-1.3',
      lastSyncedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
  }

  async listMemberConnections(
    options?: AdapterCallOptions,
  ): Promise<MemberConnectionInfo[]> {
    await waitWithAbort(Math.min(this.config.delayMs, 120), options?.signal);
    const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (this.config.disconnected) {
      return [
        {
          memberId: 'codex',
          state: 'disconnected',
          channelLabel: '样例通道（已断开）',
          detail: '当前处于模拟 Hub 断线状态，暂无法与Codex通信。',
        },
        {
          memberId: 'antigravity',
          state: 'disconnected',
          channelLabel: '样例通道（已断开）',
          detail: '当前处于模拟 Hub 断线状态，暂无法与Antigravity通信。',
        },
        {
          memberId: 'deepseek',
          state: 'disconnected',
          channelLabel: '样例通道（已断开）',
          detail: '当前处于模拟 Hub 断线状态，暂无法与DeepSeek通信。',
        },
      ];
    }
    return [
      {
        memberId: 'codex',
        state: 'connected',
        channelLabel: 'MCP 持久通道（样例）',
        detail:
          this.config.ledgerStage === 'completed'
            ? '在线 · 正在复核Antigravity提交的核账回执'
            : '在线待命 · 可随时发起规划、交办与终审',
        lastSeenAt: nowTime,
      },
      {
        memberId: 'antigravity',
        state: this.config.ledgerStage === 'queued' ? 'working' : 'connected',
        channelLabel: '自动执行器 ACP（样例）',
        detail:
          this.config.ledgerStage === 'queued'
            ? '工作中 · 正在逐笔核对 ledger-v1.csv 金额明细'
            : '在线待命 · 已回传复核结论（12 + 18 = 30）',
        lastSeenAt: nowTime,
      },
      {
        memberId: 'deepseek',
        state: 'connected',
        channelLabel: 'MCP 持久通道（样例）',
        detail: '在线待命 · 参与周报整理与文档草稿协作',
        lastSeenAt: nowTime,
      },
    ];
  }

  async listProjects(options?: AdapterCallOptions): Promise<ProjectSummary[]> {
    await this.guardRequest(options);
    const base = buildDemoDataset(this.config.ledgerStage).projects;
    const merged = [...base, ...this.customProjects].map((project) => {
      const extraTasks = this.customTasksByProject.get(project.projectId) ?? [];
      const overrideTags = this.customTagsByProject.get(project.projectId);
      return {
        ...project,
        tags: overrideTags ? [...overrideTags] : [...project.tags],
        taskCount: project.taskCount + extraTasks.length,
      };
    });
    return structuredClone(merged);
  }

  async updateProjectTags(
    projectId: string,
    tags: string[],
    options?: AdapterCallOptions,
  ): Promise<string[]> {
    await this.guardRequest(options);
    const cleaned = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
    this.customTagsByProject.set(projectId, cleaned);
    return [...cleaned];
  }

  async createProject(
    request: CreateProjectRequest,
    options?: AdapterCallOptions,
  ): Promise<ProjectSummary> {
    await this.guardRequest(options);
    const projectId = request.projectId.trim();
    const title = request.title.trim();
    if (!projectId || !/^[A-Za-z0-9._-]+$/.test(projectId)) {
      throw new HubAdapterError(
        'HTTP_ERROR',
        '项目编号请使用字母、数字、连字符或下划线（如 q4-audit）。',
        { status: 400 },
      );
    }
    if (!title) {
      throw new HubAdapterError('HTTP_ERROR', '请填写项目名称。', {
        status: 400,
      });
    }
    const existingAll = [
      ...buildDemoDataset(this.config.ledgerStage).projects,
      ...this.customProjects,
    ];
    if (existingAll.some((p) => p.projectId === projectId)) {
      throw new HubAdapterError(
        'CONFLICT',
        `项目编号 ${projectId} 已存在，请换一个编号。`,
        { status: 409 },
      );
    }
    const created: ProjectSummary = {
      projectId,
      title,
      description: request.description?.trim() || '新建本地协作项目。',
      ...(request.workspaceId && { workspaceId: request.workspaceId }),
      workspaceLabel: request.workspaceLabel?.trim() ?? '',
      tags:
        request.tags && request.tags.length > 0
          ? [...new Set(request.tags.map((t) => t.trim()).filter(Boolean))]
          : ['未分类'],
      taskCount: 0,
      activeMembers:
        request.members.length > 0
          ? [...new Set(request.members)]
          : ['codex', 'antigravity', 'deepseek', 'gemini'],
      updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
    this.customProjects.push(created);
    return structuredClone(created);
  }

  async listProjectTasks(
    projectId: string,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary[]> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const baseTasks = structuredClone(dataset.tasksByProject[projectId] ?? []);
    const customTasks = structuredClone(
      this.customTasksByProject.get(projectId) ?? [],
    );
    return [...baseTasks, ...customTasks].map((task) => this.mockTaskSummary(task));
  }

  private mockTaskSummary(task: TaskSummary): TaskSummary {
    const key = `${task.projectId}::${task.taskId}`;
    const settings = this.taskModelUpdates.get(key);
    const base = {
      ...task,
      memberModels: { ...(settings?.memberModels ?? task.memberModels) },
      memberEfforts: { ...(settings?.memberEfforts ?? task.memberEfforts) },
      revision: settings?.revision ?? task.revision ?? 1,
    };
    const capturedGoals = structuredClone(this.capturedGoalsByTask.get(key) ?? []);
    const goal = this.goalByTask.get(key) ?? task.goal;
    const workflow = this.workflowsByTask.get(key);
    if (workflow) {
      return {
        ...base,
        goal,
        mode: 'workflow',
        currentOwner: workflow.step ? workflow.roles[workflow.step] : task.currentOwner,
        participants: [...new Set(Object.values(workflow.roles))],
        allowedActions: task.allowedActions.filter((action) => action !== 'start_workflow'),
        capturedGoals,
      };
    }
    return { ...base, goal, capturedGoals };
  }

  async updateTaskMemberModel(request: UpdateTaskMemberModelRequest): Promise<TaskSummary> {
    const key = `${request.projectId}::${request.taskId}`;
    const receiptKey = `${request.projectId}::${request.requestId}`;
    const task = (await this.listProjectTasks(request.projectId)).find(row => row.taskId === request.taskId);
    if (!task) throw new HubAdapterError('NOT_FOUND', '事项不存在。', { status: 404 });
    const existing = this.modelUpdateReceipts.get(receiptKey);
    if (existing) {
      if (existing.taskId !== request.taskId || existing.member !== request.member ||
          existing.model !== request.model || existing.effort !== request.effort || existing.expectedRevision !== request.expectedRevision) {
        throw new HubAdapterError('CONFLICT', '本次请求已用于其他模型设置。', { status: 409 });
      }
      const latest = this.mockTaskSummary(task);
      if ((latest.memberModels?.[request.member] ?? null) !== request.model ||
          (request.effort !== undefined && (latest.memberEfforts?.[request.member] ?? null) !== request.effort)) {
        throw new HubAdapterError('CONFLICT', '成员模型已再次更新，请确认当前设置后重试。', { status: 409 });
      }
      return latest;
    }
    const lastUpdate = this.taskModelUpdates.get(key);
    const revision = lastUpdate?.revision ?? task.revision;
    if (revision !== request.expectedRevision) throw new HubAdapterError('CONFLICT', '事项已更新，请刷新后重试。', { status: 409 });
    const memberModels = { ...(lastUpdate?.memberModels ?? task.memberModels) };
    this.modelUpdateReceipts.set(receiptKey, { ...request });
    const memberEfforts = { ...(lastUpdate?.memberEfforts ?? task.memberEfforts) };
    const changed = (memberModels[request.member] ?? null) !== request.model;
    if (!changed && (request.effort === undefined || (memberEfforts[request.member] ?? null) === request.effort)) {
      return this.mockTaskSummary(task);
    }
    if (request.effort) memberEfforts[request.member] = request.effort;
    else if (changed || request.effort === null) delete memberEfforts[request.member];
    if (request.model === null) delete memberModels[request.member];
    else memberModels[request.member] = request.model;
    const settings = {memberModels, memberEfforts, revision: revision + 1};
    this.taskModelUpdates.set(key, settings);
    const updated = { ...task, ...settings };
    return structuredClone(updated);
  }

  async createTask(
    request: CreateTaskRequest,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary> {
    await this.guardRequest(options);
    const projectId = request.projectId.trim();
    const taskId = request.taskId.trim();
    const title = request.title.trim();
    const goal = request.goal.trim();
    if (!taskId || !/^[A-Za-z0-9._-]+$/.test(taskId)) {
      throw new HubAdapterError(
        'HTTP_ERROR',
        '事项编号请使用字母、数字、连字符或下划线。',
        { status: 400 },
      );
    }
    if (!title) {
      throw new HubAdapterError('HTTP_ERROR', '请填写事项名称。', {
        status: 400,
      });
    }
    const existing = await this.listProjectTasks(projectId, options);
    if (existing.some((t) => t.taskId === taskId)) {
      throw new HubAdapterError(
        'CONFLICT',
        `当前项目已存在事项编号 ${taskId}。`,
        { status: 409 },
      );
    }
    const owner = request.currentOwner ?? request.initiator ?? 'user';
    const participants: AssistantMemberId[] =
      isAssistantMemberId(owner)
        ? [owner]
        : ['codex', 'antigravity'];
    const created: TaskSummary = {
      projectId,
      taskId,
      title,
      goal,
      memberModels: { ...request.memberModels },
      memberEfforts: { ...request.memberEfforts },
      geminiSlot: request.geminiSlot,
      capturedGoals: [],
      supportsGoalCapture: true,
      mode: 'daily',
      status: 'queued',
      initiator: request.initiator ?? 'user',
      currentOwner: owner,
      resultRecipient: request.initiator ?? 'user',
      participants,
      currentVersion: request.inputVersion ?? 'v1',
      revision: 1,
      allowedActions: [
        'refresh',
        'open_inbox',
        'send_group_message',
        'capture_goal',
        'start_workflow',
      ],
      updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
    const list = this.customTasksByProject.get(projectId) ?? [];
    this.customTasksByProject.set(projectId, [...list, created]);
    if (request.workflow) {
      this.startMockWorkflow({ projectId, taskId, expectedVersion: created.currentVersion,
        requestId: taskId, ...request.workflow });
    }
    return structuredClone(this.mockTaskSummary(created));
  }

  async updateTaskGoal(
    projectId: string,
    taskId: string,
    goal: string,
    options?: AdapterCallOptions & { expectedRevision?: number },
  ): Promise<TaskSummary> {
    await this.guardRequest(options);
    const trimmed = goal.trim();
    if (!trimmed) {
      throw new HubAdapterError('HTTP_ERROR', '目标不能为空。', { status: 400 });
    }
    const tasks = await this.listProjectTasks(projectId, options);
    const task = tasks.find((item) => item.taskId === taskId);
    if (!task) {
      throw new HubAdapterError('NOT_FOUND', '事项不存在。', { status: 404 });
    }
    if (options?.expectedRevision !== undefined && task.revision !== options.expectedRevision) {
      throw new HubAdapterError('CONFLICT', '事项已更新，请核对后重试。', { status: 409 });
    }
    this.goalByTask.set(`${projectId}::${taskId}`, trimmed);
    const custom = this.customTasksByProject.get(projectId) ?? [];
    this.customTasksByProject.set(
      projectId,
      custom.map((item) =>
        item.taskId === taskId ? { ...item, goal: trimmed } : item,
      ),
    );
    return structuredClone({ ...task, goal: trimmed });
  }

  async getWorkflow(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<WorkflowInfo | null> {
    await this.guardRequest(options);
    const wf = this.workflowsByTask.get(`${projectId}::${taskId}`);
    return wf ? structuredClone(wf) : null;
  }

  async getPublicTimeline(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<PublicTimelineEvent[]> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const key = `${projectId}::${taskId}`;
    const baseEvents = dataset.timelineByTaskKey[key] ?? [];
    const userEvents = this.appendedEventsByTask.get(key) ?? [];
    const requirements = this.workflowsByTask.get(key)?.requirements ?? [];
    return structuredClone([...baseEvents, ...userEvents].map(event => {
      const match = requirements.find(requirement => requirement.messageEventId === event.eventId);
      const deferredMessageId = this.deferredDemoMessages.get(`${key}::${event.eventId}`);
      return { ...event, deferredMessageId, ...(match && { workflowRequirement: {
        requirementId: match.requirementId, status: match.status, handoffId: match.handoffId,
      } }) };
    }));
  }

  async listMemberInbox(
    projectId: string,
    recipient: AssistantMemberId,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const details = [...Object.values(dataset.handoffDetailsByKey), ...this.workflowHandoffs.values()];
    const directed = details.filter(handoff => handoff.projectId === projectId &&
      (handoff.recipient === recipient || handoff.receipt?.deliverTo === recipient));
    const originals = dataset.inboxByProjectAndMember[`${projectId}::${recipient}`] ?? [];
    const entries: InboxEntrySummary[] = [
      ...originals.filter(entry => !directed.some(handoff => handoff.handoffId === entry.handoffId)),
      ...directed.map(handoff => ({ ...handoff, ...originals.find(entry => entry.handoffId === handoff.handoffId),
        assignedTo: handoff.recipient, recipient, kind: handoff.recipient === recipient ? handoff.kind : 'notice' as const,
        submittedAt: handoff.receipt?.submittedAt, deliverTo: handoff.receipt?.deliverTo,
        taskTitle: originals.find(entry => entry.handoffId === handoff.handoffId)?.taskTitle ?? handoff.taskId, evidenceCount: handoff.evidence.length,
        hasAccess: true, receiptPreview: handoff.receipt?.memberId && handoff.receipt.handoffMessage
          ? { ...handoff.receipt, stage: handoff.receipt.stage ?? null, memberId: handoff.receipt.memberId,
              handoffMessage: handoff.receipt.handoffMessage } : undefined,
      })),
    ];
    return structuredClone(
      options?.taskId
        ? entries.filter(
            (entry) =>
              entry.projectId === projectId && entry.taskId === options.taskId,
          )
        : entries,
    );
  }

  async getInboxHandoffDetail(
    projectId: string,
    recipient: AssistantMemberId,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const detail = this.workflowHandoffs.get(handoffId)
      ?? Object.values(dataset.handoffDetailsByKey).find(item => item.projectId === projectId && item.handoffId === handoffId);
    if (!detail || detail.projectId !== projectId || (detail.recipient !== recipient && detail.receipt?.deliverTo !== recipient) ||
        (options?.taskId && detail.taskId !== options.taskId)) {
      throw new HubAdapterError(
        'NOT_FOUND',
        `在当前事项中未找到对应交接详情（${handoffId}）。`,
        { status: 404 },
      );
    }
    return structuredClone({
      ...detail,
      assignedTo: detail.recipient, recipient,
      requirements: this.workflowsByTask.get(`${projectId}::${detail.taskId}`)?.requirements
        ?.filter(requirement => requirement.handoffId === handoffId),
      evidence: detail.evidence.map((ev) => ({
        ...ev,
        authorization: ev.authorization ?? {
          subject: 'user' as const,
          actions: ['read'],
          taskId: detail.taskId,
          granted: ev.accessStatus === 'authorized',
        },
      })),
    });
  }

  async listOperatorInbox(
    projectId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const tasks = [
      ...(dataset.tasksByProject[projectId] ?? []),
      ...(this.customTasksByProject.get(projectId) ?? []),
    ];
    const entries: InboxEntrySummary[] = [];
    for (const detail of [...Object.values(dataset.handoffDetailsByKey), ...this.workflowHandoffs.values()]) {
      if (detail.projectId !== projectId || !detail.receipt) continue;
      // 只有真正交回操作者的回执才进入「我的收件箱」；成员间回执留在成员收件箱。
      if (detail.receipt.deliverTo !== 'user') continue;
      if (options?.taskId && detail.taskId !== options.taskId) continue;
      entries.push({
        projectId: detail.projectId,
        taskId: detail.taskId,
        taskTitle:
          tasks.find((task) => task.taskId === detail.taskId)?.title ??
          detail.taskId,
        handoffId: detail.handoffId,
        sender: detail.sender,
        recipient: 'user',
        sequence: detail.sequence,
        kind: 'notice',
        status: 'completed',
        inputVersion: detail.receipt.verifiedVersion,
        createdAt: detail.createdAt, assignedTo: detail.recipient, submittedAt: detail.receipt.submittedAt, deliverTo: 'user',
        receiptPreview: detail.receipt.memberId && detail.receipt.handoffMessage ? {
          ...detail.receipt, stage: detail.receipt.stage ?? null, memberId: detail.receipt.memberId, handoffMessage: detail.receipt.handoffMessage,
        } : undefined,
        evidenceCount: detail.evidence.length,
        hasAccess: true,
      });
    }
    return structuredClone(entries);
  }

  async getOperatorInboxDetail(
    projectId: string,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    for (const detail of [...Object.values(dataset.handoffDetailsByKey), ...this.workflowHandoffs.values()]) {
      if (detail.projectId !== projectId || detail.handoffId !== handoffId) {
        continue;
      }
      if (!detail.receipt) continue;
      if (detail.receipt.deliverTo !== 'user') continue;
      if (options?.taskId && detail.taskId !== options.taskId) continue;
      return structuredClone({
        ...detail,
        assignedTo: detail.recipient,
        recipient: 'user',
        evidence: detail.evidence.map((ev) => ({
          ...ev,
          authorization: ev.authorization ?? {
            subject: 'user' as const,
            actions: ['read'],
            taskId: detail.taskId,
            granted: ev.accessStatus === 'authorized',
          },
        })),
      });
    }
    throw new HubAdapterError(
      'NOT_FOUND',
      `我的收件箱中未找到对应待核对回执（${handoffId}）。`,
      { status: 404 },
    );
  }

  async openEvidence(
    projectId: string,
    evidenceId: string,
    options?: AdapterCallOptions,
  ): Promise<AuthorizedEvidencePayload> {
    await this.guardRequest(options);
    const dataset = buildDemoDataset(this.config.ledgerStage);
    const evidenceKey = `${projectId}::${evidenceId}`;
    const payload = this.workflowArtifacts.get(evidenceKey) ?? dataset.evidenceContentByKey[evidenceKey];
    if (!payload) {
      throw new HubAdapterError(
        'EVIDENCE_UNAVAILABLE',
        '证据暂不可用：该附件尚未由后端 Hub 授予只读访问入口，或原文件暂无法读取。',
        { status: 404 },
      );
    }
    return structuredClone(payload);
  }

  async sendPublicGroupMessage(
    request: SendGroupMessageRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult> {
    await this.guardRequest(options);

    const trimmed = request.text.trim();
    const captureToGoal = Boolean(request.captureToGoal);
    const fingerprint = JSON.stringify({
      projectId: request.projectId,
      taskId: request.taskId,
      kind: request.kind,
      text: trimmed,
      expectedVersion: request.expectedVersion,
      captureToGoal,
    });

    const existing = this.sentByRequestId.get(request.requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new HubAdapterError(
          'CONFLICT',
          '该请求编号已对应不同的发送内容，请修改后以新请求重试。',
          { status: 409 },
        );
      }
      return structuredClone({ ...existing.result, created: false });
    }

    const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const key = `${request.projectId}::${request.taskId}`;
    const eventId = `user-event-${request.requestId.slice(0, 8)}`;
    const mentionTarget = detectLeadingMention(trimmed);

    const event: PublicTimelineEvent = {
      eventId,
      projectId: request.projectId,
      taskId: request.taskId,
      eventType: 'message',
      sender: 'user',
      summary: trimmed,
      status: 'info',
      inputVersion: request.expectedVersion,
      createdAt: nowTime,
      containsLiteralAt: trimmed.includes('@') && !mentionTarget,
      capturedToGoal: captureToGoal,
      ...(mentionTarget && { quickDispatch: { handoffId: `demo-quick-${request.requestId}`,
        recipient: mentionTarget, status: 'claimed', canMerge: false } }),
    };

    const existingEvents = this.appendedEventsByTask.get(key) ?? [];
    const addedEvents: PublicTimelineEvent[] = [event];

    // 样例成员领取交办后更新同一条状态，完成时再追加回执。
    let simulatedFollowUp = false;
    if (mentionTarget) {
      simulatedFollowUp = true;
      const targetName =
        mentionTarget === 'antigravity'
          ? 'Antigravity'
          : mentionTarget === 'codex'
            ? 'Codex'
            : 'DeepSeek';
      const actionVerb =
        mentionTarget === 'codex' ? '正在验收' : '正在工作';

      addedEvents.push(
        {
          eventId: `status-working-${request.requestId.slice(0, 8)}`,
          projectId: request.projectId,
          taskId: request.taskId,
          eventType: 'status',
          activityPhase: mentionTarget === 'codex' ? 'reviewing' : 'working',
          activityDetail: `响应你的 @${targetName} 请求，正在核对当前版本 ${request.expectedVersion}`,
          sender: mentionTarget,
          summary: `${targetName}${actionVerb}`,
          status: 'claimed',
          inputVersion: request.expectedVersion,
          createdAt: nowTime,
        },
      );
    }

    this.appendedEventsByTask.set(key, [...existingEvents, ...addedEvents]);

    let capturedGoal: CapturedGoalEntry | undefined;
    if (captureToGoal) {
      capturedGoal = {
        id: `goal-${request.requestId.slice(0, 8)}`,
        text: trimmed,
        createdAt: nowTime,
        eventId,
        source: 'user_message',
      };
      const existingGoals = this.capturedGoalsByTask.get(key) ?? [];
      this.capturedGoalsByTask.set(key, [...existingGoals, capturedGoal]);
    }

    const result: SendGroupMessageResult = {
      requestId: request.requestId,
      eventId,
      status: 'info',
      created: true,
      event,
      capturedGoal,
      simulatedFollowUp,
    };
    this.sentByRequestId.set(request.requestId, { fingerprint, result });
    return structuredClone(result);
  }

  /** 样例模式：将最近一条“正在工作/正在验收”状态条推进为“工作完毕”并回复检验结果 */
  completeDemoMentionWork(
    projectId: string,
    taskId: string,
    requestId: string,
    member: AssistantMemberId,
  ): void {
    const key = `${projectId}::${taskId}`;
    const existing = this.appendedEventsByTask.get(key) ?? [];
    const doneId = `reply-done-${requestId.slice(0, 8)}`;
    if (existing.some((e) => e.eventId === doneId)) return;

    const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const name =
      member === 'antigravity' ? 'Antigravity' : member === 'codex' ? 'Codex' : 'DeepSeek';

    const updated = existing.map((e) =>
      e.quickDispatch?.handoffId === `demo-quick-${requestId}`
        ? { ...e, quickDispatch: { ...e.quickDispatch, status: 'completed' as const } }
        : e.eventId === `status-working-${requestId.slice(0, 8)}`
        ? {
            ...e,
            activityPhase: 'done' as const,
            activityDetail: '已完成检验并回传结论',
            summary: `${name}工作完毕`,
            status: 'completed' as const,
          }
        : e,
    );
    updated.push(
      {
        eventId: `reply-done-${requestId.slice(0, 8)}`,
        projectId,
        taskId,
        eventType: 'message',
        sender: member,
        recipient: 'user',
        summary: `检验完毕！当前版本材料核对一致，没有发现漏项，细节可在右侧收件箱随时展开复核。`,
        status: 'completed',
        createdAt: nowTime,
      },
    );
    this.appendedEventsByTask.set(key, updated);
  }

  /** 样例模式：注入一条成员消息（供演示负责人整理稿/回执等协作轨迹） */
  appendDemoMemberMessage(
    projectId: string,
    taskId: string,
    sender: AssistantMemberId,
    summary: string,
  ): void {
    const key = `${projectId}::${taskId}`;
    const existing = this.appendedEventsByTask.get(key) ?? [];
    this.appendedEventsByTask.set(key, [
      ...existing,
      {
        eventId: `demo-member-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        projectId,
        taskId,
        eventType: 'message',
        sender,
        recipient: 'user',
        summary,
        status: 'info',
        createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      },
    ]);
  }

  /** 样例模式：把当前工作流标记为已完成，供“完成一轮后再启用第二轮”演示 */
  completeDemoWorkflow(projectId: string, taskId: string): void {
    const key = `${projectId}::${taskId}`;
    const workflow = this.workflowsByTask.get(key);
    if (workflow) {
      this.workflowsByTask.set(key, { ...workflow, status: 'completed', step: null, returnTargets: [], currentHandoffId: undefined });
    }
  }

  advanceDemoWorkflow(projectId: string, taskId: string): void {
    const key = `${projectId}::${taskId}`;
    const workflow = this.workflowsByTask.get(key);
    const step = workflow?.step;
    const handoffId = workflow?.currentHandoffId;
    const handoff = handoffId ? this.workflowHandoffs.get(handoffId) : undefined;
    if (!workflow || !step || !handoff || workflow.status !== 'active') return;
    const assistance = workflow.assistance?.find(item => item.handoffId === handoffId && item.status === 'queued');
    if (assistance) {
      this.finishDemoAssistance(key, workflow, assistance);
      return;
    }
    const at = new Date().toISOString();
    const recipient = workflow.roles[step];
    if (!workflow.currentHandoffStarted) {
      this.setDemoHandoffStatus(key, handoff, 'claimed');
      this.workflowsByTask.set(key, { ...workflow, currentHandoffStarted: true, currentHandoffStatus: 'claimed',
        requirements: workflow.requirements?.map(requirement => requirement.handoffId === handoffId
          ? { ...requirement, status: 'delivered' } : requirement) });
      return;
    }

    const next = workflow.nextStage ?? null;
    const held = next && workflow.holdAfterHandoffId === handoffId;
    const status = held ? 'held' : next ? 'active' : 'completed';
    const receiptId = `receipt-${handoffId}`;
    const outcome: ReceiptOutcome = step === 'review' ? 'no_objections' : 'complete';
    const message = `${WORKFLOW_STAGES.find(stage => stage.id === step)?.label}已提交演示回执。`;
    const transition: ReceiptTransition = {
      action: next ? 'advance' : 'finish', status, nextStage: next,
      nextMember: held ? 'user' : next ? workflow.roles[next] : null,
    };
    const artifactVersion = step === 'execute' ? `artifact-${handoffId}` : workflow.artifactVersion;
    const artifact = status === 'completed' && artifactVersion
      ? this.createDemoArtifact(projectId, artifactVersion, handoff.inputVersion, at) : null;
    const receipt = { stage: step, memberId: recipient, handoffMessage: message, receiptId, transition, outcome } as const;
    this.setDemoHandoffStatus(key, handoff, 'completed');
    this.workflowHandoffs.set(handoff.handoffId, {
      ...handoff, status: 'completed', ...(artifact && { evidence: [artifact] }),
      receipt: { ...receipt, body: message, deliverTo: 'user', submittedAt: at, verifiedVersion: handoff.inputVersion },
    });
    this.appendedEventsByTask.set(key, [...(this.appendedEventsByTask.get(key) ?? []), {
      eventId: receiptId, projectId, taskId, handoffId, eventType: 'receipt', sender: recipient, deliverTo: 'user',
      summary: message, status: 'completed', createdAt: at, inputVersion: handoff.inputVersion, receiptPreview: receipt,
    }]);
    const updated: WorkflowInfo = {
      ...workflow, status, currentHandoffStatus: 'completed', holdAfterHandoffId: undefined,
      ...(status === 'completed' && { currentHandoffId: undefined, step: null, returnTargets: [] }),
      heldNextStage: held ? next : null, heldReceiptId: held ? receiptId : undefined,
      planVersion: step === 'finalize' || step === 'review' && next === 'execute' ? `plan-${handoffId}` : workflow.planVersion,
      artifactVersion,
      finalArtifact: artifact,
      requirements: workflow.requirements?.map(requirement => requirement.handoffId === handoffId && requirement.status === 'delivered'
        ? { ...requirement, status: 'included', receiptId } : requirement),
      recentChatter: [...(workflow.recentChatter ?? []), {
        stage: step, memberId: recipient, memberName: getMemberProfile(recipient).name, handoffId, receiptId, outcome, message, at,
      }].slice(-3),
    };
    if (next && !held) this.queueDemoWorkflow(handoff, updated, next, `after-${receiptId}`);
    else this.workflowsByTask.set(key, updated);
  }

  private createDemoArtifact(projectId: string, id: string, version: string, at: string): EvidenceRef {
    const name = `演示终审成果 ${this.workflowArtifacts.size + 1}.md`;
    const authorizedEndpoint = `/demo/workflow/${id}`;
    this.workflowArtifacts.set(`${projectId}::${id}`, {
      projectId, id, name, mimeType: 'text/markdown', authorizedEndpoint, fetchedAt: at, lineCount: 2,
      contentPreview: `# ${name}\n六步流程已完成，本文件用于演示成果查看与修订。`,
    });
    return { id, name, mimeType: 'text/markdown', version, accessStatus: 'authorized', authorizedEndpoint };
  }

  private finishDemoAssistance(key: string, workflow: WorkflowInfo, assistance: WorkflowAssistance) {
    const answer = '已按问题核对，建议先复验异常边界，再提交本棒成果。';
    const receiptId = `receipt-${assistance.helperHandoffId}`;
    const handoff = this.workflowHandoffs.get(assistance.helperHandoffId);
    if (handoff) this.workflowHandoffs.set(handoff.handoffId, { ...handoff, status: 'completed',
      receipt: { receiptId, outcome: 'complete', memberId: assistance.recipient, stage: null, handoffMessage: answer,
        body: answer, deliverTo: assistance.requester, verifiedVersion: handoff.inputVersion, submittedAt: new Date().toISOString() } });
    this.workflowsByTask.set(key, { ...workflow,
      assistance: workflow.assistance?.map(item => item.assistanceId === assistance.assistanceId
        ? { ...item, status: 'answered', answer, receiptId } : item),
    });
  }

  private setDemoHandoffStatus(key: string, handoff: InboxHandoffDetail, status: InboxHandoffDetail['status']) {
    this.workflowHandoffs.set(handoff.handoffId, { ...handoff, status });
    this.appendedEventsByTask.set(key, (this.appendedEventsByTask.get(key) ?? []).map(event =>
      event.handoffId === handoff.handoffId && event.eventType === 'handoff' ? { ...event, status } : event));
  }

  private queueDemoWorkflow(
    task: Pick<TaskControlRequest, 'projectId' | 'taskId'>, workflow: WorkflowInfo, step: WorkflowStageId, id: string, note?: string,
    evidence: EvidenceRef[] = [],
  ) {
    const { projectId, taskId } = task;
    const key = `${projectId}::${taskId}`;
    const at = new Date().toISOString();
    const handoffId = `demo-handoff-${id}`;
    const recipient = workflow.roles[step];
    const index = WORKFLOW_STAGES.findIndex(stage => stage.id === step);
    const label = WORKFLOW_STAGES[index].label;
    const nextStage = step === 'review' && workflow.autoFinalizeEnabled ? 'execute' : WORKFLOW_STAGES[index + 1]?.id ?? null;
    const returnTargets = step === 'execute' ? ['finalize'] as const
      : ['supervise', 'approve'].includes(step) && workflow.planVersion ? ['execute'] as const : [];
    this.workflowsByTask.set(key, {
      ...workflow, step, nextStage, returnTargets: [...returnTargets], status: 'active',
      currentHandoffId: handoffId, currentHandoffStatus: 'queued', currentHandoffStarted: false,
      heldNextStage: null, heldReceiptId: undefined, holdAfterHandoffId: undefined,
      requirements: workflow.requirements?.map(requirement => requirement.status === 'registered'
        ? { ...requirement, handoffId, recipient } : requirement),
    });
    const inputVersion = workflow.inputVersion ?? 'v1';
    this.workflowHandoffs.set(handoffId, {
      projectId, taskId, handoffId, sender: 'user', recipient, sequence: this.workflowHandoffs.size + 1,
      kind: 'assignment', body: note || `演示交办：完成本棒${label}并提交回执。`,
      inputVersion, status: 'queued', evidence, createdAt: at,
    });
    this.appendedEventsByTask.set(key, [...(this.appendedEventsByTask.get(key) ?? []), {
      eventId: `wf-${id}`, projectId, taskId, handoffId, eventType: 'handoff', workflowStage: step,
      sender: 'user', recipient, summary: label, status: 'queued', inputVersion, createdAt: at,
    }]);
  }

  private async controlDemoWorkflow(request: TaskControlRequest) {
    const key = `${request.projectId}::${request.taskId}`;
    const controlKey = `${key}::${request.requestId}`;
    const fingerprint = JSON.stringify(request);
    if (this.workflowControls.get(controlKey) === fingerprint) return;
    const workflow = this.workflowsByTask.get(key);
    const revisionAction = request.action === 'defer_workflow_message' || request.action === 'revise_completed_workflow';
    if (this.workflowControls.has(controlKey) || !workflow || workflow.workflowId !== request.workflowId
      || !revisionAction && workflow.currentHandoffId !== request.handoffId || workflow.inputVersion !== request.expectedVersion) {
      throw new HubAdapterError('CONFLICT', '交接状态已变化。', { status: 409 });
    }
    const source = request.messageEventId ? (await this.getPublicTimeline(request.projectId, request.taskId))
      .find(event => event.eventType === 'message' && event.eventId === request.messageEventId
        && event.inputVersion === workflow.inputVersion) : undefined;
    if (this.workflowsByTask.get(key) !== workflow || request.messageEventId && !source
      || (!revisionAction && source?.quickDispatch?.status === 'claimed')) {
      throw new HubAdapterError('CONFLICT', '原消息或正在处理的交办已变化。', { status: 409 });
    }
    const requirement: WorkflowRequirement | undefined = source ? {
      requirementId: `req-${request.requestId}`, messageEventId: source.eventId, text: source.summary,
      note: request.note, status: 'registered', delivery: request.delivery ?? 'next_handoff',
      sourceReceiptId: request.receiptId,
    } : undefined;
    const requirements = workflow.requirements ?? [];
    if (request.action === 'defer_workflow_message' && source) {
      const deferredKey = `${key}::${source.eventId}`;
      if (!this.deferredDemoMessages.has(deferredKey)) {
        const deferredMessageId = `deferred-${request.requestId}`;
        this.deferredDemoMessages.set(deferredKey, deferredMessageId);
        this.workflowsByTask.set(key, { ...workflow, deferredMessages: [...(workflow.deferredMessages ?? []), {
          deferredMessageId, messageEventId: source.eventId, text: source.summary, note: request.note?.trim() || null,
          createdAt: new Date().toISOString(), sourceInputVersion: request.expectedVersion,
        }] });
      }
    } else if (request.action === 'revise_completed_workflow' && workflow.status === 'completed'
      && workflow.artifactVersion && workflow.artifactVersion === request.artifactVersion && workflow.finalArtifact && request.note?.trim()) {
      const workflowId = `wf-${request.requestId}`;
      const carried = (workflow.deferredMessages ?? []).filter(message => request.deferredMessageIds?.includes(message.deferredMessageId));
      this.queueDemoWorkflow(request, {
        workflowId, status: 'active', step: 'draft', roles: workflow.roles,
        autoFinalizeEnabled: workflow.autoFinalizeEnabled, inputVersion: workflow.inputVersion,
        sessionPolicy: workflow.sessionPolicy, sessionGroups: workflow.sessionGroups,
        stageModels: workflow.stageModels, stageEfforts: workflow.stageEfforts,
        revisionHistory: [{
          workflowId: workflow.workflowId, revisionWorkflowId: workflowId, inputVersion: request.expectedVersion,
          artifactVersion: workflow.artifactVersion, artifact: workflow.finalArtifact, revisedAt: new Date().toISOString(),
        }, ...(workflow.revisionHistory ?? [])],
        requirements: carried.map(message => ({
          requirementId: `req-${workflowId}-${message.deferredMessageId}`,
          messageEventId: message.messageEventId, text: message.text, note: message.note, status: 'registered', delivery: 'next_handoff',
        })),
      }, 'draft', request.requestId, request.note, [workflow.finalArtifact]);
    } else if (request.action === 'retarget_workflow' && workflow.status === 'active' && workflow.step && request.recipient) {
      const handoff = request.handoffId ? this.workflowHandoffs.get(request.handoffId) : undefined;
      if (handoff) this.setDemoHandoffStatus(key, handoff, 'superseded');
      this.queueDemoWorkflow(request, { ...workflow, roles: { ...workflow.roles, [workflow.step]: request.recipient } },
        workflow.step, request.requestId, request.note);
      if (workflow.holdAfterHandoffId) {
        const replacement = this.workflowsByTask.get(key)!;
        this.workflowsByTask.set(key, { ...replacement, holdAfterHandoffId: replacement.currentHandoffId });
      }
    } else if (request.action === 'request_workflow_assistance' && workflow.status === 'active' && workflow.step
      && workflow.currentHandoffId && request.recipient && request.recipient !== workflow.roles[workflow.step]
      && request.mode && request.question?.trim()) {
      const helperHandoffId = `demo-helper-${request.requestId}`;
      this.workflowHandoffs.set(helperHandoffId, {
        projectId: request.projectId, taskId: request.taskId, handoffId: helperHandoffId, sender: 'user',
        recipient: request.recipient, kind: 'assignment', body: request.question.trim(), inputVersion: request.expectedVersion,
        status: 'queued', createdAt: new Date().toISOString(), sequence: this.workflowHandoffs.size + 1, evidence: [],
      });
      this.workflowsByTask.set(key, { ...workflow, assistance: [...(workflow.assistance ?? []), {
        assistanceId: `assist-${request.requestId}`, stage: workflow.step, handoffId: workflow.currentHandoffId,
        helperHandoffId, requester: workflow.roles[workflow.step],
        recipient: request.recipient, question: request.question.trim(), mode: request.mode, status: 'queued',
      }] });
    } else if (request.action === 'stop_waiting_for_workflow_assistance' && request.assistanceId) {
      this.workflowsByTask.set(key, { ...workflow, assistance: workflow.assistance?.map(item =>
        item.assistanceId === request.assistanceId ? { ...item, stoppedWaiting: true } : item) });
    } else if (request.action === 'adopt_workflow_assistance' && request.assistanceId) {
      const assistance = workflow.assistance?.find(item => item.assistanceId === request.assistanceId && item.answer && !item.adopted);
      if (!assistance?.answer) throw new HubAdapterError('CONFLICT', '咨询答复暂不可采纳。', { status: 409 });
      const requirementId = `req-${request.requestId}`;
      const updated: WorkflowInfo = { ...workflow, assistance: workflow.assistance?.map(item =>
        item.assistanceId === assistance.assistanceId ? { ...item, adopted: true, requirementId } : item),
      requirements: [...requirements, { requirementId, messageEventId: assistance.assistanceId,
        text: assistance.answer, status: 'registered', delivery: request.delivery ?? 'next_handoff', note: request.note,
        ...(!workflow.currentHandoffStarted && workflow.status === 'active' && workflow.step && {
          handoffId: workflow.currentHandoffId, recipient: workflow.roles[workflow.step],
        }),
      }] };
      if (request.delivery === 'pause_and_resume' && workflow.status === 'active' && workflow.step) {
        const handoff = request.handoffId ? this.workflowHandoffs.get(request.handoffId) : undefined;
        if (handoff) this.setDemoHandoffStatus(key, handoff, 'superseded');
        this.queueDemoWorkflow(request, updated, workflow.step, request.requestId);
      } else this.workflowsByTask.set(key, updated);
    } else if (request.action === 'set_workflow_hold' && workflow.status === 'active' && workflow.nextStage) {
      this.workflowsByTask.set(key, { ...workflow, holdAfterHandoffId: request.hold ? workflow.currentHandoffId : undefined });
    } else if (request.action === 'release_workflow_hold' && workflow.status === 'held' && workflow.heldNextStage) {
      this.queueDemoWorkflow(request, workflow, workflow.heldNextStage, request.requestId);
    } else if (request.action === 'return_workflow_stage' && request.step && workflow.returnTargets?.includes(request.step)) {
      const handoff = request.handoffId ? this.workflowHandoffs.get(request.handoffId) : undefined;
      if (handoff && handoff.status !== 'completed') this.setDemoHandoffStatus(key, handoff, 'superseded');
      this.queueDemoWorkflow(request, { ...workflow, artifactVersion: null, finalArtifact: null,
        ...(request.step === 'finalize' && { planVersion: null }),
        requirements: requirement ? [...requirements, requirement] : requirements,
      }, request.step, request.requestId, requirement ? undefined : request.note);
    } else if (request.action === 'add_workflow_requirement' && requirement && workflow.step && ['active', 'held'].includes(workflow.status)) {
      if (!requirements.some(item => item.messageEventId === requirement.messageEventId)) {
        const updated = { ...workflow, requirements: [...requirements, {
          ...requirement,
          ...(!workflow.currentHandoffStarted && workflow.status === 'active' && {
            handoffId: workflow.currentHandoffId, recipient: workflow.roles[workflow.step],
          }),
        }] };
        if (request.delivery === 'pause_and_resume') {
          const handoff = request.handoffId ? this.workflowHandoffs.get(request.handoffId) : undefined;
          if (handoff) this.setDemoHandoffStatus(key, handoff, 'superseded');
          this.queueDemoWorkflow(request, updated, workflow.step, request.requestId, '演示：原运行停稳后带要求续做。');
        } else this.workflowsByTask.set(key, updated);
      }
    } else {
      throw new HubAdapterError('CONFLICT', '当前演示阶段无法执行这项调整。', { status: 409 });
    }
    this.workflowControls.set(controlKey, fingerprint);
  }

  async controlTask(request: TaskControlRequest): Promise<void> {
    await this.guardRequest();
    if (request.action === 'start_workflow') {
      this.startMockWorkflow(request);
      return;
    }
    if (request.action === 'set_workflow_hold' || request.action === 'release_workflow_hold'
      || request.action === 'return_workflow_stage' || request.action === 'add_workflow_requirement'
      || request.action === 'defer_workflow_message' || request.action === 'revise_completed_workflow'
      || request.action === 'retarget_workflow' || request.action === 'request_workflow_assistance'
      || request.action === 'stop_waiting_for_workflow_assistance' || request.action === 'adopt_workflow_assistance') {
      await this.controlDemoWorkflow(request);
      return;
    }
    const key = `${request.projectId}::${request.taskId}`;
    if (request.action === 'interrupt' || request.action === 'resume') {
      const workflow = this.workflowsByTask.get(key);
      if (!workflow) return;
      const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const interrupted = request.action === 'interrupt';
      const supplement = request.operatorInput?.trim();
      this.workflowsByTask.set(key, {
        ...workflow,
        status: interrupted ? 'interrupted' : 'active',
        ...(interrupted && supplement ? { waitingInput: supplement } : {}),
        ...(interrupted && !supplement && workflow.waitingInput
          ? { waitingInput: workflow.waitingInput }
          : {}),
        ...(!interrupted
          ? {
              operatorInput:
                workflow.waitingInput ?? workflow.operatorInput ?? null,
              waitingInput: null,
            }
          : {}),
      });
      const existingEvents = this.appendedEventsByTask.get(key) ?? [];
      const added: PublicTimelineEvent[] = [
        {
          eventId: `wf-${interrupted ? 'interrupted' : 'resumed'}-${request.requestId.slice(0, 8)}`,
          projectId: request.projectId,
          taskId: request.taskId,
          eventType: 'workflow',
          sender: 'user',
          summary: interrupted
            ? '工作流已中断 / 待操作者指示。已领取步骤保留真实历史，晚到回执仅作追溯，不会推进后续步骤或自动定稿。'
            : '已按操作者补充内容继续这一轮工作流。',
          status: interrupted ? 'info' : 'queued',
          inputVersion: request.expectedVersion,
          createdAt: nowTime,
        },
      ];
      if (interrupted && supplement) {
        added.push({
          eventId: `wf-supplement-${request.requestId.slice(0, 8)}`,
          projectId: request.projectId,
          taskId: request.taskId,
          eventType: 'message',
          sender: 'user',
          summary: supplement,
          status: 'info',
          inputVersion: request.expectedVersion,
          createdAt: nowTime,
        });
      }
      this.appendedEventsByTask.set(key, [...existingEvents, ...added]);
    }
  }

  private startMockWorkflow(request: Pick<TaskControlRequest, 'projectId' | 'taskId' | 'requestId' | 'roles' | 'autoFinalize' | 'expectedVersion' | 'operatorInput' | 'sessionPolicy' | 'sessionGroups' | 'stageModels' | 'stageEfforts'>) {
    const key = `${request.projectId}::${request.taskId}`;
    const existing = this.workflowsByTask.get(key);
    if (existing && !['completed', 'interrupted', 'cancelled'].includes(existing.status)) return;
    const roles = { ...DEFAULT_WORKFLOW_ROLES, ...(request.roles ?? {}) };
    const workflow: WorkflowInfo = {
      workflowId: `wf-${request.requestId}`,
      inputVersion: request.expectedVersion,
      step: 'draft',
      status: 'active',
      roles,
      autoFinalizeEnabled: request.autoFinalize === true,
      sessionPolicy: request.sessionPolicy ?? 'stage',
      sessionGroups: request.sessionPolicy === 'custom' ? request.sessionGroups : undefined,
      stageModels: request.stageModels, stageEfforts: request.stageEfforts,
      operatorInput: request.operatorInput ?? existing?.waitingInput ?? null,
      waitingInput: null,
    };
    this.queueDemoWorkflow(request, workflow, 'draft', `start-${request.requestId}`);
  }

  async listExecutionRuns(projectId?: string, taskId?: string, options?: AdapterCallOptions): Promise<import('../types/hub').ExecutionRun[]> {
    await this.guardRequest(options);
    if (projectId && this.customTasksByProject.get(projectId)?.some(task => task.taskId === taskId)) return [];
    // 样例演示数据：示意逐次运行的模型绑定与生效结构
    const nowTime = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    return [
      {
        runId: 'demo-run-1',
        handoffId: 'demo-handoff-1',
        recipient: 'antigravity',
        source: 'push',
        state: 'finished',
        createdAt: nowTime,
        startedAt: nowTime,
        endedAt: nowTime,
        requestedModel: 'gemini-3-pro-preview',
        effectiveModel: 'gemini-3-pro-preview',
        modelSource: 'acp_confirmed',
        provider: 'antigravity-acp',
        errorCode: null,
        approvalCount: 0,
        detail: null,
      },
      {
        runId: 'demo-run-2',
        handoffId: 'demo-handoff-2',
        recipient: 'antigravity',
        source: 'push',
        state: 'finished',
        createdAt: nowTime,
        startedAt: nowTime,
        endedAt: nowTime,
        requestedModel: null,
        effectiveModel: 'gemini-3-flash',
        modelSource: 'acp_default',
        provider: 'antigravity-acp',
        errorCode: null,
        approvalCount: 0,
        detail: null,
      },
      {
        runId: 'demo-run-3',
        handoffId: 'demo-handoff-3',
        recipient: 'deepseek',
        source: 'pull',
        state: 'in_progress',
        createdAt: nowTime,
        startedAt: nowTime,
        endedAt: null,
        requestedModel: null,
        effectiveModel: 'deepseek-v3.2',
        modelSource: 'client_reported',
        provider: null,
        errorCode: null,
        approvalCount: 0,
        detail: null,
      },
    ];
  }

  async getProjectModelCapabilities(_projectId: string, member: AssistantMemberId, options?: ModelCapabilityOptions): Promise<RunnerModelCapabilities> {
    await this.guardRequest(options);
    if (member === 'gemini') return { probed: false, authStatus: 'unknown', defaultModel: null,
      candidates: null, switchSupported: false, managed: true, note: '使用所选账号的 Gemini 网页模型。' };
    if (isWorkBuddyMember(member)) return { probed: false, authStatus: 'unknown', defaultModel: null,
      candidates: null, switchSupported: false, managed: false, note: '使用 WorkBuddy 客户端当前模型。' };
    const candidates = {
      codex: ['demo-codex', 'demo-codex-fast'],
      antigravity: ['gemini-3-pro-preview', 'gemini-3-flash'],
      deepseek: ['demo-deepseek', 'demo-deepseek-fast'],
    }[member];
    return {
      probed: true,
      authStatus: 'ready',
      defaultModel: candidates[0],
      candidates,
      switchSupported: true,
      managed: true,
      note: '样例演示数据（非真实探测）',
    };
  }

  async getRunnerModelCapabilities(projectId = '', _taskId?: string, options?: AdapterCallOptions) {
    return this.getProjectModelCapabilities(projectId, 'antigravity', options);
  }
}

export interface HttpHubAdapterOptions {
  baseUrl?: string;
  headers?: Record<string, string>;
}

async function fetchWithAbortFallback(
  input: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) {
    throw new HubAdapterError('ABORTED', '请求已取消');
  }
  try {
    return await fetch(input, { ...init, signal });
  } catch (error) {
    if (signal?.aborted) {
      throw new HubAdapterError('ABORTED', '请求已取消');
    }
    if (
      signal &&
      error instanceof TypeError &&
      /AbortSignal/i.test(error.message)
    ) {
      return await new Promise<Response>((resolve, reject) => {
        const onAbort = () =>
          reject(new HubAdapterError('ABORTED', '请求已取消'));
        signal.addEventListener('abort', onAbort, { once: true });
        fetch(input, init).then(
          (res) => {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) {
              void res.body?.cancel().catch(() => {});
              reject(new HubAdapterError('ABORTED', '请求已取消'));
            } else {
              resolve(res);
            }
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    }
    throw error;
  }
}

async function readHubEventStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onFrame: (type: string, id: string, data: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let buffer = '';
  let eventType = '';
  let id = '';
  let data: string[] = [];

  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let endOfLine: number;
      while ((endOfLine = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, endOfLine).replace(/\r$/, '');
        buffer = buffer.slice(endOfLine + 1);
        if (line === '') {
          if (eventType && id && data.length > 0) {
            onFrame(eventType, id, data.join('\n'));
          }
          eventType = '';
          id = '';
          data = [];
        } else if (line.startsWith('event:')) {
          eventType = line.slice(6).trim();
        } else if (line.startsWith('id:')) {
          id = line.slice(3).trim();
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export class HttpHubAdapter implements HubDataAdapter {
  readonly sourceMode = 'hub' as const;
  readonly endpointLabel: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private memberStatusUnsupported = false;

  readonly supportsParallelDispatch = true;
  readonly geminiAssistant: GeminiAssistantApi = {
    currentSlot: async signal => {
      const view = await this.requestJson('/api/v1/system/gemini-slot', {}, {signal}) as {activeSlot?:unknown};
      if (view?.activeSlot !== 'edge' && view?.activeSlot !== 'chrome') throw new Error('请手动选择Gemini账号。');
      return view.activeSlot;
    },
    list: async (project, task, signal) => readGeminiJobs(await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/gemini-assistant`, {}, { signal })),
    assign: async (project, task, body) => {
      const reply = await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/gemini-assistant`,
        { method: 'POST', body: JSON.stringify(body) }) as { geminiTaskId?: unknown } | null;
      if (typeof reply?.geminiTaskId !== 'string') throw new HubAdapterError('INVALID_RESPONSE', '未收到云端交办编号。');
      return reply.geminiTaskId;
    },
  };
  private readonly desktopReadback:WorkBuddyReadback=async(project,task,member,handoff,input)=>
    readPreview(await this.requestJson(`/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/${member}/${encodeURIComponent(handoff)}/readback`,
      {method:'POST',body:JSON.stringify(input)}));
  readonly delegations:DelegationApi = {
    readback:this.desktopReadback,
    confirmCloudStop:async(project,task,handoff,runId,slot)=>{
      const path=`/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/gemini/${encodeURIComponent(handoff)}/confirm-stop`;
      const res=await this.requestJson(path,{method:'POST',body:JSON.stringify({confirmedStopped:true,runId,slot})}) as Record<string,unknown>|null;
      if(res?.released!==true || res.runId!==runId) throw new HubAdapterError('INVALID_RESPONSE','账号状态未确认，请刷新。');
    },
    cloudPreview:async(project,task,handoff)=>{
      const path=`/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/gemini/${encodeURIComponent(handoff)}/preview`;
      const res=await this.requestJson(path,{method:'GET'}) as Record<string,unknown>|null;
      if(res?.projectId!==project || res.taskId!==task || res.handoffId!==handoff || typeof res.body!=='string' || !res.body)
        throw new HubAdapterError('INVALID_RESPONSE','留存文字与当前交办不匹配。');
      return res.body;
    },
    geminiReadback:async(project,task,handoff,input)=>{
      const raw=await this.requestJson(`/api/v1/projects/${encodeURIComponent(project)}/tasks/${encodeURIComponent(task)}/gemini/${encodeURIComponent(handoff)}/readback`,
        {method:'POST',body:JSON.stringify(input)}) as (Partial<GeminiSavedReply> & {recovered?:boolean})|null;
      if(input.action==='confirm' && raw?.recovered===true) return {recovered:true as const};
      if(input.action==='preview' && typeof raw?.summary==='string' && typeof raw.body==='string' &&
          typeof raw.proof==='string' && Number.isSafeInteger(raw.expires) && ['edge','chrome'].includes(raw.slot??'') &&
          typeof raw.receivedAt==='string') return raw as GeminiSavedReply;
      throw new HubAdapterError('INVALID_RESPONSE','核对结果不完整，请刷新原交办。');
    },
    cards:{
      list:async signal=>{
        const raw=await this.requestJson('/api/v1/system/assistant-cards',{}, {signal}) as {items?:unknown};
        if(!Array.isArray(raw?.items) || !raw.items.length) throw new Error('未能读取人物卡。');
        return raw.items.map(readCard);
      },
      save:async input=>readCard(await this.requestJson('/api/v1/system/assistant-cards',{method:'POST',body:JSON.stringify(input)})),
    },
    list:async signal=>readDelegations(await this.requestJson('/api/v1/system/delegations',{}, {signal})),
    decide:input=>this.requestJson('/api/v1/system/delegations',{method:'POST',body:JSON.stringify(input)}),
  };
  readonly station: StationApi = {
    read: async (projectId,scope,refresh,signal) => {
      const params = new URLSearchParams({scope});
      if (projectId) params.set('projectId',projectId);
      if (refresh) params.set('refresh','1');
      try {
        return readStation(await this.requestJson('/api/v1/system/station?' + params, {}, {signal}),projectId,scope);
      } catch (error) {
        if (error instanceof HubAdapterError && error.status===404)
          throw new Error('当前服务未提供中转站，或项目已变更。请确认打开的是 2.2 工作台。');
        throw error;
      }
    },
    action: async (body,signal) => {
      const result=await this.requestJson('/api/v1/system/station', {method:'POST',body:JSON.stringify(body)}, {signal});
      if (!result || typeof result!=='object') throw new Error('中转站没有返回操作结果，请刷新。');
      return result;
    },
  };
  readonly team: TeamApi = {
    rosters: {
      list:async (projectId,signal)=>readRosters(await this.requestJson(rosterPath(projectId),{method:'GET'},{signal})),
      change:async (projectId,command,signal)=>readRosters(await this.requestJson(
        rosterPath(projectId),{method:'POST',body:JSON.stringify(command)},{signal})),
    },
    check: async (projectId, taskId, members, signal) => {
      const params = new URLSearchParams();
      for (const member of members) params.append('member', member);
      try {
        const raw = await this.requestJson(teamPath(projectId, taskId) + '-readiness?' + params, { method: 'GET' }, { signal });
        return readTeamReadiness(raw, members);
      } catch (err) {
        if (err instanceof HubAdapterError && err.status === 404) {
          throw new Error('当前服务未提供协作检查，或该事项已失效。请刷新事项并确认本机服务已升级至中转站版 2.2。');
        }
        throw err;
      }
    },
    load: async (projectId, taskId, signal) =>
      readTeamView(await this.requestJson(teamPath(projectId, taskId), { method: 'GET' }, { signal })),
    submit: async (projectId, taskId, request, signal) => readTeamView(await this.requestJson(
      teamPath(projectId, taskId), { method: 'POST', body: JSON.stringify(request) }, { signal })),
  };
  readonly geminiAccounts: GeminiAccountsApi = {
    status: async (signal) => readGeminiAccountsSnapshot(await this.requestJson(
      '/api/v1/system/gemini-accounts', { method: 'GET' }, { signal })),
    switchSlot: async (slot, signal) => readGeminiAccountsSnapshot(await this.requestJson(
      '/api/v1/system/gemini-accounts', { method: 'POST', body: JSON.stringify({ action: 'switch', slot }) }, { signal })),
    openBrowser: async (slot, signal) => readGeminiAccountsSnapshot(await this.requestJson(
      '/api/v1/system/gemini-accounts', { method: 'POST', body: JSON.stringify({ action: 'open', slot }) }, { signal })),
  };
  private taskBridge(member: WorkBuddyMember): WorkBuddyTaskApi {
    return {
      readback:this.desktopReadback,
      load: async (projectId, taskId, signal) => readWorkBuddyTask(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/${member}`,
        { method: 'GET' }, { signal }), projectId, taskId, member),
      cancel: (projectId, taskId, handoffId) => this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/${member}/${encodeURIComponent(handoffId)}`,
        { method: 'DELETE' }),
    };
  }
  readonly workBuddyTasks = this.taskBridge('workbuddy');
  readonly workBuddyIntlTasks = this.taskBridge('workbuddy-intl');

  private pairingBridge(member: WorkBuddyMember): WorkBuddyPairingApi {
    return {
      status: async (projectId, signal) => readWorkBuddyState(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/${member}`, { method: 'GET' }, { signal }), member),
      connectLocal: async (projectId, signal) => readWorkBuddyState(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/${member}`,
        { method: 'POST', body: JSON.stringify({ action: 'connect_local' }) }, { signal }), member),
      rebindLocal: async (projectId, expectedDevice, signal) => readWorkBuddyState(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/${member}`,
        { method: 'POST', body: JSON.stringify({ action: 'rebind_local', expectedDevice }) }, { signal }), member),
      invite: async (projectId, deviceCertificate, signal) => readWorkBuddyInvitation(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/${member}`,
        { method: 'POST', body: JSON.stringify({ deviceCertificate }) }, { signal }), projectId, member),
      revoke: async (projectId, signal) => readWorkBuddyState(await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/${member}`, { method: 'DELETE' }, { signal }), member),
    };
  }
  readonly workBuddyPairing = this.pairingBridge('workbuddy');
  readonly workBuddyIntlPairing = this.pairingBridge('workbuddy-intl');

  readonly recordManagement: RecordManagement = {
    listArchivedProjects: async (options) => normalizeProjectList(await this.requestJson(
      '/api/v1/projects?archived=true', { method: 'GET' }, options,
    )).filter((project) => Boolean(project.archivedAt)),
    listArchivedTasks: async (projectId, options) => normalizeTaskList(await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks?archived=true`, { method: 'GET' }, options,
    )).filter((task) => task.projectId === projectId && Boolean(task.archivedAt)),
    editProject: (project, changes) => this.mutateProjectRecord(project, '', 'PATCH', changes),
    setProjectArchived: (project, archived) => this.mutateProjectRecord(
      project, archived ? '' : '/restore', archived ? 'DELETE' : 'POST',
    ),
    editTask: (task, title) => this.mutateTaskRecord(task, '', 'PATCH', { title }),
    setTaskSolo: (task,soloScope)=>this.mutateTaskRecord(task,'','PATCH',{soloScope}),
    setTaskArchived: (task, archived) => this.mutateTaskRecord(
      task, archived ? '' : '/restore', archived ? 'DELETE' : 'POST',
    ),
    setGoal: (task, goal) => goal === null
      ? this.mutateTaskRecord(task, '/goal', 'DELETE')
      : this.mutateTaskRecord(task, '/goal', 'PUT', { goal }),
  };

  constructor(baseUrlOrOptions: string | HttpHubAdapterOptions = '') {
    const opts =
      typeof baseUrlOrOptions === 'string'
        ? { baseUrl: baseUrlOrOptions }
        : baseUrlOrOptions;
    const rawUrl = (opts.baseUrl ?? '').trim().replace(/\/+$/, '');
    const currentOrigin =
      typeof window !== 'undefined' ? window.location.origin : '';
    this.baseUrl = rawUrl && rawUrl !== currentOrigin ? rawUrl : '';
    this.endpointLabel = this.baseUrl || currentOrigin || '同源本机 Hub';
    this.extraHeaders = opts.headers ?? {};
  }

  private async mutateProjectRecord(project: ProjectSummary, suffix: string, method: string, fields = {}): Promise<ProjectSummary> {
    const raw = await this.requestJson(`/api/v1/projects/${encodeURIComponent(project.projectId)}${suffix}`, {
      method, body: JSON.stringify({ ...fields, expectedRevision: project.revision }),
    });
    const saved = normalizeProject(raw);
    if (!saved || saved.projectId !== project.projectId) throw new HubAdapterError('INVALID_RESPONSE', '未收到对应项目的保存结果。');
    return saved;
  }

  private async mutateTaskRecord(task: TaskSummary, suffix: string, method: string, fields = {}): Promise<TaskSummary> {
    const path = `/api/v1/projects/${encodeURIComponent(task.projectId)}/tasks/${encodeURIComponent(task.taskId)}`;
    const raw = await this.requestJson(`${path}${suffix}`, {
      method, body: JSON.stringify({ ...fields, expectedRevision: task.revision }),
    });
    const saved = normalizeTask(raw);
    if (!saved || saved.projectId !== task.projectId || saved.taskId !== task.taskId) {
      throw new HubAdapterError('INVALID_RESPONSE', '未收到对应事项的保存结果。');
    }
    return saved;
  }

  private async requestJson(
    path: string,
    init: RequestInit = {},
    options?: AdapterCallOptions,
    allowNull = false,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchWithAbortFallback(
        `${this.baseUrl}${path}`,
        {
          credentials: 'same-origin',
          ...init,
          headers: {
            Accept: 'application/json',
            ...this.extraHeaders,
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers ?? {}),
          },
        },
        options?.signal,
      );
    } catch (error) {
      if (
        options?.signal?.aborted ||
        (error instanceof HubAdapterError && error.code === 'ABORTED')
      ) {
        throw new HubAdapterError('ABORTED', '请求已取消');
      }
      const reason = error instanceof Error ? error.message : '网络不可达';
      throw new HubAdapterError(
        'DISCONNECTED',
        `无法连接本机 Hub（${this.endpointLabel}）：${reason}`,
      );
    }

    let parsed: unknown = undefined;
    let hasJson = false;
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      try {
        parsed = await response.json();
        hasJson = true;
      } catch {
        hasJson = false;
      }
    }

    const errObj =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const serverMessage =
      typeof errObj?.message === 'string' ? errObj.message : null;
    const current =
      errObj?.current &&
      typeof errObj.current === 'object' &&
      !Array.isArray(errObj.current)
        ? (errObj.current as Record<string, unknown>)
        : undefined;

    if (!response.ok) {
      if (response.status === 401) {
        throw new HubAdapterError(
          'AUTH_REQUIRED',
          serverMessage ??
            '请单击托盘图标或双击桌面「主工作台」重新登录。',
          { status: 401 },
        );
      }
      if (response.status === 403) {
        throw new HubAdapterError(
          'FORBIDDEN',
          serverMessage ??
            '请求被本机 Hub 拒绝（HTTP 403）：请确认从本机同源地址或 Vite 代理访问，并核对当前权限。',
          { status: 403 },
        );
      }
      if (response.status === 404) {
        throw new HubAdapterError(
          'NOT_FOUND',
          serverMessage ?? `Hub 未找到资源：${path}`,
          { status: 404, serverCode: typeof errObj?.code === 'string' ? errObj.code : undefined },
        );
      }
      if (response.status === 409) {
        throw new HubAdapterError(
          'CONFLICT',
          serverMessage ?? '事项版本或请求编号发生冲突，请刷新最新状态后再试。',
          { status: 409, current, serverCode: typeof errObj?.code === 'string' ? errObj.code : undefined },
        );
      }
      if (response.status === 410) {
        throw new HubAdapterError(
          'EVIDENCE_UNAVAILABLE',
          serverMessage ?? '该版本证据已失效或不可访问。',
          { status: 410 },
        );
      }
      throw new HubAdapterError(
        'HTTP_ERROR',
        serverMessage ?? `Hub 接口返回异常状态（HTTP ${response.status}）。`,
        { status: response.status },
      );
    }

    if (!hasJson || (!allowNull && parsed === null)) {
      throw new HubAdapterError(
        'INVALID_RESPONSE',
        `本机 Hub（${path}）未返回有效的 JSON 响应。`,
        { status: response.status },
      );
    }

    return parsed;
  }

  async checkHealth(options?: AdapterCallOptions): Promise<HubHealthInfo> {
    try {
      const raw = await this.requestJson(
        '/api/v1/health',
        { method: 'GET' },
        options,
      );
      const data =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      return {
        sourceMode: 'hub',
        connectionStatus: 'connected',
        endpointLabel: this.endpointLabel,
        hubVersion: typeof data.version === 'string' ? data.version : 'unknown',
        lastSyncedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        members: normalizeMemberConnections(data.members) ?? undefined,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : '无法连接到本机 Hub 服务。';
      return {
        sourceMode: 'hub',
        connectionStatus: 'disconnected',
        endpointLabel: this.endpointLabel,
        errorMessage: message,
      };
    }
  }

  async listMemberConnections(
    options?: AdapterCallOptions,
  ): Promise<MemberConnectionInfo[] | null> {
    if (this.memberStatusUnsupported) {
      return null;
    }
    try {
      const raw = await this.requestJson(
        '/api/v1/system/members',
        { method: 'GET' },
        options,
      );
      return normalizeMemberConnections(raw);
    } catch (error) {
      if (
        error instanceof HubAdapterError &&
        (error.code === 'NOT_FOUND' || error.status === 405 || error.status === 501)
      ) {
        this.memberStatusUnsupported = true;
        return null;
      }
      if (
        error instanceof HubAdapterError &&
        (error.code === 'AUTH_REQUIRED' || error.code === 'DISCONNECTED')
      ) {
        return null;
      }
      return null;
    }
  }

  async listProjects(options?: AdapterCallOptions): Promise<ProjectSummary[]> {
    const raw = await this.requestJson(
      '/api/v1/projects',
      { method: 'GET' },
      options,
    );
    const localOverrides = readLocalProjectTags();
    const serverTaggedIds = new Set(
      Array.isArray(raw) ? raw.flatMap((project) =>
        project && typeof project.projectId === 'string' && Array.isArray(project.tags)
          ? [project.projectId.trim()]
          : [],
      ) : [],
    );
    return normalizeProjectList(raw).map((project) => {
      if (serverTaggedIds.has(project.projectId)) return project;
      const override = localOverrides[project.projectId];
      if (Array.isArray(override)) {
        return { ...project, tags: [...override] };
      }
      return project;
    });
  }

  async updateProjectTags(
    projectId: string,
    tags: string[],
    options?: AdapterCallOptions,
  ): Promise<string[]> {
    const cleaned = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
    try {
      const raw = await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/tags`,
        {
          method: 'PATCH',
          body: JSON.stringify({ tags: cleaned }),
        },
        options,
      );
      if (
        raw &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        Array.isArray((raw as Record<string, unknown>).tags)
      ) {
        const serverTags = ((raw as Record<string, unknown>).tags as unknown[])
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
        writeLocalProjectTags(projectId);
        return serverTags;
      }
      throw new HubAdapterError('INVALID_RESPONSE', '后端返回的项目标签格式异常。');
    } catch (error) {
      // 当前 Hub 1.0.0 尚未实现 PATCH /projects/:id/tags 时，自动降级为本机浏览器持久分类标签
      if (
        error instanceof HubAdapterError &&
        ((error.code === 'NOT_FOUND' && error.serverCode !== 'PROJECT_NOT_FOUND') ||
          error.status === 405 || error.status === 501)
      ) {
        writeLocalProjectTags(projectId, cleaned);
        return cleaned;
      }
      throw error;
    }
  }

  async createProject(
    request: CreateProjectRequest,
    options?: AdapterCallOptions,
  ): Promise<ProjectSummary> {
    const cleanedTags = request.tags
      ? [...new Set(request.tags.map((t) => t.trim()).filter(Boolean))]
      : [];
    const payload: Record<string, unknown> = {
      projectId: request.projectId.trim(),
      title: request.title.trim(),
      description: request.description?.trim() ?? '',
      ...(request.workspaceId && { workspaceId: request.workspaceId }),
      ...(request.projectDirectory ? { projectDirectory: request.projectDirectory }
        : !request.workspaceId || request.workspaceLabel !== undefined ? { workspaceLabel: request.workspaceLabel?.trim() ?? '' } : {}),
      ...(request.connectDirectory && { connectDirectory: request.connectDirectory }),
      ...(request.excludedMembers?.length && {excludedMembers:request.excludedMembers}),
      members: request.members,
    };
    if (cleanedTags.length > 0) {
      payload.tags = cleanedTags;
    }
    const raw = await this.requestJson(
      '/api/v1/projects',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      options,
    );
    const project = normalizeProject(raw);
    if (!project) {
      throw new HubAdapterError('INVALID_RESPONSE', '新建项目返回格式异常。');
    }
    if (cleanedTags.length > 0 && !Array.isArray((raw as Record<string, unknown>).tags)) {
      writeLocalProjectTags(project.projectId, cleanedTags);
      return { ...project, tags: cleanedTags };
    }
    return project;
  }

  async listWorkspaces(options?: AdapterCallOptions): Promise<WorkspaceSummary[] | null> {
    try {
      const raw = await this.requestJson('/api/v1/workspaces', { method: 'GET' }, options);
      const workspaces = normalizeWorkspaceList(raw);
      if (!workspaces) throw new HubAdapterError('INVALID_RESPONSE', '工作区列表格式异常。');
      return workspaces;
    } catch (error) {
      if (error instanceof HubAdapterError && [404, 405, 501].includes(error.status ?? 0)) return null;
      throw error;
    }
  }

  async createWorkspace(request: CreateWorkspaceRequest, options?: AdapterCallOptions): Promise<WorkspaceSummary> {
    return this.saveWorkspace('/api/v1/workspaces', 'POST', { ...request, name: request.name.trim() }, options);
  }

  async renameWorkspace(workspaceId: string, name: string, options?: AdapterCallOptions): Promise<WorkspaceSummary> {
    const workspace = await this.saveWorkspace(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}`, 'PATCH',
      { name: name.trim() }, options);
    if (workspace.workspaceId !== workspaceId) throw new HubAdapterError('INVALID_RESPONSE', '返回的工作区编号不一致。');
    return workspace;
  }

  private async saveWorkspace(url: string, method: 'POST' | 'PATCH', body: { name: string; directory?: string },
    options?: AdapterCallOptions): Promise<WorkspaceSummary> {
    const raw = await this.requestJson(url, { method, body: JSON.stringify(body) }, options);
    const workspace = normalizeWorkspace(raw);
    if (!workspace) throw new HubAdapterError('INVALID_RESPONSE', '保存工作区返回格式异常。');
    return workspace;
  }

  async listProjectTasks(
    projectId: string,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary[]> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
      { method: 'GET' },
      options,
    );
    return normalizeTaskList(raw);
  }

  async createTask(
    request: CreateTaskRequest,
    options?: AdapterCallOptions,
  ): Promise<TaskSummary> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(request.projectId)}/tasks`,
      {
        method: 'POST',
        body: JSON.stringify({
          taskId: request.taskId.trim(),
          title: request.title.trim(),
          goal: request.goal.trim(),
          initiator: request.initiator ?? 'user',
          currentOwner: request.currentOwner,
          inputVersion: request.inputVersion ?? 'v1',
          launchMembers: request.launchMembers,
          memberModels: request.memberModels,
          memberEfforts: request.memberEfforts,
          geminiSlot: request.geminiSlot,
          workflow: request.workflow,
          executionPermissions: request.executionPermissions,
        }),
      },
      options,
    );
    const task = normalizeTask(raw);
    if (!task) {
      throw new HubAdapterError('INVALID_RESPONSE', '新建事项返回格式异常。');
    }
    return task;
  }

  async getProjectConnections(projectId: string, options?: AdapterCallOptions): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, '', { method: 'GET' }, options);
  }

  async listProjectTestCommands(projectId: string, options?: AdapterCallOptions): Promise<ProjectTestCommand[]> {
    const raw = await this.requestJson(`/api/v1/projects/${encodeURIComponent(projectId)}/test-commands`, { method: 'GET' }, options);
    if (!Array.isArray(raw) || raw.some(item => typeof item?.id !== 'string' || typeof item.label !== 'string')) {
      throw new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的测试命令列表无效。');
    }
    return raw;
  }

  private async requestExecutionPermissions(projectId: string, taskId: string, suffix: string, init: RequestInit,
    options?: AdapterCallOptions): Promise<ExecutionPermissionsSnapshot> {
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/execution-permissions`;
    const raw = await this.requestJson(`${path}${suffix}`, init, options) as ExecutionPermissionsSnapshot;
    if (!raw || !Array.isArray(raw.grants) || (raw.executor !== null && !isAssistantMemberId(raw.executor)) ||
      (raw.workspaceToolPolicy !== undefined && raw.workspaceToolPolicy !== 'workspace' && raw.workspaceToolPolicy !== 'ask') ||
      raw.grants.some(grant => typeof grant?.id !== 'string' || !isAssistantMemberId(grant.member) ||
        !['directory', 'file', 'project_write', 'test'].includes(grant.kind))) {
      throw new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的事项授权无效。');
    }
    return { ...raw, workspaceToolPolicy: raw.workspaceToolPolicy ?? 'workspace' };
  }

  getExecutionPermissions(projectId: string, taskId: string, options?: AdapterCallOptions) {
    return this.requestExecutionPermissions(projectId, taskId, '', { method: 'GET' }, options);
  }

  addExecutionPermissions(projectId: string, taskId: string, request: ExecutionPermissionsRequest) {
    return this.requestExecutionPermissions(projectId, taskId, '', { method: 'POST', body: JSON.stringify(request) });
  }

  revokeExecutionPermission(projectId: string, taskId: string, id: string) {
    return this.requestExecutionPermissions(projectId, taskId, `/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async updateTaskMemberModel(request: UpdateTaskMemberModelRequest): Promise<TaskSummary> {
    const { projectId, taskId, ...body } = request;
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/models`,
      { method: 'PATCH', body: JSON.stringify(body) },
    );
    const updated = normalizeTask(raw);
    if (!updated || updated.projectId !== projectId || updated.taskId !== taskId || !updated.memberModels ||
        updated.revision === undefined) {
      throw new HubAdapterError('INVALID_RESPONSE', '尚未确认事项模型已保存，请重试。');
    }
    if ((updated.memberModels[request.member] ?? null) !== request.model ||
        (request.effort !== undefined && (updated.memberEfforts?.[request.member] ?? null) !== request.effort)) {
      throw new HubAdapterError('CONFLICT', '成员模型已再次更新，请确认当前设置后重试。', { status: 409 });
    }
    return updated;
  }

  async associateProject(projectId: string, directory?: string): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, '', { method: 'POST', body: JSON.stringify({ directory }) });
  }

  async connectProjectDirectory(projectId: string, directory: string, expectedDirectory: string | null): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, '', {
      method: 'POST', body: JSON.stringify({ directory, connect: true, expectedDirectory }),
    });
  }

  async confirmProjectConnection(projectId: string, member: AssistantMemberId): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, `/${encodeURIComponent(member)}/confirm`, {
      method: 'POST', body: '{}',
    });
  }

  async authorizeProjectDirectory(projectId: string, member: AssistantMemberId, expectedDirectory: string): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, `/${encodeURIComponent(member)}/authorize-directory`, {
      method: 'POST', body: JSON.stringify({ expectedDirectory }),
    });
  }

  private async requestProjectConnections(projectId: string, suffix: string, init: RequestInit,
    options?: AdapterCallOptions): Promise<ProjectConnections> {
    const raw = await this.requestJson(`/api/v1/projects/${encodeURIComponent(projectId)}/connections${suffix}`, init, options);
    const connections = normalizeProjectConnections(raw, projectId);
    if (!connections) throw new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的项目关联状态异常。');
    return connections;
  }

  async listWorkbenchApprovals(options?: AdapterCallOptions): Promise<WorkbenchApproval[]> {
    const raw = await this.requestJson('/api/v1/system/approvals', { method: 'GET' }, options);
    const approvals = normalizeWorkbenchApprovals(raw);
    if (!approvals) throw new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的审批列表异常。');
    return approvals;
  }

  async decideWorkbenchApproval(id: string, decision: WorkbenchApprovalDecision): Promise<void> {
    const raw = await this.requestJson(`/api/v1/system/approvals/${encodeURIComponent(id)}`, {
      method: 'POST', body: JSON.stringify({ decision }),
    });
    const acknowledgement = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
    if (acknowledgement?.id !== id || acknowledgement.decision !== decision) {
      throw new HubAdapterError('INVALID_RESPONSE', '未收到本次审批的确认。');
    }
  }

  async updateTaskGoal(
    projectId: string,
    taskId: string,
    goal: string,
    options?: AdapterCallOptions & { expectedRevision?: number },
  ): Promise<TaskSummary> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/goal`,
      {
        method: 'PATCH',
        body: JSON.stringify({ goal: goal.trim(), expectedRevision: options?.expectedRevision }),
      },
      options,
    );
    const task = normalizeTask(raw);
    if (!task) {
      throw new HubAdapterError('INVALID_RESPONSE', '更新目标返回格式异常。');
    }
    return task;
  }

  async getWorkflow(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<WorkflowInfo | null> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/workflow`,
      { method: 'GET' },
      options,
      true,
    );
    return normalizeWorkflowInfo(raw);
  }

  async getPublicTimeline(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<PublicTimelineEvent[]> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/timeline`,
      { method: 'GET' },
      options,
    );
    return normalizeTimelineList(raw);
  }

  async getTaskSessions(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<TaskSessionReference[]> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/sessions`,
      { method: 'GET' },
      options,
    );
    const invalidResponse = () => new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的事项会话数据无效。');
    if (!Array.isArray(raw)) throw invalidResponse();
    const sessions = new Set<string>();
    return raw.map(row => {
      if (!row || typeof row !== 'object') throw invalidResponse();
      const { member, provider, sessionId, createdAt, workspaceMatches, stages, currentRound,
        roundId, generation, contextPercent, roleName, coordinator } = row as Record<string, unknown>;
      if (!isAssistantMemberId(member) ||
          typeof provider !== 'string' || !/^[\w-]{1,128}$/.test(provider) ||
          typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId) ||
          typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt)) ||
          typeof workspaceMatches !== 'boolean') throw invalidResponse();
      const key = provider + '/' + sessionId;
      if (sessions.has(key) || (stages !== undefined && (!Array.isArray(stages) || stages.length > WORKFLOW_STAGES.length ||
          stages.some(id => !WORKFLOW_STAGES.some(stage => stage.id === id)))) ||
          (roleName !== undefined && (typeof roleName !== 'string' || !roleName || roleName.length > 40)) ||
          (coordinator !== undefined && typeof coordinator !== 'boolean') ||
          (currentRound !== undefined && typeof currentRound !== 'boolean') ||
          (roundId !== undefined && (typeof roundId !== 'string' || !/^[\w-]{1,128}$/.test(roundId))) ||
          (generation !== undefined && (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)) ||
          (contextPercent !== undefined && (typeof contextPercent !== 'number' || !Number.isFinite(contextPercent) || contextPercent < 0))) {
        throw invalidResponse();
      }
      sessions.add(key);
      return { member, provider, sessionId, createdAt, workspaceMatches,
        ...(stages !== undefined && { stages }), ...(currentRound !== undefined && { currentRound }),
        ...(roundId !== undefined && { roundId }), ...(generation !== undefined && { generation }),
        ...(roleName !== undefined && { roleName }), ...(coordinator !== undefined && { coordinator }),
        ...(contextPercent !== undefined && { contextPercent }) };
    });
  }

  watchPublicTimeline(
    projectId: string,
    taskId: string,
    afterEventId: string | undefined,
    onEvent: (event: PublicTimelineEvent) => void,
  ): () => void {
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/events`;
    const query = afterEventId ? `?after=${encodeURIComponent(afterEventId)}` : '';
    return this.watchEvents(`${path}${query}`, (type, id, data) => {
      if (type !== 'timeline') return false;
      const event = normalizeTimelineEvent(JSON.parse(data));
      if (!event || event.eventId !== id || event.projectId !== projectId || event.taskId !== taskId) return false;
      onEvent(event);
      return true;
    });
  }

  watchOperatorNotices(onNotice: (notice: OperatorNotice) => void, onUnavailable: () => void): () => void {
    return this.watchEvents('/api/v1/system/notices', (type, id, data) => {
      if (type === 'cursor') return true;
      if (type !== 'operator-notice') return false;
      const raw = JSON.parse(data) as Partial<OperatorNotice> | null;
      if (!raw || raw.eventId !== id || !raw.projectId || typeof raw.projectId !== 'string' ||
        !raw.taskId || typeof raw.taskId !== 'string' || typeof raw.taskTitle !== 'string' ||
        typeof raw.summary !== 'string' ||
        (raw.kind !== 'done' && raw.kind !== 'waiting_login' && raw.kind !== 'needs_attention')) return false;
      onNotice({ eventId: id, projectId: raw.projectId, taskId: raw.taskId, taskTitle: raw.taskTitle,
        summary: raw.summary, kind: raw.kind, ...(typeof raw.status === 'string' && { status: raw.status }) });
      return true;
    }, onUnavailable);
  }

  private watchEvents(path: string, onFrame: (type: string, id: string, data: string) => boolean,
    onUnavailable?: () => void): () => void {
    const controller = new AbortController();
    const { signal } = controller;
    let lastEventId: string | undefined;
    let retryDelay = 1000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = async () => {
      try {
        const response = await fetchWithAbortFallback(`${this.baseUrl}${path}`, {
          credentials: 'same-origin',
          headers: {
            ...this.extraHeaders,
            Accept: 'text/event-stream',
            ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
          },
        }, signal);
        if (signal.aborted) {
          await response.body?.cancel();
          return;
        }
        if ([204, 400, 401, 403, 404, 405, 501].includes(response.status)) {
          await response.body?.cancel();
          if (!signal.aborted && [204, 404, 405, 501].includes(response.status)) onUnavailable?.();
          return;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`HTTP ${response.status}`);
        }
        if (
          !response.body || typeof TextDecoder !== 'function' ||
          !response.headers.get('content-type')?.includes('text/event-stream')
        ) {
          await response.body?.cancel();
          if (!signal.aborted) onUnavailable?.();
          return;
        }

        await readHubEventStream(response.body, signal, (type, id, data) => {
          if (signal.aborted || !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) ||
            (lastEventId !== undefined && Number(id) <= Number(lastEventId))) return;
          try {
            if (!onFrame(type, id, data)) return;
          } catch {
            return;
          }
          lastEventId = id;
          retryDelay = 1000;
        });
      } catch {
        // 短暂断线时沿用最近接收的编号重新连接。
      }
      if (!signal.aborted) {
        retryTimer = setTimeout(() => void connect(), retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      }
    };

    void connect();
    return () => {
      controller.abort();
      clearTimeout(retryTimer);
    };
  }

  async listMemberInbox(
    projectId: string,
    recipient: AssistantMemberId,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]> {
    const base = options?.taskId
      ? `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(options.taskId)}`
      : `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const raw = await this.requestJson(
      `${base}/inboxes/${encodeURIComponent(recipient)}`,
      { method: 'GET' },
      options,
    );
    return normalizeInboxList(raw);
  }

  async getInboxHandoffDetail(
    projectId: string,
    recipient: AssistantMemberId,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail> {
    const base = options?.taskId
      ? `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(options.taskId)}`
      : `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const raw = await this.requestJson(
      `${base}/inboxes/${encodeURIComponent(recipient)}/handoffs/${encodeURIComponent(handoffId)}`,
      { method: 'GET' },
      options,
    );
    const detail = normalizeInboxDetail(raw);
    if (!detail) {
      throw new HubAdapterError(
        'INVALID_RESPONSE',
        '交接详情返回格式异常，未能读取定向正文。',
      );
    }
    return detail;
  }

  async listOperatorInbox(
    projectId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxEntrySummary[]> {
    const base = options?.taskId
      ? `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(options.taskId)}`
      : `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const raw = await this.requestJson(
      `${base}/inboxes/user`,
      { method: 'GET' },
      options,
    );
    return normalizeInboxList(raw);
  }

  async getOperatorInboxDetail(
    projectId: string,
    handoffId: string,
    options?: InboxScopeOptions,
  ): Promise<InboxHandoffDetail> {
    const base = options?.taskId
      ? `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(options.taskId)}`
      : `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const raw = await this.requestJson(
      `${base}/inboxes/user/handoffs/${encodeURIComponent(handoffId)}`,
      { method: 'GET' },
      options,
    );
    const detail = normalizeInboxDetail(raw);
    if (!detail) {
      throw new HubAdapterError(
        'INVALID_RESPONSE',
        '我的收件箱详情返回格式异常。',
      );
    }
    return detail;
  }

  async openEvidence(
    projectId: string,
    evidenceId: string,
    options?: AdapterCallOptions,
  ): Promise<AuthorizedEvidencePayload> {
    try {
      const raw = await this.requestJson(
        `/api/v1/projects/${encodeURIComponent(projectId)}/evidence/${encodeURIComponent(evidenceId)}`,
        { method: 'GET' },
        options,
      );
      const payload = normalizeEvidencePayload(raw);
      if (!payload) {
        throw new HubAdapterError(
          'EVIDENCE_UNAVAILABLE',
          '证据响应格式不完整，暂无法预览。',
        );
      }
      return payload;
    } catch (error) {
      if (
        error instanceof HubAdapterError &&
        (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')
      ) {
        throw new HubAdapterError(
          'EVIDENCE_UNAVAILABLE',
          error.message,
          { status: error.status },
        );
      }
      throw error;
    }
  }

  async sendPublicGroupMessage(
    request: SendGroupMessageRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult> {
    return this.postTaskMessage({ ...request, kind: 'group' }, options);
  }

  async sendQuickDispatch(
    request: QuickDispatchRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult> {
    return this.postTaskMessage({ ...request, kind: 'quick_dispatch' }, options);
  }

  private async postTaskMessage(
    request: SendGroupMessageRequest | QuickDispatchRequest,
    options?: AdapterCallOptions,
  ): Promise<SendGroupMessageResult> {
    const wireBody: Record<string, unknown> = {
      requestId: request.requestId,
      kind: request.kind,
      text: request.text.trim(),
      expectedVersion: request.expectedVersion,
    };
    if (request.expectedRevision !== undefined) {
      wireBody.expectedRevision = request.expectedRevision;
    }
    if (request.kind==='quick_dispatch' && request.expectedGeminiSlot) wireBody.expectedGeminiSlot=request.expectedGeminiSlot;
    if (request.kind === 'quick_dispatch' && request.parallel) {
      // An older Hub rejects the distinct kind instead of sending to one person.
      const { members, reviewer, models, efforts, projectFiles, directory } = request.parallel;
      Object.assign(wireBody,{kind:'parallel_dispatch',members,reviewer,models,efforts,projectFiles,directory});
      if (request.delegation?.management==='free') {
        for (const key of ['delegationMode','management','delegationScope','delegationBudget','delegationMembers','dualCloud','duties','difficulty'] as const) {
          if (request.delegation[key]!==undefined) wireBody[key]=request.delegation[key];
        }
      }
    } else if (request.kind === 'quick_dispatch') {
      wireBody.recipient = request.recipient;
      if (request.delegation) {
        for (const key of ['delegationMode','management','delegationScope','delegationBudget','delegationMembers','dualCloud'] as const) {
          if (request.delegation[key]!==undefined) wireBody[key]=request.delegation[key];
        }
      }
      // CHK-02：快捷派发选定的模型必须随请求体透传，否则真实 Hub 链路静默丢弃
      if (request.requestedModel !== undefined) {
        wireBody.requestedModel = request.requestedModel;
      }
      if (request.requestedEffort !== undefined) wireBody.requestedEffort = request.requestedEffort;
    } else if (request.captureToGoal === true) {
      wireBody.captureToGoal = true;
    }

    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(request.projectId)}/tasks/${encodeURIComponent(request.taskId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(wireBody),
      },
      options,
    );

    const receipt = normalizeSendMessageResult(raw, request.requestId);
    if (!receipt || (request.kind === 'quick_dispatch' && !receipt.handoffId)) {
      throw new HubAdapterError(
        'INVALID_RESPONSE',
        '后端未返回有效的消息事件编号，请刷新确认是否已写入。',
      );
    }
    return receipt;
  }

  async controlTask(request: TaskControlRequest): Promise<void> {
    const { projectId, taskId, ...body } = request;
    const result = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/control`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    // A replay of a successful launch retains its first handoff. An active
    // round returned without a handoff did not accept the proposed roles.
    if (request.action === 'start_workflow' && result && typeof result === 'object' &&
        'created' in result && result.created === false && !('handoffId' in result)) {
      throw new HubAdapterError('CONFLICT', '已有工作流正在进行，本次岗位设置未生效。可回到工作流视图查看当前分工。', { status: 409 });
    }
  }

  async pickDirectory(
    options?: AdapterCallOptions & { initialPath?: string; kind?: 'file' | 'directory' },
  ): Promise<DirectoryPickResult | null> {
    try {
      const raw = await this.requestJson(
        '/api/v1/system/pick-directory',
        {
          method: 'POST',
          body: JSON.stringify({
            initialPath: options?.initialPath?.trim() || undefined,
            kind: options?.kind,
          }),
        },
        options,
      );
      const data = raw as Record<string, unknown> | null;
      if (data?.cancelled === true) {
        return { cancelled: true, source: 'native_hub' };
      }
      if (data?.cancelled === false && typeof data.path === 'string' && data.path.trim()) {
        return {
          cancelled: false,
          path: data.path.trim(),
          isPartialBrowserPath: false,
          source: 'native_hub',
        };
      }
      throw new HubAdapterError('INVALID_RESPONSE', '本机 Hub 返回的目录选择结果格式异常。');
    } catch (error) {
      // 后端尚未实现本机目录选择器接口时返回 null，由前端自动回退至浏览器目录选择器
      if (
        error instanceof HubAdapterError &&
        (error.code === 'NOT_FOUND' || error.status === 405 || error.status === 501)
      ) {
        return null;
      }
      throw error;
    }
  }

  async listExecutionRuns(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<import('../types/hub').ExecutionRun[]> {
    const raw = await this.requestJson(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/runs`,
      {},
      options,
    );
    return normalizeExecutionRunList(raw);
  }

  async getRunnerModelCapabilities(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<RunnerModelCapabilities | null> {
    return this.readModelCapabilities(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/models`, options,
    );
  }

  async getProjectModelCapabilities(projectId: string, member: AssistantMemberId, options?: ModelCapabilityOptions) {
    const query = new URLSearchParams({ member });
    if (options?.refresh) query.set('refresh', '1');
    if (member === 'gemini' && options?.geminiSlot) query.set('geminiSlot', options.geminiSlot);
    return this.readModelCapabilities(
      `/api/v1/projects/${encodeURIComponent(projectId)}/models?${query}`, options,
    );
  }

  private async readModelCapabilities(path: string, options?: AdapterCallOptions): Promise<RunnerModelCapabilities | null> {
    try {
      const raw = await this.requestJson(path, {}, options);
      return normalizeRunnerCapabilities(raw);
    } catch (error) {
      // 受管控运行器未配置或后端尚未提供探测接口时视为不可用
      if (
        error instanceof HubAdapterError &&
        (error.code === 'NOT_FOUND' || error.status === 404)
      ) {
        return null;
      }
      throw error;
    }
  }
}
