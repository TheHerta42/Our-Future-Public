import { stageLabel } from './workflow.mjs';

export function handoffMessage(summary, step, outcome, transition) {
  const supplied = typeof summary === 'string' ? summary.trim() : '';
  if (supplied.length >= 2 && !/^(?:ok|收到|已收到|好的|好嘞)[。.!！\s]*$/i.test(supplied)
      && !/^(codex|antigravity|deepseek) submitted a receipt\.$/.test(supplied)) return supplied;
  const label = stageLabel(step) ?? '交办';
  if (outcome === 'return' && transition?.status === 'needs_review') return `本轮${label}已多次退回，需要用户决定如何继续。`;
  if (outcome === 'decision') return `本轮${label}需要用户拍板，请查看回执里的问题。`;
  if (outcome === 'return') return `本轮${label}已退回修改，具体原因请看回执。`;
  if (outcome === 'no_objections') return '本轮评议没有异议。';
  return `本轮${label}已提交回执。`;
}

// Limit what goes into the next assistant's context. The original public text stays in the receipt.
export function chatterEntry({ stage, memberId, memberName, outcome, at, receiptId, handoffId, message }) {
  const characters = Array.from(message);
  return { stage, memberId, memberName, outcome, at, receiptId, handoffId,
    message: characters.length > 600 ? characters.slice(0, 599).join('') + '…' : message };
}

export function receiptChecks(step, body, before, decision) {
  if (!before) return [];
  const draftStage = ['draft', 'review', 'finalize'].includes(step);
  let ids = (draftStage ? before.draftRequiredChecks : before.requiredChecks) ?? [];
  if (decision.action === 'advance' && step === 'draft') ids = decision.patch.draftRequiredChecks;
  if (decision.action === 'advance' && step === 'finalize') ids = decision.patch.requiredChecks;
  const supervised = new Set(step === 'approve' ? before.passedChecks ?? [] : []);
  const passed = new Set(['supervise', 'approve'].includes(step) && Array.isArray(body.passedChecks) ? body.passedChecks : []);
  const reported = new Map((Array.isArray(body.checkResults) ? body.checkResults : [])
    .filter(check => check && typeof check.id === 'string').map(check => [check.id, check]));
  return ids.map(id => {
    const check = reported.get(id);
    const status = ['passed', 'failed', 'pending'].includes(check?.status) ? check.status
      : passed.has(id) || supervised.has(id) ? 'passed' : 'pending';
    let reason = check?.status === status && typeof check.reason === 'string' ? check.reason.trim() : '';
    if (!reason && status === 'passed' && supervised.has(id) && !passed.has(id)) reason = '本版监督已核验通过。';
    return { id, status, ...(reason && { reason }) };
  });
}
