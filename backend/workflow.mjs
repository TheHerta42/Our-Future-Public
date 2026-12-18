import { isDesktopMember } from './desktop-members.mjs';

export const STAGES = Object.freeze(['draft', 'review', 'finalize', 'execute', 'supervise', 'approve']);

export const DEFAULT_ROLES = Object.freeze({
  draft: 'codex',
  review: 'antigravity',
  finalize: 'codex',
  execute: 'deepseek',
  supervise: 'antigravity',
  approve: 'codex',
});

const MEMBERS = new Set(['codex', 'antigravity', 'deepseek', 'gemini']);
const LABELS = Object.freeze({
  draft: '初拟',
  review: '评议',
  finalize: '定稿',
  execute: '执行',
  supervise: '监督',
  approve: '终审',
});
const RETURN_TARGETS = Object.freeze({
  draft: [],
  review: ['draft'],
  finalize: ['draft', 'review'],
  execute: ['finalize'],
  supervise: ['execute', 'finalize'],
  approve: ['execute', 'supervise', 'finalize'],
});

export class WorkflowPolicyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'WorkflowPolicyError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeRoles(overrides = {}, { allowWorkBuddy = false } = {}) {
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new WorkflowPolicyError('INVALID_WORKFLOW_ROLES', '工作流岗位需按阶段指定成员。');
  }
  const roles = { ...DEFAULT_ROLES };
  for (const [step, member] of Object.entries(overrides)) {
    if (!STAGES.includes(step) || (!MEMBERS.has(member) && !(allowWorkBuddy && isDesktopMember(member)))) {
      throw new WorkflowPolicyError('INVALID_WORKFLOW_ROLES', '工作流包含未知阶段或成员。');
    }
    roles[step] = member;
  }
  return roles;
}

export function stageLabel(step) {
  return Object.hasOwn(LABELS, step) ? LABELS[step] : undefined;
}

export function supportsScopedAssignment({ purpose, step } = {}) {
  return purpose === 'daily' || (purpose === 'workflow' && STAGES.includes(step));
}

export const DAILY_RECEIPT_INSTRUCTIONS = '日常交办的 finish.outcome 可填 complete 或 decision。仅在确需操作者作出决定时用 decision。若本轮正文只要求开启尚无目标的事项并等待后续要求，请以 complete 提交简短的会话就绪回执，result.body 写明已就绪、等待后续要求。完成的是本次启动交办。';

const RUN_INSTRUCTIONS = Object.freeze({
  draft: '写出任务范围、步骤、可验证的验收条件和未决问题。用 submit_evidence 登记草案，finish.evidenceIds 第一项填写草案编号，requiredChecks 列出可逐项核验的检查编号。默认填 authorizeAutoFinalize=false。仅在工作流启用快通、你也是定稿人且草案已可直接定稿时才填 authorizeAutoFinalize=true。仅在耗时联网调研、陌生方案探路或隔离 Linux 沙盒实验时调用 gemini_task_submit，每事项最多三次。需要云端阅读项目文本时，在 projectFiles 中列出所需文件的项目相对路径。用 gemini_task_status（waitSec=20）等待完成，再用 gemini_task_fetch 读回正文并用 submit_evidence 登记证据。',
  review: '读取并核对本轮草案，指出具体遗漏或反例。用 submit_evidence 登记评议，再在 finish 填入 workflow.draftVersion 对应的 draftVersion。只有可以直接采用现有草案时使用 outcome="no_objections"。有可由定稿人处理的意见时用 complete，需重拟时可用 return 并填 returnTo="draft"。',
  finalize: '读取已评议的草案和评议证据，把采纳的意见落实到可执行方案，注明范围和验收检查。用 submit_evidence 登记定稿，finish.evidenceIds 第一项填写定稿编号，同时填写 workflow.draftVersion 对应的 draftVersion 和最终 requiredChecks。',
  execute: '按定稿产出任务要求的完整成果。可以在 Hub 证据中交付正文、数据或可应用的代码变更。用 submit_evidence 登记成果，finish.evidenceIds 第一项填写成果编号，并填写 workflow.planVersion 对应的 planVersion。写明已完成的核对及仍待验证的内容。不要将只提出建议视为已交付。',
  supervise: '独立核对定稿和实际成果。finish 必须填写来自 workflow 的 planVersion 和 artifactVersion。仅在逐项核对通过后，才用 complete 并在 passedChecks 中填写已通过的 requiredChecks 编号。发现实质缺项时用 return，按原因将 returnTo 填为 execute 或 finalize，附上可复查的证据。',
  approve: '对照初始目标、定稿、成果及监督结论，核对验收项并给出交给操作者的最终结论。finish 必须填写来自 workflow 的 planVersion 和 artifactVersion。实质未达标时用 return，按原因将 returnTo 填为 execute、supervise 或 finalize。',
});

