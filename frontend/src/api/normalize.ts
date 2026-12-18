import { isMemberEffort, isReasoningLevel, type TaskMemberEfforts } from '../types/hub';
import {
  ALL_ASSISTANTS,
  ASSISTANT_ROSTER,
  DEFAULT_WORKFLOW_ROLES,
  getMemberProfile,
  isAssistantMemberId,
  isWorkBuddyMember,
  isMemberId,
} from '../constants/members';
import { isModelId } from '../lib/modelId';
import type {
  AllowedAction,
  AssistantMemberId,
  AuthorizedEvidencePayload,
  CapturedGoalEntry,
  EvidenceAccessStatus,
  EvidenceRef,
  ExecutionRun,
  InboxEntrySummary,
  InboxHandoffDetail,
  InboxKind,
  MemberConnectionInfo,
  MemberConnectionState,
  MemberId,
  ProjectConnections,
  ModelSource,
  ProjectSummary,
  PublicTimelineEvent,
  ReceiptCheck,
  ReceiptDetail,
  ReceiptOutcome,
  ReceiptPreview,
  ReceiptTransition,
  RunnerModelCapabilities,
  SendGroupMessageResult,
  TaskDispatchIssue,
  TaskMode,
  TaskMemberModels,
  TaskStatus,
  TaskSummary,
  TimelineEventStatus,
  TimelineEventType,
  WorkbenchApproval,
  WorkflowChatter,
  WorkflowInfo,
  WorkflowAssistance,
  WorkflowDeferredMessage,
  WorkflowRequirement,
  WorkflowRequirementReference,
  WorkflowRevision,
  WorkflowRoles,
  WorkflowSessionGroups,
  WorkflowStageEfforts,
  WorkflowStageId,
  WorkflowStageModels,
  WorkspaceSummary,
} from '../types/hub';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeMemberId(value: unknown, fallback: MemberId = 'user'): MemberId {
  return isMemberId(value) ? value : fallback;
}

function normalizeAssistantList(value: unknown): AssistantMemberId[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is AssistantMemberId =>
    isAssistantMemberId(item),
  );
}

function normalizeTaskMode(value: unknown): TaskMode {
  return value === 'workflow' ? 'workflow' : 'daily';
}

function normalizeTaskStatus(value: unknown): TaskStatus {
  switch (value) {
    case 'queued':
    case 'in_progress':
    case 'completed':
    case 'pausing':
    case 'paused':
    case 'needs_check':
      return value;
    case 'active':
      return 'queued';
    case 'pause_requested':
      return 'pausing';
    case 'needs_review':
    case 'awaiting_decisions':
    case 'reconciling':
      return 'needs_check';
    default:
      return value ? 'needs_check' : 'queued';
  }
}

function normalizeTimelineStatus(value: unknown): TimelineEventStatus {
  switch (value) {
    case 'tool_blocked':
    case 'tool_operation':
    case 'cancelled':
    case 'queued':
    case 'claimed':
    case 'completed':
    case 'superseded':
    case 'info':
      return value;
    case 'reconciling':
      return 'reconciling';
    case 'pause_requested':
      return 'claimed';
    case 'revoked':
      return 'superseded';
    default:
      return 'info';
  }
}

function normalizeTimelineEventType(value: unknown): TimelineEventType {
  switch (value) {
    case 'handoff':
    case 'receipt':
    case 'message':
    case 'version_notice':
    case 'workflow':
    case 'status':
      return value;
    default:
      return 'message';
  }
}

function normalizeTags(rawTags: unknown, workspaceLabel: string): string[] {
  if (Array.isArray(rawTags)) {
    const cleaned = rawTags
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter(Boolean);
    return [...new Set(cleaned)];
  }
  const trimmedLabel = workspaceLabel.trim();
  // 真实 Hub 尚未原生下发 tags 时，将短目录标签（非磁盘路径）自动映射为初始分类标签
  if (
    trimmedLabel &&
    trimmedLabel.length <= 16 &&
    !trimmedLabel.includes('\\') &&
    !trimmedLabel.includes('/') &&
    !trimmedLabel.includes(':')
  ) {
    return [trimmedLabel];
  }
  return [];
}

const VALID_WORKFLOW_STAGES = new Set<WorkflowStageId>([
  'draft',
  'review',
  'finalize',
  'execute',
  'supervise',
  'approve',
]);

function workflowStage(value: unknown): WorkflowStageId | null {
  return VALID_WORKFLOW_STAGES.has(value as WorkflowStageId) ? value as WorkflowStageId : null;
}

function receiptOutcome(value: unknown): ReceiptOutcome | undefined {
  if (value === 'complete' || value === 'return' || value === 'decision' || value === 'no_objections') return value;
  return undefined;
}

function normalizeChatter(raw: unknown): WorkflowChatter[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((item): WorkflowChatter[] => {
    if (!isRecord(item) || !isAssistantMemberId(item.memberId)) return [];
    const stage = workflowStage(item.stage);
    const message = asString(item.message).trim();
    const outcome = receiptOutcome(item.outcome);
    if (!stage || !outcome || !message) return [];
    return [{ stage, memberId: item.memberId, outcome, message, at: asString(item.at),
      receiptId: asString(item.receiptId) || undefined, handoffId: asString(item.handoffId) || undefined,
      memberName: asString(item.memberName).trim() || getMemberProfile(item.memberId).name }];
  }).slice(-3);
}

