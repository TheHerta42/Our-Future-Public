import { randomUUID } from 'node:crypto';
import { HubError } from './store.mjs';

export const WORKFLOW_ASSISTANCE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS workflow_assistance (
    assistance_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    origin_handoff_id TEXT NOT NULL REFERENCES handoffs(handoff_id),
    helper_handoff_id TEXT NOT NULL UNIQUE REFERENCES handoffs(handoff_id),
    mode TEXT NOT NULL CHECK (mode IN ('continue','wait')),
    question TEXT NOT NULL,
    adopted_requirement_id TEXT REFERENCES workflow_requirements(requirement_id),
    stopped_waiting_at TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_assistance_by_turn
    ON workflow_assistance(workflow_id,origin_handoff_id);
`;

function assistanceRows(store, scope, ...params) {
  return store.db.prepare(`WITH RECURSIVE selected AS (
    SELECT a.*, origin.project_id, origin.task_id, origin.input_version, origin.visible,
      origin.recipient AS requester, origin.step AS origin_step
    FROM workflow_assistance a JOIN handoffs origin ON origin.handoff_id=a.origin_handoff_id
    WHERE ${scope}
  ), chain(assistance_id,handoff_id) AS (
    SELECT assistance_id,helper_handoff_id FROM selected
    UNION
    SELECT c.assistance_id,d.next_handoff_id FROM chain c JOIN handoff_decisions d USING(handoff_id)
      WHERE d.resolution='continue' AND d.next_handoff_id IS NOT NULL
  )
  SELECT s.*,h.handoff_id AS active_helper_handoff_id,h.recipient,h.status,h.evidence_ids,
    o.state AS dispatch_state,r.body AS receipt_body,d.resolution
  FROM selected s JOIN chain c USING(assistance_id) JOIN handoffs h ON c.handoff_id=h.handoff_id
  LEFT JOIN handoff_receipts r ON r.handoff_id=h.handoff_id
  LEFT JOIN handoff_decisions d ON d.handoff_id=h.handoff_id
  LEFT JOIN outbox o ON o.handoff_id=h.handoff_id
  WHERE d.next_handoff_id IS NULL ORDER BY s.created_at,s.assistance_id`).all(...params);
}

function assistanceView(row) {
  const receipt = row.receipt_body && JSON.parse(row.receipt_body);
  const answered = receipt?.outcome === 'complete';
  const result = receipt?.result;
  const answer = typeof result === 'string' ? result :
    typeof result?.body === 'string' ? result.body :
      typeof result?.answer === 'string' ? result.answer : JSON.stringify(result);
  const cancelled = ['superseded', 'cancelled'].includes(row.status) || row.resolution === 'close';
  const needsCheck = ['paused', 'pause_requested', 'reconciling', 'waiting_rebind'].includes(row.status) ||
    ['reconciling', 'failed', 'waiting_approval', 'budget_paused'].includes(row.dispatch_state);
  const started = row.status === 'claimed' || ['starting', 'running'].includes(row.dispatch_state);
  const status = answered ? 'answered' : cancelled ? 'cancelled' :
    receipt?.outcome === 'decision' ? 'needs_reply' : needsCheck ? 'check' : started ? 'working' : 'queued';
  return {
    assistanceId: row.assistance_id,
    handoffId: row.origin_handoff_id,
    helperHandoffId: row.active_helper_handoff_id,
    requester: row.requester,
    recipient: row.recipient,
    stage: row.origin_step,
    mode: row.mode,
    question: row.question,
    createdAt: row.created_at,
    status,
    stoppedWaiting: Boolean(row.stopped_waiting_at),
    ...(answered && { answer, receiptId: receipt.receiptId }),
    ...(row.adopted_requirement_id && { adopted: true, requirementId: row.adopted_requirement_id }),
  };
}

const TASK_SCOPE = 'origin.project_id=? AND origin.task_id=? AND origin.input_version=?';

export function workflowAssistanceList(store, projectId, taskId, workflowId, inputVersion) {
  return assistanceRows(store, `${TASK_SCOPE} AND a.workflow_id=?`, projectId, taskId, inputVersion, workflowId)
    .map(assistanceView);
}

export function isWorkflowAssistanceHandoff(store, item) {
  return item.purpose === 'daily' && Boolean(store.db.prepare(`WITH RECURSIVE prior(id) AS (
    SELECT ?
    UNION
    SELECT d.handoff_id FROM prior p JOIN handoff_decisions d ON d.next_handoff_id=p.id WHERE d.resolution='continue'
  ) SELECT 1 FROM prior p JOIN workflow_assistance a ON a.helper_handoff_id=p.id LIMIT 1`).get(item.handoff_id));
}

function relatedAssistance(store, item) {
  return assistanceRows(store, TASK_SCOPE, item.project_id, item.task_id, item.input_version);
}

export function workflowAssistanceContext(store, item) {
  if (item.purpose !== 'workflow') {
    const row = relatedAssistance(store, item).find(assistance => assistance.active_helper_handoff_id === item.handoff_id);
    return row ? { assistanceRequest: assistanceView(row) } : null;
  }

  // A paused formal handoff may be replaced by a new claim in the same role. Never follow
  // lineage to another assistant, another version, or a different stage.
  const replies = assistanceRows(store, `${TASK_SCOPE} AND origin.handoff_id IN (
    WITH RECURSIVE prior(id) AS (
      SELECT ?
      UNION
      SELECT old.handoff_id FROM prior p
      JOIN execution_replacements change ON change.handoff_id=p.id
      JOIN handoffs old ON old.handoff_id=change.replaces_handoff_id
      WHERE old.project_id=? AND old.task_id=? AND old.input_version=?
        AND old.purpose='workflow' AND old.recipient=? AND old.step=?
    ) SELECT id FROM prior
  )`, item.project_id, item.task_id, item.input_version, item.handoff_id, item.project_id,
  item.task_id, item.input_version, item.recipient, item.step).map(assistanceView);
  return replies.length ? { assistanceReplies: replies } : null;
}

function assistanceTurn(store, execution, projectId, taskId, body) {
  const task = store.requireTask(projectId, taskId, 'user', { active: true });
  const workflow = execution.workflow(projectId, taskId);
  const item = typeof body.handoffId === 'string' ? execution.getHandoff(projectId, body.handoffId) : null;
  execution.requireWorkflowTurn(task, workflow, item, body);
  return { task, workflow, item };
}

export function requestWorkflowAssistance(store, execution, projectId, taskId, body) {
  return store.operation(projectId, 'user', body.requestId, 'control:request_workflow_assistance', { taskId, body }, () => {
    const { task, workflow, item } = assistanceTurn(store, execution, projectId, taskId, body);
    if (workflow.status !== 'active' || !['queued', 'claimed'].includes(item.status)) {
      throw new HubError(409, 'WORKFLOW_ASSISTANCE_UNAVAILABLE', '请在当前待领或进行中的正式交办发起咨询。');
    }
    if (!['continue', 'wait'].includes(body.mode) || typeof body.question !== 'string' ||
        !body.question.trim() || body.question.length > 2000) {
      throw new HubError(400, 'INVALID_WORKFLOW_ASSISTANCE', '请选择处理方式并填写咨询问题，最多 2000 字。');
    }
    if (!['codex', 'antigravity', 'deepseek'].includes(body.recipient) || body.recipient === item.recipient ||
        !store.projectMembers(projectId).includes(body.recipient)) {
      throw new HubError(400, 'INVALID_WORKFLOW_ASSISTANT', '请选择本项目中的另一位助手。');
    }
    const question = body.question.trim();
    const pending = assistanceRows(store, `a.workflow_id=? AND a.origin_handoff_id=? AND a.question=? AND a.mode=?`,
      workflow.workflow_id, item.handoff_id, question, body.mode)
      .find(row => row.recipient === body.recipient && row.evidence_ids === JSON.stringify(body.evidenceIds ?? []) &&
        !['answered', 'cancelled'].includes(assistanceView(row).status));
    if (pending) {
      return {
        workflowId: workflow.workflow_id, handoffId: item.handoff_id, status: workflow.status,
        assistanceId: pending.assistance_id, helperHandoffId: pending.active_helper_handoff_id, mode: body.mode, created: false,
      };
    }
    const created = store.sendInTransaction(projectId, taskId, 'user', {
      requestId: body.requestId, kind: 'assignment', sender: item.recipient, recipient: body.recipient,
      visibility: 'private', expectedVersion: task.input_version, evidenceIds: body.evidenceIds ?? [],
      body: `操作者为当前正式交办发起咨询。请仅分析问题并以 Hub 回执答复，原负责人继续承担本棒。\n\n问题\n${question}`,
    });
    const time = new Date().toISOString();
    const assistanceId = randomUUID();
    store.db.prepare(`INSERT INTO workflow_assistance
      (assistance_id,workflow_id,origin_handoff_id,helper_handoff_id,mode,question,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(assistanceId, workflow.workflow_id, item.handoff_id, created.handoffId, body.mode, question, time);
    const transition = body.mode === 'wait' ? execution.beginWorkflowAdjustment(task, workflow, item, {
      action: 'resume', targetStep: item.step, requestId: body.requestId, dependencies: [created.handoffId],
    }, time) : null;
    execution.workflowOperatorEvent(task, item, body.mode === 'wait' ? '已发起咨询，原交办等回复后续做。' :
      '已发起咨询，原交办继续。');
    return {
      workflowId: workflow.workflow_id, handoffId: item.handoff_id, status: workflow.status,
      assistanceId, helperHandoffId: created.handoffId, mode: body.mode, created: true, ...transition,
    };
  });
}

