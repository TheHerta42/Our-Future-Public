export type WorkBuddyMember = 'workbuddy' | 'workbuddy-intl';
export type WorkBuddyMap<T> = Partial<Record<WorkBuddyMember, T>>;
export type AssistantMemberId = 'codex' | 'antigravity' | 'deepseek' | 'gemini' | WorkBuddyMember;
export type MemberId = AssistantMemberId | 'user';
export type TaskMemberModels = Partial<Record<AssistantMemberId, string>>;
export const REASONING_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type ReasoningLevel = typeof REASONING_LEVELS[number];
export const isReasoningLevel = (v: unknown): v is ReasoningLevel => (REASONING_LEVELS as readonly unknown[]).includes(v);
export function isMemberEffort(member: unknown, value: unknown): value is ReasoningLevel {
  if (!isReasoningLevel(value)) return false;
  if (member === 'deepseek') return ['off','low','high','max'].includes(value);
  if (member === 'codex') return value !== 'off';
  return member === 'antigravity' && ['low','medium','high','xhigh'].includes(value);
}
export type TaskMemberEfforts = Partial<Record<AssistantMemberId, ReasoningLevel>>;
export type SaveTaskModel = (member: AssistantMemberId, model: string | null, effort?: ReasoningLevel | null) => Promise<void>;
export interface UpdateTaskMemberModelRequest {
  projectId: string;
  taskId: string;
  member: AssistantMemberId;
  model: string | null;
  effort?: ReasoningLevel | null;
  expectedRevision: number;
  requestId: string;
}

export type TaskMode = 'daily' | 'workflow';

export type WorkflowStageId =
  | 'draft'
  | 'review'
  | 'finalize'
  | 'execute'
  | 'supervise'
  | 'approve';

export type WorkflowRoles = Record<WorkflowStageId, AssistantMemberId>;

export type WorkflowSessionPolicy = 'stage' | 'shared' | 'custom';
export type WorkflowSessionGroups = Partial<Record<WorkflowStageId, string>>;
export interface WorkflowSessionOptions {
  sessionPolicy?: WorkflowSessionPolicy;
  sessionGroups?: WorkflowSessionGroups;
}

export type WorkflowStageModels = Partial<Record<WorkflowStageId, string>>;
export type WorkflowStageEfforts = Partial<Record<WorkflowStageId, ReasoningLevel>>;
export interface WorkflowStageModelOptions {
  stageModels?: WorkflowStageModels;
  stageEfforts?: WorkflowStageEfforts;
}

export interface WorkflowLaunchOptions extends WorkflowSessionOptions, WorkflowStageModelOptions {
  roles?: Partial<WorkflowRoles>;
  autoFinalize?: boolean;
}

export type ReceiptOutcome = 'complete' | 'return' | 'decision' | 'no_objections';

export interface WorkflowChatter {
  receiptId?: string;
  handoffId?: string;
  stage: WorkflowStageId;
  memberId: AssistantMemberId;
  memberName: string;
  outcome: ReceiptOutcome;
  message: string;
  at: string;
}

export type WorkflowDelivery = 'next_handoff' | 'pause_and_resume';
export type WorkflowRequirementStatus = 'registered' | 'delivered' | 'included';

export interface WorkflowRequirementReference {
  requirementId: string;
  status: WorkflowRequirementStatus;
  handoffId?: string;
}

export interface WorkflowRequirement extends WorkflowRequirementReference {
  messageEventId: string;
  text: string;
  note?: string | null;
  delivery: WorkflowDelivery;
  recipient?: AssistantMemberId;
  receiptId?: string;
  sourceReceiptId?: string;
}

export interface WorkflowDeferredMessage {
  deferredMessageId: string;
  messageEventId: string;
  text: string;
  note: string | null;
  createdAt: string;
  sourceInputVersion: string;
}

export interface WorkflowRevision {
  workflowId: string;
  revisionWorkflowId: string;
  inputVersion: string;
  artifactVersion: string;
  artifact: EvidenceRef;
  revisedAt: string;
}