export function normalizeWorkflowInfo(raw: unknown): WorkflowInfo | null {
  if (!isRecord(raw)) return null;
  const workflowId = asString(raw.workflowId).trim();
  if (!workflowId) return null;

  const rawRoles = isRecord(raw.roles) ? raw.roles : {};
  const roles: WorkflowRoles = { ...DEFAULT_WORKFLOW_ROLES };
  const sessionPolicy = raw.sessionPolicy === 'shared' || raw.sessionPolicy === 'custom'
    || raw.sessionPolicy === 'stage' ? raw.sessionPolicy : undefined;
  const sessionGroups: WorkflowSessionGroups = {};
  const stageModels: WorkflowStageModels = {};
  const stageEfforts: WorkflowStageEfforts = {};
  for (const stage of VALID_WORKFLOW_STAGES) {
    const candidate = rawRoles[stage];
    if (isAssistantMemberId(candidate)) {
      roles[stage] = candidate;
    }
    const group = isRecord(raw.sessionGroups) && workflowStage(raw.sessionGroups[stage]);
    if (group && sessionPolicy === 'custom') sessionGroups[stage] = group;
    if (isRecord(raw.stageModelOwners) && raw.stageModelOwners[stage] !== roles[stage]) continue;
    const model = isRecord(raw.stageModels) && raw.stageModels[stage];
    if (isModelId(model)) stageModels[stage] = model;
    const effort = isRecord(raw.stageEfforts) && raw.stageEfforts[stage];
    if (isMemberEffort(roles[stage], effort)) {
      stageEfforts[stage] = effort;
    }
  }

  return {
    workflowId,
    sessionPolicy,
    ...(sessionPolicy === 'custom' && { sessionGroups }),
    ...(Object.keys(stageModels).length > 0 && { stageModels }),
    ...(Object.keys(stageEfforts).length > 0 && { stageEfforts }),
    inputVersion: asString(raw.inputVersion) || undefined,
    recentChatter: normalizeChatter(raw.recentChatter),
    waitingReceiptId: asString(raw.waitingReceiptId) || undefined,
    waitingHandoffId: asString(raw.waitingHandoffId) || undefined,
    currentHandoffId: asString(raw.currentHandoffId) || undefined,
    currentHandoffStatus: asString(raw.currentHandoffStatus) || undefined,
    currentHandoffStarted: typeof raw.currentHandoffStarted === 'boolean' ? raw.currentHandoffStarted : undefined,
    holdAfterHandoffId: asString(raw.holdAfterHandoffId) || undefined,
    heldNextStage: workflowStage(raw.heldNextStage),
    heldReceiptId: asString(raw.heldReceiptId) || undefined,
    heldDesktopMember: isWorkBuddyMember(raw.heldDesktopMember) ? raw.heldDesktopMember
      : raw.heldForWorkBuddy === true ? 'workbuddy' : undefined,
    heldRecipientChanged: raw.heldRecipientChanged === true,
    nextStage: workflowStage(raw.nextStage),
    returnTargets: Array.isArray(raw.returnTargets) ? raw.returnTargets.flatMap(target => {
      const step = workflowStage(target);
      return step ? [step] : [];
    }) : undefined,
    requirements: Array.isArray(raw.requirements) ? raw.requirements.flatMap(normalizeWorkflowRequirement) : undefined,
    deferredMessages: Array.isArray(raw.deferredMessages) ? raw.deferredMessages.flatMap(normalizeDeferredMessage) : undefined,
    revisionHistory: Array.isArray(raw.revisionHistory) ? raw.revisionHistory.flatMap(normalizeWorkflowRevision) : undefined,
    assistance: Array.isArray(raw.assistance) ? raw.assistance.flatMap(normalizeWorkflowAssistance) : undefined,
    lastCheckpoint: normalizeWorkflowCheckpoint(raw.lastCheckpoint),
    pendingAdjustment: normalizeWorkflowAdjustment(raw.pendingAdjustment),
    step: workflowStage(raw.step),
    status: asString(raw.status, 'active'),
    roles,
    autoFinalizeEnabled: raw.autoFinalizeEnabled === true,
    planVersion: typeof raw.planVersion === 'string' ? raw.planVersion : null,
    draftVersion: typeof raw.draftVersion === 'string' ? raw.draftVersion : null,
    artifactVersion:
      typeof raw.artifactVersion === 'string' ? raw.artifactVersion : null,
    finalArtifact: normalizeEvidenceRef(raw.finalArtifact),
    waitingInput:
      typeof raw.waitingInput === 'string' ? raw.waitingInput : null,
    operatorInput:
      typeof raw.operatorInput === 'string' ? raw.operatorInput : null,
  };
}

function normalizeWorkflowCheckpoint(raw: unknown): WorkflowInfo['lastCheckpoint'] {
  if (!isRecord(raw)) return undefined;
  const progress = isRecord(raw.progress) ? raw.progress : {};
  const lines = (values: unknown) => Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    : [];
  return {
    at: asString(raw.at),
    note: (asString(progress.note) || asString(progress.summary) || asString(raw.progress)).slice(0, 2400),
    completed: lines(progress.completed),
    remaining: lines(progress.remaining),
    evidenceCount: lines(raw.evidenceIds).length,
  };
}

function normalizeWorkflowAdjustment(value: unknown): WorkflowInfo['pendingAdjustment'] {
  if (!isRecord(value)) return undefined;
  const { action, state } = value;
  const targetStep = workflowStage(value.targetStep);
  if ((action !== 'return' && action !== 'resume' && action !== 'retarget') ||
    (state !== 'stopping' && state !== 'reconciling') || !targetStep) return undefined;
  return { action, state, targetStep, recipient: isAssistantMemberId(value.recipient) ? value.recipient : undefined };
}

function normalizeDeferredMessage(value: unknown): WorkflowDeferredMessage[] {
  if (!isRecord(value)) return [];
  const deferredMessageId = asString(value.deferredMessageId);
  const messageEventId = asString(value.messageEventId);
  const text = asString(value.text);
  if (!deferredMessageId || !messageEventId || !text) return [];
  return [{ deferredMessageId, messageEventId, text, note: asString(value.note) || null,
    createdAt: asString(value.createdAt), sourceInputVersion: asString(value.sourceInputVersion) }];
}

function normalizeWorkflowRevision(value: unknown): WorkflowRevision[] {
  if (!isRecord(value)) return [];
  const workflowId = asString(value.workflowId);
  const revisionWorkflowId = asString(value.revisionWorkflowId);
  const artifactVersion = asString(value.artifactVersion);
  const artifact = normalizeEvidenceRef(value.artifact);
  if (!workflowId || !revisionWorkflowId || !artifactVersion || !artifact) return [];
  return [{ workflowId, revisionWorkflowId, inputVersion: asString(value.inputVersion), artifactVersion, artifact,
    revisedAt: asString(value.revisedAt) }];
}