export function workflowRunInstructions(step) {
  if (!STAGES.includes(step)) return '';
  const cloudBlock = step === 'execute' ? '若执行受云端验证阻塞，提交 decision 并请操作者退回初拟补查。' : '';
  return `${RUN_INSTRUCTIONS[step]} 禁止创建或调用自定义子代理。${cloudBlock}工作流的版本编号取自本轮 read_context 的 workflow，提交任何结论时都要填写本阶段所需的版本字段。若需操作者决定，使用 outcome="decision"，写明问题和可选项。`;
}

function distinctIds(value, name) {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || id.trim() === '')) {
    throw new WorkflowPolicyError('INVALID_WORKFLOW_RECEIPT', `${name}需为有效编号列表。`);
  }
  return [...new Set(value)];
}

function requireVersion(actual, expected, name) {
  if (!expected || actual !== expected) {
    throw new WorkflowPolicyError('WORKFLOW_VERSION_CONFLICT', `${name}版本已变动或未注明，请重新读取当前阶段。`, 409);
  }
}

function requireSnapshot(evidenceIds, name) {
  if (evidenceIds.length === 0) {
    throw new WorkflowPolicyError('WORKFLOW_EVIDENCE_REQUIRED', `请提交${name}的固定快照。`);
  }
  return evidenceIds[0];
}

function next(action, nextStep, patch = {}, nextEvidenceIds = [], autoFinalize = null) {
  return { action, nextStep, patch, nextEvidenceIds: [...new Set(nextEvidenceIds)], autoFinalize };
}

const CLEAR_SUPERVISION = Object.freeze({ supervisedArtifactVersion: null, supervisionEvidenceIds: [], passedChecks: [] });
const CLEAR_ARTIFACT = Object.freeze({ ...CLEAR_SUPERVISION, artifactVersion: null, artifactEvidenceIds: [] });
const CLEAR_PLAN = Object.freeze({ ...CLEAR_ARTIFACT, planVersion: null, planEvidenceIds: [], requiredChecks: [] });
const CLEAR_REVIEW = Object.freeze({ ...CLEAR_PLAN, reviewedDraftVersion: null, reviewEvidenceIds: [] });
const CLEAR_DRAFT = Object.freeze({
  ...CLEAR_REVIEW,
  draftVersion: null,
  draftEvidenceIds: [],
  draftRequiredChecks: [],
  autoFinalizeAuthorization: null,
});

const RESET_FROM = Object.freeze({
  draft: CLEAR_DRAFT,
  review: CLEAR_REVIEW,
  finalize: CLEAR_PLAN,
  execute: CLEAR_ARTIFACT,
  supervise: CLEAR_SUPERVISION,
});

export function canReturnWorkflowToExecute(workflow) {
  return workflow?.status === 'needs_review' && ['supervise', 'approve'].includes(workflow.step)
    && typeof workflow.planVersion === 'string' && workflow.planVersion.length > 0;
}

export function returnWorkflowToExecute(workflow) {
  if (!canReturnWorkflowToExecute(workflow)) {
    throw new WorkflowPolicyError('WORKFLOW_RETURN_NOT_AVAILABLE', '只有在监督或终审等待裁决且已有定稿时，才能退回执行。', 409);
  }
  return CLEAR_ARTIFACT;
}

export function operatorReturnTargets(workflow, sourceStep = workflow?.step) {
  if (!workflow || !['active', 'held', 'needs_review'].includes(workflow.status) || !workflow.planVersion) return [];
  if (sourceStep === 'execute' && workflow.draftVersion && workflow.reviewedDraftVersion === workflow.draftVersion) {
    return ['finalize'];
  }
  return ['supervise', 'approve'].includes(sourceStep) ? ['execute'] : [];
}

export function operatorReturnPatch(workflow, sourceStep, targetStep) {
  if (!operatorReturnTargets(workflow, sourceStep).includes(targetStep)) {
    throw new WorkflowPolicyError('WORKFLOW_RETURN_NOT_AVAILABLE', '当前阶段和证据无法退回到所选阶段，请刷新工作流。', 409);
  }
  return targetStep === 'finalize' ? {
    ...CLEAR_PLAN, autoFinalizeAuthorization: null, autoFinalizeReceipt: null,
  } : CLEAR_ARTIFACT;
}