export interface WorkflowAssistance {
  assistanceId: string;
  handoffId: string;
  helperHandoffId: string;
  requester: AssistantMemberId;
  recipient: AssistantMemberId;
  question: string;
  mode: 'continue' | 'wait';
  status: 'queued' | 'working' | 'needs_reply' | 'answered' | 'cancelled' | 'check';
  answer?: string;
  receiptId?: string;
  adopted?: boolean;
  stage?: WorkflowStageId;
  stoppedWaiting?: boolean;
  requirementId?: string;
}

export interface WorkflowInfo extends WorkflowSessionOptions, WorkflowStageModelOptions {
  workflowId: string;
  inputVersion?: string;
  recentChatter?: WorkflowChatter[];
  waitingReceiptId?: string;
  waitingHandoffId?: string;
  currentHandoffId?: string;
  currentHandoffStatus?: string;
  currentHandoffStarted?: boolean;
  holdAfterHandoffId?: string;
  heldNextStage?: WorkflowStageId | null;
  heldReceiptId?: string;
  heldDesktopMember?: WorkBuddyMember;
  heldRecipientChanged?: boolean;
  nextStage?: WorkflowStageId | null;
  returnTargets?: WorkflowStageId[];
  requirements?: WorkflowRequirement[];
  deferredMessages?: WorkflowDeferredMessage[];
  revisionHistory?: WorkflowRevision[];
  assistance?: WorkflowAssistance[];
  lastCheckpoint?: {
    at: string;
    note: string;
    completed: string[];
    remaining: string[];
    evidenceCount: number;
  };
  pendingAdjustment?: {
    action: 'return' | 'resume' | 'retarget';
    targetStep: WorkflowStageId;
    state: 'stopping' | 'reconciling';
    recipient?: AssistantMemberId;
  };
  step: WorkflowStageId | null;
  status: string;
  roles: WorkflowRoles;
  autoFinalizeEnabled?: boolean;
  planVersion?: string | null;
  draftVersion?: string | null;
  artifactVersion?: string | null;
  finalArtifact?: EvidenceRef | null;
  /** 中断时操作者补充的要求；刷新后仍可从此处取回 */
  waitingInput?: string | null;
  /** 本轮启动时冻结的操作者输入 */
  operatorInput?: string | null;
}

export type TaskStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'pausing'
  | 'paused'
  | 'needs_check';

export type TimelineEventStatus =
  | 'tool_blocked'
  | 'tool_operation'
  | 'failed'
  | 'reconciling'
  | 'dispatch_requeued'
  | 'queued'
  | 'claimed'
  | 'cancelled'
  | 'completed'
  | 'superseded'
  | 'info';

export type TimelineEventType =
  | 'handoff'
  | 'receipt'
  | 'message'
  | 'version_notice'
  | 'workflow'
  | 'status';

/** 群聊内独立状态条的视觉状态（与普通消息框完全区隔） */
export type ActivityPhase = 'working' | 'reviewing' | 'done' | 'waiting';

export interface OperatorNotice {
  eventId: string;
  projectId: string;
  taskId: string;
  taskTitle: string;
  kind: 'done' | 'waiting_login' | 'needs_attention';
  status?: string;
  summary: string;
}

export type InboxKind = 'assignment' | 'notice';

export type EvidenceAccessStatus = 'authorized' | 'unavailable' | 'revoked';

export type AllowedAction =
  | 'refresh'
  | 'open_inbox'
  | 'send_message'
  | 'send_group_message'
  | 'quick_dispatch'
  | 'send_handoff'
  | 'capture_goal'
  | 'start_workflow'
  | 'pause'
  | 'resume'
  | 'return_to_execute'
  | 'resolve_handoff_decision'
  | 'expedite'
  | 'replace_version'
  | 'reassign'
  | 'retry_dispatch'
  | 'start_once'
  | 'reset_automatic_budget'
  | (string & {});

/** 模型来源标签：ACP 确认 / 系统默认 / 客户端上报 / 未上报 */
export type ModelSource = 'acp_confirmed' | 'acp_default' | 'client_reported' | 'unreported';

export type SessionBusyOrigin = 'acp_write_handle' | 'deepseek_desktop_bridge';