function normalizeWorkflowAssistance(value: unknown): WorkflowAssistance[] {
  if (!isRecord(value)) return [];
  const { requester, recipient, status, mode } = value;
  const assistanceId = asString(value.assistanceId);
  const handoffId = asString(value.handoffId);
  const helperHandoffId = asString(value.helperHandoffId);
  const question = asString(value.question);
  if (!assistanceId || !handoffId || !helperHandoffId || !question || !isAssistantMemberId(requester) ||
    !isAssistantMemberId(recipient) || (mode !== 'continue' && mode !== 'wait')) return [];
  if (status !== 'queued' && status !== 'working' && status !== 'needs_reply' && status !== 'answered' &&
    status !== 'cancelled' && status !== 'check') return [];
  return [{ assistanceId, handoffId, helperHandoffId, requester, recipient, question, mode, status,
    answer: asString(value.answer) || undefined, receiptId: asString(value.receiptId) || undefined,
    adopted: value.adopted === true, stage: workflowStage(value.stage) ?? undefined,
    stoppedWaiting: value.stoppedWaiting === true, requirementId: asString(value.requirementId) || undefined }];
}

function normalizeWorkflowRequirementReference(value: unknown): WorkflowRequirementReference | undefined {
  if (!isRecord(value)) return undefined;
  const { status } = value;
  const requirementId = asString(value.requirementId);
  if (!requirementId || (status !== 'registered' && status !== 'delivered' && status !== 'included')) return undefined;
  return { requirementId, status, handoffId: asString(value.handoffId) || undefined };
}

function normalizeWorkflowRequirement(value: unknown): WorkflowRequirement[] {
  if (!isRecord(value)) return [];
  const ref = normalizeWorkflowRequirementReference(value);
  const messageEventId = asString(value.messageEventId);
  const text = asString(value.text);
  const { delivery, recipient } = value;
  if (!ref || !messageEventId || !text || (delivery !== 'next_handoff' && delivery !== 'pause_and_resume')) return [];
  return [{ ...ref, messageEventId, text, delivery, note: asString(value.note) || null,
    recipient: isAssistantMemberId(recipient) ? recipient : undefined, receiptId: asString(value.receiptId) || undefined,
    sourceReceiptId: asString(value.sourceReceiptId) || undefined }];
}

function normalizeInboxKind(value: unknown): InboxKind {
  return value === 'notice' ? 'notice' : 'assignment';
}

function normalizeEvidenceStatus(value: unknown): EvidenceAccessStatus {
  if (value === 'authorized' || value === 'unavailable' || value === 'revoked') {
    return value;
  }
  return 'authorized';
}

function normalizeCapturedGoals(value: unknown): CapturedGoalEntry[] {
  if (!Array.isArray(value)) return [];
  const list: CapturedGoalEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const text = asString(item.text).trim();
    if (!text) continue;
    list.push({
      id: asString(item.id, `goal-${list.length + 1}`),
      text,
      createdAt: asString(item.createdAt),
      eventId: asString(item.eventId),
      source: item.source === 'initial' ? 'initial' : 'user_message',
    });
  }
  return list;
}

export function normalizeProject(raw: unknown): ProjectSummary | null {
  if (!isRecord(raw)) return null;
  const projectId = asString(raw.projectId).trim();
  if (!projectId) return null;
  const workspaceLabel = asString(raw.workspaceLabel, '本机项目');
  const workspaceId = asString(raw.workspaceId).trim();
  return {
    projectId,
    title: asString(raw.title, projectId),
    description: asString(raw.description),
    ...(workspaceId && { workspaceId }),
    workspaceLabel,
    tags: normalizeTags(raw.tags, workspaceLabel),
    taskCount: asNumber(raw.taskCount, 0),
    activeMembers: normalizeAssistantList(raw.activeMembers).filter(id=>!normalizeAssistantList(raw.excludedMembers).includes(id)),
    ...(Array.isArray(raw.excludedMembers) && {excludedMembers:normalizeAssistantList(raw.excludedMembers)}),
    ...(asString(raw.rootDirectory) && {rootDirectory:asString(raw.rootDirectory)}),
    ...(isRecord(raw.cloudSlots) && (raw.cloudSlots.active==='edge' || raw.cloudSlots.active==='chrome') &&
      Array.isArray(raw.cloudSlots.held) && {cloudSlots:{active:raw.cloudSlots.active,
        held:raw.cloudSlots.held.filter((s):s is 'edge'|'chrome'=>s==='edge'||s==='chrome')}}),
    ...(asString(raw.recentTaskTitle) && {recentTaskTitle:asString(raw.recentTaskTitle)}),
    updatedAt: asString(raw.updatedAt),
    revision: typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) ? raw.revision : undefined,
    archivedAt: asString(raw.archivedAt) || undefined,
  };
}

export function normalizeProjectList(raw: unknown): ProjectSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeProject)
    .filter((item): item is ProjectSummary => item !== null);
}

export function normalizeWorkspace(raw: unknown): WorkspaceSummary | null {
  if (!isRecord(raw) || typeof raw.available !== 'boolean') return null;
  const workspaceId = asString(raw.workspaceId).trim();
  const name = asString(raw.name).trim();
  const directory = asString(raw.directory);
  if (!workspaceId || !name || !directory.trim()) return null;
  return { workspaceId, name, directory, available: raw.available };
}

export function normalizeWorkspaceList(raw: unknown): WorkspaceSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const items: WorkspaceSummary[] = [];
  for (const entry of raw) {
    const workspace = normalizeWorkspace(entry);
    if (!workspace) return null;
    items.push(workspace);
  }
  return items;
}

export function normalizeProjectConnections(raw: unknown, projectId: string): ProjectConnections | null {
  if (!isRecord(raw) || raw.projectId !== projectId || !Array.isArray(raw.apps)) return null;
  const apps: ProjectConnections['apps'] = [];
  for (const app of raw.apps) {
    if (!isRecord(app) || !isAssistantMemberId(app.member)) continue;
    const { state } = app;
    if (state !== 'unbound' && state !== 'linked' && state !== 'session_ready' && state !== 'requested' && state !== 'manual' &&
      state !== 'unavailable' && state !== 'authorization_required') continue;
    apps.push({ member: app.member, state, detail: asString(app.detail) || null,
      nativeProjectId: asString(app.nativeProjectId) || null, runnable: app.runnable === true,
      ...(app.directAvailable === true && {directAvailable:true}) });
  }
  return { projectId, directory: asString(raw.directory) || null, apps, ...(raw.manualDispatch===true && {manualDispatch:true}) };
}

