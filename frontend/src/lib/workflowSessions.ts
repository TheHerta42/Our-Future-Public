import { WORKFLOW_STAGES, isWorkBuddyMember } from '../constants/members';
import type { WorkflowRoles, WorkflowSessionGroups, WorkflowSessionPolicy, WorkflowStageId } from '../types/hub';

export const SESSION_POLICIES: Record<WorkflowSessionPolicy, { name: string; hint: string }> = {
  stage: { name: '岗位独立', hint: '每岗单开会话，同岗返工时续接。重跑会开新会话。' },
  shared: { name: '共享会话', hint: '同一助手沿用此事项的日常会话，重跑也会保留这段历史。' },
  custom: { name: '自定义分组', hint: '同一助手可合并部分岗位。未合并的岗位各自独立，重跑时重新开组。' },
};

// A group is represented by its earliest seat. If that owner moves, the remaining
// seats stay together. The replacement starts alone even if the new assistant
// already holds another seat in this round.
export function sessionGroupsFor(
  roles: WorkflowRoles,
  groups: WorkflowSessionGroups = {},
  reset: WorkflowStageId[] = [],
): WorkflowSessionGroups {
  const anchors = new Map<string, WorkflowStageId>();
  const normalized: WorkflowSessionGroups = {};
  for (const { id } of WORKFLOW_STAGES) {
    const member = roles[id];
    if (isWorkBuddyMember(member) || reset.includes(id)) continue;
    const token = member + '/' + (groups[id] ?? id);
    const anchor = anchors.get(token);
    if (anchor) normalized[id] = anchor;
    else anchors.set(token, id);
  }
  return normalized;
}
