import { createHash, randomUUID } from 'node:crypto';
import { ASSISTANTS, HubError, validateMemberModel } from './store.mjs';
import { acceptsEffort } from './reasoning.mjs';

import { installTeamDelivery, assertReadyTurn, deliveryRequest, startTeamDelivery, deliveryView, activeTeamDelivery } from './team-delivery.mjs';
import { briefing, checkTurn, installDiscussionSchema, plannerPlan, readProposal, scopeDuty } from './team-discussion.mjs';
import { canCloseFailedBatch, closeFailedBatch, teamFailureDetail } from './team-recovery.mjs';
import { installStaffing, planningInput, planningContext } from './team-staffing.mjs';

const MAX_SPECIALISTS = 16;
const MAX_PARALLELISM = 8;

// A saved roster can change while a batch is working. Assignments retain the exact
// instructions that were issued, including replacement handoffs after an operator reply.
export function installTeamSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_plans (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, plan TEXT NOT NULL,
      PRIMARY KEY(project_id,task_id), FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS team_batches (
      batch_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
      input_version TEXT NOT NULL, brief TEXT NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS team_batches_task ON team_batches(project_id,task_id);
  `);
  installDiscussionSchema(db);
  installStaffing(db);
  installTeamDelivery(db);
  if (!db.prepare('PRAGMA table_info(team_batches)').all().some(c => c.name === 'read_only')) {
    db.exec('ALTER TABLE team_batches ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1))');
  }
  const assignments = `
    CREATE TABLE IF NOT EXISTS team_assignments (
      handoff_id TEXT PRIMARY KEY REFERENCES handoffs(handoff_id),
      batch_id TEXT NOT NULL REFERENCES team_batches(batch_id), role_id TEXT NOT NULL,
      name TEXT NOT NULL, duty TEXT NOT NULL, member TEXT NOT NULL, model TEXT, effort TEXT,
      coordinator INTEGER NOT NULL CHECK(coordinator IN (0,1)),
      parallelism INTEGER NOT NULL CHECK(parallelism BETWEEN 1 AND ${MAX_PARALLELISM}),
      position INTEGER NOT NULL, current INTEGER NOT NULL DEFAULT 1 CHECK(current IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS team_current_role ON team_assignments(batch_id,role_id) WHERE current=1;
  `;
  // CREATE IF NOT EXISTS leaves the old four-slot CHECK in place. Rebuild only that
  // version, preserving row order for session history and the active-role index.
  const existing = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='team_assignments'").get();
  if (!/parallelism\s+BETWEEN\s+1\s+AND\s+4\b/i.test(existing?.sql)) {
    db.exec(assignments);
    return;
  }
  db.exec('SAVEPOINT team_capacity');
  try {
    db.exec(`
      ALTER TABLE team_assignments RENAME TO team_assignments_v1;
      DROP INDEX IF EXISTS team_current_role;
      ${assignments}
      INSERT INTO team_assignments(rowid,handoff_id,batch_id,role_id,name,duty,member,model,effort,coordinator,parallelism,position,current)
      SELECT rowid,handoff_id,batch_id,role_id,name,duty,member,model,effort,coordinator,parallelism,position,current
        FROM team_assignments_v1;
      DROP TABLE team_assignments_v1;
      RELEASE team_capacity;
    `);
  } catch (error) {
    db.exec('ROLLBACK TO team_capacity; RELEASE team_capacity;');
    throw error;
  }
}

const invalid = message => { throw new HubError(400, 'INVALID_TEAM_PLAN', message); };
const validObject = value => value && typeof value === 'object' && !Array.isArray(value);
function textField(value, label, max, optional = false) {
  if (typeof value !== 'string' || value.trim().length > max || (!optional && !value.trim()) || value.includes('\0')) {
    invalid(`${label}需为${optional ? '不超过' : '1 至 '}${max} 字的文本。`);
  }
  return value.trim();
}

function normalizePlan(raw, launching) {
  if (!validObject(raw) || !Array.isArray(raw.roles) || raw.roles.length < 1 || raw.roles.length > MAX_SPECIALISTS) {
    invalid(`请设置 1 至 ${MAX_SPECIALISTS} 个专业职位。`);
  }
  if (!Number.isInteger(raw.parallelism) || raw.parallelism < 1 || raw.parallelism > MAX_PARALLELISM) {
    invalid(`并行数请选择 1 至 ${MAX_PARALLELISM}。`);
  }
  const ids = new Set(), names = new Set();
  function role(entry) {
    if (!validObject(entry) || typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(entry.id) ||
        ids.has(entry.id)) invalid('职位编号无效或重复，请重新选择。');
    const name = textField(entry.name, '职位名称', 40);
    if (names.has(name) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) invalid('请为每个职位提供唯一的单行名称。');
    const duty = textField(entry.duty, name + '的职责', 2000);
    ids.add(entry.id);
    names.add(name);
    const { id, member, effort } = entry;
    if (!ASSISTANTS.includes(member)) invalid(name + '请选择支持独立会话的助手。');
    if (effort !== undefined && !acceptsEffort(member, effort)) {
      invalid(name + '的思考强度不适用于这个助手，请重新选择。');
    }
    const model = validateMemberModel(member, entry.model);
    return { id, name, duty, member, ...(model && { model }), ...(effort && { effort }) };
  }
  const roles = raw.roles.map(role);
  if (roles.some(entry => entry.member === 'antigravity')) {
    invalid('Antigravity的原生客户端不支持本轮只读约束，请将它设为汇总人，专业职位另选其他助手。');
  }
  const coordinator = raw.coordinator == null ? null : role(raw.coordinator);
  if (raw.readOnly !== undefined && typeof raw.readOnly !== 'boolean') invalid('请明确选择汇总岗位的项目权限。');
  if (raw.readOnly && coordinator?.member === 'antigravity') invalid('本机Antigravity不支持只读汇总，请换用支持只读模式的助手。');
  const brief = textField(raw.brief ?? '', '共同目标', 8000, !launching);
  return { brief, roles, coordinator, parallelism: raw.parallelism, ...(raw.readOnly && { readOnly: true }) };
}

function selectRoles(plan, ids) {
  if (ids === undefined) return plan.coordinator ? [...plan.roles, plan.coordinator] : plan.roles;
  if (!Array.isArray(ids) || !ids.length || ids.length > plan.roles.length ||
      new Set(ids).size !== ids.length || ids.some(id => !plan.roles.some(role => role.id === id))) {
    invalid('请选择本次要派发的专业职位，单独续做不含汇总人。');
  }
  return plan.roles.filter(role => ids.includes(role.id));
}

export function teamLaunchRoles(input, roleIds) {
  return selectRoles(normalizePlan(input, true), roleIds);
}

export function teamModelEntries(input, roleIds) {
  const pairs = new Map();
  for (const role of teamLaunchRoles(input, roleIds)) {
    if (!role.model || role.model === 'default') continue;
    const pair = [role.member, role.model];
    pairs.set(JSON.stringify(pair), pair);
  }
  return [...pairs.values()];
}

function teamScope(task, role, coordinator) {
  // Changing the brief, model or scheduling limit should not lose this specialist's work.
  const identity = [task.project_id, task.task_id, task.input_version, role.id, role.name, scopeDuty(role),
    role.member, !!coordinator, role.member === 'gemini' ? task.gemini_slot : null];
  return 'team:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex') + ':1';
}

export function hasOpenTeam(db, projectId, taskId) {
  return Boolean(db.prepare(`SELECT 1 FROM team_batches b
    JOIN tasks t USING(project_id,task_id) JOIN team_assignments a ON a.batch_id=b.batch_id AND a.current=1
    JOIN handoffs h ON h.handoff_id=a.handoff_id LEFT JOIN handoff_decisions d ON d.handoff_id=h.handoff_id
    WHERE b.project_id=? AND b.task_id=? AND b.input_version=t.input_version
      AND (h.status NOT IN ('completed','superseded','cancelled') OR (d.handoff_id IS NOT NULL AND d.resolution IS NULL))
    LIMIT 1`).get(projectId, taskId)) || activeTeamDelivery(db, db.prepare('SELECT project_id,task_id,input_version FROM tasks WHERE project_id=? AND task_id=?').get(projectId,taskId));
}

function startBatch(store, execution, task, plan, roles, requestId, discussion, approved) {
  const { project_id: projectId, task_id: taskId, input_version: version } = task;
  if (hasOpenTeam(store.db, projectId, taskId)) {
    throw new HubError(409, 'TEAM_IN_PROGRESS', '此事项已有一批专业协作未结束，请先查看各职位进度。');
  }
  const existing = execution.workflow(projectId, taskId);
  if (existing && !['completed', 'cancelled'].includes(existing.status)) {
    throw new HubError(409, 'TEAM_WORKFLOW_BUSY', '此事项的六步工作流尚未结束，请先完成或取消本轮。');
  }
  if (!['active', 'completed'].includes(task.status)) {
    throw new HubError(409, 'TEAM_TASK_UNAVAILABLE', '事项当前无法派发，请先处理暂停、待回复或待核对的交办。');
  }

  const batchId = randomUUID();
  store.db.prepare(`INSERT INTO team_batches(batch_id,project_id,task_id,input_version,brief,created_at,read_only)
    VALUES (?,?,?,?,?,?,?)`).run(batchId, projectId, taskId, version, plan.brief, new Date().toISOString(),
      Number(!!discussion || !!plan.readOnly || !roles.includes(plan.coordinator)));
  const dependencies = [];
  const insert = store.db.prepare(`INSERT INTO team_assignments
    (handoff_id,batch_id,role_id,name,duty,member,model,effort,coordinator,parallelism,position)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const [position, role] of roles.entries()) {
    const coordinator = role === plan.coordinator;
    const instructions = discussion || (coordinator
      ? '通过 read_context 查看 team.results 中本批各岗成果，按需读取证据，核对冲突并整合交付。' +
        (plan.readOnly ? '本批汇总只读，只交回执和证据，不改文件、不运行命令。' : '仅在事项授权范围内操作，未获写权限时以回执和证据交付。')
      : '本岗位只读分析。请独立完成本岗任务，直接在回执中提交可用成果，长文或代码可通过 submit_evidence 附上并在回执中列出证据编号。不要修改项目文件。');
    const summary = discussion ? '与总策划讨论 · ' + plan.brief.slice(0, 72) : coordinator ? `汇总 · ${role.name}（等齐 ${dependencies.length} 岗）` : `${approved ? '总策划分派' : '专业协作'} · ${role.name}`;
    const created = store.sendInTransaction(projectId, taskId, 'user', {
      requestId, kind: 'assignment', recipient: role.member, summary, expectedVersion: version,
      body: [`本轮职位：${role.name}`, `共同目标\n${plan.brief}`, `本岗职责\n${role.duty}`, instructions].join('\n\n'),
      ...(role.model && { requestedModel: role.model === 'default' ? null : role.model }),
      ...(coordinator && { dependencies }),
    }, { sessionScope: teamScope(task, role, coordinator) });
    insert.run(created.handoffId, batchId, role.id, role.name, role.duty, role.member, role.model ?? null, role.effort ?? null,
      Number(coordinator), plan.parallelism, position);
    if (!coordinator) dependencies.push(created.handoffId);
  }
  execution.reconcileTask(projectId, taskId);
  return batchId;
}

function discussionView(db, task) {
  return db.prepare(`SELECT b.*,d.launched_batch_id,p.snapshot FROM team_batches b
    JOIN team_discussions d USING(batch_id)
    LEFT JOIN team_planning_inputs p USING(batch_id)
    WHERE b.project_id=? AND b.task_id=? AND b.input_version=?
    ORDER BY b.rowid DESC LIMIT 20`).all(task.project_id, task.task_id, task.input_version).reverse().map(batch => {
      const [row] = batchRows(db, batch.batch_id);
      const receipt = row.receipt && JSON.parse(row.receipt);
      const status = itemStatus(row, receipt);
    const input = batch.snapshot && JSON.parse(batch.snapshot);
    const delivery = deliveryView(db, batch.batch_id);
    return { id:batch.batch_id, message:batch.brief, member:row.member, status, createdAt:batch.created_at,
      handoffId:row.handoff_id, ...trace(row),
      ...(input?.staffing && {staffing:input.staffing}),
      ...(input?.goal && {staffingGoal:input.goal}),
      ...(delivery && {delivery}),
      ...(batch.launched_batch_id && { launchedBatchId:batch.launched_batch_id }),
      ...(status === 'completed' ? readProposal(receipt, row.member, normalizePlan, input)
          : status === 'failed' ? { detail:teamFailureDetail(db, row.handoff_id), canClose:canCloseFailedBatch(db,batch.batch_id) }
          : status === 'needs_reply' ? { reply:itemView(row).result, detail:'请到事项时间线处理总策划的待拍板问题。' } : {}) };
    });
}

// Resolve the proposal again in the write transaction after the async connection probes.
// A stale or altered browser must never launch an older assistant's plan.
export function planDelivery(store,task,body) {
  return deliveryRequest(store,task,discussionView(store.db,task).at(-1),body);
}

export function teamDispatch(store, task, body, candidates) {
  if (body.action!=='discuss' && (body.staffing!==undefined || body.staffingGoal!==undefined)) invalid('请在讨论中选择本轮岗位。');
  if (['launch','save'].includes(body.action) && body.turnId !== undefined) {
    const latest = discussionView(store.db, task).at(-1);
    assertReadyTurn(latest, body);
    if ((!latest.proposal || latest.proposal.readOnly) && body.plan?.readOnly !== true) {
      invalid('调整只读草案时须保留只读权限。');
    }
  }
  const discuss = body.action === 'discuss';
  const approve = body.action === 'approve';
  let input = body.plan;
  let discussion;
  let staffing;
  if (discuss || approve) {
    if (body.roleIds !== undefined || body.plan !== undefined) invalid('讨论与确认只能使用当前讨论中的分工。');
    const turns = discussionView(store.db, task);
    const latest = turns.at(-1);
    checkTurn(latest, body);
    if (approve && store.db.prepare('SELECT 1 FROM team_saved_discussions WHERE turn_id=?').get(body.turnId)) {
      throw new HubError(409,'TEAM_PLAN_UPDATED','你已修改并保存分工。请刷新后核对已存版本再启动。');
    }
    if (discuss) {
      const message = textField(body.message, '讨论内容', 4000);
      input = plannerPlan(message, body.member);
      staffing=planningInput(store,task,body,candidates);
      let prior='';
      // Carry one bounded handoff through follow-up questions, even on a fresh
      // assistant session. A change of planner always breaks this chain.
      let previous;
      for (const turn of [...turns].reverse()) {
        if (turn.member!==body.member) break;
        if (turn.launchedBatchId || turn.delivery) { previous=turn; break; }
      }
      if (previous?.delivery) {
        prior = '\n上轮确认的目标与交付，只作为后续讨论资料。\n' + JSON.stringify({
          执行方式:previous.delivery.route, 目标:previous.delivery.brief.slice(0,1800),状态:previous.delivery.status,
          回执:previous.delivery.result?.slice(0,2400),
        });
      }
      if (previous?.launchedBatchId) {
        const result = batchRows(store.db, previous.launchedBatchId)
          .filter(row => row.coordinator && row.member === body.member).map(itemView)[0];
        if (result?.status === 'completed' && result.result) {
          prior = '\n上一轮总策划交付摘要，仅作讨论资料\n' + result.result.slice(0, 1800);
        }
      }
      // Bound the body independently of roster length. Full duties are
      // available on team.staffing, even for a sixteen-role discussion.
      discussion=briefing(turns,body.member,staffing,prior,message.length);
    } else input = latest.proposal;
  }
  const plan = normalizePlan(input, body.action !== 'save');
  const members = new Set(store.projectMembers(task.project_id));
  for (const role of selectRoles(plan)) {
    store.requireDispatchAllowed(task.project_id,role.member);
    if (!members.has(role.member)) invalid(role.name + '的负责人尚未加入本项目。');
  }
  if (body.action === 'save' && body.roleIds !== undefined) invalid('保存分工时无需选择本轮职位。');
  const roles = selectRoles(plan, body.roleIds);
  const scopes = roles.map(role => ({member:role.member, sessionScope:teamScope(task,role,role === plan.coordinator)}));
  return { plan, roles, scopes, discussion, staffing };
}

export function teamCommand(store, execution, projectId, taskId, body, {beforeRoleChange,candidates}={}) {
  if (!validObject(body) || !['save','launch','discuss','approve','closeFailed','entrust','workflow'].includes(body.action)) invalid('请选择有效的专业协作操作。');
  store.operation(projectId, 'user', body.requestId, 'team:' + body.action, { taskId, body }, () => {
    const task = store.requireTask(projectId, taskId, 'user', { active: true });
    if (typeof body.expectedVersion !== 'string') throw new HubError(428, 'VERSION_REQUIRED', '请刷新事项版本后再提交。');
    store.verifyVersion(task, body.expectedVersion, body.expectedRevision);
    if (body.action === 'closeFailed') return closeFailedBatch(store, execution, task, body.batchId);
    if (['entrust','workflow'].includes(body.action)) {
      const request=planDelivery(store,task,body);
      if (hasOpenTeam(store.db,projectId,taskId)) throw new HubError(409,'TEAM_IN_PROGRESS','请先处理本事项尚未结束的专业协作。');
      return startTeamDelivery(store,execution,task,body,request,beforeRoleChange);
    }
    const {plan, roles, discussion,staffing} = teamDispatch(store, task, body,candidates);
    const batchId = body.action === 'save' ? null : startBatch(store, execution, task, plan, roles, body.requestId, discussion, body.action === 'approve');
    if (discussion) {
      store.db.prepare('INSERT INTO team_discussions(batch_id) VALUES (?)').run(batchId);
      if (staffing) store.db.prepare('INSERT INTO team_planning_inputs(batch_id,snapshot) VALUES(?,?)').run(batchId,JSON.stringify(staffing));
      return { taskId, batchId };
    }
    if (batchId && body.turnId) {
      store.db.prepare(`UPDATE team_discussions SET launched_batch_id=? WHERE batch_id=? AND launched_batch_id IS NULL`)
        .run(batchId,body.turnId);
    }
    store.db.prepare(`INSERT INTO team_plans(project_id,task_id,plan) VALUES (?,?,?)
      ON CONFLICT(project_id,task_id) DO UPDATE SET plan=excluded.plan`).run(projectId, taskId, JSON.stringify(plan));
    store.db.prepare('DELETE FROM team_saved_discussions WHERE project_id=? AND task_id=?').run(projectId,taskId);
    if (body.action==='save' && body.turnId) {
      store.db.prepare('INSERT INTO team_saved_discussions(project_id,task_id,turn_id) VALUES (?,?,?)').run(projectId,taskId,body.turnId);
    }
    return { taskId, batchId };
  });
  return teamView(store, projectId, taskId);
}

function batchRows(db, batchId) {
  return db.prepare(`SELECT a.*,h.status,o.state AS dispatch,o.last_error,r.body AS receipt,r.preview,d.resolution,
    (SELECT count(*) FROM execution_claims c WHERE c.handoff_id=h.handoff_id) AS claim_count,
    (SELECT min(c.created_at) FROM execution_claims c WHERE c.handoff_id=h.handoff_id) AS first_claim,
    hist.receipt_id, hist.created_at AS received_at, x.run_id, x.started_at, s.external_id AS session_id
    FROM team_assignments a
    JOIN handoffs h USING(handoff_id) LEFT JOIN outbox o USING(handoff_id)
    LEFT JOIN handoff_receipts r ON r.handoff_id=h.handoff_id AND r.input_version=h.input_version
    LEFT JOIN handoff_decisions d ON d.handoff_id=h.handoff_id
    LEFT JOIN execution_receipt_history hist ON hist.rowid=(SELECT max(history.rowid)
      FROM execution_receipt_history history WHERE history.handoff_id=h.handoff_id AND history.accepted=1)
    LEFT JOIN execution_runs x ON x.rowid=(SELECT max(x2.rowid) FROM execution_runs x2 WHERE x2.handoff_id=h.handoff_id)
    LEFT JOIN execution_task_sessions s ON s.project_id=h.project_id AND s.task_id=h.task_id AND s.member=h.recipient
      AND s.session_scope=h.session_scope
      AND s.external_id=CASE WHEN json_valid(x.metadata) THEN json_extract(x.metadata,'$.externalRunId') END
    WHERE a.batch_id=? AND a.current=1 ORDER BY a.position`).all(batchId);
}

function trace(row) {
  return {
    claimCount: row.claim_count,
    ...(row.first_claim && { claimedAt: row.first_claim }),
    ...(row.run_id && { runId: row.run_id }),
    ...(row.started_at && { startedAt: row.started_at }),
    ...(row.session_id && /^[\w-]{1,128}$/.test(row.session_id) && { sessionId: row.session_id }),
    ...(row.receipt_id && { receiptId: row.receipt_id, receivedAt: row.received_at }),
    ...(row.last_error && /^[a-z][a-z0-9_]{0,63}$/.test(row.last_error) && { errorCode: row.last_error }),
  };
}

function itemStatus(row, receipt) {
  if (row.resolution === 'close' || ['cancelled','superseded'].includes(row.status)) return 'cancelled';
  if (receipt?.outcome === 'decision') return 'needs_reply';
  if (row.status === 'completed') return 'completed';
  if (['waiting_rebind','paused','pause_requested','reconciling'].includes(row.status)) return row.status;
  if (['failed','budget_paused','waiting_session','waiting_approval','reconciling'].includes(row.dispatch)) return row.dispatch;
  if (row.status === 'claimed' || ['starting','running'].includes(row.dispatch)) return 'running';
  return 'queued';
}

function itemView(row) {
  const receipt = row.receipt && JSON.parse(row.receipt);
  const summary = row.preview && JSON.parse(row.preview).handoffMessage;
  const answer = receipt?.result;
  const result = [answer, answer?.body, answer?.answer, answer?.question].find(value => typeof value === 'string') ??
    (answer != null ? JSON.stringify(answer) : '');
  return {
    id: row.role_id, name: row.name, duty: row.duty, member: row.member,
    ...(row.model && { model: row.model }), ...(row.effort && { effort: row.effort }),
    coordinator: !!row.coordinator, handoffId: row.handoff_id, status: itemStatus(row, receipt), ...trace(row),
    ...(summary && { summary }), ...(result && { result }), ...(receipt?.evidenceIds?.length && { evidenceIds: receipt.evidenceIds }),
  };
}

function batchView(db, batch) {
  const rows = batchRows(db, batch.batch_id);
  const items = rows.map(itemView);
  for (const item of items) {
    if (item.status === 'failed') item.detail = teamFailureDetail(db, item.handoffId);
  }
  if (items.some(item => !item.coordinator && item.status !== 'completed')) {
    const waiting = items.find(item => item.coordinator && item.status === 'queued');
    if (waiting) waiting.status = 'waiting_dependencies';
  }
  const done = items.every(item => item.status === 'completed');
  const closed = items.every(item => ['completed','cancelled'].includes(item.status));
  const needsAttention = items.some(item => !['queued','running','completed','waiting_dependencies','waiting_session','cancelled'].includes(item.status));
  return { ...(batch.read_only && { readOnly: true }),
    ...(rows[0] && {parallelism:rows[0].parallelism}),
    ...(items.some(i=>i.status==='failed') && canCloseFailedBatch(db,batch.batch_id) && {canClose:true}),
    id: batch.batch_id, brief: batch.brief, createdAt: batch.created_at, inputVersion: batch.input_version,
    status: done ? 'completed' : closed ? 'cancelled' : needsAttention ? 'attention' : 'active', items };
}

export function teamView(store, projectId, taskId) {
  const task = store.requireTask(projectId, taskId, 'user');
  const saved = store.db.prepare(`SELECT plan,turn_id FROM team_plans LEFT JOIN team_saved_discussions USING(project_id,task_id)
    WHERE project_id=? AND task_id=?`).get(projectId, taskId);
  const batches = store.db.prepare(`SELECT * FROM team_batches b WHERE project_id=? AND task_id=? AND NOT EXISTS (SELECT 1 FROM team_discussions d WHERE d.batch_id=b.batch_id) ORDER BY b.rowid DESC LIMIT 20`)
    .all(projectId, taskId).map(batch => batchView(store.db, batch));
  const turns = discussionView(store.db,task);
  for (const {items} of batches) for (const item of items) {
    if (item.evidenceIds?.length) item.evidence = item.evidenceIds.map(id => {
      const ref = store.evidenceRef(projectId, id);
      return ref.authorization?.taskId === taskId ? ref :
        { id, name: id, mimeType: 'application/octet-stream', accessStatus: 'unavailable' };
    });
  }
  const last=turns.at(-1);
  const savedTurnId=last && saved?.turn_id===last.id && !last.delivery && !last.launchedBatchId ? last.id : undefined;
  return { plan: saved ? JSON.parse(saved.plan) : null, batches, ...(turns.length && { turns }), ...(savedTurnId && {savedTurnId}) };
}

export function teamContext(store, item) {
  if (item.purpose !== 'daily') return null;
  const role = store.db.prepare(`SELECT a.*,b.brief,b.read_only FROM team_assignments a JOIN team_batches b USING(batch_id)
    WHERE a.handoff_id=? AND a.current=1 AND b.project_id=? AND b.task_id=? AND b.input_version=? AND a.member=?`)
    .get(item.handoff_id, item.project_id, item.task_id, item.input_version, item.recipient);
  if (!role) return null;
  const team = { batchId: role.batch_id, brief: role.brief, roleId: role.role_id, name: role.name,
    duty: role.duty, coordinator: !!role.coordinator, parallelism: role.parallelism, ...(role.read_only && { readOnly: true }) };
  const discussion=store.db.prepare(`SELECT p.snapshot FROM team_discussions d
    LEFT JOIN team_planning_inputs p USING(batch_id) WHERE batch_id=?`).get(role.batch_id);
  if (discussion) {
    team.discussion=true;
    if (discussion.snapshot) team.staffing=planningContext(JSON.parse(discussion.snapshot));
  }
  if (role.coordinator) {
    const others = batchRows(store.db, role.batch_id).filter(entry => !entry.coordinator).map(itemView);
    if (!others.length || others.some(entry => entry.status !== 'completed')) {
      throw new HubError(409, 'TEAM_RESULTS_PENDING', '专业职位还未全部交付，请等待后再汇总。');
    }
    team.results = others.map(({ id, name, member, handoffId, summary, result, evidenceIds }) =>
      ({ roleId: id, name, member, handoffId, summary, result, evidenceIds: evidenceIds ?? [] }));
    team.evidenceIds = [...new Set(team.results.flatMap(entry => entry.evidenceIds))];
  }
  return { team };
}

export function copyTeamAssignment(db, previousId, nextId) {
  db.prepare("UPDATE team_deliveries SET current_id=? WHERE route='lead' AND current_id=?").run(nextId,previousId);
  const role = db.prepare(`SELECT a.*,b.project_id,b.task_id,b.input_version,b.read_only
    FROM team_assignments a JOIN team_batches b USING(batch_id) WHERE a.handoff_id=? AND a.current=1`).get(previousId);
  if (!role) return;
  const next = db.prepare(`SELECT h.*,t.gemini_slot FROM handoffs h JOIN tasks t USING(project_id,task_id)
    WHERE h.handoff_id=? AND h.project_id=? AND h.task_id=? AND h.input_version=? AND h.purpose='daily' AND h.kind='assignment'`)
    .get(nextId, role.project_id, role.task_id, role.input_version);
  if (!next || !ASSISTANTS.includes(next.recipient) || ((!role.coordinator || role.read_only) && next.recipient === 'antigravity')) {
    throw new HubError(409, 'TEAM_ASSIGNMENT_CHANGED', '只能在同一事项和版本内改派给支持独立会话的助手。');
  }
  const sameMember = next.recipient === role.member;
  const scope = teamScope(next, { id: role.role_id, name: role.name, duty: role.duty, member: next.recipient }, role.coordinator);
  db.prepare('UPDATE handoffs SET session_scope=? WHERE handoff_id=?').run(scope, nextId);
  db.prepare('UPDATE team_assignments SET current=0 WHERE handoff_id=?').run(previousId);
  db.prepare(`INSERT INTO team_assignments
    (handoff_id,batch_id,role_id,name,duty,member,model,effort,coordinator,parallelism,position)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(nextId, role.batch_id, role.role_id, role.name, role.duty, next.recipient,
      sameMember ? role.model : null, sameMember ? role.effort : null, role.coordinator, role.parallelism, role.position);
}

// A withdrawn specialist or a closed decision cannot produce a final result. Only
// cancel the unstarted collector in that batch, never work already underway elsewhere.
export function cancelDependentCoordinator(db, item, time) {
  const dependent = db.prepare(`SELECT h.handoff_id FROM team_assignments source
    JOIN team_assignments target ON source.batch_id=target.batch_id
    JOIN handoffs h ON h.handoff_id=target.handoff_id
    WHERE source.handoff_id=? AND source.current=1 AND source.coordinator=0
      AND target.current=1 AND target.coordinator=1 AND h.status IN ('queued','waiting_rebind','paused')`)
    .get(item.handoff_id);
  if (!dependent) return;
  db.prepare("UPDATE handoffs SET status='cancelled',updated_at=? WHERE handoff_id=?").run(time, dependent.handoff_id);
  db.prepare("UPDATE outbox SET state='cancelled',updated_at=? WHERE handoff_id=?").run(time, dependent.handoff_id);
}