export function normalizeWorkbenchApprovals(raw: unknown): WorkbenchApproval[] | null {
  if (!Array.isArray(raw)) return null;
  const items: WorkbenchApproval[] = [];
  for (const value of raw) {
    if (!isRecord(value) || (!isAssistantMemberId(value.member) && value.member !== 'gemini-edge' && value.member !== 'gemini-chrome')) continue;
    const id = asString(value.id) || asString(value.approvalId);
    const projectId = asString(value.projectId);
    const taskId = asString(value.taskId);
    const expiresAt = asString(value.expiresAt);
    if (!id || !projectId || !taskId || !Number.isFinite(Date.parse(expiresAt))) continue;
    const action = value.action;
    const singleOperation = action === 'terminal_command' || action === 'browser_page' || action === 'external_write';
    items.push({ id, projectId, taskId, expiresAt, member: value.member, runId: asString(value.runId),
      projectTitle: asString(value.projectTitle) || undefined, taskTitle: asString(value.taskTitle) || undefined,
      tool: asString(value.tool), title: asString(value.title), option: asString(value.option),
      reason: asString(value.reason) || null,
      ...(singleOperation || action === 'list' || action === 'read' || action === 'project_write' || action === 'test' || action === 'executor_handoff'
        ? { action, scope: asString(value.scope), rememberable: !singleOperation && value.rememberable === true } : {}),
    });
  }
  return items;
}

function cloudProgress(raw:unknown):import('../types/hub').CloudProgress|undefined {
  if(!isRecord(raw) || (raw.slot!=='edge' && raw.slot!=='chrome')) return;
  return {slot:raw.slot,state:asString(raw.state),phase:asString(raw.phase)||null,
    counted:raw.counted===true,submittedAt:asString(raw.submittedAt)||null,
    lastProgressAt:asString(raw.lastProgressAt)||null,checkedAt:asString(raw.checkedAt)||null,
    linked:raw.linked===true,answerSaved:raw.answerSaved===true,draftSaved:raw.draftSaved===true,receiptSaved:raw.receiptSaved===true,
    webStopped:raw.webStopped===true,pageModel:isModelId(raw.pageModel)?raw.pageModel:null,pageEffort:asString(raw.pageEffort)||null};
}
function cloudRoute(raw:unknown):import('../types/hub').CloudRoute|undefined {
  if(!isRecord(raw) || (raw.slot!=='edge' && raw.slot!=='chrome')) return;
  const item=cloudProgress(raw.last);
  const last=item && isRecord(raw.last) && asString(raw.last.handoffId) ? {...item,
    handoffId:asString(raw.last.handoffId),at:asString(raw.last.at),runState:asString(raw.last.runState),
    effectiveModel:isModelId(raw.last.effectiveModel)?raw.last.effectiveModel:null}:undefined;
  return {slot:raw.slot,busy:raw.busy===true,pendingCheck:raw.pendingCheck===true,last};
}

function normalizeDispatch(raw: unknown): TaskDispatchIssue | undefined {
  if (!isRecord(raw) || typeof raw.handoffId !== 'string' || !raw.handoffId) {
    return undefined;
  }
  const { state, handoffId } = raw;
  const progress = isRecord(raw.readiness) ? raw.readiness : null;
  const readiness = progress && typeof progress.received === 'number' && Number.isSafeInteger(progress.received) &&
    typeof progress.total === 'number' && Number.isSafeInteger(progress.total) && progress.received >= 0 &&
    progress.received < progress.total && progress.total <= ASSISTANT_ROSTER.length
    ? { received:progress.received, total:progress.total } : undefined;
  if (state !== 'authentication_required' && state !== 'failed' &&
    state !== 'waiting_approval' && state !== 'needs_check' &&
    state !== 'model_blocked') return undefined;
  return {
    state,
    handoffId,
    ...(isAssistantMemberId(raw.recipient) && { recipient: raw.recipient }),
    runId: asString(raw.runId) || undefined,
    detail: asString(raw.detail),
    attemptedAt: asString(raw.attemptedAt),
    ...(raw.recipient==='gemini' && isRecord(raw.cloud) && {cloud:cloudProgress(raw.cloud)}),
    ...(typeof raw.waitingSince === 'string' && { waitingSince: raw.waitingSince }),
    ...(typeof raw.startConfirmed === 'boolean' && { startConfirmed: raw.startConfirmed }),
    ...(typeof raw.busyAttempts === 'number' && raw.busyAttempts > 0 && { busyAttempts: raw.busyAttempts }),
    canRetry: raw.canRetry === true,
    ...(readiness && {readiness}),
    ...(raw.notSent === true && raw.recipient === 'gemini' && { notSent: true }),
    ...(raw.canRecover === true && { canRecover: true }),
    ...(raw.canStartOnce === true && { canStartOnce: true }),
  };
}

function normalizeMemberModels(raw: unknown): TaskMemberModels | undefined {
  if (!isRecord(raw)) return undefined;
  const choices: TaskMemberModels = {};
  for (const member of ASSISTANT_ROSTER) {
    const model = raw[member];
    if (isModelId(model)) choices[member] = model;
  }
  return choices;
}

function normalizeEfforts(raw: unknown): TaskMemberEfforts | undefined {
  if (!isRecord(raw)) return;
  const efforts: TaskMemberEfforts = {};
  for (const member of ASSISTANT_ROSTER) {
    const level = raw[member];
    if (isMemberEffort(member, level)) efforts[member] = level;
  }
  return Object.keys(efforts).length ? efforts : undefined;
}

