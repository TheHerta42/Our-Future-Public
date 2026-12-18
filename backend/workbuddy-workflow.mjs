import { randomUUID } from 'node:crypto';
import { HubError } from './store.mjs';
import { stageLabel } from './workflow.mjs';
import { DESKTOP_MEMBER_NAMES } from './desktop-members.mjs';

const versionFields = {
  draft: [], review: ['draftVersion'], finalize: ['draftVersion'], execute: ['planVersion'],
  supervise: ['planVersion','artifactVersion'], approve: ['planVersion','artifactVersion'],
};
const roleInstructions = {
  draft: '写出草案范围、实施步骤、风险、可核验的验收项。',
  review: '对照草案提出具体意见。无异议可选择 no_objections，需要重拟选 return。',
  finalize: '综合已评议草案和评议意见，交付定稿与检查项。',
  execute: '按定稿交付实际文本成果。涉及未获得的文件、工具或外部效果时请求裁决。',
  supervise: '对照定稿和实际成果逐项核验，仅将确实通过的编号放入 passedChecks。',
  approve: '对照目标、定稿、成果和监督证据审查同版成果，给出结论和依据。',
};
const receiptKeys = new Set(['workflowId','step','inputVersion','outcome','body','draftVersion','planVersion','artifactVersion',
  'requiredChecks','passedChecks','workflowRequirementIds','returnTo','authorizeAutoFinalize','checkResults']);
function invalid(message) { throw new HubError(409, 'BRIDGE_WORKFLOW_RECEIPT_INVALID', message); }

export function workflowEnvelope(store, execution, item, claim) {
  const context = execution.readContext(item.project_id, item.recipient, claim, { deliverRequirements: false });
  const workflow = context.workflow;
  const requirements = store.handoffRequirements(item).map(({ requirementId, text, note }) => ({ requirementId, text, note }));
  const evidence = [];
  let remaining = 96_000;
  for (const ref of [...context.evidence, ...(context.decisionReply?.evidence ?? [])]) {
    if (evidence.some(s => s.id === ref.id)) continue;
    const snapshot = store.evidence(item.project_id, ref.id, item.recipient, item.handoff_id);
    const content = { id: ref.id, name: ref.name, mimeType: snapshot.mimeType, sha256: snapshot.sha256 };
    if (/^(text\/|application\/(?:json|xml)$)/i.test(snapshot.mimeType) && snapshot.bytes.length <= remaining) {
      content.text = Buffer.from(snapshot.bytes).toString('utf8');
      remaining -= snapshot.bytes.length;
    } else content.contentUnavailable = true;
    evidence.push(content);
  }
  const instructions = [
    roleInstructions[item.step],
    '只处理本信封中的文本快照。不要调用工具、访问或修改文件、运行脚本。所需证据缺失或 contentUnavailable 时用 decision 或 return 说明原因。',
    '回复仍按桌面外层格式：外层 body 是字符串，字符串内容须为一个 JSON 对象，不加代码围栏。复制 workflowId、step、inputVersion 和 requiredVersionFields 指定的版本。',
    '必填 outcome（complete、decision、return，评议另可 no_objections）及 body（实际产物、评议或裁决问题和可选项）。return 需写 returnTo。草案和定稿可给 requiredChecks。监督在全部核实后才填 passedChecks。',
    '可选 checkResults 为 [{id,status,reason}]，status 为 passed、failed 或 pending。仅填写实际纳入的 workflowRequirementIds。草案如需授权快通，显式写 authorizeAutoFinalize=true。Hub 登记正文为本轮证据。',
  ];
  return { ...(item.recipient === 'workbuddy-intl' && { member: item.recipient }), projectId: item.project_id, taskId: item.task_id, handoffId: item.handoff_id, inputVersion: item.input_version,
    workflowId: workflow.workflowId, step: item.step, title: context.title, goal: context.goal, assignment: item.body,
    operatorInput: workflow.operatorInput ?? null, draftVersion: workflow.draftVersion ?? null, planVersion: workflow.planVersion ?? null,
    artifactVersion: workflow.artifactVersion ?? null, requiredVersionFields: versionFields[item.step],
    requiredChecks: workflow.requiredChecks ?? workflow.draftRequiredChecks ?? [], autoFinalizeEnabled: workflow.autoFinalizeEnabled === true,
    requirements, evidence, ...(context.decisionReply && { decision: { question: context.decisionReply.question, note: context.decisionReply.note } }),
    ...(context.checkpoint && { checkpoint: context.checkpoint }), instructions: instructions.join('\n') };
}

