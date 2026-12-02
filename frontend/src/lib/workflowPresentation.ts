import { getMemberProfile, WORKFLOW_STAGES } from '../constants/members';
import type { ReceiptPreview, TaskSummary, WorkflowInfo } from '../types/hub';

type DecisionDisplay = { label: string; tone: 'decision' | 'completed' | 'info'; pending?: 'workflow' | 'handoff' };
type ReceiptScope = { projectId: string; taskId: string; inputVersion?: string; handoffId?: string };

export function receiptDecisionDisplay(
  receipt: Partial<ReceiptPreview> | undefined, scope: ReceiptScope,
  task?: TaskSummary | null, workflow?: WorkflowInfo | null,
): DecisionDisplay | undefined {
  if (!receipt) return undefined;
  switch (receipt.decisionResolution) {
    case 'continue': return { label: '已拍板 · 继续处理', tone: 'completed' };
    case 'return_to_execute': return { label: '已拍板 · 退回执行', tone: 'completed' };
    case 'close': return { label: '已拍板 · 已关闭', tone: 'completed' };
  }
  if (receipt.transition?.status === 'held') {
    const sameHold = workflow?.status === 'held' && scope.handoffId && receipt.receiptId
      && (!workflow.inputVersion || workflow.inputVersion === scope.inputVersion)
      && workflow.currentHandoffId === scope.handoffId && workflow.heldReceiptId === receipt.receiptId;
    return sameHold ? { label: '本棒已交付 · 等你决定', tone: 'decision' }
      : { label: '曾在交接处等待', tone: 'info' };
  }
  if (receipt.outcome !== 'decision' && receipt.transition?.status !== 'needs_review') return undefined;
  if (task && !task.archivedAt && task.projectId === scope.projectId && task.taskId === scope.taskId
    && task.currentVersion === scope.inputVersion && scope.handoffId && receipt.receiptId) {
    if (task.pendingHandoffDecisions?.some(item => item.handoffId === scope.handoffId && item.receiptId === receipt.receiptId)) {
      return { label: '等待操作者确认', tone: 'decision', pending: 'handoff' };
    }
    if (task.status === 'needs_check' && workflow?.status === 'needs_review' && workflow.step
      && (!workflow.inputVersion || workflow.inputVersion === scope.inputVersion)
      && workflow.waitingReceiptId === receipt.receiptId && workflow.waitingHandoffId === scope.handoffId) {
      return { label: '等待操作者确认', tone: 'decision', pending: 'workflow' };
    }
  }
  // Older receipts may have no recorded resolution. Show what the receipt proves.
  return { label: '曾请求拍板', tone: 'info' };
}

export function receiptTransitionLabel({ outcome, stage, transition }: Pick<ReceiptPreview, 'outcome' | 'stage' | 'transition'>): string {
  if (transition?.status === 'needs_review' || outcome === 'decision') return '等待操作者确认';
  if (transition?.status === 'held') return '本棒已交付 · 等你决定';
  if (transition?.action === 'finish') return stage ? '流程已完成' : '本轮已交付';
  if (transition?.nextStage) {
    const next = WORKFLOW_STAGES.find(candidate => candidate.id === transition.nextStage);
    if (next && (transition.action === 'advance' || transition.action === 'return')) {
      const member = transition.nextMember ? ` · ${getMemberProfile(transition.nextMember).name}` : '';
      return `${transition.action === 'return' ? '退回' : '交给'}${next.label}${member}`;
    }
  }
  if (outcome === 'return') return '已请求退回';
  if (outcome === 'no_objections') return '评议无异议';
  return '已提交回执';
}
