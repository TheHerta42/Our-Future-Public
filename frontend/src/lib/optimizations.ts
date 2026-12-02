import { getMemberProfile, isAssistantMemberId } from '../constants/members';
import type {
  ActivityPhase,
  AssistantMemberId,
  ExecutionRun,
  InboxEntrySummary,
  PublicTimelineEvent,
  TaskSummary,
  WorkflowInfo,
} from '../types/hub';

/**
 * 「优化」事项的纯函数层：
 * - 群聊状态按交接实例就地单调替换（晚到旧事件不回退）
 * - 去掉独立「收到」气泡，只保留真实领取状态
 * - 「整理我的需求」的版本保护（晚到整理稿不覆盖已确认版本）
 */

const STATUS_PRIORITY: Record<ActivityPhase, number> = {
  done: 4,
  waiting: 3,
  reviewing: 2,
  working: 1,
};

export function resolveActivityPhase(
  event: PublicTimelineEvent,
): ActivityPhase {
  if (event.activityPhase) return event.activityPhase;
  if (event.status === 'completed') return 'done';
  return 'working';
}

/** 状态条对操作者可见的中文文案：一律使用真实领取/提交语义。 */
export function statusRailLabel(event: PublicTimelineEvent): string {
  const name = getMemberProfile(event.sender).name;
  if (event.status === 'tool_blocked') return `${name}的工具操作受阻`;
  if (event.status === 'cancelled') return `给${name}的交办已撤回`;
  if (event.status === 'dispatch_requeued') return `已重新排队，等待${name}领取`;
  if ((event.status === 'failed' || event.status === 'reconciling') && event.summary.trim()) return event.summary;
  switch (resolveActivityPhase(event)) {
    case 'done':
      return `${name}已提交回执`;
    case 'waiting':
      return `${name}正在等你确认`;
    case 'reviewing':
      return `${name}正在复核`;
    default:
      return `${name}已领取任务`;
  }
}

// The run may start before the client claims its handoff. Check both records.
export function nativeRunAwaitingClaim(task: TaskSummary | null, runs: ExecutionRun[] | null, inbox: InboxEntrySummary[] | null) {
  if (!task || task.archivedAt || !inbox) return undefined;
  return runs?.find(run => run.recipient === 'antigravity' && run.provider === 'antigravity-native'
    && run.source === 'automatic' && run.state === 'running' && !run.endedAt
    && run.handoffId !== task.dispatch?.handoffId && inbox.some(entry =>
      entry.handoffId === run.handoffId && entry.projectId === task.projectId && entry.taskId === task.taskId
      && entry.inputVersion === task.currentVersion && entry.recipient === run.recipient
      && entry.kind === 'assignment' && entry.status === 'queued' && !entry.receiptPreview));
}

function statusKey(event: PublicTimelineEvent): string {
  return event.handoffId
    ? `handoff:${event.handoffId}`
    : `event:${event.eventId}`;
}

/** 仅作为口头确认的「收到」消息，不应单独占用一条聊天气泡。 */
export function isAcknowledgementMessage(event: PublicTimelineEvent): boolean {
  if (event.eventType !== 'message') return false;
  if (event.sender === 'user') return false;
  return /^收到[。.!！\s]*$/.test(event.summary.trim());
}

type TimelineRow = PublicTimelineEvent & { historicalDispatch?: true };

export function isToolRecord(event: PublicTimelineEvent): boolean {
  return Boolean(event.handoffId) && isAssistantMemberId(event.sender)
    && ((event.eventType === 'status' && event.status === 'tool_blocked')
      || (event.eventType === 'message' && event.status === 'tool_operation'));
}

export function dispatchAttemptFailed(event: PublicTimelineEvent): boolean {
  return event.eventType === 'status' && (event.status === 'failed' || event.status === 'reconciling');
}

// Hub event IDs increase on every recorded event, even across attempts of the same handoff.
function follows(event: PublicTimelineEvent, previous: PublicTimelineEvent): boolean {
  if (/^\d+$/.test(event.eventId) && /^\d+$/.test(previous.eventId)) return BigInt(event.eventId) > BigInt(previous.eventId);
  return event.createdAt >= previous.createdAt;
}