/** 逐次运行的安全公开结构（后端 runsFor 标准化输出） */
export type SoloScope = 'text'|'read'|'edit'|'work';
export interface CloudProgress {
  slot:'edge'|'chrome';
  state:string;
  phase:string|null;
  counted:boolean;
  submittedAt:string|null;
  lastProgressAt:string|null;
  checkedAt:string|null;
  linked:boolean;
  answerSaved:boolean;
  draftSaved?:boolean;
  receiptSaved:boolean;
  webStopped:boolean;
  pageModel:string|null;
  pageEffort:string|null;
}
export interface CloudRoute {
  slot:'edge'|'chrome';
  busy:boolean;
  pendingCheck:boolean;
  last?:CloudProgress & {handoffId:string;at:string;effectiveModel:string|null;runState:string};
}

export interface ExecutionRun {
  cloud?:CloudProgress;
  runId: string;
  handoffId: string;
  recipient: AssistantMemberId;
  source: string;
  state: string;
  createdAt: string;
  queuedAt?: string;
  budgetPausedAt?: string;
  unconfirmedAt?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  /** null 表示本次派发选择「系统/CLI 默认」 */
  requestedModel: string | null;
  effectiveModel: string | null;
  modelSource: ModelSource;
  provider: string | null;
  errorCode: string | null;
  metadata?: {
    sessionBusyOrigin?: SessionBusyOrigin;
    contextAtDispatch?: { pressureTokens: number; contextWindow: number };
  };
  approvalCount: number;
  detail: string | null;
}

export interface RunnerModelCapabilities {
  reasoning?: { model: string; levels: ReasoningLevel[]; current: ReasoningLevel | null }[];
  probed: boolean;
  authStatus: 'ready' | 'login_required' | 'unknown' | string;
  defaultModel: string | null;
  candidates: string[] | null;
  switchSupported: boolean | null;
  managed: boolean;
  note: string | null;
}

export type DataSourceMode = 'demo' | 'hub';
export type ConnectionStatus =
  | 'connected'
  | 'auth_required'
  | 'disconnected'
  | 'reconnecting';
export type DemoLedgerStage = 'queued' | 'completed';

export interface CapturedGoalEntry {
  id: string;
  text: string;
  createdAt: string;
  eventId: string;
  source: 'initial' | 'user_message';
}

export interface ProjectSummary {
  excludedMembers?:AssistantMemberId[];
  rootDirectory?:string;
  cloudSlots?:{active:'edge'|'chrome';held:('edge'|'chrome')[]};
  recentTaskTitle?:string;
  projectId: string;
  title: string;
  description: string;
  workspaceId?: string;
  workspaceLabel: string;
  /** 项目分类标签，支持按标签筛选与分组 */
  tags: string[];
  taskCount: number;
  activeMembers: AssistantMemberId[];
  updatedAt: string;
  revision?: number;
  archivedAt?: string;
}

export interface CreateProjectRequest {
  excludedMembers?:AssistantMemberId[];
  projectId: string;
  title: string;
  description?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  projectDirectory?: string;
  connectDirectory?: string;
  tags?: string[];
  members: AssistantMemberId[];
}

export interface WorkspaceSummary {
  workspaceId: string;
  name: string;
  directory: string;
  available: boolean;
}

export interface CreateWorkspaceRequest {
  name: string;
  directory: string;
}

export interface CreateTaskRequest {
  projectId: string;
  taskId: string;
  title: string;
  goal: string;
  initiator?: MemberId;
  currentOwner?: MemberId;
  geminiSlot?: 'edge' | 'chrome';
  inputVersion?: string;
  memberModels?: TaskMemberModels;
  memberEfforts?: TaskMemberEfforts;
  launchMembers?: AssistantMemberId[];
  workflow?: WorkflowLaunchOptions;
  executionPermissions?: ExecutionPermissionsRequest;
}

export type ReferencePermissionAccess = 'list' | 'read';
export type WorkspaceToolPolicy = 'workspace' | 'ask';

export interface ReferencePermission {
  path: string;
  kind: 'directory' | 'file';
  access: ReferencePermissionAccess;
  member: AssistantMemberId;
}

export interface ExecutionPermissionsRequest {
  workspaceToolPolicy?: WorkspaceToolPolicy;
  references?: ReferencePermission[];
  projectWrite?: boolean;
  testIds?: string[];
  executor?: AssistantMemberId;
  executionPermissionHandoff?: 'grant' | 'without';
  executionPermissionConfirmation?: string;
}