export function normalizeTask(raw: unknown): TaskSummary | null {
  if (!isRecord(raw)) return null;
  const projectId = asString(raw.projectId).trim();
  const taskId = asString(raw.taskId).trim();
  if (!projectId || !taskId) return null;

  const allowedActions: AllowedAction[] = Array.isArray(raw.allowedActions)
    ? raw.allowedActions.filter((a): a is string => typeof a === 'string')
    : ['refresh', 'open_inbox'];

  const supportsGoalCapture =
    typeof raw.supportsGoalCapture === 'boolean'
      ? raw.supportsGoalCapture
      : allowedActions.includes('capture_goal');

  return {
    projectId,
    taskId,
    title: asString(raw.title, taskId),
    goal: asString(raw.goal),
    memberModels: normalizeMemberModels(raw.memberModels),
    memberEfforts: normalizeEfforts(raw.memberEfforts),
    geminiSlot: raw.geminiSlot === 'edge' || raw.geminiSlot === 'chrome' ? raw.geminiSlot : null,
    ...(raw.soloScope===null || raw.soloScope==='text' || raw.soloScope==='read' || raw.soloScope==='edit' || raw.soloScope==='work' ? {soloScope:raw.soloScope}:{}),
    ...(raw.cloudRoute ? {cloudRoute:cloudRoute(raw.cloudRoute)}:{}),
    capturedGoals: normalizeCapturedGoals(raw.capturedGoals),
    supportsGoalCapture,
    mode: normalizeTaskMode(raw.mode),
    status: normalizeTaskStatus(raw.status),
    ...(raw.awaitingTeamReply === true && {awaitingTeamReply:true}),
    ...(typeof raw.teamActivity === 'string' && raw.teamActivity.length <= 24 && {teamActivity:raw.teamActivity}),
    initiator: normalizeMemberId(raw.initiator, 'codex'),
    currentOwner: normalizeMemberId(raw.currentOwner, 'codex'),
    resultRecipient: normalizeMemberId(
      raw.resultRecipient ?? raw.initiator,
      'codex',
    ),
    participants: normalizeAssistantList(raw.participants),
    currentVersion: asString(raw.currentVersion, 'v1'),
    revision:
      typeof raw.revision === 'number' && Number.isFinite(raw.revision)
        ? raw.revision
        : undefined,
    allowedActions,
    dispatch: normalizeDispatch(raw.dispatch),
    ...(Array.isArray(raw.dispatchIssues) && { dispatchIssues: raw.dispatchIssues
      .map(normalizeDispatch).filter((issue): issue is TaskDispatchIssue => Boolean(issue)) }),
    ...(Array.isArray(raw.pendingHandoffDecisions) && {
      pendingHandoffDecisions: raw.pendingHandoffDecisions.flatMap((value: unknown) => {
        if (!isRecord(value) || !isAssistantMemberId(value.member)) return [];
        const handoffId = asString(value.handoffId).trim();
        const receiptId = asString(value.receiptId).trim();
        if (!handoffId || !receiptId) return [];
        return [{ handoffId, receiptId, member: value.member, summary: asString(value.summary).trim() }];
      }),
    }),
    ...(Array.isArray(raw.workflowDecisionQueuedHandoffs) && {
      workflowDecisionQueuedHandoffs: raw.workflowDecisionQueuedHandoffs.flatMap((value: unknown) => {
        if (!isRecord(value)) return [];
        const handoffId = asString(value.handoffId).trim();
        if (!handoffId) return [];
        return [{ handoffId, summary: asString(value.summary).trim() }];
      }),
    }),
    updatedAt: asString(raw.updatedAt),
    archivedAt: asString(raw.archivedAt) || undefined,
    latestOutcome: asString(raw.latestOutcome) || undefined,
    versionBanner: asString(raw.versionBanner) || undefined,
  };
}

export function normalizeTaskList(raw: unknown): TaskSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeTask)
    .filter((item): item is TaskSummary => item !== null);
}

function normalizeModelSource(value: unknown): ModelSource {
  switch (value) {
    case 'acp_confirmed':
    case 'acp_default':
    case 'client_reported':
    case 'unreported':
      return value;
    default:
      return 'unreported';
  }
}

export function normalizeExecutionRun(raw: unknown): ExecutionRun | null {
  if (!isRecord(raw)) return null;
  const runId = asString(raw.runId).trim();
  const handoffId = asString(raw.handoffId).trim();
  if (!runId || !handoffId) return null;
  const recipient = normalizeMemberId(raw.recipient, 'codex') as AssistantMemberId;
  const errorCode = asString(raw.errorCode) || null;
  const sessionBusyOrigin = isRecord(raw.metadata) ? raw.metadata.sessionBusyOrigin : undefined;
  const metadata: NonNullable<ExecutionRun['metadata']> = {};
  if (recipient === 'deepseek') {
    if (errorCode === 'provider_session_busy' &&
      (sessionBusyOrigin === 'acp_write_handle' || sessionBusyOrigin === 'deepseek_desktop_bridge')) {
      metadata.sessionBusyOrigin = sessionBusyOrigin;
    }
    const usage = isRecord(raw.metadata) ? raw.metadata.contextAtDispatch : null;
    if (isRecord(usage)) {
      const { pressureTokens, contextWindow } = usage;
      if (typeof pressureTokens === 'number' && Number.isSafeInteger(pressureTokens) && pressureTokens >= 0 &&
        typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow > 0) {
        metadata.contextAtDispatch = { pressureTokens, contextWindow };
      }
    }
  }
  return {
    runId,
    handoffId,
    recipient,
    source: asString(raw.source),
    state: asString(raw.state),
    createdAt: asString(raw.createdAt),
    startedAt: asString(raw.startedAt) || null,
    ...(typeof raw.queuedAt === 'string' && { queuedAt: raw.queuedAt }),
    ...(typeof raw.budgetPausedAt === 'string' && { budgetPausedAt: raw.budgetPausedAt }),
    ...(typeof raw.unconfirmedAt === 'string' && { unconfirmedAt: raw.unconfirmedAt }),
    endedAt: asString(raw.endedAt) || null,
    requestedModel: asString(raw.requestedModel) || null,
    effectiveModel: asString(raw.effectiveModel) || null,
    modelSource: normalizeModelSource(raw.modelSource),
    ...(recipient==='gemini' && isRecord(raw.cloud) && {cloud:cloudProgress(raw.cloud)}),
    provider: asString(raw.provider) || null,
    errorCode,
    ...(Object.keys(metadata).length > 0 && { metadata }),
    approvalCount: asNumber(raw.approvalCount, 0),
    detail: asString(raw.detail) || null,
  };
}

export function normalizeExecutionRunList(raw: unknown): ExecutionRun[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeExecutionRun)
    .filter((item): item is ExecutionRun => item !== null);
}