export function mergeTimelineEvents(
  events: PublicTimelineEvent[],
  confirmedRetries?: ReadonlyMap<string, string>,
  awaitingClaim?: ExecutionRun,
): TimelineRow[] {
  const merged: TimelineRow[] = [];
  const statusIndex = new Map<string, number>();
  const lastApplied = new Map<string, PublicTimelineEvent>();
  const latestAttemptEvent = new Map<string, PublicTimelineEvent>();
  for (const event of events) {
    if (!event.handoffId || event.eventType !== 'status') continue;
    if (event.status !== 'claimed' && event.status !== 'dispatch_requeued' && event.activityPhase !== 'done' && !dispatchAttemptFailed(event)) continue;
    const last = latestAttemptEvent.get(event.handoffId);
    if (!last || follows(event, last)) latestAttemptEvent.set(event.handoffId, event);
  }
  const resolved = new Set(events.filter(event => event.eventType === 'receipt'
    && event.handoffId && event.receiptPreview?.decisionResolution).map(event => event.handoffId));

  for (const raw of events) {
    if (isToolRecord(raw)) continue;
    const event: PublicTimelineEvent = raw.eventType === 'status' && raw.activityPhase === 'waiting' && resolved.has(raw.handoffId)
      ? { ...raw, status: 'completed', activityPhase: 'done', activityDetail: undefined } : raw;
    if (isAcknowledgementMessage(event)) continue;

    if (event.eventType !== 'status') {
      merged.push(event);
      continue;
    }

    const phase = resolveActivityPhase(event);
    const key = statusKey(event);
    const existingIndex = statusIndex.get(key);

    if (dispatchAttemptFailed(event) && event.handoffId) {
      const next = latestAttemptEvent.get(event.handoffId);
      const retriedAt = confirmedRetries?.get(event.eventId);
      const runStartedLater = awaitingClaim?.handoffId === event.handoffId &&
        Date.parse(awaitingClaim.createdAt) > Date.parse(event.createdAt);
      if (retriedAt || runStartedLater || next && next !== raw && follows(next, raw)) {
        const history = { ...event, historicalDispatch: true as const };
        const active = lastApplied.get(key);
        if (existingIndex !== undefined && active && follows(event, active)) {
          merged[existingIndex] = history;
          statusIndex.delete(key);
          lastApplied.delete(key);
        } else {
          merged.push(history);
        }
        if (retriedAt && next === raw && !runStartedLater) {
          statusIndex.set(key, merged.length);
          lastApplied.set(key, raw);
          merged.push({ ...event, eventId: `requeued-${event.eventId}`, status: 'dispatch_requeued',
            activityPhase: 'waiting', summary: '', activityDetail: undefined, createdAt: retriedAt });
        }
        continue;
      }
    }

    if (existingIndex === undefined) {
      statusIndex.set(key, merged.length);
      lastApplied.set(key, raw);
      merged.push({ ...event, activityPhase: phase });
      continue;
    }

    const existing = merged[existingIndex];
    const existingPhase = resolveActivityPhase(existing);
    if ((existing.status === 'dispatch_requeued' || STATUS_PRIORITY[phase] >= STATUS_PRIORITY[existingPhase])
      && follows(event, lastApplied.get(key)!)) {
      lastApplied.set(key, raw);
      // 就地替换：保留原状态条在聊天流中的位置，避免历史里同时出现两条。
      merged[existingIndex] = {
        ...event,
        eventId: existing.eventId,
        createdAt: event.createdAt || existing.createdAt,
        activityPhase: phase,
      };
    }
  }

  return merged;
}

/** 工作流是否处于「已中断 / 待操作者指示」且需要操作者显式接管。 */
export function isWorkflowInterrupted(
  workflow: WorkflowInfo | null,
  task: TaskSummary | null,
): boolean {
  if (workflow?.status === 'interrupted') return true;
  if (!task) return false;
  return task.status === 'paused' || task.status === 'pausing';
}

