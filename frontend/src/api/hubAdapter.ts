import { isAssistantMemberId } from '../constants/members';
import type {
  AssistantMemberId,
  AuthorizedEvidencePayload,
  CreateProjectRequest,
  CreateTaskRequest,
  CreateWorkspaceRequest,
  DataSourceMode,
  DirectoryPickResult,
  ExecutionPermissionsRequest,
  ExecutionPermissionsSnapshot,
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

export interface RecordManagement {
  listArchivedProjects(options?: AdapterCallOptions): Promise<ProjectSummary[]>;
  listArchivedTasks(projectId: string, options?: AdapterCallOptions): Promise<TaskSummary[]>;
  editProject(project: ProjectSummary, changes: { title: string; description: string }): Promise<ProjectSummary>;
  setProjectArchived(project: ProjectSummary, archived: boolean): Promise<ProjectSummary>;
  editTask(task: TaskSummary, title: string): Promise<TaskSummary>;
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
    options?: AdapterCallOptions,
  ): Promise<RunnerModelCapabilities | null>;
  /** 旧接口按事项查询Antigravity的模型能力。 */
  getRunnerModelCapabilities?(
    projectId: string,
    taskId: string,
    options?: AdapterCallOptions,
  ): Promise<import('../types/hub').RunnerModelCapabilities | null>;
}

export function detectLeadingMention(text: string): AssistantMemberId | null {
  const trimmed = text.trim();
  if (/^@antigravity(?:\s|$|[，,。！？:：])/i.test(trimmed)) {
    return 'antigravity';
  }
  if (/^@codex(?:\s|$|[，,。！？:：])/i.test(trimmed)) {
    return 'codex';
  }
  if (/^@deepseek(?:\s|$|[，,。！？:：])/i.test(trimmed)) {
    return 'deepseek';
  }
  return null;
}

const LOCAL_PROJECT_TAGS_KEY = 'our_future_public_project_tags_v1';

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
            '已连通本机 Hub，但尚未建立有效操作者会话（HTTP 401）。请使用 Hub 终端给出的启动链接重新打开控制台。',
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
      ...(!request.workspaceId || request.workspaceLabel !== undefined
        ? { workspaceLabel: request.workspaceLabel?.trim() ?? '' } : {}),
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
    if ((updated.memberModels[request.member] ?? null) !== request.model) {
      throw new HubAdapterError('CONFLICT', '成员模型已再次更新，请确认当前设置后重试。', { status: 409 });
    }
    return updated;
  }

  async associateProject(projectId: string, directory?: string): Promise<ProjectConnections> {
    return this.requestProjectConnections(projectId, '', { method: 'POST', body: JSON.stringify({ directory }) });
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
    const members = new Set<AssistantMemberId>();
    return raw.map(row => {
      if (!row || typeof row !== 'object') throw invalidResponse();
      const { member, provider, sessionId, createdAt, workspaceMatches } = row as Record<string, unknown>;
      if (!isAssistantMemberId(member) || members.has(member) ||
          typeof provider !== 'string' || !/^[\w-]{1,128}$/.test(provider) ||
          typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId) ||
          typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt)) ||
          typeof workspaceMatches !== 'boolean') throw invalidResponse();
      members.add(member);
      return { member, provider, sessionId, createdAt, workspaceMatches };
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
    if (request.kind === 'quick_dispatch') {
      wireBody.recipient = request.recipient;
      // CHK-02：快捷派发选定的模型必须随请求体透传，否则真实 Hub 链路静默丢弃
      if (request.requestedModel !== undefined) {
        wireBody.requestedModel = request.requestedModel;
      }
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

  async getProjectModelCapabilities(projectId: string, member: AssistantMemberId, options?: AdapterCallOptions) {
    return this.readModelCapabilities(
      `/api/v1/projects/${encodeURIComponent(projectId)}/models?member=${encodeURIComponent(member)}`, options,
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