export function adoptWorkflowAssistance(store, execution, projectId, taskId, body) {
  return store.operation(projectId, 'user', body.requestId, 'control:adopt_workflow_assistance', { taskId, body }, () => {
    const { task, workflow, item } = assistanceTurn(store, execution, projectId, taskId, body);
    const row = assistanceRows(store, `${TASK_SCOPE} AND a.workflow_id=? AND a.assistance_id=?`,
      projectId, taskId, task.input_version, workflow.workflow_id, body.assistanceId ?? null)[0];
    const reply = row && assistanceView(row);
    if (typeof body.receiptId !== 'string' || reply?.status !== 'answered' || reply.receiptId !== body.receiptId) {
      throw new HubError(409, 'WORKFLOW_ASSISTANCE_REPLY_CHANGED', '咨询答复尚未送达或已变化，请刷新后重新选择。');
    }
    if (row.adopted_requirement_id) {
      return {
        workflowId: workflow.workflow_id, handoffId: item.handoff_id, assistanceId: row.assistance_id,
        requirement: store.workflowRequirements(workflow.workflow_id, task.input_version)
          .find(requirement => requirement.requirementId === row.adopted_requirement_id), created: false,
      };
    }
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 2000)) {
      throw new HubError(400, 'INVALID_WORKFLOW_ASSISTANCE_NOTE', '操作员说明应为不超过 2000 字的文本。');
    }
    const messageEventId = store.addTimeline({
      projectId, taskId, sender: 'user', kind: 'workflow', inputVersion: task.input_version, summary: '已采纳咨询答复为工作流要求。',
    });
    const adopted = execution.addWorkflowRequirement(task, workflow, item, {
      messageEventId, delivery: body.delivery, requestId: body.requestId,
    }, new Date().toISOString(), {
      source: { messageEventId, text: reply.answer, note: body.note?.trim() || null, sourceReceiptId: reply.receiptId },
    });
    store.db.prepare('UPDATE workflow_assistance SET adopted_requirement_id=? WHERE assistance_id=?')
      .run(adopted.requirement.requirementId, row.assistance_id);
    return { ...adopted, assistanceId: row.assistance_id };
  });
}

