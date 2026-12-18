import type {
  AssistantMemberId,
  InboxKind,
  MemberConnectionState,
  MemberId,
  PublicTimelineEvent,
  TaskDispatchIssue,
  TaskMode,
  TaskStatus,
  TaskSummary,
  TimelineEventStatus,
  WorkflowRoles,
  WorkflowStageId,
  WorkBuddyMember,
} from '../types/hub';

export const WORKFLOW_STAGES: {
  id: WorkflowStageId;
  order: number;
  label: string;
  duty: string;
  defaultRole: AssistantMemberId;
}[] = [
  { id: 'draft', order: 1, label: '初拟', duty: '拟出目标、步骤与验收条件', defaultRole: 'codex' },
  { id: 'review', order: 2, label: '评议', duty: '审查初稿、提遗漏或反例', defaultRole: 'antigravity' },
  { id: 'finalize', order: 3, label: '定稿', duty: '确定生效版本与检查点', defaultRole: 'codex' },
  { id: 'execute', order: 4, label: '执行', duty: '按生效定稿提交产物与验证', defaultRole: 'deepseek' },
  { id: 'supervise', order: 5, label: '监督', duty: '独立核验同一版成果', defaultRole: 'antigravity' },
  { id: 'approve', order: 6, label: '终审', duty: '对照原要求出具最终结论', defaultRole: 'codex' },
];

export const DEFAULT_WORKFLOW_ROLES: WorkflowRoles = {
  draft: 'codex',
  review: 'antigravity',
  finalize: 'codex',
  execute: 'deepseek',
  supervise: 'antigravity',
  approve: 'codex',
};

export interface MemberProfile {
  id: MemberId;
  name: string;
  engineLabel: string;
  shortTag: string;
  roleHint: string;
  accentClass: string;
}

export const MEMBER_PROFILES: Record<MemberId, MemberProfile> = {
  gemini: {
    id: 'gemini', name: 'Gemini', engineLabel: 'Gemini Tasks', shortTag: 'G',
    roleHint: '云端调研 / 项目协作', accentClass: 'member-gemini',
  },
  workbuddy: {
    id: 'workbuddy', name: 'WorkBuddy（国内版）', engineLabel: 'WorkBuddy',
    shortTag: '内', roleHint: '桌面助手', accentClass: 'member-workbuddy',
  },
  'workbuddy-intl': {
    id: 'workbuddy-intl', name: 'WorkBuddy AI（国际版）', engineLabel: 'WorkBuddy AI',
    shortTag: '国', roleHint: '桌面助手', accentClass: 'member-workbuddy-intl',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    engineLabel: 'CLI / App Server',
    shortTag: 'C',
    roleHint: '规划 / 后端 / 终审',
    accentClass: 'member-codex',
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    engineLabel: 'ACP',
    shortTag: 'A',
    roleHint: '前端 / 复核 / 监督',
    accentClass: 'member-antigravity',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    engineLabel: 'DeepSeek Harness',
    shortTag: 'D',
    roleHint: '执行 / 整理 / 生成',
    accentClass: 'member-deepseek',
  },
  user: {
    id: 'user',
    name: '你',
    engineLabel: '操作者',
    shortTag: '你',
    roleHint: '需求提出与决策',
    accentClass: 'member-user',
  },
};

export const ALL_ASSISTANTS: AssistantMemberId[] = [
  'codex',
  'antigravity',
  'deepseek',
  'gemini',
];

export const WORKBUDDY_MEMBERS: readonly WorkBuddyMember[] = ['workbuddy', 'workbuddy-intl'];
export const ASSISTANT_ROSTER: readonly AssistantMemberId[] = [...ALL_ASSISTANTS, ...WORKBUDDY_MEMBERS];

export function isWorkBuddyMember(value: unknown): value is WorkBuddyMember {
  return value === 'workbuddy' || value === 'workbuddy-intl';
}

export function isAssistantMemberId(value: unknown): value is AssistantMemberId {
  return ASSISTANT_ROSTER.includes(value as AssistantMemberId);
}

export function isMemberId(value: unknown): value is MemberId {
  return isAssistantMemberId(value) || value === 'user';
}

export function getDispatchRecipient(issue: TaskDispatchIssue, timeline: readonly PublicTimelineEvent[]): AssistantMemberId | undefined {
  if (issue.recipient) return issue.recipient;
  for (const event of timeline) {
    if (event.quickDispatch?.handoffId === issue.handoffId) return event.quickDispatch.recipient;
    if (event.handoffId !== issue.handoffId) continue;
    if (event.eventType === 'handoff' && isAssistantMemberId(event.recipient)) return event.recipient;
    if (event.eventType === 'status' && isAssistantMemberId(event.sender)) return event.sender;
  }
}

