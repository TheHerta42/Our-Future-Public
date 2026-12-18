import { createHash } from 'node:crypto';

export const levels = ['text','read','edit','work'];
export const modes = ['central','authorized','autonomous','free'];
export const scopeNames = {text:'仅文字',read:'只读分析',edit:'项目文件',work:'原事项范围'};
export const executionRights = {text:[],read:['project_read'],edit:['project_read','project_write']};
export const knownMembers = ['codex','antigravity','deepseek','gemini','workbuddy','workbuddy-intl'];

export function limits(input, source, check) {
  const mode=input.management ?? 'authorized';
  const budget=input.delegationBudget ?? 9;
  const scope=source==='chat'?'text':input.delegationScope ?? 'work';
  const members=input.delegationMembers ?? null;
  check(modes.includes(mode),'管理方式无效。');
  check(Number.isInteger(budget) && budget>=2 && budget<=16,'每轮协作预算应在 2 到 16 轮之间，包含审批和汇总。');
  check(levels.includes(scope),'协作范围无效。');
  check(members===null || Array.isArray(members) && members.length<=knownMembers.length &&
    members.every(m=>knownMembers.includes(m)) && members.length===new Set(members).size,'请核对授权名单。');
  if(mode==='autonomous') check(members?.length && input.delegationBudget !== undefined &&
    (source==='chat' || input.delegationScope !== undefined),'自主管理须明确指定助手、预算与权限上限。');
  return {mode,budget,scope,members};
}

export const scopedDigest=(b,ordinal,assignment,approver)=>createHash('sha256')
  .update(JSON.stringify([b.project,b.task,b.version,b.root,b.id,b.origin,b.lead,ordinal,assignment.member,
    assignment.slot ?? null,assignment.scope,assignment.instruction,...(assignment.difficulty?[assignment.difficulty]:[]),approver])).digest('hex');

export function narrow(requested, ceiling, check) {
  check(levels.includes(requested) && levels.indexOf(requested)<=levels.indexOf(ceiling),'申请超出上级所获权限。');
  return requested;
}

export function reviewRules(trusted,policy,parent,rootLead,member,mode) {
  if(mode==='free' && policy==='auto') return 'auto';
  if(policy!=='auto' || !trusted.has(member) || !trusted.has(rootLead)) return 'user';
  if(!parent) return 'auto';
  return mode==='autonomous' ? 'budget' : 'lead';
}
