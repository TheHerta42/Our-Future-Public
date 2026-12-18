import { WORKFLOW_STAGES } from '../constants/members';
import type { WorkflowStageId, WorkBuddyMember } from '../types/hub';
import { matchesWorkBuddyMember, readWorkflowCapability, type WorkBuddyWorkflowCapability } from './workBuddyPairing';

const states = ['queued', 'leased', 'sending', 'awaiting_reply', 'needs_review', 'paused', 'completed', 'cancelled'] as const;
export type DeliveryState = typeof states[number];
export interface WorkBuddyDelivery {
  handoffId: string;
  text: string;
  state: DeliveryState;
  reply: string | null;
  workflowStage?: WorkflowStageId;
  detail?: string;
  rejectedReply?: string;
}
export interface WorkBuddyTask extends WorkBuddyWorkflowCapability {
  paired: boolean;
  localVerified?: boolean;
  canDispatch: boolean;
  deliveries: WorkBuddyDelivery[];
}
export type ReadbackResult={proof:string;answer:string;expires:number}|{recovered:true};
export type WorkBuddyReadback=(project:string,task:string,member:WorkBuddyMember,handoff:string,
  input:{action:'preview'}|{action:'confirm';proof:string})=>Promise<ReadbackResult>;
export function readPreview(value:unknown):ReadbackResult {
  const data=value as {proof?:string;answer?:string;expires?:number;recovered?:boolean};
  if(data?.recovered===true) return {recovered:true};
  if(typeof data?.proof!=='string' || !data.proof || typeof data.answer!=='string' || !data.answer.trim() ||
    typeof data.expires!=='number' || !Number.isFinite(data.expires)) throw new Error('无法确认桌面回执，请保留原会话。');
  return {proof:data.proof,answer:data.answer,expires:data.expires};
}
export interface WorkBuddyTaskApi {
  readback?:WorkBuddyReadback;
  load(projectId: string, taskId: string, signal: AbortSignal): Promise<WorkBuddyTask>;
  cancel(projectId: string, taskId: string, handoffId: string): Promise<unknown>;
}

export function readWorkBuddyTask(raw: unknown, projectId: string, taskId: string, member: WorkBuddyMember = 'workbuddy'): WorkBuddyTask {
  const data = raw as (WorkBuddyTask & { projectId: string; taskId: string }) | null;
  if (!matchesWorkBuddyMember(raw, member) || data?.projectId !== projectId || data.taskId !== taskId || typeof data.paired !== 'boolean' || typeof data.canDispatch !== 'boolean' || !Array.isArray(data.deliveries)) {
    throw new Error('WorkBuddy 返回了其他事项或无效的历史记录。');
  }
  const deliveries = data.deliveries.map(row => {
    const entry = row as WorkBuddyDelivery & { projectId: string; taskId: string };
    if (!matchesWorkBuddyMember(entry, member) || entry.projectId !== projectId || entry.taskId !== taskId || typeof entry.handoffId !== 'string' ||
        typeof entry.text !== 'string' || !states.includes(entry.state) || (entry.reply !== null && typeof entry.reply !== 'string')) {
      throw new Error('WorkBuddy 交办记录与当前事项不符。');
    }
    const workflowStage = WORKFLOW_STAGES.find(stage => stage.id === entry.workflowStage)?.id;
    return { handoffId: entry.handoffId, state: entry.state, text: entry.text, reply: entry.reply,
      ...(workflowStage && { workflowStage }), ...(typeof entry.detail === 'string' && { detail: entry.detail }),
      ...(workflowStage && typeof entry.rejectedReply === 'string' && { rejectedReply: entry.rejectedReply }) };
  });
  const available = data.paired && data.localVerified !== false;
  return { paired: data.paired, ...(typeof data.localVerified === 'boolean' && {localVerified:data.localVerified}),
    canDispatch: available && data.canDispatch, ...readWorkflowCapability(data, available), deliveries };
}