export function normalizeRunnerCapabilities(raw: unknown): RunnerModelCapabilities | null {
  if (!isRecord(raw)) return null;
  const reasoning = Array.isArray(raw.reasoning) ? raw.reasoning.flatMap(row => {
    if (!isRecord(row) || !isModelId(row.model) || !Array.isArray(row.levels)) return [];
    const levels = [...new Set(row.levels.filter(isReasoningLevel))];
    const current = isReasoningLevel(row.current) && levels.includes(row.current) ? row.current : null;
    return levels.length ? [{model: row.model, levels, current}] : [];
  }) : [];
  return {
    ...(reasoning.length && { reasoning }),
    probed: raw.probed === true,
    authStatus: asString(raw.authStatus, 'unknown'),
    defaultModel: asString(raw.defaultModel) || null,
    candidates: Array.isArray(raw.candidates)
      ? raw.candidates.filter((item): item is string => typeof item === 'string')
      : null,
    switchSupported: typeof raw.switchSupported === 'boolean' ? raw.switchSupported : null,
    managed: raw.managed === true,
    note: asString(raw.note) || null,
  };
}

// Older Hubs wrote these generated summaries as ordinary assistant messages.
const legacyToolSummaries = [
  /^应用项目补丁，修改 \d+ 个文件：[\s\S]*$/u,
  /^运行测试 [^\r\n]+，(?:通过|未通过)$/u,
  /^工作区终端执行完毕，退出码 -?\d+(?:。详细输出已返回本次交办。)?$/u,
  /^已保存网页截图 页面截图-\d+x\d+\.png$/u,
  /^已按本次审批写入工作区外的文件 [^\\/\r\n]+$/u,
];

export function normalizeTimelineEvent(raw: unknown): PublicTimelineEvent | null {
  if (!isRecord(raw)) return null;
  const eventId = asString(raw.eventId).trim();
  const projectId = asString(raw.projectId).trim();
  const taskId = asString(raw.taskId).trim();
  if (!eventId || !projectId || !taskId) return null;

  const kind = raw.eventType ?? raw.kind;
  const isAssistantHandoff = isAssistantMemberId(raw.sender) && Boolean(asString(raw.handoffId));
  const rawSummary = asString(raw.summary);
  const legacyTerminalExit = kind === 'status' && raw.status === 'tool_blocked' && isAssistantHandoff
    ? /^run_terminal_command 受阻 · 工作区终端返回退出码 (-?\d+)。详细输出已返回本次交办。$/u.exec(rawSummary) : null;
  const eventType = legacyTerminalExit ? 'message' : normalizeTimelineEventType(kind);
  const receiptPreview = eventType === 'receipt' ? normalizeReceiptPreview(raw.receiptPreview) : undefined;
  const quick = isRecord(raw.quickDispatch) ? raw.quickDispatch : null;
  const quickDispatch = quick && typeof quick.handoffId === 'string' && isAssistantMemberId(quick.recipient)
    ? { handoffId: quick.handoffId, recipient: quick.recipient, status: normalizeTimelineStatus(quick.status), canMerge: quick.canMerge === true }
    : undefined;
  const workflowRequirement = normalizeWorkflowRequirementReference(raw.workflowRequirement);
  // In daily desktop turns only the operator's timeline can contain the full
  // authorized answer. Never substitute private result fields for a summary.
  const desktopReply = eventType==='receipt' && isWorkBuddyMember(raw.sender) &&
    !receiptPreview?.stage && rawSummary.trim().length>0;
  const summary = legacyTerminalExit ? `工作区终端执行完毕，退出码 ${legacyTerminalExit[1]}。详细输出已返回本次交办。`
    : desktopReply ? rawSummary : receiptPreview?.handoffMessage ?? rawSummary;
  const legacyTool = legacyTerminalExit || (kind === 'message' && raw.status === 'info'
    && isAssistantHandoff && legacyToolSummaries.some(pattern => pattern.test(summary)));

  const rawPhase = legacyTerminalExit ? undefined : raw.status === 'tool_blocked' ? 'waiting' : raw.activityPhase;
  const activityPhase =
    rawPhase === 'working' ||
    rawPhase === 'reviewing' ||
    rawPhase === 'done' ||
    rawPhase === 'waiting'
      ? rawPhase
      : undefined;

  return {
    eventId,
    projectId,
    taskId,
    handoffId: asString(raw.handoffId) || undefined,
    eventType,
    ...(raw.canWithdraw === true && { canWithdraw: true }),
    deferredMessageId: asString(raw.deferredMessageId) || undefined,
    ...(quickDispatch && { quickDispatch }),
    ...(workflowRequirement && { workflowRequirement }),
    workflowStage: eventType === 'handoff' ? workflowStage(raw.workflowStage) ?? undefined : undefined,
    receiptPreview,
    activityPhase,
    activityDetail: asString(raw.activityDetail) || undefined,
    sender: normalizeMemberId(raw.sender, 'user'),
    recipient: isMemberId(raw.recipient) ? raw.recipient : undefined,
    deliverTo: isMemberId(raw.deliverTo) ? raw.deliverTo : undefined,
    summary,
    status: legacyTool ? 'tool_operation' : eventType === 'status' && (raw.status === 'failed' || raw.status === 'reconciling' || raw.status === 'dispatch_requeued')
      ? raw.status : normalizeTimelineStatus(raw.status),
    inputVersion: asString(raw.inputVersion) || undefined,
    createdAt: asString(raw.createdAt),
    collapsibleNote: asString(raw.collapsibleNote) || undefined,
    isSupersededVersion: Boolean(raw.isSupersededVersion),
    containsLiteralAt:
      raw.containsLiteralAt === true ||
      (eventType === 'message' && summary.includes('@')),
    capturedToGoal: raw.capturedToGoal === true,
  };
}

export function normalizeTimelineList(raw: unknown): PublicTimelineEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeTimelineEvent)
    .filter((item): item is PublicTimelineEvent => item !== null);
}

