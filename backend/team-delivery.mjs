import { ASSISTANT_NAMES, HubError } from './store.mjs';
import { limits, scopeNames } from './delegation-policy.mjs';

// One confirmed discussion has exactly one destination. Store immutable provenance
// independently of editable staffing templates and the current workflow pointer.
export function installTeamDelivery(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_deliveries (
    discussion_id TEXT PRIMARY KEY REFERENCES team_discussions(batch_id),
    route TEXT NOT NULL CHECK(route IN ('lead','workflow')),
    brief TEXT NOT NULL,
    entry_id TEXT NOT NULL UNIQUE REFERENCES handoffs(handoff_id),
    current_id TEXT NOT NULL UNIQUE REFERENCES handoffs(handoff_id),
    workflow_id TEXT UNIQUE,
    final_id TEXT REFERENCES handoffs(handoff_id),
    created_at TEXT NOT NULL,
    CHECK ((route='workflow')=(workflow_id IS NOT NULL))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS team_saved_discussions (
    project_id TEXT NOT NULL, task_id TEXT NOT NULL,
    turn_id TEXT NOT NULL UNIQUE REFERENCES team_discussions(batch_id),
    PRIMARY KEY(project_id,task_id),
    FOREIGN KEY(project_id,task_id) REFERENCES team_plans(project_id,task_id) ON DELETE CASCADE
  ) STRICT`);
}

const assert = (ok, message) => {
  if (!ok) throw new HubError(400,'TEAM_DELIVERY_INVALID',message);
};
const ownFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key=>fields.includes(key));

export function assertReadyTurn(latest, body) {
  if (!latest || latest.id !== body.turnId) {
    throw new HubError(409,'TEAM_TURN_CHANGED','讨论已更新，请核对最新一轮。');
  }
  if (latest.status !== 'completed' || latest.launchedBatchId || latest.delivery) {
    throw new HubError(409,'TEAM_DRAFT_UNAVAILABLE','请等待总策划回复。已启动的讨论不能重复派发。');
  }
}

export function deliveryRequest(store, task, latest, body) {
  assertReadyTurn(latest, body);
  assert(ownFields(body,['requestId','action','turnId','expectedDirectory','expectedRevision','expectedVersion','brief','options']),
    '请只确认本轮目标和执行设置。');
  const brief = typeof body.brief === 'string' && body.brief.trim();
  assert(brief && brief.length <= 8000 && !brief.includes('\0'), '请确认 1 至 8000 字的执行目标。');
  const member = latest.member;
  store.requireProject(task.project_id, member, {active:true});
  const options = body.options ?? {};
  if (body.action === 'workflow') {
    assert(ownFields(options,['roles','autoFinalize','sessionPolicy','sessionGroups','stageModels','stageEfforts']) &&
      ownFields(options.roles,['draft','review','finalize','execute','supervise','approve']) &&
      Object.keys(options.roles).length===6 && typeof options.autoFinalize==='boolean','请先确认六个阶段的负责人和定稿方式。');
    return {brief, member, options, route:'workflow'};
  }
  assert(body.action === 'entrust' && ownFields(options,['management','delegationMode','delegationScope','delegationBudget','delegationMembers','dualCloud']),
    '请核对总策划的调度设置。');
  const settings = {delegationScope:'read', ...options};
  assert(settings.management!=='free','自由模式仅适用于普通对话。');
  assert(typeof settings.delegationScope==='string' && Object.hasOwn(scopeNames,settings.delegationScope) &&
    (settings.delegationMode===undefined || ['auto','ask','solo'].includes(settings.delegationMode)) &&
    (settings.dualCloud===undefined || typeof settings.dualCloud==='boolean'), '请核对允许的调度方式。');
  // DelegationDesk enforces this again at the point of delivery.
  if (member !== 'codex' && member !== 'antigravity' && settings.delegationMode !== 'solo') settings.delegationMode='ask';
  const ceiling=limits(settings,'task',assert);
  if (settings.delegationMode!=='solo') {
    const roster=store.delegation.roster({source:'task', settings:JSON.stringify(ceiling),
      allow_pair:settings.dualCloud,cloud:task.gemini_slot ?? store.delegation.activeSlot()},task.project_id,task.task_id,member);
    const unavailable=ceiling.members?.filter(id=>!roster.some(candidate=>candidate.member===id));
    if (!roster.length || unavailable?.length) {
      throw new HubError(409,'TEAM_COLLABORATOR_UNAVAILABLE', (unavailable?.length ?
        unavailable.map(id=>ASSISTANT_NAMES[id] ?? '所选助手').join('、')+' 当前不能参与调度。' : '当前没有可调度的其他助手。')+
        '请检查关联或在调度设置中选择独立完成。本次未派发。');
    }
  }
  return {brief, member, options:settings, route:'lead'};
}

export function startTeamDelivery(store, execution, task, body, request, beforeRoleChange) {
  const {project_id:project,task_id:id,input_version:version}=task;
  const {member,brief,options,route}=request;
  const existing = execution.workflow(project,id);
  if (existing && !['completed','cancelled'].includes(existing.status)) {
    throw new HubError(409,'TEAM_WORKFLOW_BUSY','请先结束当前六步工作流。');
  }
  if (!['active','completed'].includes(task.status) || store.db.prepare(`SELECT 1 FROM handoffs
    WHERE project_id=? AND task_id=? AND input_version=? AND kind='assignment'
      AND status NOT IN ('completed','superseded','cancelled') LIMIT 1`).get(project,id,version) ||
    store.db.prepare(`SELECT 1 FROM delegate_batches WHERE project=? AND task=? AND version=?
      AND state NOT IN ('completed','rejected','revoked') LIMIT 1`).get(project,id,version)) {
    throw new HubError(409,'TEAM_TASK_UNAVAILABLE','当前还有未结束的交办或调度。请先在原事项或收件箱处理。');
  }
  const at=new Date().toISOString();
  let launched;
  if (route==='workflow') {
    launched=execution.startWorkflow(task,{...options,operatorInput:brief},at,existing,beforeRoleChange);
  } else {
    const name=ASSISTANT_NAMES[member];
    const duty=options.delegationMode==='solo'?'请独立完成并直接交付。':
      '你是总调度人。按确认目标负责交付，如需协作请使用本轮调度入口。用户指定的协作要落实，收齐回执后核验并汇总。';
    launched=store.sendInTransaction(project,id,'user',{
      expectedVersion:version,requestId:body.requestId,recipient:member,kind:'assignment',visibility:'public',
      summary:`已确认目标 · ${name}${options.delegationMode==='solo'?'独立完成':'统筹'} · ${scopeNames[options.delegationScope]}`,
      body:`用户已在专业协作中确认以下目标，现进入执行阶段。\n\n${brief}\n\n${duty} 本轮权限上限为${scopeNames[options.delegationScope]}，沿用本事项的限制。`
    });
    store.delegation.register(launched.handoffId,'task',options.delegationMode,task.gemini_slot,options.dualCloud,options);
  }
  store.db.prepare(`INSERT INTO team_deliveries(discussion_id,route,brief,entry_id,current_id,workflow_id,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(body.turnId,route,brief,launched.handoffId,launched.handoffId,launched.workflowId ?? null,at);
  execution.reconcileTask(project,id);
  return {taskId:id,handoffId:launched.handoffId,route};
}

export { deliveryView, activeTeamDelivery } from './team-delivery-view.mjs';