export interface ExecutionPermissionGrant {
  id: string;
  member: AssistantMemberId;
  kind: ReferencePermission['kind'] | 'project_write' | 'test';
  access?: ReferencePermissionAccess;
  path?: string;
  testId?: string;
  label?: string;
}

export interface ExecutionPermissionsSnapshot {
  workspaceToolPolicy?: WorkspaceToolPolicy;
  grants: ExecutionPermissionGrant[];
  executor: AssistantMemberId | null;
}

export interface ProjectTestCommand {
  id: string;
  label: string;
}

export type ProjectAppState = 'unbound' | 'linked' | 'session_ready' | 'requested' | 'manual' | 'unavailable' | 'authorization_required';

export interface ProjectConnections {
  manualDispatch?: boolean;
  projectId: string;
  directory: string | null;
  apps: {
    member: AssistantMemberId;
    state: ProjectAppState;
    detail: string | null;
    nativeProjectId: string | null;
    runnable: boolean;
    directAvailable?: boolean;
  }[];
}

export type WorkbenchApprovalDecision = 'allow_once' | 'allow_task' | 'deny';

export interface WorkbenchApproval {
  id: string;
  projectId: string;
  taskId: string;
  projectTitle?: string;
  taskTitle?: string;
  member: AssistantMemberId | 'gemini-edge' | 'gemini-chrome';
  runId: string;
  tool: string;
  title: string;
  option: string;
  reason?: string | null;
  expiresAt: string;
  action?: 'list' | 'read' | 'project_write' | 'test' | 'executor_handoff' | 'terminal_command' | 'browser_page' | 'external_write';
  scope?: string;
  rememberable?: boolean;
}

export interface TaskDispatchIssue {
  cloud?:CloudProgress;
  readiness?: { received:number; total:number };
  notSent?: boolean;
  state: 'authentication_required' | 'failed' | 'waiting_approval' | 'needs_check' | 'model_blocked';
  handoffId: string;
  recipient?: AssistantMemberId;
  runId?: string;
  detail: string;
  attemptedAt: string;
  waitingSince?: string;
  startConfirmed?: boolean;
  busyAttempts?: number;
  canRetry: boolean;
  canRecover?: boolean;
  canStartOnce?: boolean;
}

export interface PendingHandoffDecision {
  handoffId: string;
  receiptId: string;
  member: AssistantMemberId;
  summary: string;
}

export interface TaskSummary {
  soloScope?:SoloScope|null;
  cloudRoute?:CloudRoute;
  awaitingTeamReply?: boolean;
  teamActivity?: string;
  geminiSlot?: 'edge' | 'chrome' | null;
  projectId: string;
  taskId: string;
  title: string;
  goal: string;
  memberModels?: TaskMemberModels;
  memberEfforts?: TaskMemberEfforts;
  capturedGoals: CapturedGoalEntry[];
  supportsGoalCapture: boolean;
  mode: TaskMode;
  status: TaskStatus;
  initiator: MemberId;
  currentOwner: MemberId;
  resultRecipient: MemberId;
  participants: AssistantMemberId[];
  currentVersion: string;
  revision?: number;
  allowedActions: AllowedAction[];
  dispatch?: TaskDispatchIssue;
  dispatchIssues?: TaskDispatchIssue[];
  workflowDecisionQueuedHandoffs?: Array<{ handoffId: string; summary: string }>;
  pendingHandoffDecisions?: PendingHandoffDecision[];
  updatedAt: string;
  archivedAt?: string;
  latestOutcome?: string;
  versionBanner?: string;
}

export interface TaskSessionReference {
  member: AssistantMemberId;
  roleName?: string;
  coordinator?: boolean;
  provider: string;
  sessionId: string;
  createdAt: string;
  workspaceMatches: boolean;
  stages?: WorkflowStageId[];
  currentRound?: boolean;
  roundId?: string;
  generation?: number;
  contextPercent?: number;
}