export function markSentRequirements(store, item, envelope) {
  const mark = store.db.prepare(`UPDATE workflow_requirement_deliveries SET delivered_claim_id=?,delivered_at=COALESCE(delivered_at,?)
    WHERE handoff_id=? AND requirement_id=? AND included_receipt_id IS NULL AND delivered_claim_id IS NOT ?`);
  const now = new Date().toISOString();
  let delivered = 0;
  for (const { requirementId } of envelope.requirements) {
    delivered += mark.run(item.claim_id, now, item.handoff_id, requirementId, item.claim_id).changes;
  }
  if (delivered && item.visible) store.addTimeline({ projectId: item.project_id, taskId: item.task_id, sender: item.recipient,
    handoffId: item.handoff_id, kind: 'workflow', inputVersion: item.input_version, summary: '本轮工作流补充要求已随消息送达 ' + DESKTOP_MEMBER_NAMES[item.recipient] + '。' });
}

export function finishWorkflowReply(store, execution, row, body, envelope) {
  let data;
  try { data = JSON.parse(body.text); } catch { invalid('工作流回复需要单个 JSON 回执。'); }
  if (!data || Array.isArray(data) || typeof data !== 'object' || Object.keys(data).some(k => !receiptKeys.has(k))) invalid('工作流回执字段无效。');
  if (!['complete','no_objections','return','decision'].includes(data.outcome) || typeof data.body !== 'string' || !data.body.trim()) invalid('请提供明确结论和实际交付正文。');
  if (envelope.evidence.some(ref => ref.contentUnavailable) && ['complete','no_objections'].includes(data.outcome)) {
    invalid('本轮有未能完整交付的固定证据，请请求裁决或退回。');
  }
  for (const key of ['workflowId','step','inputVersion',...versionFields[row.step]]) {
    if (!envelope[key] || data[key] !== envelope[key]) invalid('回执中的岗位或版本与本轮冻结的输入不符。');
  }
  for (const key of ['draftVersion','planVersion','artifactVersion']) {
    if (Object.hasOwn(data,key) && data[key] !== envelope[key]) invalid('回执引用了本轮以外的版本。');
  }
  for (const name of ['requiredChecks','passedChecks','workflowRequirementIds']) {
    if (data[name] !== undefined && (!Array.isArray(data[name]) || data[name].length > 100 ||
        data[name].some(id => typeof id !== 'string' || !id.trim() || id.length > 160) || new Set(data[name]).size !== data[name].length)) invalid('检查项或要求编号列表无效。');
  }
  if (data.checkResults !== undefined && (!Array.isArray(data.checkResults) || data.checkResults.length > 100 ||
      data.checkResults.some(check => !check || typeof check.id !== 'string' || !['passed','pending','failed'].includes(check.status) ||
      (check.reason !== undefined && typeof check.reason !== 'string')))) invalid('逐项验收记录无效。');
  if (data.workflowRequirementIds?.some(id => !envelope.requirements.some(req => req.requirementId === id))) invalid('回执确认了本轮未发送的补充要求。');
  if (['passedChecks','checkResults'].some(key => data[key]?.some(value => !envelope.requiredChecks.includes(value.id ?? value)))) invalid('回执列出了本轮以外的验收项。');
  if ((data.outcome === 'return') !== (typeof data.returnTo === 'string' && data.returnTo.length > 0)) invalid('退回结论必须指定目标阶段。');
  const evidence = store.publishEvidenceInTransaction({ projectId: row.project_id, taskId: row.task_id, inputVersion: row.input_version,
    id: 'wb-' + randomUUID(), name: DESKTOP_MEMBER_NAMES[row.recipient] + ' ' + stageLabel(row.step) + '回执正文', bytes: Buffer.from(data.body), mediaType: 'text/plain' });
  const { body: text, workflowRequirementIds, ...receipt } = data;
  return execution.finishInTransaction(row.project_id, row.recipient, { ...receipt, ...body, outcome: data.outcome,
    result: { body: text, ...(workflowRequirementIds && { workflowRequirementIds }) }, evidenceIds: [evidence.id],
    summary: DESKTOP_MEMBER_NAMES[row.recipient] + ' 已提交' + stageLabel(row.step) + '回执。' });
}
