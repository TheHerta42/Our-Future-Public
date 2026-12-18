import { HubError, validateMemberModel } from './store.mjs';
import { STAGES, normalizeRoles, stageLabel } from './workflow.mjs';

import { acceptsEffort } from './reasoning.mjs';

// Kept for older Codex-only callers. Other engines have their own vocabulary.
export const isStageEffort = value => acceptsEffort('codex', value);

function stageEntries(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(step => !STAGES.includes(step))) {
    throw new HubError(400, 'INVALID_WORKFLOW_MODELS', '请按工作流岗位设置模型或思考强度。');
  }
  return Object.entries(value);
}

// Bind the selections to the original member. Retargeting an assignment must
// never send a model, account route or effort meant for a different provider.
export function normalizeStageModels(body, roles) {
  const stageModels = {};
  const stageEfforts = {};
  const stageModelOwners = {};
  for (const [step, value] of stageEntries(body.stageModels)) {
    const member = roles[step];
    if (typeof value !== 'string') {
      throw new HubError(400, 'INVALID_MODEL', `请重新选择${stageLabel(step)}岗位的模型。`);
    }
    stageModels[step] = value === 'default' ? value : validateMemberModel(member, value);
    stageModelOwners[step] = member;
  }
  for (const [step, value] of stageEntries(body.stageEfforts)) {
    if (!acceptsEffort(roles[step], value)) {
      throw new HubError(400, 'INVALID_STAGE_EFFORT', `请检查${stageLabel(step)}岗位的思考强度，该助手不支持这个档位。`);
    }
    stageEfforts[step] = value;
    stageModelOwners[step] = roles[step];
  }
  return {
    ...(Object.keys(stageModels).length && { stageModels }),
    ...(Object.keys(stageEfforts).length && { stageEfforts }),
    ...(Object.keys(stageModelOwners).length && { stageModelOwners }),
  };
}

// Deduplicate explicit selections before the server probes live capabilities.
export function stageModelEntries(body) {
  if (!body || (body.stageModels === undefined && body.stageEfforts === undefined)) return [];
  const roles = normalizeRoles(body.roles, { allowWorkBuddy: true });
  const { stageModels = {} } = normalizeStageModels(body, roles);
  const pairs = new Map();
  for (const [step, value] of Object.entries(stageModels)) {
    if (value === 'default') continue;
    const pair = [roles[step], value];
    pairs.set(JSON.stringify(pair), pair);
  }
  return [...pairs.values()];
}

export function stageEffortEntries(body) {
  if (!body?.stageEfforts) return [];
  const roles = normalizeRoles(body.roles, { allowWorkBuddy: true });
  const { stageModels, stageEfforts } = normalizeStageModels(body, roles);
  return Object.entries(stageEfforts ?? {}).map(([step, effort]) =>
    ({member:roles[step],model:stageModels?.[step],effort}));
}

function boundTo(state, step, member) {
  return Boolean(member) && state?.roles?.[step] === member && state.stageModelOwners?.[step] === member;
}

// Omission lets sendInTransaction follow future task-level updates. A null
// requestedModel explicitly asks for the client default for this handoff.
export function stageModelAssignment(state, step) {
  const value = state?.stageModels?.[step];
  if (!value || !boundTo(state, step, state.roles?.[step])) return {};
  return { requestedModel: value === 'default' ? null : value };
}

export function stageReasoningEffort(state, step, recipient) {
  const effort = state?.stageEfforts?.[step];
  if (boundTo(state, step, recipient) && acceptsEffort(recipient, effort)) return effort;
}

export function stageModelSettings(state) {
  const settings = {};
  for (const field of ['stageModels', 'stageEfforts']) {
    const kept = Object.entries(state?.[field] ?? {}).filter(([step]) => boundTo(state, step, state.roles?.[step]));
    if (kept.length) settings[field] = Object.fromEntries(kept);
  }
  return settings;
}
