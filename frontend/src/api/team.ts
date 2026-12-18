import type { CheckTeam, TeamCommand, TeamItem, TeamMember, TeamReadiness, TeamRole, TeamView, RosterApi, TeamRoster } from '../types/team';
import { normalizeEvidenceRef } from './normalize';
import { isMemberEffort } from '../types/hub';

export interface TeamApi {
  rosters?:RosterApi;
  check?: CheckTeam;
  load: (projectId: string, taskId: string, signal?: AbortSignal) => Promise<TeamView>;
  submit: (projectId: string, taskId: string, request: TeamCommand, signal?: AbortSignal) => Promise<TeamView>;
}

export function teamPath(projectId: string, taskId: string) {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/team`;
}

export function rosterPath(projectId:string) {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/team-rosters`;
}

function validStaffing(value:unknown) {
  if (!object(value) || (value.name!==undefined && typeof value.name!=='string') ||
    typeof value.parallelism!=='number' || !Number.isInteger(value.parallelism) || value.parallelism<1 || value.parallelism>8 ||
    !Array.isArray(value.roles) || !value.roles.length || value.roles.length>16) return false;
  return value.roles.every(r=>object(r) && typeof r.name==='string' && !!r.name.trim() && r.name.length<=40 &&
    typeof r.duty==='string' && r.duty.length<=2000 &&
    (r.member===undefined || (typeof r.member==='string' && ['codex','deepseek','gemini'].includes(r.member))) &&
    (r.model===undefined || (!!r.member && typeof r.model==='string')) &&
    (r.effort===undefined || isMemberEffort(r.member, r.effort)));
}
export function readRosters(value:unknown):TeamRoster[] {
  if (!object(value) || !Array.isArray(value.rosters) || value.rosters.some(r=>!object(r) || !validStaffing(r) ||
    typeof r.id!=='string' || !r.id || typeof r.name!=='string' || !r.name.trim() || typeof r.changedAt!=='string' ||
    typeof r.revision!=='number' || !Number.isSafeInteger(r.revision) || r.revision<1)) {
    throw new Error('未读到完整的岗位方案，请重试。');
  }
  return value.rosters as TeamRoster[];
}

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}
export function readTeamReadiness(value: unknown, members: TeamMember[]): TeamReadiness {
  if (!object(value) || value.readOnlyTeam !== true || typeof value.inputVersion !== 'string'
    || !(value.directory === null || typeof value.directory === 'string')
    || !Array.isArray(value.checks) || value.checks.length !== members.length
    || value.checks.some((check, index) => !object(check) || check.member !== members[index]
      || typeof check.state !== 'string' || typeof check.ready !== 'boolean'
      || typeof check.supportsReadOnly !== 'boolean'
      || [check.code, check.detail].some(text => text !== undefined && typeof text !== 'string'))) {
    throw new Error('本机服务未返回完整的只读检查结果。请核对服务版本并重新检查。');
  }
  return value as unknown as TeamReadiness;
}

function trace(row: Record<string, unknown>) {
  return (row.claimCount === undefined || (typeof row.claimCount === 'number' && Number.isSafeInteger(row.claimCount) && row.claimCount >= 0))
    && [row.handoffId, row.claimedAt, row.runId, row.startedAt, row.sessionId, row.receiptId, row.receivedAt, row.errorCode]
      .every(text => text === undefined || typeof text === 'string');
}
function role(value: unknown): value is TeamRole {
  return object(value) && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.id)
    && typeof value.name === 'string' && typeof value.duty === 'string'
    && typeof value.member === 'string' && ['codex', 'antigravity', 'deepseek', 'gemini'].includes(value.member)
    && (value.model === undefined || typeof value.model === 'string')
    && (value.effort === undefined || isMemberEffort(value.member,value.effort));
}
function item(row: unknown): row is TeamItem {
  return object(row) && trace(row) && role(row) && typeof row.coordinator === 'boolean'
    && (row.detail === undefined || typeof row.detail === 'string')
    && typeof row.handoffId === 'string' && typeof row.status === 'string'
    && (row.summary === undefined || typeof row.summary === 'string')
    && (row.result === undefined || typeof row.result === 'string')
    && (row.evidence === undefined || (Array.isArray(row.evidence) && row.evidence.every(ref =>
      object(ref) && typeof ref.id === 'string' && typeof ref.name === 'string' && typeof ref.mimeType === 'string')))
    && (row.evidenceIds === undefined || (Array.isArray(row.evidenceIds)
      && row.evidenceIds.every(id => typeof id === 'string')));
}