export function decideWorkflowReceipt({ step, receipt, workflow }) {
  const { outcome = 'complete', returnTo, member, handoffId } = receipt;
  if (!STAGES.includes(step) || !['complete', 'return', 'decision', 'no_objections'].includes(outcome)) {
    throw new WorkflowPolicyError('INVALID_WORKFLOW_RECEIPT', '工作流阶段或回执结论无效。');
  }
  if (member !== workflow.roles[step]) {
    throw new WorkflowPolicyError('WORKFLOW_ROLE_CONFLICT', '当前回执必须由这个阶段的有效负责人提交。', 409);
  }
  if (outcome === 'no_objections' && step !== 'review') {
    throw new WorkflowPolicyError('INVALID_WORKFLOW_RECEIPT', '只有计划评议可提交无异议结论。');
  }
  if (receipt.authorizeAutoFinalize !== undefined && (
    typeof receipt.authorizeAutoFinalize !== 'boolean' ||
    (receipt.authorizeAutoFinalize && (
      step !== 'draft' || outcome !== 'complete' ||
      workflow.autoFinalizeEnabled !== true || member !== workflow.roles.finalize
    ))
  )) {
    throw new WorkflowPolicyError('INVALID_AUTO_FINALIZE_AUTHORIZATION', '定稿人需为已启用快通的当前草案授权。');
  }

  const evidenceIds = distinctIds(receipt.evidenceIds ?? [], '证据');
  const draftEvidence = workflow.draftEvidenceIds ?? [];
  const reviewEvidence = workflow.reviewEvidenceIds ?? [];
  const planEvidence = workflow.planEvidenceIds ?? [];
  const artifactEvidence = workflow.artifactEvidenceIds ?? [];
  const supervisionEvidence = workflow.supervisionEvidenceIds ?? [];
  if (step === 'review' || step === 'finalize') {
    requireVersion(receipt.draftVersion, workflow.draftVersion, '草案');
  }
  if (step === 'execute' || step === 'supervise' || step === 'approve') {
    requireVersion(receipt.planVersion, workflow.planVersion, '定稿');
  }
  if (step === 'supervise' || step === 'approve') {
    requireVersion(receipt.artifactVersion, workflow.artifactVersion, '成果');
  }

  if (outcome === 'decision') return next('decision', step, {}, evidenceIds);

  if (outcome === 'return') {
    if (!RETURN_TARGETS[step].includes(returnTo)) {
      throw new WorkflowPolicyError('INVALID_WORKFLOW_RETURN', '退回目标与当前工作流阶段不匹配。');
    }
    return next('return', returnTo, RESET_FROM[returnTo], [
      ...draftEvidence, ...reviewEvidence, ...planEvidence, ...artifactEvidence, ...supervisionEvidence, ...evidenceIds,
    ]);
  }

  switch (step) {
    case 'draft': {
      const draftVersion = requireSnapshot(evidenceIds, '草案');
      const draftRequiredChecks = distinctIds(receipt.requiredChecks ?? [], '验收检查项');
      const autoFinalizeAuthorization = receipt.authorizeAutoFinalize
        ? { member, draftVersion, handoffId }
        : null;
      return next('advance', 'review', {
        ...CLEAR_DRAFT, draftVersion, draftEvidenceIds: evidenceIds, draftRequiredChecks, autoFinalizeAuthorization,
      }, evidenceIds);
    }
    case 'review': {
      const reviewedDraftVersion = workflow.draftVersion;
      const patch = { ...CLEAR_REVIEW, reviewedDraftVersion, reviewEvidenceIds: evidenceIds };
      const authorization = workflow.autoFinalizeAuthorization;
      if (outcome === 'no_objections' && workflow.autoFinalizeEnabled === true &&
          authorization?.member === workflow.roles.finalize && authorization.draftVersion === reviewedDraftVersion) {
        const autoFinalize = {
          draftVersion: reviewedDraftVersion,
          planVersion: reviewedDraftVersion,
          finalizedBy: authorization.member,
          authorization: { ...authorization },
          review: { member, handoffId, outcome, draftVersion: reviewedDraftVersion, evidenceIds },
        };
        return next('advance', 'execute', {
          ...patch,
          planVersion: reviewedDraftVersion,
          planEvidenceIds: draftEvidence,
          requiredChecks: workflow.draftRequiredChecks ?? [],
        }, [...draftEvidence, ...evidenceIds], autoFinalize);
      }
      return next('advance', 'finalize', patch, [...draftEvidence, ...evidenceIds]);
    }
    case 'finalize': {
      requireVersion(workflow.reviewedDraftVersion, workflow.draftVersion, '已评议草案');
      const planVersion = requireSnapshot(evidenceIds, '定稿');
      const requiredChecks = distinctIds(receipt.requiredChecks ?? workflow.draftRequiredChecks ?? [], '验收检查项');
      return next('advance', 'execute', {
        ...CLEAR_PLAN, planVersion, planEvidenceIds: evidenceIds, requiredChecks,
      }, evidenceIds);
    }
    case 'execute': {
      const artifactVersion = requireSnapshot(evidenceIds, '执行成果');
      return next('advance', 'supervise', {
        ...CLEAR_ARTIFACT, artifactVersion, artifactEvidenceIds: evidenceIds,
      }, [...planEvidence, ...evidenceIds]);
    }
    case 'supervise': {
      const passedChecks = distinctIds(receipt.passedChecks ?? [], '已通过检查项');
      const missing = (workflow.requiredChecks ?? []).filter(check => !passedChecks.includes(check));
      if (missing.length > 0) {
        throw new WorkflowPolicyError('WORKFLOW_CHECKS_PENDING', `还有验收检查项未通过：${missing.join('、')}`, 409);
      }
      return next('advance', 'approve', {
        supervisedArtifactVersion: workflow.artifactVersion,
        supervisionEvidenceIds: evidenceIds,
        passedChecks,
      }, [...planEvidence, ...artifactEvidence, ...evidenceIds]);
    }
    case 'approve':
      requireVersion(workflow.supervisedArtifactVersion, workflow.artifactVersion, '已监督成果');
      return next('finish', null);
  }
}
