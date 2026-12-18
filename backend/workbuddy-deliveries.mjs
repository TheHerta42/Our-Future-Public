import { createHash } from 'node:crypto';
import { parseTextPlan } from './delegation.mjs';
import { HubError } from './store.mjs';
import { finishWorkflowReply, markSentRequirements, workflowEnvelope } from './workbuddy-workflow.mjs';
import { DESKTOP_MEMBER_NAMES, isDesktopMember } from './desktop-members.mjs';

export function pairingPrefix(member) {
  if (!isDesktopMember(member)) throw new TypeError('未知的桌面助手。');
  return member === 'workbuddy' ? 'workbuddy' : 'workbuddy_intl';
}
const timeout = 30 * 60_000;
const transcriptConfirmationWindow = 60_000;
const blocked = new Set(['paused', 'pause_requested', 'needs_review', 'awaiting_decisions']);
const labels = { sending: '正在发送', awaiting_reply: '等待桌面回复', needs_review: '需要核对桌面会话' };
const activeStates = "('leased','sending','awaiting_reply','needs_review')";
// Match the longest edition name first because both display names start with WorkBuddy.
const mentions = [
  ['workbuddy-intl', /^\s*@workbuddy(?:-intl|\s*国际版|\s*AI(?:\s*[（(]国际版[）)])?)(?=\s|[，,。！？:：]|$)[\s，,。！？:：]*/i],
  ['workbuddy', /^\s*@workbuddy(?:\s*国内版|[（(]国内版[）)])?(?=\s|[，,。！？:：]|$)[\s，,。！？:：]*/i],
];
const rows = `SELECT h.*, d.device, d.state AS delivery_state, d.run_id, d.claim_id AS delivery_claim,
  d.updated_at AS delivery_updated, t.input_version AS task_version, t.archived_at AS task_archived,
  t.mode AS task_mode, t.status AS task_status, r.body AS receipt,
  (SELECT requested_model FROM execution_runs WHERE run_id=d.run_id) AS leased_model
  FROM workbuddy_deliveries d JOIN handoffs h USING(handoff_id) JOIN tasks t USING(project_id, task_id)
  LEFT JOIN handoff_receipts r USING(handoff_id)`;

function reject(code, message, status = 409) { throw new HubError(status, code, message); }
const textHash = value => createHash('sha256').update(value, 'utf8').digest('hex');

function tokenHash(value) {
  if (typeof value !== 'string' || !/^[A-F0-9]{24}$/.test(value)) reject('BRIDGE_INVALID_TOKEN', '桌面轮次标记无效。', 400);
  return textHash(value);
}