function validPlan(plan: unknown) {
  return object(plan) && typeof plan.brief === 'string'
    && (plan.readOnly === undefined || typeof plan.readOnly === 'boolean')
    && typeof plan.parallelism === 'number' && Number.isInteger(plan.parallelism)
    && plan.parallelism >= 1 && plan.parallelism <= 8 && Array.isArray(plan.roles)
    && plan.roles.length >= 1 && plan.roles.length <= 16 && plan.roles.every(role)
    && (plan.coordinator == null || role(plan.coordinator));
}

function validTurn(turn: unknown) {
  return object(turn) && trace(turn) && typeof turn.id === 'string' && typeof turn.status === 'string'
    && typeof turn.message === 'string' && typeof turn.createdAt === 'string'
    && typeof turn.member === 'string' && ['codex','deepseek','gemini'].includes(turn.member)
    && (turn.proposal === undefined || validPlan(turn.proposal))
    && (turn.staffing===undefined || validStaffing(turn.staffing))
    && (turn.pendingStaffing===undefined || validStaffing(turn.pendingStaffing))
    && (turn.staffingGoal===undefined || typeof turn.staffingGoal==='string')
    && (turn.execution === undefined || (object(turn.execution) && typeof turn.execution.brief==='string'
      && ['lead','roles','workflow'].includes(String(turn.execution.route))
      && (turn.execution.reason===undefined || typeof turn.execution.reason==='string')))
    && (turn.delivery === undefined || validDelivery(turn.delivery))
    && (turn.canClose === undefined || typeof turn.canClose === 'boolean')
    && [turn.reply, turn.detail, turn.launchedBatchId].every(text => text === undefined || typeof text === 'string');
}

function validDelivery(d:unknown) {
  return object(d) && (d.route==='lead'||d.route==='workflow')
    && (d.solo===undefined || typeof d.solo==='boolean')
    && [d.brief,d.handoffId,d.createdAt,d.status].every(v=>typeof v==='string')
    && [d.result,d.note,d.step,d.delegationId,d.workflowId].every(v=>v===undefined || typeof v==='string')
    && [d.received,d.total].every(v=>v===undefined || (typeof v==='number' && Number.isSafeInteger(v) && v>=0))
    && (d.member===undefined || ['codex','antigravity','deepseek','gemini'].includes(String(d.member)))
    && (d.scope===undefined || ['text','read','edit','work'].includes(String(d.scope)))
    && (d.management===undefined || ['central','authorized','autonomous'].includes(String(d.management)));
}

export function readTeamView(value: unknown): TeamView {
  const invalid = () => new Error('专业协作数据不完整，请刷新后再试。');
  if (!object(value) || !Array.isArray(value.batches)) throw invalid();
  const { plan, batches } = value;
  if (plan !== null && !validPlan(plan)) throw invalid();
  if (value.turns !== undefined && (!Array.isArray(value.turns) || !value.turns.every(validTurn))) throw invalid();
  if (batches.some(batch => !object(batch) || typeof batch.id !== 'string' || typeof batch.brief !== 'string'
      || typeof batch.createdAt !== 'string' || typeof batch.inputVersion !== 'string'
      || typeof batch.status !== 'string' || !['active','completed','attention','cancelled'].includes(batch.status)
      || (batch.canClose !== undefined && typeof batch.canClose !== 'boolean')
      || (batch.readOnly !== undefined && typeof batch.readOnly !== 'boolean')
      || (batch.parallelism!==undefined && (typeof batch.parallelism!=='number' || !Number.isInteger(batch.parallelism) || batch.parallelism<1 || batch.parallelism>8))
      || !Array.isArray(batch.items) || !batch.items.every(item))) throw invalid();
  const view = value as unknown as TeamView;
  if (view.savedTurnId !== undefined) {
    const turn=view.turns?.at(-1);
    if (!turn || turn.id!==view.savedTurnId || !view.plan?.readOnly || turn.status!=='completed' || turn.delivery || turn.launchedBatchId) throw invalid();
  }
  return { ...view, batches:view.batches.map(batch => ({ ...batch, items:batch.items.map(item => {
    if (!item.evidence) return item;
    const evidence = item.evidence.map(normalizeEvidenceRef).filter(ref => ref !== null);
    return { ...item, evidence };
  }) })) };
}