export function stopWaitingForWorkflowAssistance(store, execution, projectId, taskId, body) {
  return store.operation(projectId, 'user', body.requestId, 'control:stop_waiting_for_workflow_assistance', { taskId, body }, () => {
    const task = store.requireTask(projectId, taskId, 'user', { active: true });
    const workflow = execution.workflow(projectId, taskId);
    const item = body.handoffId && execution.currentWorkflowHandoff(workflow, task.input_version);
    if (!item || workflow.workflow_id !== body.workflowId || item.handoff_id !== body.handoffId ||
        task.input_version !== body.expectedVersion) {
      throw new HubError(409, 'WORKFLOW_ASSISTANCE_TURN_CHANGED', '当前交办已变化，请刷新后重新选择。');
    }
    const row = assistanceRows(store, `${TASK_SCOPE} AND a.workflow_id=? AND a.assistance_id=? AND a.mode='wait'`,
      projectId, taskId, task.input_version, workflow.workflow_id, body.assistanceId ?? null)[0];
    if (!row) throw new HubError(404, 'WORKFLOW_ASSISTANCE_NOT_FOUND', '找不到这次等待中的咨询。');
    if (row.stopped_waiting_at) return { assistance: assistanceView(row), created: false };

    const dependencyIds = [row.helper_handoff_id, row.active_helper_handoff_id];
    const withoutAssistance = dependencies => dependencies.filter(id => !dependencyIds.includes(id));
    const time = new Date().toISOString();
    const metadata = JSON.parse(workflow.metadata);
    const adjustment = metadata.pendingAdjustment;
    const pending = adjustment?.handoffId === item.handoff_id && adjustment.dependencies?.some(id => dependencyIds.includes(id));
    const dependencies = JSON.parse(item.dependencies);
    const nextDependencies = withoutAssistance(dependencies);
    if (pending) {
      // The original writer must still stop safely. Only release the wait for the consultant.
      adjustment.dependencies = withoutAssistance(adjustment.dependencies);
      store.db.prepare('UPDATE execution_workflows SET metadata=?,updated_at=? WHERE workflow_id=?')
        .run(JSON.stringify(metadata), time, workflow.workflow_id);
    } else if (nextDependencies.length !== dependencies.length && ['queued', 'waiting_rebind'].includes(item.status)) {
      store.db.prepare('UPDATE handoffs SET dependencies=?,updated_at=? WHERE handoff_id=?')
        .run(JSON.stringify(nextDependencies), time, item.handoff_id);
      if (item.status === 'waiting_rebind' && execution.dependenciesReady({ ...item, dependencies: JSON.stringify(nextDependencies) })) {
        execution.setHandoff(item.handoff_id, 'queued', time);
      }
    } else {
      throw new HubError(409, 'WORKFLOW_ASSISTANCE_WAIT_ENDED', '原交办已解除等待，咨询答复仍可查看。');
    }
    store.db.prepare('UPDATE workflow_assistance SET stopped_waiting_at=? WHERE assistance_id=?')
      .run(time, row.assistance_id);
    execution.reconcileTask(projectId, taskId);
    execution.workflowOperatorEvent(task, item, '原交办已解除对咨询答复的等待。');
    return { assistance: assistanceView({ ...row, stopped_waiting_at: time }), created: true };
  });
}

export function publishWorkflowAssistanceReply(store, item, outcome) {
  if (item.purpose === 'workflow') return;
  const row = relatedAssistance(store, item).find(assistance => assistance.active_helper_handoff_id === item.handoff_id);
  if (!row) return;
  store.addTimeline({
    projectId: item.project_id, taskId: item.task_id, sender: item.recipient, recipient: row.requester,
    handoffId: row.origin_handoff_id, kind: 'workflow', inputVersion: item.input_version,
    summary: outcome === 'complete' ? '咨询答复已回到原交办。' : '咨询需要操作者补充信息。',
  });
}