export interface TaskControlRequest extends WorkflowLaunchOptions {
  projectId: string;
  taskId: string;
  action: 'retry_dispatch' | 'start_once' | 'reset_automatic_budget' | 'start_workflow' | 'withdraw_handoff' | 'pause' | 'resume' | 'return_to_execute' | 'resolve_handoff_decision' | 'recover' | 'interrupt' | 'reassign'
    | 'set_workflow_hold' | 'release_workflow_hold' | 'return_workflow_stage' | 'add_workflow_requirement'
    | 'defer_workflow_message' | 'revise_completed_workflow' | 'retarget_workflow'
    | 'request_workflow_assistance' | 'adopt_workflow_assistance' | 'stop_waiting_for_workflow_assistance';
  workflowId?: string;
  handoffId?: string;
  hold?: boolean;
  messageEventId?: string;
  deferredMessageIds?: string[];
  artifactVersion?: string;
  delivery?: WorkflowDelivery;
  requestedModel?: string | null;
  assistanceId?: string;
  question?: string;
  mode?: WorkflowAssistance['mode'];
  receiptId?: string;
  resolution?: 'continue' | 'close';
  step?: WorkflowStageId;
  recipient?: AssistantMemberId;
  executionPermissionHandoff?: 'grant' | 'without';
  executionPermissionConfirmation?: string;
  replaceHandoffId?: string;
  note?: string;
  requestId: string;
  expectedVersion: string;
  expectedRevision?: number;
  discardRunningClaim?: true;
  useTaskModel?: boolean;
  evidenceIds?: string[];
  /** 中断补充要求；重跑时作为新一轮的冻结输入 */
  operatorInput?: string;
}

/**
 * 公开时间线事件：严格只包含公开可见字段，不包含收件箱定向正文（body）。
 */
export interface PublicTimelineEvent {
  canWithdraw?: boolean;
  deferredMessageId?: string;
  quickDispatch?: { handoffId: string; recipient: AssistantMemberId; status: TimelineEventStatus; canMerge: boolean };
  workflowRequirement?: WorkflowRequirementReference;
  eventId: string;
  projectId: string;
  taskId: string;
  handoffId?: string;
  eventType: TimelineEventType;
  workflowStage?: WorkflowStageId;
  receiptPreview?: ReceiptPreview;
  /** 当 eventType === 'status' 时，描述“正在工作 / 正在验收 / 工作完毕”等状态条阶段 */
  activityPhase?: ActivityPhase;
  /** 状态条的简短补充说明（如耗时或核验对象） */
  activityDetail?: string;
  sender: MemberId;
  recipient?: MemberId;
  deliverTo?: MemberId;
  summary: string;
  status: TimelineEventStatus;
  inputVersion?: string;
  createdAt: string;
  collapsibleNote?: string;
  isSupersededVersion?: boolean;
  containsLiteralAt?: boolean;
  capturedToGoal?: boolean;
}

export interface SendGroupMessageRequest {
  projectId: string;
  taskId: string;
  requestId: string;
  kind: 'group';
  text: string;
  expectedVersion: string;
  expectedRevision?: number;
  captureToGoal?: boolean;
}

export interface ParallelDispatch {
  members: AssistantMemberId[];
  reviewer: AssistantMemberId | null;
  models?: Partial<Record<AssistantMemberId,string|null>>;
  efforts?: Partial<Record<AssistantMemberId,ReasoningLevel|null>>;
  directory?: string;
  projectFiles?: string[];
}
export type QuickDispatchRequest = Omit<SendGroupMessageRequest, 'kind' | 'captureToGoal'> & {
  kind: 'quick_dispatch';
  expectedGeminiSlot?: 'edge'|'chrome';
  parallel?: ParallelDispatch;
  delegation?: import('../api/delegations').DelegationOptions;
  recipient: AssistantMemberId;
  /** 省略沿用事项设置；null 为本次使用客户端默认。 */
  requestedModel?: string | null;
  requestedEffort?: ReasoningLevel | null;
};

export interface SendGroupMessageResult {
  requestId: string;
  eventId: string;
  handoffId?: string;
  status: string;
  created?: boolean;
  event?: PublicTimelineEvent;
  capturedGoal?: CapturedGoalEntry;
  /** 样例模式下触发 @成员 后的演示回复与状态条（真实 Hub 由服务端事件流推进） */
  simulatedFollowUp?: boolean;
}