function normalizeTransition(raw: unknown): ReceiptTransition | undefined {
  if (!isRecord(raw)) return undefined;
  const { action, status } = raw;
  if (action !== 'advance' && action !== 'return' && action !== 'decision' && action !== 'finish') return undefined;
  if (status !== 'active' && status !== 'held' && status !== 'needs_review' && status !== 'completed') return undefined;
  return { action, status, nextStage: workflowStage(raw.nextStage), nextMember: isMemberId(raw.nextMember) ? raw.nextMember : null };
}

function normalizeCheckStats(raw: unknown): ReceiptPreview['checkStats'] {
  if (!isRecord(raw)) return undefined;
  const { passed, total } = raw;
  if (typeof passed !== 'number' || typeof total !== 'number' || !Number.isSafeInteger(passed) ||
      !Number.isSafeInteger(total) || passed < 0 || total < 1 || passed > total) return undefined;
  return { passed, total };
}

function normalizeReceiptPreview(raw: unknown): ReceiptPreview | undefined {
  if (!isRecord(raw) || !isAssistantMemberId(raw.memberId)) return undefined;
  const outcome = receiptOutcome(raw.outcome);
  const handoffMessage = asString(raw.handoffMessage).trim() || asString(raw.summary).trim();
  if (!handoffMessage) return undefined;
  return { memberId: raw.memberId, stage: workflowStage(raw.stage), outcome, handoffMessage,
    ...(typeof raw.bodyLength==='number' && Number.isSafeInteger(raw.bodyLength) && raw.bodyLength>0 && {bodyLength:raw.bodyLength}),
    receiptId: asString(raw.receiptId) || undefined,
    decisionResolution: normalizeDecisionResolution(raw.decisionResolution),
    transition: normalizeTransition(raw.transition), checkStats: normalizeCheckStats(raw.checkStats) };
}

function normalizeDecisionResolution(value: unknown): ReceiptPreview['decisionResolution'] {
  if (value === 'continue' || value === 'close' || value === 'return_to_execute') return value;
  return undefined;
}

export function normalizeInboxEntry(raw: unknown): InboxEntrySummary | null {
  if (!isRecord(raw)) return null;
  const projectId = asString(raw.projectId).trim();
  const taskId = asString(raw.taskId).trim();
  const handoffId = asString(raw.handoffId).trim();
  if (!projectId || !taskId || !handoffId || !isMemberId(raw.recipient)) {
    return null;
  }
  return {
    projectId,
    taskId,
    taskTitle: asString(raw.taskTitle, taskId),
    handoffId,
    sender: normalizeMemberId(raw.sender, 'user'),
    assignedTo: isMemberId(raw.assignedTo) ? raw.assignedTo : undefined,
    submittedAt: asString(raw.submittedAt) || undefined,
    deliverTo: isMemberId(raw.deliverTo) ? raw.deliverTo : undefined,
    recipient: raw.recipient,
    sequence: asNumber(raw.sequence, 1),
    kind: normalizeInboxKind(raw.kind),
    status: normalizeTimelineStatus(raw.status),
    inputVersion: asString(raw.inputVersion, 'v1'),
    createdAt: asString(raw.createdAt),
    evidenceCount: asNumber(raw.evidenceCount, 0),
    hasAccess: raw.hasAccess !== false,
    receiptPreview: raw.hasAccess === false ? undefined : normalizeReceiptPreview(raw.receiptPreview),
  };
}

export function normalizeInboxList(raw: unknown): InboxEntrySummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeInboxEntry)
    .filter((item): item is InboxEntrySummary => item !== null);
}

export function normalizeEvidenceRef(raw: unknown): EvidenceRef | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.evidenceId).trim();
  if (!id) return null;
  return {
    id,
    name: asString(raw.name, id),
    mimeType: asString(raw.mimeType ?? raw.mediaType, 'application/octet-stream'),
    sha256: asString(raw.sha256) || undefined,
    version: asString(raw.version ?? raw.inputVersion) || undefined,
    summary:
      asString(raw.summary ?? raw.note ?? raw.purpose).trim() || undefined,
    authorization:
      isRecord(raw.authorization) &&
      (raw.authorization.subject === 'user' ||
        raw.authorization.subject === 'member') &&
      Array.isArray(raw.authorization.actions) &&
      typeof raw.authorization.taskId === 'string'
        ? {
            subject: raw.authorization.subject,
            actions: raw.authorization.actions.filter(
              (action): action is string => typeof action === 'string',
            ),
            taskId: raw.authorization.taskId,
            granted: raw.authorization.granted === true,
          }
        : undefined,
    accessStatus: normalizeEvidenceStatus(raw.accessStatus),
    unavailableReason: asString(raw.unavailableReason) || undefined,
    authorizedEndpoint: asString(raw.authorizedEndpoint) || undefined,
  };
}

function evidenceRefs(raw: unknown): EvidenceRef[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeEvidenceRef).filter((item): item is EvidenceRef => item !== null);
}

function stringIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
}

function normalizeReceiptChecks(raw: unknown): ReceiptCheck[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((check): ReceiptCheck[] => {
    if (!isRecord(check)) return [];
    const id = asString(check.id).trim();
    const { status } = check;
    if (!id || (status !== 'passed' && status !== 'failed' && status !== 'pending')) return [];
    return [{ id, status, reason: asString(check.reason).trim() || undefined }];
  });
}

function normalizeReceiptDetail(raw: unknown, inputVersion: string, sender: MemberId): ReceiptDetail | undefined {
  if (!isRecord(raw)) return undefined;
  const summary = asString(raw.summary).trim() || undefined;
  return {
    memberId: isAssistantMemberId(raw.memberId) ? raw.memberId : undefined,
    stage: workflowStage(raw.stage),
    outcome: receiptOutcome(raw.outcome),
    decisionResolution: normalizeDecisionResolution(raw.decisionResolution),
    handoffMessage: asString(raw.handoffMessage).trim() || summary,
    summary,
    transition: normalizeTransition(raw.transition),
    checkStats: normalizeCheckStats(raw.checkStats),
    body: asString(raw.body),
    deliverTo: normalizeMemberId(raw.deliverTo, sender),
    submittedAt: asString(raw.submittedAt),
    verifiedVersion: asString(raw.verifiedVersion, inputVersion),
    receiptId: asString(raw.receiptId) || undefined,
    handoffId: asString(raw.handoffId) || undefined,
    runId: asString(raw.runId) || undefined,
    draftVersion: asString(raw.draftVersion) || undefined,
    planVersion: asString(raw.planVersion) || undefined,
    artifactVersion: asString(raw.artifactVersion) || undefined,
    requiredChecks: stringIds(raw.requiredChecks),
    passedChecks: stringIds(raw.passedChecks),
    checks: normalizeReceiptChecks(raw.checks),
    evidenceIds: stringIds(raw.evidenceIds),
    evidence: Array.isArray(raw.evidence) ? evidenceRefs(raw.evidence) : undefined,
    result: raw.result,
    rawMetadata: raw,
  };
}