export type RequirementSource = 'initial' | 'operator_edit' | 'owner_tidy';

export interface RequirementState {
  baseText: string;
  draftText: string;
  revision: number;
  confirmedText: string | null;
  confirmedRevision: number;
  updatedAt: string;
  pendingTidy: {
    baseRevision: number;
    baseText: string;
    requestedAt: string;
    eventId: string | null;
    recipient?: AssistantMemberId;
    handoffId?: string;
  } | null;
  /** 已经被采用或备查的最后一条负责人整理稿事件，避免重复应用 */
  lastTidyDraftEventId?: string | null;
  lateDraft: {
    text: string;
    revision: number;
    receivedAt: string;
    reason: 'late_after_confirm';
  } | null;
}

export function createRequirementState(
  goal: string,
  at = new Date().toISOString(),
): RequirementState {
  const text = goal.trim();
  return {
    baseText: text,
    draftText: text,
    revision: 1,
    confirmedText: null,
    confirmedRevision: 0,
    updatedAt: at,
    pendingTidy: null,
    lastTidyDraftEventId: null,
    lateDraft: null,
  };
}

export function editRequirementDraft(
  state: RequirementState,
  text: string,
  at = new Date().toISOString(),
): RequirementState {
  return { ...state, draftText: text, updatedAt: at };
}

/** 记录「@负责人 整理」的基线版本，用于识别晚到整理稿。 */
export function markTidyRequested(
  state: RequirementState,
  eventId: string | null,
  at = new Date().toISOString(),
  target?: { recipient: AssistantMemberId; handoffId?: string },
): RequirementState {
  return {
    ...state,
    pendingTidy: {
      baseRevision: state.revision,
      baseText: state.draftText,
      requestedAt: at,
      eventId,
      ...target,
    },
    lateDraft: null,
    updatedAt: at,
  };
}

/**
 * 操作者直接编辑并确认。
 * 确认后形成新的当前目标；任何基于旧版生成的整理稿只能进「晚到备查」。
 */
export function confirmRequirement(
  state: RequirementState,
  text: string,
  at = new Date().toISOString(),
): RequirementState {
  const confirmed = text.trim();
  const revision = state.revision + 1;
  return {
    ...state,
    baseText: confirmed,
    draftText: confirmed,
    revision,
    confirmedText: confirmed,
    confirmedRevision: revision,
    updatedAt: at,
  };
}

/**
 * 收到负责人整理稿：
 * - 若操作者在请求之后已经确认过自己的版本，晚到整理稿不得覆盖当前目标，
 *   只记录为待核对备查；
 * - 否则采用为未确认草稿，等待操作者确认。
 */
export function receiveTidyDraft(
  state: RequirementState,
  text: string,
  at = new Date().toISOString(),
): RequirementState {
  const incoming = text.trim();
  if (!incoming || incoming === state.confirmedText) return state;

  const isLateAfterConfirm =
    Boolean(state.confirmedText) &&
    state.pendingTidy !== null &&
    state.revision > state.pendingTidy.baseRevision;

  if (isLateAfterConfirm) {
    return {
      ...state,
      pendingTidy: null,
      lateDraft: {
        text: incoming,
        revision: state.revision,
        receivedAt: at,
        reason: 'late_after_confirm',
      },
      updatedAt: at,
    };
  }

  return {
    ...state,
    draftText: incoming,
    revision: state.revision + 1,
    lateDraft: null,
    updatedAt: at,
  };
}

/** 操作者显式采用晚到整理稿（会生成新的未确认草稿，仍需再次确认）。 */
export function adoptLateDraft(
  state: RequirementState,
  at = new Date().toISOString(),
): RequirementState {
  if (!state.lateDraft) return state;
  return {
    ...state,
    draftText: state.lateDraft.text,
    revision: state.revision + 1,
    lateDraft: null,
    updatedAt: at,
  };
}