export interface EvidenceRef {
  id: string;
  name: string;
  mimeType: string;
  sha256?: string;
  version?: string;
  /** 面向操作者的自然语言说明：这份材料支持什么具体结论 */
  summary?: string;
  /** Hub 记录的授权范围；旧记录可能缺失 */
  authorization?: {
    subject: 'user' | 'member';
    actions: string[];
    taskId: string;
    granted: boolean;
  };
  accessStatus: EvidenceAccessStatus;
  unavailableReason?: string;
  authorizedEndpoint?: string;
}

export interface InboxEntrySummary {
  projectId: string;
  taskId: string;
  taskTitle: string;
  handoffId: string;
  sender: MemberId;
  assignedTo?: MemberId;
  submittedAt?: string;
  deliverTo?: MemberId;
  /** 实际收件人；'user' 表示操作者自己的「我的收件箱」 */
  recipient: MemberId;
  sequence: number;
  kind: InboxKind;
  status: TimelineEventStatus;
  inputVersion: string;
  createdAt: string;
  evidenceCount: number;
  hasAccess: boolean;
  receiptPreview?: ReceiptPreview;
}

export interface ReceiptTransition {
  action: 'advance' | 'return' | 'decision' | 'finish';
  nextStage: WorkflowStageId | null;
  nextMember: MemberId | null;
  status: 'active' | 'held' | 'needs_review' | 'completed';
}

export interface ReceiptPreview {
  bodyLength?:number;
  receiptId?: string;
  decisionResolution?: 'continue' | 'close' | 'return_to_execute';
  memberId: AssistantMemberId;
  stage: WorkflowStageId | null;
  outcome?: ReceiptOutcome;
  handoffMessage: string;
  transition?: ReceiptTransition;
  checkStats?: { passed: number; total: number };
}

export interface ReceiptCheck {
  id: string;
  status: 'passed' | 'failed' | 'pending';
  reason?: string;
}

export interface ReceiptDetail extends Partial<ReceiptPreview> {
  body: string;
  deliverTo: MemberId;
  submittedAt: string;
  verifiedVersion: string;
  summary?: string;
  handoffId?: string;
  runId?: string;
  draftVersion?: string;
  planVersion?: string;
  artifactVersion?: string;
  evidenceIds?: string[];
  evidence?: EvidenceRef[];
  requiredChecks?: string[];
  passedChecks?: string[];
  checks?: ReceiptCheck[];
  result?: unknown;
  rawMetadata?: Record<string, unknown>;
}

export interface InboxHandoffDetail {
  projectId: string;
  taskId: string;
  handoffId: string;
  sender: MemberId;
  assignedTo?: MemberId;
  recipient: MemberId;
  sequence: number;
  kind: InboxKind;
  body: string;
  inputVersion: string;
  status: TimelineEventStatus;
  createdAt: string;
  evidence: EvidenceRef[];
  requirements?: WorkflowRequirement[];
  receipt?: ReceiptDetail;
}

export interface AuthorizedEvidencePayload {
  id: string;
  projectId: string;
  name: string;
  mimeType: string;
  sha256?: string;
  authorizedEndpoint: string;
  contentPreview: string;
  lineCount: number;
  fetchedAt: string;
  downloadEndpoint?: string;
  note?: string;
}

export type MemberConnectionState =
  | 'connected'
  | 'working'
  | 'auth_required'
  | 'disconnected'
  | 'unconfigured';

export interface MemberConnectionInfo {
  memberId: AssistantMemberId;
  state: MemberConnectionState;
  channelLabel: string;
  detail: string;
  lastSeenAt?: string;
  /** true 表示后端暂未上报实时心跳，由前端按当前 Hub/派发状态诚实推断 */
  inferred?: boolean;
}

export interface HubHealthInfo {
  sourceMode: DataSourceMode;
  connectionStatus: ConnectionStatus;
  endpointLabel: string;
  hubVersion?: string;
  lastSyncedAt?: string;
  errorMessage?: string;
  members?: MemberConnectionInfo[];
}

export interface DirectoryPickResult {
  cancelled: boolean;
  /** 桌面端原生文件管理器或本机 Hub 返回的完整绝对路径（如 D:\\Projects\\MyApp） */
  path?: string;
  /** 浏览器目录选择兜底时拿到的文件夹名（受浏览器安全沙箱限制不含盘符） */
  folderName?: string;
  isPartialBrowserPath?: boolean;
  source: 'desktop_app' | 'native_hub' | 'browser_picker';
}