export function normalizeInboxDetail(raw: unknown): InboxHandoffDetail | null {
  if (!isRecord(raw)) return null;
  const projectId = asString(raw.projectId).trim();
  const taskId = asString(raw.taskId).trim();
  const handoffId = asString(raw.handoffId).trim();
  if (!projectId || !taskId || !handoffId || !isMemberId(raw.recipient)) {
    return null;
  }

  const sender = normalizeMemberId(raw.sender, 'user');
  const inputVersion = asString(raw.inputVersion, 'v1');

  return {
    projectId,
    taskId,
    handoffId,
    sender,
    recipient: raw.recipient,
    assignedTo: isMemberId(raw.assignedTo) ? raw.assignedTo : undefined,
    sequence: asNumber(raw.sequence, 1),
    kind: normalizeInboxKind(raw.kind),
    body: asString(raw.body),
    inputVersion,
    status: normalizeTimelineStatus(raw.status),
    createdAt: asString(raw.createdAt),
    evidence: evidenceRefs(raw.evidence),
    requirements: Array.isArray(raw.requirements) ? raw.requirements.flatMap(normalizeWorkflowRequirement) : undefined,
    receipt: normalizeReceiptDetail(raw.receipt, inputVersion, sender),
  };
}

export function normalizeEvidencePayload(
  raw: unknown,
): AuthorizedEvidencePayload | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.evidenceId).trim();
  const projectId = asString(raw.projectId).trim();
  if (!id || !projectId) return null;
  const contentPreview = asString(raw.contentPreview);
  return {
    id,
    projectId,
    name: asString(raw.name, id),
    mimeType: asString(raw.mimeType ?? raw.mediaType, 'text/plain'),
    sha256: asString(raw.sha256) || undefined,
    authorizedEndpoint: asString(raw.authorizedEndpoint),
    contentPreview,
    lineCount: asNumber(
      raw.lineCount,
      contentPreview
        ? contentPreview.replace(/\r?\n$/, '').split(/\r?\n/).length
        : 0,
    ),
    fetchedAt: asString(raw.fetchedAt),
    downloadEndpoint: asString(raw.downloadEndpoint) || undefined,
    note: asString(raw.note) || undefined,
  };
}

export function normalizeSendMessageResult(
  raw: unknown,
  fallbackRequestId: string,
): SendGroupMessageResult | null {
  if (!isRecord(raw)) return null;
  const nestedEvent = isRecord(raw.event)
    ? normalizeTimelineEvent(raw.event)
    : null;
  const eventId = asString(raw.eventId) || nestedEvent?.eventId || '';
  if (!eventId) return null;

  let capturedGoal: CapturedGoalEntry | undefined;
  if (isRecord(raw.capturedGoal)) {
    const text = asString(raw.capturedGoal.text).trim();
    if (text) {
      capturedGoal = {
        id: asString(raw.capturedGoal.id, `goal-${eventId}`),
        text,
        createdAt: asString(raw.capturedGoal.createdAt),
        eventId: asString(raw.capturedGoal.eventId, eventId),
        source:
          raw.capturedGoal.source === 'initial' ? 'initial' : 'user_message',
      };
    }
  }

  return {
    requestId: asString(raw.requestId, fallbackRequestId),
    eventId,
    handoffId: asString(raw.handoffId) || undefined,
    status: asString(raw.status, 'info'),
    created: typeof raw.created === 'boolean' ? raw.created : undefined,
    event: nestedEvent ?? undefined,
    capturedGoal,
  };
}

function normalizeMemberConnectionState(value: unknown): MemberConnectionState {
  if (
    value === 'connected' ||
    value === 'working' ||
    value === 'auth_required' ||
    value === 'disconnected' ||
    value === 'unconfigured'
  ) {
    return value;
  }
  if (value === 'online' || value === 'ready' || value === 'idle') {
    return 'connected';
  }
  if (value === 'busy' || value === 'running' || value === 'reviewing') {
    return 'working';
  }
  if (value === 'authentication_required' || value === 'login_required') {
    return 'auth_required';
  }
  if (value === 'offline' || value === 'error') {
    return 'disconnected';
  }
  return 'unconfigured';
}

function normalizeSingleMemberConnection(
  raw: unknown,
  fallbackMemberId?: AssistantMemberId,
): MemberConnectionInfo | null {
  if (!isRecord(raw)) return null;
  const candidateId = raw.memberId ?? raw.member ?? raw.id ?? fallbackMemberId;
  if (!isAssistantMemberId(candidateId)) return null;
  return {
    memberId: candidateId,
    state: normalizeMemberConnectionState(raw.state ?? raw.status),
    channelLabel: asString(raw.channelLabel ?? raw.channel, '本机通道'),
    detail: asString(raw.detail ?? raw.message, ''),
    lastSeenAt: asString(raw.lastSeenAt ?? raw.updatedAt) || undefined,
    inferred: raw.inferred === true ? true : undefined,
  };
}

export function normalizeMemberConnections(
  raw: unknown,
): MemberConnectionInfo[] | null {
  const source = isRecord(raw) && raw.members !== undefined ? raw.members : raw;
  const items: MemberConnectionInfo[] = [];

  if (Array.isArray(source)) {
    for (const entry of source) {
      const normalized = normalizeSingleMemberConnection(entry);
      if (normalized) items.push(normalized);
    }
  } else if (isRecord(source)) {
    for (const memberId of ALL_ASSISTANTS) {
      if (source[memberId] !== undefined) {
        const normalized = normalizeSingleMemberConnection(
          source[memberId],
          memberId,
        );
        if (normalized) items.push(normalized);
      }
    }
  } else {
    return null;
  }

  return items.length > 0 ? items : null;
}