// Hub task IDs are project-local. Encode the pair unambiguously so the desktop has one stable task identifier across turns.
function bridgeTaskId(projectId, taskId, member) {
  const scope = member === 'workbuddy' ? [projectId, taskId] : [projectId, taskId, member];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

function delivery(row) {
  const receipt = row.receipt && JSON.parse(row.receipt);
  const cancelled = ['cancelled', 'superseded'].includes(row.status) || row.task_version !== row.input_version || row.task_archived;
  const state = receipt ? 'completed' : cancelled ? 'cancelled' : row.delivery_state;
  return { ...(row.recipient === 'workbuddy-intl' && { member: row.recipient }), projectId: row.project_id, taskId: row.task_id, bridgeTaskId: bridgeTaskId(row.project_id, row.task_id, row.recipient), handoffId: row.handoff_id,
    runId: row.run_id, claimId: row.delivery_claim, inputVersion: row.input_version, text: row.body,
    ...(row.leased_model != null && { requestedModel: row.leased_model }),
    state, receiptId: receipt?.receiptId ?? null, reply: receipt?.result?.body ?? null,
    createdAt: row.created_at, updatedAt: row.delivery_updated };
}

export class WorkBuddyDeliveries {
  constructor(store, execution, { initialize = true, member = 'workbuddy' } = {}) {
    const prefix = pairingPrefix(member);
    this.member = member;
    this.displayName = DESKTOP_MEMBER_NAMES[member];
    this.store = store;
    this.execution = execution;
    this.db = store.db;
    if (initialize) this.db.exec(`
      CREATE TABLE IF NOT EXISTS workbuddy_deliveries (
        handoff_id TEXT PRIMARY KEY REFERENCES handoffs(handoff_id), device TEXT NOT NULL,
        state TEXT NOT NULL, run_id TEXT REFERENCES execution_runs(run_id), claim_id TEXT REFERENCES execution_claims(claim_id),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS workbuddy_desktop_slot ON workbuddy_deliveries(device)
        WHERE state IN ${activeStates};
      CREATE TABLE IF NOT EXISTS workbuddy_workflow_turns (
        handoff_id TEXT PRIMARY KEY REFERENCES workbuddy_deliveries(handoff_id), claim_id TEXT NOT NULL, envelope TEXT NOT NULL,
        rejected_reply TEXT, reason TEXT
      ) STRICT;
      DROP TRIGGER IF EXISTS ${prefix}_cancel_old_authorization;
      CREATE TRIGGER ${prefix}_cancel_old_authorization AFTER DELETE ON ${prefix}_pairings BEGIN
        UPDATE execution_claims SET state='cancelled',closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE state='active' AND handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND purpose='workflow');
        UPDATE execution_runs SET state='ended',ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE ended_at IS NULL AND handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND purpose='workflow');
        UPDATE outbox SET state='cancelled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND purpose='workflow' AND status NOT IN ('completed','superseded','cancelled'));
        UPDATE handoffs SET status='paused',claim_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id=OLD.project_id AND recipient='${member}' AND purpose='workflow' AND status NOT IN ('completed','superseded','cancelled');
        UPDATE handoffs SET status='cancelled',claim_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE project_id=OLD.project_id AND recipient='${member}' AND purpose='daily' AND status NOT IN ('completed','superseded','cancelled');
        UPDATE execution_claims SET state='cancelled',closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE state='active' AND handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND status='cancelled');
        UPDATE execution_runs SET state='ended',ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE ended_at IS NULL AND handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND status='cancelled');
        UPDATE outbox SET state='cancelled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}' AND status='cancelled');
        UPDATE workbuddy_deliveries SET state='cancelled',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE state NOT IN ('completed','cancelled') AND handoff_id IN (SELECT handoff_id FROM handoffs WHERE project_id=OLD.project_id AND recipient='${member}');
      END;
    `);
  }

  row(id) { return this.db.prepare(rows + ' WHERE d.handoff_id=? AND h.recipient=?').get(id, this.member); }

  acceptsWorkflow(task) {
    return task.mode === 'workflow' && !task.archived_at && !blocked.has(task.status) &&
      this.store.canAssignWorkBuddyWorkflow?.(task.project_id, task.task_id, this.member) === true;
  }

  task(projectId, taskId, allowWorkflow = false) {
    const task = this.store.requireTask(projectId, taskId, 'user', { active: true });
    if (allowWorkflow && task.mode === 'workflow') {
      if (!this.acceptsWorkflow(task)) {
        reject('BRIDGE_TASK_UNAVAILABLE', '请核对本项目配对、事项状态和工作流执行权限。');
      }
      return task;
    }
    if (!this.canDispatch(task)) {
      reject('BRIDGE_TASK_UNAVAILABLE', `${this.displayName} 只能在事项可派办且无额外执行授权时接收文本交办。`);
    }
    return task;
  }

  managed(projectId, taskId) {
    return !!this.db.prepare(`SELECT 1 FROM task_execution_permissions WHERE project_id=? AND task_id=?
      AND (managed=1 OR workspace_policy='ask')`).get(projectId, taskId);
  }

  canDispatch(task) {
    return !task.archived_at && ['daily', 'workflow'].includes(task.mode) && !blocked.has(task.status) &&
      !this.managed(task.project_id, task.task_id);
  }

  workflowAvailability(projectId, taskId, paired) {
    if (!paired) return { canAssignWorkflow: false, workflowUnavailableReason: `请先为当前项目配对 ${this.displayName}。` };
    if (taskId && this.db.prepare(`SELECT 1 FROM task_execution_permissions WHERE project_id=? AND task_id=? AND (managed=1 OR workspace_policy='ask')`).get(projectId, taskId)) {
      return { canAssignWorkflow: false, workflowUnavailableReason: '本事项需要执行权限或逐次审批，桌面桥仅支持文本证据。' };
    }
    if (taskId && this.db.prepare('SELECT archived_at FROM tasks WHERE project_id=? AND task_id=?').get(projectId, taskId)?.archived_at) {
      return { canAssignWorkflow: false, workflowUnavailableReason: '事项已归档。' };
    }
    return { canAssignWorkflow: true };
  }

  registerWorkflow(projectId, taskId, handoffId, device) {
    if (!device || !this.workflowAvailability(projectId, taskId, true).canAssignWorkflow) reject('WORKFLOW_MEMBER_UNAVAILABLE', `${this.displayName} 无法接收本事项的工作流交办。`);
    this.register(projectId, taskId, handoffId, device, 'workflow');
  }

  registerDaily(projectId, taskId, handoffId, device) {
    this.task(projectId, taskId);
    this.register(projectId, taskId, handoffId, device, 'daily');
  }

  register(projectId, taskId, handoffId, device, purpose) {
    const created = this.db.prepare(`INSERT INTO workbuddy_deliveries(handoff_id,device,state,updated_at)
      SELECT handoff_id,?,'queued',? FROM handoffs WHERE project_id=? AND task_id=? AND handoff_id=?
      AND recipient=? AND purpose=? AND kind='assignment'`).run(device, new Date().toISOString(), projectId, taskId, handoffId, this.member, purpose);
    if (!created.changes) reject('BRIDGE_DELIVERY_SCOPE','无法绑定当前交办。');
  }

  currentStage(row) {
    const wf = this.execution.workflow(row.project_id, row.task_id);
    return wf?.status === 'active' && wf.step === row.step && JSON.parse(wf.roles)[row.step] === this.member &&
      this.execution.currentWorkflowHandoff(wf, row.input_version)?.handoff_id === row.handoff_id;
  }

  workflowTurn(row) {
    return this.db.prepare('SELECT envelope,reason FROM workbuddy_workflow_turns WHERE handoff_id=? AND claim_id=?')
      .get(row.handoff_id, row.delivery_claim);
  }

  hasUnsentWorkflowClaim(row) {
    if (row.status !== 'claimed' || !row.claim_id || row.claim_id !== row.delivery_claim || row.input_version !== row.task_version) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM workbuddy_workflow_turns t
      JOIN execution_claims c USING(handoff_id,claim_id) JOIN execution_runs r USING(handoff_id,run_id)
      WHERE t.handoff_id=? AND t.claim_id=? AND c.input_version=? AND c.state='active' AND c.recipient=?
        AND r.run_id=? AND r.state='starting' AND r.started_at IS NULL AND r.ended_at IS NULL`)
      .get(row.handoff_id, row.claim_id, row.input_version, this.member, row.run_id));
  }

  describe(row) {
    const result = delivery(row);
    if (row.purpose !== 'workflow') return result;
    const turn = this.db.prepare('SELECT envelope,reason,rejected_reply FROM workbuddy_workflow_turns WHERE handoff_id=?').get(row.handoff_id);
    return { ...result, workflowStage: row.step, text: turn?.envelope ?? result.text,
      ...(turn?.reason && { detail: turn.reason, rejectedReply: turn.rejected_reply }) };
  }

  history(projectId, taskId, paired) {
    const task = this.store.requireTask(projectId, taskId, 'user');
    this.refresh(projectId, taskId);
    const canDispatch = paired && this.canDispatch(task);
    return { projectId, taskId, bridgeTaskId: bridgeTaskId(projectId, taskId, this.member), ...(this.member === 'workbuddy-intl' && { member: this.member }), paired, canDispatch,
      ...this.workflowAvailability(projectId, taskId, paired), deliveries: this.db.prepare(rows +
      ' WHERE h.project_id=? AND h.task_id=? AND h.recipient=? ORDER BY h.rowid').all(projectId, taskId, this.member).map(row => this.describe(row)) };
  }

  enqueue(projectId, taskId, body) {
    const { requestId, text, expectedVersion, expectedRevision, requestedModel } = body;
    if (typeof text !== 'string' || !text.trim() || text.length > 16_000) reject('BRIDGE_INVALID_TEXT', '请输入 1 到 16000 字符。', 400);
    const mention = mentions.find(([, pattern]) => pattern.test(text));
    if (mention && mention[0] !== this.member) reject('BRIDGE_RECIPIENT_MISMATCH', '提及的助手与交办对象不符。', 400);
    const prompt = mention ? text.replace(mention[1], '') : text;
    if (!prompt.trim()) reject('BRIDGE_INVALID_TEXT', `请在 @${this.displayName} 后写明交办内容。`, 400);
    return this.store.operation(projectId, 'user', requestId, 'quick_dispatch',
      { taskId, body: { kind: 'quick_dispatch', recipient: this.member, requestId, text, expectedVersion, expectedRevision,
        ...Object.fromEntries(['management','delegationBudget','delegationMembers','delegationScope','delegationMode']
          .filter(key=>body[key]!==undefined).map(key=>[key,body[key]])),
        ...(body.dualCloud !== undefined && {dualCloud:body.dualCloud}),
        ...(requestedModel !== undefined && { requestedModel }) } }, () => {
        const task = this.task(projectId, taskId);
        this.execution.ensureVersion(task, body, 'user', true);
        const eventId = this.store.addTimeline({ projectId, taskId, sender: 'user', summary: text, kind: 'message', inputVersion: task.input_version });
        const handoff = this.store.sendInTransaction(projectId, taskId, 'user', { requestId, recipient: this.member,
          body: prompt, kind: 'assignment', summary: `已派办给 ${this.displayName}`, visibility: 'public', expectedVersion, expectedRevision,
          ...(requestedModel !== undefined && { requestedModel }) });
        this.store.delegation?.registerTask(task,this.execution.getHandoff(projectId,handoff.handoffId),body);
        if (body.management==='free' || /分工|(?:安排|找|让|请).{0,14}(?:助手|Antigravity|Codex|DeepSeek|WorkBuddy)|转派|协作|调度|派发/iu.test(prompt)) {
          const guide = this.store.delegation?.context(handoff.handoffId,projectId,taskId,this.member);
          if (guide) {
            const full = prompt + this.store.delegation.desktopGuide(guide);
            if (full.length <= 16000) this.db.prepare('UPDATE handoffs SET body=? WHERE handoff_id=?').run(full,handoff.handoffId);
          }
        }
        return { ...handoff, eventId, ...(this.member === 'workbuddy-intl' && { member: this.member }) };
      });
  }

  refresh(projectId, taskId, device = null) {
    const open = this.db.prepare(rows + ` WHERE h.recipient=? AND d.state IN ${activeStates}
      AND ((h.project_id=? AND h.task_id=?) OR d.device=?)`).all(this.member, projectId, taskId, device);
    if (!open.length) return;
    this.store.transaction(() => {
      for (const row of open) {
        if (delivery(row).state === 'cancelled') {
          this.closeRow(row);
        } else if (row.delivery_state !== 'needs_review' && Date.now() - Date.parse(row.delivery_updated) >= timeout) {
          this.setState(row, 'needs_review', '桌面交付等待超时，需核对原会话。');
        }
      }
    });
  }

  setState(row, state, detail = null) {
    this.db.prepare('UPDATE workbuddy_deliveries SET state=?,updated_at=? WHERE handoff_id=?')
      .run(state, new Date().toISOString(), row.handoff_id);
    this.execution.publishActivity(row, 'waiting', state, labels[state], detail);
  }

  lease(projectId, taskId, device, selection = null) {
    if (this.store.isExcluded(projectId,this.member)) return {delivery:null};
    const workflowHandoffId = selection?.workflowHandoffId?.toLowerCase();
    if (workflowHandoffId && !this.db.prepare(`SELECT 1 FROM workbuddy_deliveries d JOIN handoffs h USING(handoff_id)
      WHERE d.handoff_id=? AND d.device=? AND h.project_id=? AND h.task_id=? AND h.purpose='workflow'
        AND h.recipient=? AND d.state IN ('queued','leased')`).get(workflowHandoffId, device, projectId, taskId, this.member)) return { delivery: null };
    this.refresh(projectId, taskId, device);
    const selectedId = workflowHandoffId ?? selection?.handoffId;
    const task = workflowHandoffId ? this.store.requireTask(projectId, taskId, 'user') : this.task(projectId, taskId, true);
    if (workflowHandoffId && !this.acceptsWorkflow(task)) return { delivery: null };
    return this.store.transaction(() => {
      const current = this.db.prepare(rows + ` WHERE d.device=? AND h.recipient=? AND d.state IN ${activeStates}`).get(device, this.member);
      const matches = row => row?.handoff_id === selectedId && (workflowHandoffId ? row.purpose === 'workflow' :
        row.purpose === 'daily' && textHash(row.body) === selection.expectedTextHash);
      if (current) {
        if (current.project_id !== projectId || current.task_id !== taskId || selection && (current.delivery_state !== 'leased' || !matches(current))) return { delivery: null };
        if (current.purpose === 'workflow' && !this.currentStage(current)) return { delivery: null };
        if (workflowHandoffId && !this.hasUnsentWorkflowClaim(current)) return { delivery: null };
        return { delivery: this.describe(current) };
      }
      const queued = this.db.prepare(`SELECT d.handoff_id FROM workbuddy_deliveries d JOIN handoffs h USING(handoff_id)
        WHERE h.recipient=? AND h.project_id=? AND h.task_id=? AND d.device=? AND d.state='queued' AND h.status='queued'
        ORDER BY h.seq`).all(this.member, projectId, taskId, device);
      const allowed = new Set(queued.map(row => row.handoff_id));
      if (!allowed.size) return { delivery: null };
      const eligible = h => allowed.has(h.handoff_id) && (h.purpose === 'daily' ? !workflowHandoffId :
        task.mode === 'workflow' && h.purpose === 'workflow' && this.currentStage(h));
      if (selection && !matches(this.execution.queue(projectId, this.member, { automatic: true }).find(eligible))) return { delivery: null };
      const job = this.execution.reserveDispatchInTransaction({ members: [this.member], eligible, handoffId: selectedId });
      if (!job) return { delivery: null };
      const claim = this.execution.claimNextInTransaction(projectId, this.member, job);
      if (!claim) reject('BRIDGE_CLAIM_CONFLICT', '交办状态已变化，请重新领取。');
      this.db.prepare(`UPDATE execution_runs SET metadata=json_set(metadata,'$.provider','workbuddy-desktop') WHERE run_id=?`).run(job.runId);
      this.db.prepare(`UPDATE workbuddy_deliveries SET state='leased',run_id=?,claim_id=?,updated_at=? WHERE handoff_id=?`)
        .run(job.runId, claim.claimId, new Date().toISOString(), job.handoffId);
      const row = this.row(job.handoffId);
      if (row.purpose === 'workflow') {
        const envelope = workflowEnvelope(this.store, this.execution, row, claim);
        this.db.prepare(`INSERT INTO workbuddy_workflow_turns(handoff_id,claim_id,envelope) VALUES (?,?,?)
          ON CONFLICT(handoff_id) DO UPDATE SET claim_id=excluded.claim_id,envelope=excluded.envelope,rejected_reply=NULL,reason=NULL`)
          .run(row.handoff_id, claim.claimId, JSON.stringify(envelope));
      }
      return { delivery: this.describe(row) };
    });
  }

  reviewRun(row, scope, device) {
    if (!row || row.device !== device || row.project_id !== scope.projectId || row.task_id !== scope.taskId || row.handoff_id !== scope.handoffId) {
      reject('BRIDGE_DELIVERY_SCOPE', '找不到本设备在此事项的原交办。', 403);
    }
    this.task(row.project_id, row.task_id, row.purpose === 'workflow');
    if (row.purpose === 'workflow' && !this.currentStage(row)) reject('BRIDGE_DELIVERY_CLOSED','工作流岗位已变更。');
    if (row.delivery_state !== 'needs_review' || row.status !== 'claimed' || row.task_version !== row.input_version ||
        !row.claim_id || row.claim_id !== row.delivery_claim) reject('BRIDGE_RECOVERY_UNAVAILABLE', '原桌面交办当前不可复取。');
    const run = this.db.prepare(`SELECT r.metadata, r.state, r.started_at FROM execution_runs r JOIN execution_claims c USING(run_id)
      WHERE r.run_id=? AND r.handoff_id=? AND r.ended_at IS NULL AND r.state IN ('starting','running') AND c.claim_id=? AND c.state='active'
      AND c.handoff_id=r.handoff_id AND c.recipient=? AND c.input_version=?`).get(row.run_id,row.handoff_id,row.claim_id,this.member,row.input_version);
    if (!run) reject('BRIDGE_RECOVERY_UNAVAILABLE', '原运行或领取已失效。');
    return { ...JSON.parse(run.metadata), state: run.state, startedAt: run.started_at };
  }

  requireRecovery(row, scope, device) {
    const run = this.reviewRun(row, scope, device);
    if (run.state === 'running' && run.startedAt && run.desktopReviewReason === 'reply_read_failed' && run.desktopSentTokenHash) return { tokenHash: run.desktopSentTokenHash };
    const approval = run.desktopLegacyApproval;
    if (approval?.expiresAt > Date.now() && (approval.expectedReplyHash ? run.state === 'starting' && run.startedAt === null : run.state === 'running' && run.startedAt)) return approval;
    reject('BRIDGE_RECOVERY_UNAVAILABLE', '此原交办没有可用的只读回执恢复授权。');
  }

  recovery(scope, device) {
    const row = this.row(scope.handoffId);
    if (this.requireRecovery(row, scope, device).tokenHash !== tokenHash(scope.turnToken)) reject('BRIDGE_RECOVERY_TOKEN_MISMATCH', '标记与原桌面轮次不符。', 403);
    return { delivery: this.describe(row) };
  }

  authorizeRecovery(projectId, taskId, handoffId, body, device) {
    const visible = body.confirmedVisibleExchange === true;
    if (projectId !== body.projectId || taskId !== body.taskId || handoffId !== body.handoffId || visible === (body.confirmedReadbackFailure === true)) {
      reject('BRIDGE_DELIVERY_SCOPE', '请核对原事项、交办及桌面读取失败记录。', 400);
    }
    if (visible && [body.expectedTextHash, body.expectedReplyHash].some(h => typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h))) {
      reject('BRIDGE_INVALID_TRANSCRIPT', '请提供已核实的原交办与原回复摘要。', 400);
    }
    const approvedHash = tokenHash(body.turnToken);
    return this.store.operation(projectId, 'user', body.requestId, this.member + '_authorize_recovery', body, () => {
      const row = this.row(handoffId);
      const run = this.reviewRun(row, body, device);
      if (body.runId !== row.run_id || body.claimId !== row.claim_id || body.inputVersion !== row.input_version) reject('BRIDGE_DELIVERY_SCOPE', '原运行编号不匹配。', 403);
      const duration = Date.parse(row.delivery_updated) - Date.parse(run.startedAt);
      if (run.desktopSentTokenHash || run.desktopLegacyApproval) reject('BRIDGE_RECOVERY_UNAVAILABLE', '原轮已有发送标记或恢复授权。');
      if (visible) {
        const sentText = row.purpose === 'workflow' ? this.workflowTurn(row)?.envelope : row.body;
        if (run.state !== 'starting' || run.startedAt !== null || run.desktopReviewReason !== 'unspecified' ||
            typeof sentText !== 'string' || textHash(sentText) !== body.expectedTextHash) {
          reject('BRIDGE_RECOVERY_UNAVAILABLE', '发送意图、原交办正文或待核对原因不符。');
        }
      } else if (run.state !== 'running' || run.desktopReviewReason || !(duration >= 0 && duration < timeout)) {
        reject('BRIDGE_RECOVERY_UNAVAILABLE', '此交办不属于可补充确认的旧版读取失败。');
      }
      // Previous bridges recorded these exact scope-bound requests atomically with their transitions.
      // Reuse the canonical operation check. Its miss callback throws before it could insert a row.
      const evidence = [];
      for (const state of [visible ? 'sending' : 'awaiting_reply','needs_review']) {
        const requestId = state + '-' + row.claim_id;
        const original = { projectId, taskId, handoffId, inputVersion: row.input_version, runId: row.run_id, claimId: row.claim_id, requestId, state };
        this.store.recordOperation(projectId, this.member, requestId, 'workbuddy_transition', original, () => reject('BRIDGE_RECOVERY_UNAVAILABLE', '缺少原设备的发送确认与读取失败记录。'));
        if (visible) evidence.push(this.db.prepare('SELECT rowid,created_at FROM operations WHERE project_id=? AND actor=? AND request_id=?').get(projectId,this.member,requestId));
      }
      if (visible) {
        const [intent, review] = evidence;
        const elapsed = Date.parse(review.created_at) - Date.parse(intent.created_at);
        if (intent.rowid >= review.rowid || !(elapsed >= 0 && elapsed < transcriptConfirmationWindow)) reject('BRIDGE_RECOVERY_UNAVAILABLE', '原设备没有在发送意图后及时报告此次异常。');
      }
      const expiresAt = Date.now() + 10 * 60_000;
      const approval = JSON.stringify({ tokenHash: approvedHash, expiresAt, ...(visible && { expectedReplyHash: body.expectedReplyHash }) });
      this.db.prepare("UPDATE execution_runs SET metadata=json_set(metadata,'$.desktopLegacyApproval',json(?)) WHERE run_id=?").run(approval,row.run_id);
      return { handoffId, expiresAt };
    });
  }

  act(projectId, body, device, action) {
    this.refresh(projectId, body.taskId);
    const row = this.row(body.handoffId);
    if (!row || row.device !== device || row.project_id !== projectId || row.task_id !== body.taskId ||
        row.input_version !== body.inputVersion || row.run_id !== body.runId || row.delivery_claim !== body.claimId) {
      reject('BRIDGE_DELIVERY_SCOPE', '编号与本设备的交办不匹配。', 403);
    }
    if (typeof body.runId !== 'string' || typeof body.claimId !== 'string') reject('BRIDGE_DELIVERY_SCOPE', '缺少本轮领取信息。', 403);
    const returning = action === 'reply' || action === 'recover-reply';
    if (returning && (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 64_000)) {
      reject('BRIDGE_INVALID_REPLY', '回复为空或超出 64000 字符。', 400);
    }
    if (action === 'transition' && !Object.hasOwn(labels, body.state)) reject('BRIDGE_INVALID_STATE', '未知的交付状态。', 400);
    if (delivery(row).state === 'cancelled' || row.delivery_state === 'needs_review' && !row.claim_id) {
      reject('BRIDGE_DELIVERY_CLOSED', '原交办已经失效。');
    }
    // Reply ACK replay must also work after finish changes the task to completed.
    if (row.delivery_state !== 'completed') {
      this.task(projectId, body.taskId, row.purpose === 'workflow');
      if (row.purpose === 'workflow' && !this.currentStage(row)) reject('BRIDGE_DELIVERY_CLOSED','工作流岗位已变更。');
    }
    const result = this.store.operation(projectId, this.member, body.requestId, 'workbuddy_' + action, body, () => {
      if (row.claim_id !== body.claimId || row.status !== 'claimed' || row.delivery_state === 'completed') reject('BRIDGE_DELIVERY_CLOSED', '本轮领取已失效。');
      const turn = row.purpose === 'workflow' && this.workflowTurn(row);
      if (row.purpose === 'workflow' && !turn) reject('BRIDGE_DELIVERY_CLOSED','工作流快照与领取不符。');
      if (returning) {
        let confirmedVisibleExchange = false;
        if (action === 'recover-reply') {
          const permission = this.requireRecovery(row, body, device);
          if (permission.tokenHash !== tokenHash(body.turnToken)) reject('BRIDGE_RECOVERY_TOKEN_MISMATCH', '标记与原桌面轮次不符。', 403);
          if (permission.expectedReplyHash && permission.expectedReplyHash !== textHash(body.text)) reject('BRIDGE_RECOVERY_REPLY_MISMATCH', '回传内容与操作者核实的原回复不符。', 403);
          confirmedVisibleExchange = Boolean(permission.expectedReplyHash);
        } else if (row.delivery_state !== 'awaiting_reply') {
          // A rejected recovered reply remains bound to its attested hash. Only an acknowledged send may submit a correction.
          const run = turn?.reason && row.delivery_state === 'needs_review' && this.execution.getRun(row.run_id);
          if (!run?.started_at || run.state !== 'running' || run.ended_at) reject('BRIDGE_STATE_CONFLICT', '本轮尚未确认已发送。');
        }
        let receipt;
        if (turn) {
          try {
            this.db.exec('SAVEPOINT workbuddy_receipt');
            const envelope = JSON.parse(turn.envelope);
            if (confirmedVisibleExchange) markSentRequirements(this.store, row, envelope);
            receipt = finishWorkflowReply(this.store, this.execution, row, body, envelope);
            this.db.exec('RELEASE workbuddy_receipt');
          } catch (error) {
            this.db.exec('ROLLBACK TO workbuddy_receipt; RELEASE workbuddy_receipt');
            if (!(error instanceof HubError) || !['BRIDGE_WORKFLOW_RECEIPT_INVALID','WORKFLOW_CHECKS_PENDING','workflow_requirement_not_delivered',
              'INVALID_WORKFLOW_RECEIPT','INVALID_WORKFLOW_RETURN','INVALID_AUTO_FINALIZE_AUTHORIZATION','INVALID_REQUEST'].includes(error.code)) throw error;
            this.db.prepare('UPDATE workbuddy_workflow_turns SET rejected_reply=?,reason=? WHERE handoff_id=?')
              .run(body.text,error.message,row.handoff_id);
            this.setState(row, 'needs_review',error.message);
            return { invalidWorkflowReply: true, reason: error.message };
          }
          this.db.prepare('UPDATE workbuddy_workflow_turns SET reason=NULL,rejected_reply=NULL WHERE handoff_id=?').run(row.handoff_id);
        } else {
          const plan = (this.store.delegation?.origin(row.handoff_id)||this.store.delegation?.seat(row.handoff_id)) && parseTextPlan(body.text);
          receipt = this.execution.finishInTransaction(projectId, this.member, { ...body,
            result: { body: plan?.reply ?? body.text, ...(plan && {delegation:plan.delegation}) },
            outcome: 'complete', summary: `${this.displayName} 已完成交办并回传回复。` });
        }
        if (!receipt.accepted) reject('BRIDGE_DELIVERY_CLOSED', '原交办已变更。');
        this.execution.endRun(body.runId, 'ended', null);
        this.db.prepare("UPDATE workbuddy_deliveries SET state='completed',updated_at=? WHERE handoff_id=?").run(new Date().toISOString(), row.handoff_id);
        return receipt;
      }
      const valid = body.state === 'sending' && row.delivery_state === 'leased' ||
        body.state === 'awaiting_reply' && row.delivery_state === 'sending' ||
        body.state === 'needs_review' && ['leased','sending','awaiting_reply'].includes(row.delivery_state);
      if (!valid) reject('BRIDGE_STATE_CONFLICT', '桌面交付状态已经变化。');
      if (body.reviewReason && !(body.state==='needs_review' &&
          (body.reviewReason==='reply_read_failed' && row.delivery_state==='awaiting_reply' ||
           body.reviewReason==='draft_incomplete' && row.delivery_state==='sending')))
        reject('BRIDGE_STATE_CONFLICT', '上报原因与原桌面交办的阶段不符。');
      if (body.state === 'awaiting_reply' && (body.reportedModel ?? null) !== row.leased_model) {
        reject('BRIDGE_MODEL_UNCONFIRMED', '桌面客户端未核对本轮交办指定的模型。');
      }
      this.setState(row, body.state);
      if (body.state === 'needs_review') this.db.prepare("UPDATE execution_runs SET metadata=json_set(metadata,'$.desktopReviewReason',?) WHERE run_id=?")
        .run(body.reviewReason ?? 'unspecified', body.runId);
      if (body.state === 'awaiting_reply' && body.turnToken) this.db.prepare("UPDATE execution_runs SET metadata=json_set(metadata,'$.desktopSentTokenHash',?) WHERE run_id=?")
        .run(tokenHash(body.turnToken), body.runId);
      if (body.reportedModel) this.db.prepare("UPDATE execution_runs SET metadata=json_set(metadata,'$.effectiveModel',?,'$.modelSource','client_reported') WHERE run_id=?")
        .run(body.reportedModel, body.runId);
      if (body.state === 'awaiting_reply') this.db.prepare(`UPDATE execution_runs SET started_at=COALESCE(started_at,?),state='running' WHERE run_id=?`)
        .run(new Date().toISOString(), body.runId);
      if (turn && body.state === 'awaiting_reply') markSentRequirements(this.store, row, JSON.parse(turn.envelope));
      return { handoffId: row.handoff_id, state: body.state };
    });
    if (result.invalidWorkflowReply) reject('BRIDGE_WORKFLOW_RECEIPT_INVALID', result.reason);
    return result;
  }

  closeRow(row) {
    const time = new Date().toISOString();
    if (row.delivery_claim) this.db.prepare("UPDATE execution_claims SET state='cancelled',closed_at=? WHERE claim_id=? AND state='active'").run(time, row.delivery_claim);
    if (row.run_id) this.execution.endRun(row.run_id, 'ended', 'WorkBuddy delivery closed');
    if (!['superseded','cancelled'].includes(row.status)) {
      this.db.prepare("UPDATE handoffs SET status='cancelled',claim_id=NULL,updated_at=? WHERE handoff_id=?").run(time, row.handoff_id);
      this.execution.setOutbox(row.handoff_id, 'cancelled', time);
    }
    this.db.prepare("UPDATE workbuddy_deliveries SET state='cancelled',updated_at=? WHERE handoff_id=?").run(time, row.handoff_id);
    this.execution.publishActivity(row, 'done', 'cancelled', '已结束本次桌面交办', '原会话中已经发生的发送仍然保留。');
  }

  cancel(projectId, taskId, handoffId) {
    this.store.requireTask(projectId, taskId, 'user', { active: true });
    return this.store.transaction(() => {
      const row = this.row(handoffId);
      if (!row || row.project_id !== projectId || row.task_id !== taskId) reject('BRIDGE_DELIVERY_SCOPE', '找不到本事项的交办。', 404);
      if (row.purpose === 'workflow') reject('BRIDGE_WORKFLOW_CONTROL_REQUIRED', '请通过工作流控制核对或改派本棒。');
      if (row.delivery_state === 'cancelled') return { handoffId, state: 'cancelled' };
      if (row.delivery_state !== 'needs_review') reject('BRIDGE_STATE_CONFLICT', '只可结束等待人工核对的交办。');
      this.closeRow(row);
      this.execution.reconcileTask(projectId, taskId);
      return { handoffId, state: 'cancelled' };
    });
  }
}