export function getMemberProfile(memberId: string | undefined | null): MemberProfile {
  if (memberId && isMemberId(memberId)) {
    return MEMBER_PROFILES[memberId];
  }
  return {
    id: 'user',
    name: memberId || '未知成员',
    engineLabel: '外部身份',
    shortTag: '?',
    roleHint: '',
    accentClass: 'member-user',
  };
}

export const TASK_MODE_LABEL: Record<TaskMode, string> = {
  daily: '日常模式',
  workflow: '工作流模式',
};

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: '待接手',
  in_progress: '处理中',
  completed: '已完成',
  pausing: '正在请求暂停',
  paused: '已暂停',
  needs_check: '待核对状态',
};

export const TIMELINE_STATUS_LABEL: Record<TimelineEventStatus, string> = {
  tool_blocked: '工具受阻',
  tool_operation: '工具执行记录',
  failed: '派发失败',
  reconciling: '等待核对',
  dispatch_requeued: '已重新排队',
  cancelled: '交办已撤回',
  queued: '待接单',
  claimed: '处理中',
  completed: '已完成',
  superseded: '旧版已取代',
  info: '群内记录',
};

export const INBOX_KIND_LABEL: Record<InboxKind, string> = {
  assignment: '交办',
  notice: '知会',
};

const dispatchSummary: Record<TaskDispatchIssue['state'], string> = {
  authentication_required: '待登录', failed: '派发失败', waiting_approval: '待你批准',
  needs_check: '待核对状态', model_blocked: '模型受阻',
};
export function getTaskStatusLabel(task: Pick<TaskSummary,'status'|'dispatch'|'teamActivity'|'awaitingTeamReply'|'pendingHandoffDecisions'>): string {
  const { status, awaitingTeamReply, teamActivity, dispatch:issue } = task;
  if (status === 'needs_check' && task.pendingHandoffDecisions?.length) return '等你拍板';
  if (status === 'queued' || status === 'in_progress') {
    if (issue?.state === 'needs_check' && issue.detail === 'provider_session_busy') return '等会话空闲';
    if (issue?.state === 'failed' && issue.readiness?.received) {
      return `${issue.readiness.received}/${issue.readiness.total} 已回执`;
    }
    if (issue) return dispatchSummary[issue.state];
    if (awaitingTeamReply) return '待你确认';
    if (teamActivity) return teamActivity;
  }
  return TASK_STATUS_LABEL[status] ?? status;
}

export function getTimelineStatusLabel(status: string): string {
  return TIMELINE_STATUS_LABEL[status as TimelineEventStatus] ?? status;
}

export function getTaskModeLabel(mode: string): string {
  return TASK_MODE_LABEL[mode as TaskMode] ?? mode;
}

export function getTaskOwnerLabel(task: Pick<TaskSummary, 'status' | 'currentOwner'>): string {
  if (task.status === 'completed' && isAssistantMemberId(task.currentOwner)) return '最近经手';
  if (task.status === 'needs_check' && task.currentOwner === 'user') return '待确认人';
  return '负责人';
}

/**
 * 按 Hub 返回的实际 allowedActions 判断是否允许发送普通群消息。
 * 兼容当前 Hub 1.0.0 的 send_handoff（同一 /messages 写入口）以及后续细分的 send_group_message / send_message。
 */
export function canSendGroupMessage(task: TaskSummary | null): boolean {
  if (!task) return false;
  const actions = Array.isArray(task.allowedActions) ? task.allowedActions : [];
  return actions.some(
    (action) =>
      action === 'send_group_message' ||
      action === 'send_message' ||
      action === 'send_handoff',
  );
}

export function formatMemberDisplay(memberId: MemberId): string {
  const profile = getMemberProfile(memberId);
  return `${profile.name}（${profile.engineLabel}）`;
}

export const MEMBER_CONNECTION_LABEL: Record<MemberConnectionState, string> = {
  connected: '已连接',
  working: '工作中',
  auth_required: '需本机登录',
  disconnected: '未连接',
  unconfigured: '未配置',
};

export function getMemberConnectionLabel(state: MemberConnectionState): string {
  return MEMBER_CONNECTION_LABEL[state] ?? state;
}
