import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canReturnWorkflowToExecute, STAGES } from './workflow.mjs';
import { handoffMessage } from './receipt.mjs';
import { MEMBER_PERSONAS } from './personas.mjs';
import { deliveryBadge } from './team-delivery-view.mjs';
import { isModelId } from './model-id.mjs';
import { cloudTimedOut } from './cloud-progress.mjs';
import { acceptsEffort } from './reasoning.mjs';
import { DESKTOP_MEMBERS, DESKTOP_MEMBER_NAMES, isDesktopMember, isDesktopModelId } from './desktop-members.mjs';

export const ASSISTANTS = ['codex', 'antigravity', 'deepseek', 'gemini'];
export const ASSISTANT_NAMES = { ...Object.fromEntries(Object.entries(MEMBER_PERSONAS).map(([member, persona]) => [member, persona.name])), ...DESKTOP_MEMBER_NAMES };
export const DAILY_ROOM = 'our-future-daily';

export function canWithdrawDailyHandoff(kind, purpose, sender, status) {
  return kind === 'assignment' && purpose === 'daily' && sender === 'user' &&
    ['queued', 'claimed', 'pause_requested', 'paused'].includes(status);
}

const LEGACY_BUDGET_RETRY = `(o.state='queued' AND o.automatic=0 AND o.run_id IS NULL AND EXISTS (
  SELECT 1 FROM operations op WHERE op.project_id=h.project_id AND op.actor='user'
    AND op.kind='control:retry_dispatch' AND json_extract(op.response, '$.handoffId')=h.handoff_id
    AND json_type(op.response, '$.automatic')='false'
))`;

const MERGEABLE_DAILY_ASSIGNMENT = `h.sender='user' AND h.kind='assignment' AND h.purpose='daily'
  AND h.step IS NULL AND h.status='queued' AND h.claim_id IS NULL AND h.claimed_at IS NULL
  AND o.state='queued' AND o.run_id IS NULL AND o.attempts=0
  AND NOT EXISTS (
    SELECT 1 FROM handoffs dependent, json_each(dependent.dependencies) dependency
    WHERE dependent.project_id=h.project_id AND dependent.input_version=h.input_version
      AND dependent.status NOT IN ('completed','superseded','cancelled') AND dependency.value=h.handoff_id
  )`;

const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    workspace_label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    archived_at TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS saved_workspaces (
    workspace_id TEXT PRIMARY KEY, name TEXT NOT NULL, directory TEXT NOT NULL,
    directory_key TEXT NOT NULL UNIQUE
  ) STRICT;

  CREATE TABLE IF NOT EXISTS project_workspaces (
    project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
    workspace_id TEXT NOT NULL REFERENCES saved_workspaces(workspace_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS project_members (
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    member_id TEXT NOT NULL,
    PRIMARY KEY (project_id, member_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS project_tags (
    project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
    tags TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS tasks (
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    task_id TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    initiator TEXT NOT NULL,
    current_owner TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'daily',
    status TEXT NOT NULL DEFAULT 'active',
    input_version TEXT NOT NULL DEFAULT 'v1',
    member_models TEXT NOT NULL DEFAULT '{}',
    initial_member_models TEXT,
    member_efforts TEXT NOT NULL DEFAULT '{}',
    initial_member_efforts TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    PRIMARY KEY (project_id, task_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS project_dispatch_exclusions (
    project_id TEXT NOT NULL REFERENCES projects(project_id), member TEXT NOT NULL,
    PRIMARY KEY(project_id,member)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS task_solo_mode (
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('text','read','edit','work')),
    PRIMARY KEY(project_id,task_id), FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS evidence (
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    input_version TEXT NOT NULL,
    name TEXT NOT NULL,
    media_type TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes BLOB NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, evidence_id),
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS handoffs (
    handoff_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'notice')),
    purpose TEXT NOT NULL CHECK (purpose IN ('daily', 'workflow')),
    step TEXT,
    input_version TEXT NOT NULL,
    status TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    resume_priority INTEGER NOT NULL DEFAULT 0,
    claim_id TEXT,
    claimed_at TEXT,
    dependencies TEXT NOT NULL DEFAULT '[]',
    visible INTEGER NOT NULL CHECK (visible IN (0, 1)),
    seq INTEGER NOT NULL,
    body TEXT NOT NULL,
    summary TEXT,
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    requested_model TEXT,
    session_scope TEXT NOT NULL DEFAULT 'shared',
    model_override INTEGER NOT NULL DEFAULT 0,
    effort_override TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, recipient, seq),
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS handoffs_by_task ON handoffs(project_id, task_id, input_version);
  CREATE INDEX IF NOT EXISTS handoffs_by_recipient ON handoffs(project_id, recipient, status, seq);

  CREATE TABLE IF NOT EXISTS handoff_receipts (
    handoff_id TEXT PRIMARY KEY REFERENCES handoffs(handoff_id),
    body TEXT NOT NULL,
    deliver_to TEXT NOT NULL,
    input_version TEXT NOT NULL,
    submitted_at TEXT NOT NULL,
    preview TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS handoff_receipt_identity ON handoff_receipts (
    CASE WHEN json_valid(body) THEN json_extract(body,'$.receiptId') END
  );

  CREATE TABLE IF NOT EXISTS timeline_events (
    event_id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT,
    handoff_id TEXT REFERENCES handoffs(handoff_id),
    summary TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    input_version TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS timeline_by_task ON timeline_events(project_id, task_id, event_id);
  CREATE INDEX IF NOT EXISTS timeline_receipt_by_handoff ON timeline_events(handoff_id) WHERE kind='receipt';

  CREATE TABLE IF NOT EXISTS timeline_activity (
    event_id INTEGER PRIMARY KEY REFERENCES timeline_events(event_id),
    phase TEXT NOT NULL CHECK (phase IN ('working', 'reviewing', 'done', 'waiting')),
    detail TEXT
  ) STRICT;

  CREATE TABLE IF NOT EXISTS outbox (
    handoff_id TEXT PRIMARY KEY REFERENCES handoffs(handoff_id),
    state TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_error TEXT,
    automatic INTEGER NOT NULL DEFAULT 1 CHECK (automatic IN (0, 1))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS operations (
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    actor TEXT NOT NULL,
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, actor, request_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS quick_dispatch_by_message ON operations(project_id, json_extract(response,'$.eventId'))
    WHERE actor='user' AND kind='quick_dispatch';

  CREATE TABLE IF NOT EXISTS workflow_requirements (
    requirement_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    input_version TEXT NOT NULL,
    source_event_id INTEGER NOT NULL REFERENCES timeline_events(event_id),
    anchor_handoff_id TEXT NOT NULL REFERENCES handoffs(handoff_id),
    text TEXT NOT NULL,
    note TEXT,
    delivery TEXT NOT NULL CHECK (delivery IN ('next_handoff', 'pause_and_resume')),
    source_receipt_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workflow_id, input_version, source_event_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_requirements_by_message ON workflow_requirements(source_event_id);

  CREATE TABLE IF NOT EXISTS workflow_requirement_deliveries (
    requirement_id TEXT NOT NULL REFERENCES workflow_requirements(requirement_id),
    handoff_id TEXT NOT NULL REFERENCES handoffs(handoff_id),
    delivered_claim_id TEXT,
    delivered_at TEXT,
    included_receipt_id TEXT,
    PRIMARY KEY (requirement_id, handoff_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_requirements_by_handoff ON workflow_requirement_deliveries(handoff_id);

  CREATE TABLE IF NOT EXISTS workflow_deferred_messages (
    deferred_message_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    source_event_id INTEGER NOT NULL REFERENCES timeline_events(event_id),
    note TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (workflow_id, source_event_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_deferred_messages_by_event ON workflow_deferred_messages(source_event_id);

`;

const DISPATCH_FAILURE_CODES = new Set([
  'provider_quota_exhausted',
  'provider_rate_limited',
  'provider_authentication_required',
  'provider_approval_required',
  'provider_connection_lost',
  'provider_executable_or_workspace_missing',
  'provider_not_configured',
  'provider_process_closed',
  'provider_process_unavailable',
  'provider_protocol_unsupported',
  'provider_session_missing',
  'provider_session_busy',
  'provider_session_resume_failed',
  'provider_session_resume_unsupported',
  'provider_thread_resume_failed',
  'provider_task_session_conflict',
  'provider_task_session_scope_changed',
  'provider_task_session_unverified',
  'provider_task_permissions_unsupported',
  'native_sidecar_resume_unavailable',
  'native_sidecar_conversation_mismatch',
  'native_sidecar_conversation_busy',
  'native_agent_terminated',
  'native_turn_ended_without_receipt',
  'provider_native_receipt_timeout',
  'archived_pending',
  'provider_timeout',
  'provider_turn_incomplete',
  'model_unavailable',
  'model_switch_rejected',
  'provider_reasoning_effort_unavailable',
  'gemini_slot_held','gemini_web_unconfirmed',
  'gemini_tasks_load_timeout', 'gemini_tasks_editor_timeout', 'gemini_tasks_send_timeout',
  'gemini_context_too_long', 'gemini_read_context_changed', 'gemini_not_sent', 'gemini_model_unavailable', 'gemini_login_required', 'dispatch_not_claimed',
  'model_unconfirmed',
]);

export function validateModelId(value) {
  if (value === undefined || value === null) return null;
  if (!isModelId(value)) {
    throw new HubError(400, 'INVALID_MODEL', '模型 ID 无效，请从当前助手的模型列表重新选择。');
  }
  return value;
}

export function normalizeMemberModels(value = {}) {
  objectPayload(value);
  const models = {};
  for (const member of Object.keys(value).sort()) {
    if (!ASSISTANTS.includes(member) && !isDesktopMember(member)) throw new HubError(400, 'INVALID_MEMBER', '请选择项目中的助手。');
    const model = validateMemberModel(member, value[member]);
    if (model !== null) models[member] = model;
  }
  return models;
}

export function normalizeMemberEfforts(value = {}) {
  objectPayload(value);
  const result = {};
  for (const member of Object.keys(value).sort()) {
    if (value[member] === null && (ASSISTANTS.includes(member) || isDesktopMember(member))) continue;
    if (!acceptsEffort(member, value[member])) {
      throw new HubError(400, 'INVALID_EFFORT', '请从当前助手的模型选项中重新选择思考强度。');
    }
    result[member] = value[member];
  }
  return result;
}

export function validateMemberModel(member, value) {
  const model = validateModelId(value);
  if (model !== null && isDesktopMember(member) && !isDesktopModelId(member, model)) {
    throw new HubError(400, 'INVALID_MODEL', '请选择该桌面助手自己的模型。');
  }
  return model;
}

export class HubError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.current = details;
  }
}

function requireId(value, field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value)) {
    throw new HubError(400, 'INVALID_REQUEST', `Invalid ${field}`);
  }
  return value;
}

function requireText(value, field, limit = 16000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new HubError(400, 'INVALID_REQUEST', `Invalid ${field}`);
  }
  return value;
}

function uniqueIds(values, field, limit = 100) {
  if (!Array.isArray(values) || values.length > limit) {
    throw new HubError(400, 'INVALID_REQUEST', `Invalid ${field}`);
  }
  return [...new Set(values.map(value => requireId(value, field)))];
}

function normalizeExclusions(value) {
  const members = uniqueIds(value,'excludedMembers',6).sort();
  if (members.some(id=>!ASSISTANTS.includes(id) && !isDesktopMember(id)))
    throw new HubError(400,'INVALID_MEMBER','请选择工作台已有的助手。');
  return members;
}

function normalizeProjectTags(value) {
  if (!Array.isArray(value) || value.length > 50 || value.some(tag => typeof tag !== 'string')) {
    throw new HubError(400, 'INVALID_TAGS', 'Tags must be an array of up to 50 strings');
  }
  const tags = [...new Set(value.map(tag => tag.trim()).filter(Boolean))];
  if (tags.some(tag => [...tag].length > 80)) {
    throw new HubError(400, 'INVALID_TAGS', 'A tag cannot exceed 80 characters');
  }
  return tags;
}

function objectPayload(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HubError(400, 'INVALID_REQUEST', 'Expected an object');
  }
  return value;
}

function metadataPayload(value, fields = []) {
  const body = objectPayload(value);
  if (Object.keys(body).some(key => key !== 'expectedRevision' && !fields.includes(key))) {
    throw new HubError(400, 'INVALID_REQUEST', '此操作包含不可修改的字段。');
  }
  if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
    throw new HubError(428, 'REVISION_REQUIRED', '请刷新后再修改此记录。');
  }
  return body;
}

export function launchInstructions(title, goal, desktop = false) {
  if (goal) return goal;
  const ready = desktop ? '请回复“已就绪”。' :
    '请用 finish 提交会话就绪回执，填写 outcome=complete、result.body=已就绪，等待后续要求。';
  return `开始事项「${title}」。${ready}此事项暂未填写目标，等下一条交办再开始具体工作。`;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Recompute the same digest for historical submit_evidence records without
// trusting a filename, timestamp, or a model-provided ID as proof of origin.
export function operationFingerprint(payload) {
  return hash(JSON.stringify(canonical(payload)));
}

function sameScope(row, projectId, taskId) {
  return row?.project_id === projectId && row.task_id === taskId;
}

function messageEventNumber(value) {
  const id = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new HubError(400, 'invalid_workflow_message', '请选择事项中的有效群聊消息。');
  }
  return id;
}

function workflowMessageNote(note) {
  if (note === undefined) return null;
  if (typeof note !== 'string' || note.length > 2000) {
    throw new HubError(400, 'invalid_decision_note', '操作员说明应为不超过 2000 字的文本。');
  }
  return note.trim() || null;
}

function requirementStatus(row) {
  if (row.included_receipt_id) return 'included';
  return row.delivered_at ? 'delivered' : 'registered';
}

function requirementView(row) {
  return {
    requirementId: row.requirement_id,
    messageEventId: String(row.source_event_id),
    text: row.text,
    note: row.note,
    delivery: row.delivery,
    status: requirementStatus(row),
    ...(row.source_receipt_id && { sourceReceiptId: row.source_receipt_id }),
    ...(row.handoff_id && { handoffId: row.handoff_id, recipient: row.recipient }),
    ...(row.included_receipt_id && { receiptId: row.included_receipt_id }),
  };
}

function evidenceRef(row) {
  return {
    id: row.evidence_id,
    name: row.name,
    mimeType: row.media_type,
    sha256: row.sha256,
    version: row.input_version,
    accessStatus: 'authorized',
    authorization: {
      subject: 'user',
      actions: ['read'],
      taskId: row.task_id,
      granted: true,
    },
    authorizedEndpoint: `/api/v1/projects/${encodeURIComponent(row.project_id)}/evidence/${encodeURIComponent(row.evidence_id)}`,
  };
}

/**
 * 从交接正文里找出提到该材料的那一句，作为「这份材料支持什么结论」的
 * 自然语言说明。正文没有明确说明时返回 null，由界面标注「说明待补」。
 */
function evidencePurpose(body, ref) {
  if (typeof body !== 'string' || !body.trim()) return null;
  const sentences = body
    .split(/(?<=[。！？!?；;\n])/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
  const hit = sentences.find(sentence => sentence.includes(ref.name));
  if (!hit) return null;
  // 只有文件名、没有说明用途的句子不算“支持什么结论”。
  const residual = hit
    .replaceAll(ref.name, '')
    .replace(/[，,。.!！?？；;：:\s]/g, '');
  if (residual.length < 4) return null;
  return `正文依据：${hit}`.slice(0, 240);
}

// Mailbox reads have already been scoped to their recipient. Prefer the published text on older receipts.
const receiptColumns = `r.preview AS receipt_preview, r.submitted_at AS receipt_at, r.deliver_to AS receipt_recipient,
  CASE WHEN r.preview IS NULL AND json_valid(r.body) THEN json_extract(r.body,'$.outcome') END AS legacy_outcome,
  CASE WHEN r.preview IS NULL AND r.handoff_id IS NOT NULL THEN COALESCE(
    (SELECT event.summary FROM timeline_events event WHERE event.handoff_id=h.handoff_id AND event.kind='receipt'
     ORDER BY event.event_id DESC LIMIT 1),
    CASE WHEN json_valid(r.body) THEN COALESCE(json_extract(r.body,'$.handoffMessage'),json_extract(r.body,'$.publicSummary'),
      json_extract(r.body,'$.summary')) END) END AS legacy_summary`;

function inboxReceiptPreview(row) {
  if (row.receipt_preview) return JSON.parse(row.receipt_preview);
  if (!row.receipt_at) return null;
  const outcome = row.legacy_outcome;
  const summary = typeof row.legacy_summary === 'string' ? row.legacy_summary.trim() : '';
  return { memberId: row.recipient, stage: row.step, ...(outcome && { outcome }),
    handoffMessage: summary || outcome ? handoffMessage(summary, row.step, outcome) : '早期回执，可展开查看交付内容。' };
}

export class HubStore {
  timelineListeners = new Map();
  operatorNoticeListeners = new Set();
  pendingTimelineChanges = null;

  constructor(filename) {
    this.db = new DatabaseSync(filename);
    try {
      this.db.exec(schema);
      this.transaction(() => {
        const projects = this.db.prepare('PRAGMA table_info(projects)').all();
        const tasks = this.db.prepare('PRAGMA table_info(tasks)').all();
        const handoffs = this.db.prepare('PRAGMA table_info(handoffs)').all();
        if (!tasks.some(column => column.name === 'gemini_slot')) {
          this.db.exec(`ALTER TABLE tasks ADD COLUMN gemini_slot TEXT CHECK (gemini_slot IN ('edge','chrome'));
            INSERT OR IGNORE INTO project_members(project_id,member_id)
            SELECT project_id,'gemini' FROM project_members WHERE member_id IN ('codex','antigravity','deepseek')
            GROUP BY project_id HAVING count(*)=3`);
        }
        if (!projects.some(column => column.name === 'revision')) {
          this.db.exec('ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
        }
        if (!projects.some(column => column.name === 'archived_at')) {
          this.db.exec('ALTER TABLE projects ADD COLUMN archived_at TEXT');
        }
        if (!tasks.some(column => column.name === 'archived_at')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
        }
        if (!tasks.some(column => column.name === 'member_models')) {
          this.db.exec("ALTER TABLE tasks ADD COLUMN member_models TEXT NOT NULL DEFAULT '{}'");
        }
        if (!tasks.some(column => column.name === 'initial_member_models')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN initial_member_models TEXT');
        }
        if (!tasks.some(column => column.name === 'member_efforts')) {
          this.db.exec("ALTER TABLE tasks ADD COLUMN member_efforts TEXT NOT NULL DEFAULT '{}'");
        }
        if (!tasks.some(column => column.name === 'initial_member_efforts')) {
          this.db.exec('ALTER TABLE tasks ADD COLUMN initial_member_efforts TEXT');
        }
        if (!handoffs.some(column => column.name === 'effort_override')) {
          this.db.exec('ALTER TABLE handoffs ADD COLUMN effort_override TEXT');
        }
        if (!handoffs.some(column => column.name === 'requested_model')) {
          this.db.exec('ALTER TABLE handoffs ADD COLUMN requested_model TEXT');
        }
        if (!handoffs.some(column => column.name === 'session_scope')) {
          this.db.exec("ALTER TABLE handoffs ADD COLUMN session_scope TEXT NOT NULL DEFAULT 'shared'");
        }
        if (!handoffs.some(column => column.name === 'model_override')) {
          this.db.exec(`ALTER TABLE handoffs ADD COLUMN model_override INTEGER NOT NULL DEFAULT 0;
            UPDATE handoffs AS h SET model_override=1 WHERE kind='assignment' AND requested_model IS NOT
              (SELECT json_extract(t.member_models,'$.' || h.recipient) FROM tasks t
               WHERE t.project_id=h.project_id AND t.task_id=h.task_id)`);
        }
        if (!this.db.prepare('PRAGMA table_info(handoff_receipts)').all().some(column => column.name === 'preview')) {
          this.db.exec('ALTER TABLE handoff_receipts ADD COLUMN preview TEXT');
        }
        if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff_decisions'").get()) {
          this.db.exec(`CREATE TABLE handoff_decisions (
            handoff_id TEXT PRIMARY KEY REFERENCES handoff_receipts(handoff_id), receipt_id TEXT NOT NULL UNIQUE,
            resolution TEXT CHECK (resolution IN ('continue','close')), note TEXT,
            next_handoff_id TEXT UNIQUE REFERENCES handoffs(handoff_id)
          ) STRICT;
          INSERT INTO handoff_decisions(handoff_id,receipt_id)
            SELECT h.handoff_id,json_extract(r.body,'$.receiptId') FROM handoffs h JOIN handoff_receipts r USING(handoff_id)
            JOIN tasks t USING(project_id,task_id) JOIN projects p USING(project_id)
            WHERE h.purpose='daily' AND h.status='completed' AND r.input_version=t.input_version
              AND t.status NOT IN ('completed','cancelled') AND t.archived_at IS NULL AND p.archived_at IS NULL
              AND CASE WHEN json_valid(r.body) THEN json_extract(r.body,'$.outcome') END='decision'
              AND json_type(r.body,'$.receiptId')='text'`);
          // Older Hubs froze the entire task after a daily question. Preserve separate workflow and dispatch holds.
          if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_workflows'").get()) {
            this.db.exec(`UPDATE tasks AS t SET status=CASE WHEN EXISTS (SELECT 1 FROM handoffs h
              WHERE h.project_id=t.project_id AND h.task_id=t.task_id AND h.input_version=t.input_version
                AND h.kind='assignment' AND h.status IN ('queued','claimed','waiting_rebind')) THEN 'active' ELSE 'awaiting_decisions' END
              WHERE t.status='needs_review' AND EXISTS (SELECT 1 FROM handoffs h JOIN handoff_decisions d USING(handoff_id)
                WHERE h.project_id=t.project_id AND h.task_id=t.task_id AND h.input_version=t.input_version)
              AND NOT EXISTS (SELECT 1 FROM execution_workflows w WHERE w.project_id=t.project_id AND w.task_id=t.task_id
                AND w.status IN ('needs_review','interrupted'))
              AND NOT EXISTS (SELECT 1 FROM handoffs h JOIN outbox o USING(handoff_id)
                WHERE h.project_id=t.project_id AND h.task_id=t.task_id AND h.input_version=t.input_version
                  AND (h.status IN ('paused','pause_requested','reconciling') OR o.state='budget_paused'))`);
          }
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    const changes = new Set();
    this.pendingTimelineChanges = changes;
    let result;
    try {
      result = fn();
      if (result?.then) throw new TypeError('Hub transactions must be synchronous');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.pendingTimelineChanges = null;
    }
    for (const key of changes) this.publishTimelineChange(key);
    return result;
  }

  subscribeTimeline(projectId, taskId, listener) {
    const key = JSON.stringify([projectId, taskId]);
    const listeners = this.timelineListeners.get(key) ?? new Set();
    this.timelineListeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.timelineListeners.delete(key);
    };
  }

  publishTimelineChange(key) {
    for (const listener of this.timelineListeners.get(key) ?? []) queueMicrotask(listener);
    for (const listener of this.operatorNoticeListeners) queueMicrotask(listener);
  }

  subscribeOperatorNotices(listener) {
    this.operatorNoticeListeners.add(listener);
    return () => this.operatorNoticeListeners.delete(listener);
  }

  latestTimelineEventId() {
    return this.db.prepare('SELECT COALESCE(max(event_id), 0) AS id FROM timeline_events').get().id;
  }

  operatorNotices(after, limit) {
    return this.db.prepare(`
      SELECT e.event_id, e.project_id, e.task_id, t.title AS task_title, e.summary, a.phase, e.status
      FROM timeline_events e JOIN timeline_activity a USING (event_id)
      JOIN tasks t USING (project_id, task_id) JOIN projects p USING (project_id)
      LEFT JOIN handoffs h ON h.handoff_id = e.handoff_id LEFT JOIN outbox o ON o.handoff_id = e.handoff_id
      LEFT JOIN handoff_receipts r ON r.handoff_id = e.handoff_id
      LEFT JOIN handoff_decisions d ON d.handoff_id = e.handoff_id
      WHERE e.event_id > ? AND p.archived_at IS NULL AND t.archived_at IS NULL
        AND (e.input_version IS NULL OR e.input_version = t.input_version)
        AND (
          (a.phase = 'done' AND e.status <> 'cancelled' AND (e.status = 'gemini_fetched' OR h.purpose IS NOT 'workflow' OR (h.step = 'approve' AND
            (CASE WHEN json_valid(r.body) THEN json_extract(r.body, '$.outcome') END) = 'complete')))
          OR (a.phase = 'waiting' AND (
            (e.status = 'tool_blocked' AND h.status NOT IN ('completed','superseded','cancelled')
              AND e.event_id = (SELECT MIN(b.event_id) FROM timeline_events b
                WHERE b.project_id=e.project_id AND b.task_id=e.task_id AND b.handoff_id=e.handoff_id
                  AND b.status='tool_blocked' AND b.event_id > COALESCE((
                    SELECT MAX(q.event_id) FROM timeline_events q
                    WHERE q.project_id=e.project_id AND q.task_id=e.task_id AND q.handoff_id=e.handoff_id
                      AND q.status='dispatch_requeued'), 0)))
            OR
            (e.status = 'needs_review' AND ((d.handoff_id IS NOT NULL AND d.resolution IS NULL)
              OR (d.handoff_id IS NULL AND t.status = 'needs_review')))
            OR (e.status IN ('waiting_login', 'failed') AND o.state = 'failed'
              AND (e.status = 'waiting_login') = (o.last_error IS 'provider_authentication_required'))
            OR (e.status IN ('budget_paused', 'reconciling') AND e.status = o.state)
            OR (e.status='session_retry_paused' AND o.state='failed' AND o.last_error='provider_session_busy')
          ))
        )
      ORDER BY e.event_id LIMIT ?
    `).all(after, limit).map(row => ({
      eventId: String(row.event_id), projectId: row.project_id, taskId: row.task_id, taskTitle: row.task_title,
      kind: row.phase === 'done' ? 'done' : row.status === 'waiting_login' ? 'waiting_login' : 'needs_attention',
      ...(row.status === 'tool_blocked' && { status: 'tool_blocked' }),
      summary: row.summary,
    }));
  }

  operation(projectId, actor, requestId, kind, payload, fn) {
    return this.transaction(() => this.recordOperation(projectId, actor, requestId, kind, payload, fn));
  }

  recordOperation(projectId, actor, requestId, kind, payload, fn) {
    this.requireProject(projectId, actor);
    requireId(requestId, 'requestId');
    const fingerprint = operationFingerprint(payload);
    const existing = this.db.prepare(`
      SELECT kind, fingerprint, response FROM operations
      WHERE project_id = ? AND actor = ? AND request_id = ?
    `).get(projectId, actor, requestId);
    if (existing) {
      if (existing.kind !== kind || existing.fingerprint !== fingerprint) {
        throw new HubError(409, 'REQUEST_CONFLICT', 'The request ID already identifies a different operation');
      }
      const result = JSON.parse(existing.response);
      return result === null ? null : { ...result, created: false, replayed: true };
    }

    const result = fn();
    this.db.prepare(`
      INSERT INTO operations (project_id, actor, request_id, kind, fingerprint, response, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, actor, requestId, kind, fingerprint, JSON.stringify(result), new Date().toISOString());
    return result;
  }

  operationReceipt(projectId, actor, requestId) {
    this.requireProject(projectId, actor);
    requireId(requestId, 'requestId');
    const row = this.db.prepare(`
      SELECT kind, response, created_at FROM operations
      WHERE project_id = ? AND actor = ? AND request_id = ?
    `).get(projectId, actor, requestId);
    if (!row) throw new HubError(404, 'OPERATION_NOT_FOUND', 'Operation receipt not found');
    return { ...JSON.parse(row.response), operation: row.kind, recordedAt: row.created_at };
  }

  registerProject({
    projectId, title, description = '', workspaceLabel = '', workspaceId, members = ASSISTANTS, tags, excludedMembers,
  }) {
    requireId(projectId, 'projectId');
    requireText(title, 'project title', 200);
    if (typeof description !== 'string' || description.length > 2000
      || typeof workspaceLabel !== 'string' || workspaceLabel.length > (workspaceId === undefined ? 200 : 32767)) {
      throw new HubError(400, 'INVALID_REQUEST', 'Invalid project description or workspace label');
    }
    if (workspaceId !== undefined) requireId(workspaceId, 'workspaceId');
    const excluded = excludedMembers===undefined ? [] : normalizeExclusions(excludedMembers);
    const memberIds = uniqueIds(members, 'project member').sort();
    if (memberIds.some(member => !ASSISTANTS.includes(member))) {
      throw new HubError(400, 'INVALID_REQUEST', 'Unknown assistant member');
    }
    const normalizedTags = tags === undefined ? undefined : normalizeProjectTags(tags);
    return this.transaction(() => {
      const now = new Date().toISOString();
      const result = this.db.prepare(`
        INSERT INTO projects (project_id, title, description, workspace_label, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(projectId, title, description, workspaceLabel, now, now);
      if (result.changes) {
        const insert = this.db.prepare('INSERT INTO project_members (project_id, member_id) VALUES (?, ?)');
        for (const member of memberIds) insert.run(projectId, member);
        for (const id of excluded) this.db.prepare('INSERT INTO project_dispatch_exclusions VALUES(?,?)').run(projectId,id);
        if (workspaceId !== undefined) this.setProjectWorkspace(projectId, workspaceId);
        if (normalizedTags?.length) this.writeProjectTags(projectId, normalizedTags);
      } else {
        const project = this.requireProject(projectId, 'user', { active: true });
        if (project.title !== title || project.description !== description
          || project.workspace_label !== workspaceLabel
          || (workspaceId !== undefined && this.projectWorkspace(projectId)?.workspace_id !== workspaceId)
          || (excludedMembers!==undefined && JSON.stringify(this.excludedMembers(projectId))!==JSON.stringify(excluded))
          || JSON.stringify(this.projectMembers(projectId).sort()) !== JSON.stringify(memberIds)) {
          throw new HubError(409, 'PROJECT_CONFLICT', 'The project ID already identifies a different project');
        }
      }
      return this.getProject(projectId);
    });
  }

  projectWorkspace(projectId) {
    return this.db.prepare(`SELECT w.* FROM project_workspaces p JOIN saved_workspaces w USING(workspace_id)
      WHERE p.project_id=?`).get(projectId);
  }

  setProjectWorkspace(projectId, workspaceId) {
    if (workspaceId === null) {
      this.db.prepare('DELETE FROM project_workspaces WHERE project_id=?').run(projectId);
      return;
    }
    this.db.prepare(`INSERT INTO project_workspaces(project_id,workspace_id) VALUES (?,?)
      ON CONFLICT(project_id) DO UPDATE SET workspace_id=excluded.workspace_id`).run(projectId, workspaceId);
  }

  projectTags(projectId) {
    const row = this.db.prepare('SELECT tags FROM project_tags WHERE project_id = ?').get(projectId);
    return row ? JSON.parse(row.tags) : [];
  }

  writeProjectTags(projectId, tags) {
    this.db.prepare(`
      INSERT INTO project_tags (project_id, tags) VALUES (?, ?)
      ON CONFLICT (project_id) DO UPDATE SET tags = excluded.tags
    `).run(projectId, JSON.stringify(tags));
  }

  updateProjectTags(projectId, value) {
    const tags = normalizeProjectTags(value);
    return this.transaction(() => {
      this.requireProject(projectId, 'user', { active: true });
      this.writeProjectTags(projectId, tags);
      this.db.prepare('UPDATE projects SET updated_at = ?, revision = revision + 1 WHERE project_id = ?')
        .run(new Date().toISOString(), projectId);
      const { updatedAt } = this.getProject(projectId);
      return { projectId, tags, updatedAt };
    });
  }

  createTask({
    projectId, taskId, title, goal = '', initiator = 'user', inputVersion = 'v1', currentOwner = initiator, launchMembers, workflow, memberModels, memberEfforts, geminiSlot = null,
  }, { startWorkflow, initializePermissions } = {}) {
    requireId(taskId, 'taskId');
    requireId(inputVersion, 'inputVersion');
    requireText(title, 'task title', 200);
    if (typeof goal !== 'string' || goal.length > 16000) throw new HubError(400, 'INVALID_REQUEST', 'Invalid task goal');
    if (workflow !== undefined) {
      objectPayload(workflow);
      if (launchMembers !== undefined) {
        throw new HubError(400, 'INVALID_REQUEST', '新建工作流事项时请选择岗位，日常助手启动选项不适用。');
      }
      if (Object.keys(workflow).some(key => !['roles', 'autoFinalize', 'sessionPolicy', 'sessionGroups', 'stageModels', 'stageEfforts'].includes(key)) ||
          (workflow.autoFinalize !== undefined && typeof workflow.autoFinalize !== 'boolean')) {
        throw new HubError(400, 'INVALID_REQUEST', '工作流创建选项无效。');
      }
      if (typeof startWorkflow !== 'function') throw new TypeError('Workflow creation requires the workflow starter');
    }
    goal = goal.trim();
    const members = launchMembers === undefined ? [] : uniqueIds(launchMembers, 'launch member').sort();
    const models = normalizeMemberModels(memberModels);
    const storedModels = JSON.stringify(models);
    const efforts = normalizeMemberEfforts(memberEfforts);
    const storedEfforts = JSON.stringify(efforts);
    if (geminiSlot !== null && !['edge', 'chrome'].includes(geminiSlot)) throw new HubError(400, 'INVALID_SLOT', '请选择有效的Gemini账号。');
    return this.transaction(() => {
      this.requireProject(projectId, initiator, { active: true });
      for (const member of new Set([...Object.keys(models), ...Object.keys(efforts)])) this.requireProject(projectId, member);
      const existing = this.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND task_id = ?')
        .get(projectId, taskId);
      if (!existing) for(const id of [currentOwner,...members,...Object.values(workflow?.roles ?? {})]) this.requireDispatchAllowed(projectId,id);
      if (isDesktopMember(currentOwner)) {
        if (!existing) this.requireDesktopPairing(projectId, currentOwner);
      } else {
        this.requireProject(projectId, currentOwner, { active: true });
      }
      if (existing?.archived_at) throw new HubError(409, 'TASK_ARCHIVED', '此事项已删除，请先恢复。');
      if (existing && existing.gemini_slot !== geminiSlot) throw new HubError(409, 'TASK_CONFLICT', '此事项已使用另一个云端账号创建。');
      if (existing && ((existing.initial_member_models ?? existing.member_models) !== storedModels ||
          (existing.initial_member_efforts ?? existing.member_efforts) !== storedEfforts)) {
        throw new HubError(409, 'TASK_CONFLICT', '此事项已使用另一组模型设置创建。');
      }
      const insertTask = () => {
        const now = new Date().toISOString();
        this.db.prepare(`
          INSERT INTO tasks (project_id, task_id, title, goal, initiator, current_owner, input_version, member_models, member_efforts, gemini_slot, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, taskId, title, goal, initiator, currentOwner, inputVersion, storedModels, storedEfforts, geminiSlot, now, now);
        this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(now, projectId);
        return now;
      };
      if (workflow !== undefined) {
        this.recordOperation(projectId, 'user', `task-workflow-${hash(taskId)}`, 'initial_task_workflow',
          { taskId, title, goal, initiator, inputVersion, currentOwner, workflow }, () => {
            if (existing) throw new HubError(409, 'TASK_ALREADY_EXISTS', '请打开已有事项，再启动工作流。');
            const now = insertTask();
            return startWorkflow(this.requireTask(projectId, taskId), workflow, now);
          });
      } else if (!existing) {
        insertTask();
      } else if (existing.title !== title || existing.goal !== goal || existing.initiator !== initiator) {
        throw new HubError(409, 'TASK_CONFLICT', 'The task ID already identifies a different task');
      }
      initializePermissions?.({ existing: Boolean(existing) });
      if (members.length) {
        const requestId = `task-launch-${hash(taskId)}`;
        this.recordOperation(projectId, 'user', requestId, 'initial_task_launch', { taskId, members }, () => {
          if (existing) throw new HubError(409, 'TASK_ALREADY_EXISTS', '请在已有事项的公开群中交办。');
          const ordered = members.includes(currentOwner) ? [currentOwner, ...members.filter(member => member !== currentOwner)] : members;
          const handoffs = ordered.map(recipient => this.sendInTransaction(projectId, taskId, 'user', {
            requestId: `${requestId}-${recipient}`, kind: 'assignment', recipient, body: launchInstructions(title, goal, isDesktopMember(recipient)),
            summary: `在项目内启动「${title}」`, visibility: 'public', expectedVersion: inputVersion,
          }).handoffId);
          if (goal && initiator==='user' && handoffs.length===1) {
            this.delegation?.registerTask(this.requireTask(projectId,taskId,'user'),
              this.db.prepare('SELECT * FROM handoffs WHERE handoff_id=?').get(handoffs[0]));
          }
          return { handoffs };
        });
      }
      return this.getTask(projectId, taskId);
    });
  }

  requireDesktopPairing(projectId, member) {
    if (this.workBuddyBlocked?.(projectId, member)) {
      throw new HubError(409, 'WORKBUDDY_DEVICE_UNVERIFIED', `${ASSISTANT_NAMES[member]} 的本机设备未通过验证，请先在中转站核对。`);
    }
    if (this.workBuddyPaired?.(projectId, member) !== true) {
      throw new HubError(409, 'WORKBUDDY_NOT_PAIRED', `请先为本项目配对 ${ASSISTANT_NAMES[member]} 桌面桥。`);
    }
  }

  /** 操作者确认「整理我的需求」后写回当前事项目标。 */
  updateGoal(projectId, taskId, actor = 'user', body = {}) {
    if (actor !== 'user') throw new HubError(403, 'FORBIDDEN', 'Only the operator can rewrite the task goal');
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    requireText(goal, 'task goal');
    if (goal.length > 8000) throw new HubError(400, 'INVALID_REQUEST', 'Task goal is too long');
    const task = this.requireTask(projectId, taskId, actor, { active: true });
    return this.setTaskGoal(projectId, taskId, {
      goal, expectedRevision: body.expectedRevision === undefined ? task.revision : body.expectedRevision,
    }, { announce: true });
  }

  requireProject(projectId, actor = 'user', { active = false } = {}) {
    requireId(projectId, 'projectId');
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
    if (!row) throw new HubError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    const authorized = actor === 'user' || (isDesktopMember(actor) ? this.workBuddyPaired?.(projectId, actor) === true :
      this.db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND member_id=?').get(projectId, actor));
    if (!authorized) {
      throw new HubError(403, 'FORBIDDEN', 'This member cannot access this project');
    }
    if (row.archived_at && (active || actor !== 'user')) {
      throw new HubError(409, 'PROJECT_ARCHIVED', '此项目已删除，请先恢复。');
    }
    return row;
  }

  requireTask(projectId, taskId, actor = 'user', { active = false } = {}) {
    this.requireProject(projectId, actor, { active });
    requireId(taskId, 'taskId');
    const row = this.db.prepare('SELECT * FROM tasks WHERE project_id = ? AND task_id = ?')
      .get(projectId, taskId);
    if (!row) throw new HubError(404, 'TASK_NOT_FOUND', 'Task not found');
    if (row.archived_at && (active || actor !== 'user')) {
      throw new HubError(409, 'TASK_ARCHIVED', '此事项已删除，请先恢复。');
    }
    return row;
  }

  assertIdleMetadataScope(projectId, taskId = null) {
    const busy = this.db.prepare(`SELECT 1 FROM handoffs h
      WHERE h.project_id=? AND (? IS NULL OR h.task_id=?) AND (
        h.status IN ('claimed', 'pause_requested', 'reconciling') OR EXISTS (
          SELECT 1 FROM execution_runs r WHERE r.handoff_id=h.handoff_id AND r.ended_at IS NULL
            AND r.state IN ('starting', 'running', 'waiting_approval', 'closing', 'reconciling')
        )
      ) LIMIT 1`).get(projectId, taskId, taskId);
    const casualBusy = taskId === null && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='chat_messages' AND type='table'").get()
      && this.db.prepare("SELECT 1 FROM chat_messages WHERE project_id=? AND status='claimed' LIMIT 1").get(projectId);
    if (busy || casualBusy) {
      throw new HubError(409, 'WORK_IN_PROGRESS', '还有事项正在执行或等待核对，请先处理运行中的交办。');
    }
  }

  suspendArchivedDispatch(projectId, taskId, now) {
    this.db.prepare(`UPDATE outbox SET state='failed',automatic=0,last_error='archived_pending',updated_at=?
      WHERE state='queued' AND automatic=1 AND handoff_id IN (
        SELECT handoff_id FROM handoffs WHERE project_id=? AND (? IS NULL OR task_id=?) AND status='queued'
      )`).run(now, projectId, taskId, taskId);
  }

  verifyMetadataRevision(row, expectedRevision, current) {
    if (row.revision !== expectedRevision) {
      throw new HubError(409, 'STALE_VERSION', '内容已更新，请刷新后再修改。', current());
    }
  }

  editProject(projectId, payload) {
    const body = metadataPayload(payload, ['title', 'description','excludedMembers']);
    const excluded = body.excludedMembers===undefined ? undefined : normalizeExclusions(body.excludedMembers);
    if (!Object.hasOwn(body, 'title') && !Object.hasOwn(body, 'description') && !excluded) {
      throw new HubError(400, 'INVALID_REQUEST', '请输入项目名称或简介。');
    }
    const title = Object.hasOwn(body, 'title') ? requireText(body.title, 'project title', 200).trim() : undefined;
    if (Object.hasOwn(body, 'description') && (typeof body.description !== 'string' || body.description.length > 2000)) {
      throw new HubError(400, 'INVALID_REQUEST', '项目简介最多 2000 字。');
    }
    const description = body.description?.trim();
    return this.transaction(() => {
      const project = this.requireProject(projectId, 'user', { active: true });
      this.verifyMetadataRevision(project, body.expectedRevision, () => this.projectSummary(project));
      const previous=this.excludedMembers(projectId);
      const changed=excluded && JSON.stringify(excluded)!==JSON.stringify(previous);
      if (changed) {
        for(const member of excluded.filter(id=>!previous.includes(id))) {
          const pending=this.db.prepare(`SELECT 1 FROM handoffs h JOIN tasks t USING(project_id,task_id)
            WHERE h.project_id=? AND h.recipient=? AND h.kind='assignment' AND t.archived_at IS NULL
            AND h.status IN ('queued','claimed','pause_requested') LIMIT 1`).get(projectId,member);
          if(pending) throw new HubError(409,'MEMBER_HAS_ASSIGNMENTS',ASSISTANT_NAMES[member]+' 仍有未结束的交办。请先处理这条交办再排除。');
        }
        this.db.prepare('DELETE FROM project_dispatch_exclusions WHERE project_id=?').run(projectId);
        const add=this.db.prepare('INSERT INTO project_dispatch_exclusions VALUES(?,?)');
        for (const id of excluded) add.run(projectId,id);
      }
      if (changed || (title !== undefined && title !== project.title) || (description !== undefined && description !== project.description)) {
        this.db.prepare(`UPDATE projects SET title=?,description=?,revision=revision+1,updated_at=? WHERE project_id=?`)
          .run(title ?? project.title, description ?? project.description, new Date().toISOString(), projectId);
      }
      return this.getProject(projectId);
    });
  }

  setProjectArchived(projectId, archived, payload) {
    const { expectedRevision } = metadataPayload(payload);
    if (projectId === DAILY_ROOM) throw new HubError(409, 'SYSTEM_PROJECT', '内置日常聊天不能删除。');
    return this.transaction(() => {
      const project = this.requireProject(projectId);
      this.verifyMetadataRevision(project, expectedRevision, () => this.projectSummary(project));
      if (Boolean(project.archived_at) === archived) return this.projectSummary(project);
      const now = new Date().toISOString();
      if (archived) {
        this.assertIdleMetadataScope(projectId);
        this.suspendArchivedDispatch(projectId, null, now);
      }
      this.db.prepare(`UPDATE projects SET archived_at=?,revision=revision+1,updated_at=? WHERE project_id=?`)
        .run(archived ? now : null, now, projectId);
      this.db.prepare(`UPDATE tasks SET revision=revision+1,updated_at=? WHERE project_id=? AND archived_at IS NULL`)
        .run(now, projectId);
      return this.getProject(projectId);
    });
  }

  editTask(projectId, taskId, payload) {
    if (payload && Object.hasOwn(payload,'soloScope')) {
      const {soloScope,expectedRevision}=metadataPayload(payload,['soloScope']);
      if (soloScope!==null && !['text','read','edit','work'].includes(soloScope)) throw new HubError(400,'INVALID_SOLO_SCOPE','独立完成的范围无效。');
      return this.transaction(()=>{
        const task=this.requireTask(projectId,taskId,'user',{active:true});
        this.verifyMetadataRevision(task,expectedRevision,()=>this.taskSummary(task,'user'));
        if(task.mode!=='daily') throw new HubError(409,'NOT_DAILY','请在项目对话中设置独立完成。');
        if(this.soloScope(projectId,taskId)!==soloScope) {
          if(soloScope) this.db.prepare('INSERT INTO task_solo_mode VALUES (?,?,?) ON CONFLICT(project_id,task_id) DO UPDATE SET scope=excluded.scope').run(projectId,taskId,soloScope);
          else this.db.prepare('DELETE FROM task_solo_mode WHERE project_id=? AND task_id=?').run(projectId,taskId);
          this.bumpTask(projectId,taskId);
        }
        return this.getTask(projectId,taskId);
      });
    }
    const body = metadataPayload(payload, ['title']);
    const title = requireText(body.title, 'task title', 200).trim();
    return this.transaction(() => {
      const task = this.requireTask(projectId, taskId, 'user', { active: true });
      this.verifyMetadataRevision(task, body.expectedRevision, () => this.taskSummary(task, 'user'));
      if (title !== task.title) {
        this.db.prepare('UPDATE tasks SET title=? WHERE project_id=? AND task_id=?').run(title, projectId, taskId);
        this.bumpTask(projectId, taskId);
      }
      return this.getTask(projectId, taskId);
    });
  }

  setTaskMemberModel(projectId, taskId, payload) {
    const body = metadataPayload(payload, ['member', 'model', 'effort', 'requestId']);
    if ((!ASSISTANTS.includes(body.member) && !isDesktopMember(body.member)) || !Object.hasOwn(body, 'model')) {
      throw new HubError(400, 'INVALID_REQUEST', '请选择成员和模型。');
    }
    const model = validateMemberModel(body.member, body.model);
    if (body.effort !== undefined) normalizeMemberEfforts({ [body.member]: body.effort });
    this.operation(projectId, 'user', body.requestId, 'set_task_member_model', { taskId, body }, () => {
      const task = this.requireTask(projectId, taskId, 'user', { active: true });
      this.requireProject(projectId, body.member, { active: true });
      this.verifyMetadataRevision(task, body.expectedRevision, () => this.taskSummary(task, 'user'));
      const models = JSON.parse(task.member_models);
      const efforts = JSON.parse(task.member_efforts);
      const modelChanged = (models[body.member] ?? null) !== model;
      // A different model never inherits a setting it may not support.
      const effort = body.effort === undefined ? (modelChanged ? null : efforts[body.member] ?? null) : body.effort;
      if (modelChanged || (efforts[body.member] ?? null) !== effort) {
        if (model === null) delete models[body.member];
        else models[body.member] = model;
        if (effort === null) delete efforts[body.member];
        else efforts[body.member] = effort;
        this.db.prepare(`UPDATE tasks SET initial_member_models=COALESCE(initial_member_models,member_models),
          initial_member_efforts=COALESCE(initial_member_efforts,member_efforts),
          member_models=?,member_efforts=? WHERE project_id=? AND task_id=?`)
          .run(JSON.stringify(models), JSON.stringify(efforts), projectId, taskId);
        // An in-flight runner already owns its model. Updating a failed handoff does not enqueue a retry.
        if (modelChanged) this.db.prepare(`UPDATE handoffs AS h SET requested_model=?,model_override=0,effort_override=NULL WHERE project_id=? AND task_id=?
          AND recipient=? AND kind='assignment' AND input_version=? AND status IN ('queued','paused','waiting_rebind')
          AND EXISTS (SELECT 1 FROM outbox o WHERE o.handoff_id=h.handoff_id AND (o.state='failed' OR
            (h.model_override=0 AND o.state IN ('queued','paused','waiting_session','budget_paused'))))`)
          .run(model, projectId, taskId, body.member, task.input_version);
        this.bumpTask(projectId, taskId);
      }
      return { taskId };
    });
    return this.getTask(projectId, taskId);
  }

  setTaskArchived(projectId, taskId, archived, payload) {
    const { expectedRevision } = metadataPayload(payload);
    return this.transaction(() => {
      this.requireProject(projectId, 'user', { active: true });
      const task = this.requireTask(projectId, taskId);
      this.verifyMetadataRevision(task, expectedRevision, () => this.taskSummary(task, 'user'));
      if (Boolean(task.archived_at) === archived) return this.taskSummary(task, 'user');
      const now = new Date().toISOString();
      if (archived) {
        this.assertIdleMetadataScope(projectId, taskId);
        this.suspendArchivedDispatch(projectId, taskId, now);
      }
      this.db.prepare('UPDATE tasks SET archived_at=? WHERE project_id=? AND task_id=?')
        .run(archived ? now : null, projectId, taskId);
      this.bumpTask(projectId, taskId);
      return this.getTask(projectId, taskId);
    });
  }

  taskGoal(projectId, taskId) {
    const task = this.requireTask(projectId, taskId);
    return { goal: task.goal || null, revision: task.revision };
  }

  setTaskGoal(projectId, taskId, payload, { remove = false, announce = false } = {}) {
    const body = metadataPayload(payload, remove ? [] : ['goal']);
    const goal = remove ? '' : requireText(body.goal, 'task goal').trim();
    return this.transaction(() => {
      const task = this.requireTask(projectId, taskId, 'user', { active: true });
      this.verifyMetadataRevision(task, body.expectedRevision, () => this.taskSummary(task, 'user'));
      if (goal === task.goal) return this.taskSummary(task, 'user');
      this.assertIdleMetadataScope(projectId, taskId);
      this.db.prepare('UPDATE tasks SET goal=? WHERE project_id=? AND task_id=?').run(goal, projectId, taskId);
      this.db.prepare(`UPDATE handoffs SET body=CASE WHEN recipient IN ('workbuddy','workbuddy-intl') THEN ? ELSE ? END
        WHERE project_id=? AND task_id=? AND input_version=? AND status='queued'
        AND handoff_id IN (SELECT j.value FROM operations op, json_each(op.response,'$.handoffs') j
          WHERE op.project_id=? AND op.actor='user' AND op.kind='initial_task_launch' AND op.request_id=?)`)
        .run(launchInstructions(task.title, goal, true), launchInstructions(task.title, goal), projectId, taskId,
          task.input_version, projectId, `task-launch-${hash(taskId)}`);
      this.bumpTask(projectId, taskId);
      if (announce) {
        this.addTimeline({
          projectId, taskId, sender: 'user', kind: 'version_notice',
          summary: '操作者已确认并更新「整理我的需求」的目标版本。', status: 'info',
        });
      }
      return this.getTask(projectId, taskId);
    });
  }

  bumpTask(projectId, taskId) {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE tasks SET revision = revision + 1, updated_at = ? WHERE project_id = ? AND task_id = ?')
      .run(now, projectId, taskId);
    this.db.prepare('UPDATE projects SET updated_at = ? WHERE project_id = ?').run(now, projectId);
  }

  excludedMembers(project) {
    return this.db.prepare('SELECT member FROM project_dispatch_exclusions WHERE project_id=? ORDER BY member').all(project).map(r=>r.member);
  }

  isExcluded(project,member) {
    return typeof member==='string' && !!this.db.prepare('SELECT 1 FROM project_dispatch_exclusions WHERE project_id=? AND member=?').get(project,member);
  }

  requireDispatchAllowed(project,member) {
    if(this.isExcluded(project,member)) throw new HubError(409,'PROJECT_MEMBER_EXCLUDED',ASSISTANT_NAMES[member]+' 已在本项目中排除。可到「管理项目」调整。');
  }

  requireCloudAccount(task,expected) {
    const slot=task.gemini_slot ?? this.delegation?.activeSlot() ?? 'edge';
    if(expected!==undefined && expected!==slot)
      throw new HubError(409,'CLOUD_SLOT_CHANGED','云端账号已变更，请刷新核对后再发送。本条尚未派发。');
    if(this.cloudHeld?.(slot))
      throw new HubError(409,'CLOUD_SLOT_HELD','此云端账号有交办待核对。保留原单，请选用其他可用账号。');
    return slot;
  }

  soloScope(project,task) {
    return this.db.prepare('SELECT scope FROM task_solo_mode WHERE project_id=? AND task_id=?').get(project,task)?.scope ?? null;
  }

  projectMembers(projectId) {
    const rows = this.db.prepare('SELECT member_id FROM project_members WHERE project_id = ?').all(projectId);
    const members = new Set(rows.map(row => row.member_id));
    return ASSISTANTS.filter(member => members.has(member));
  }

  projectSummary(row,actor='user') {
    const { count, latest } = this.db.prepare('SELECT count(*) AS count, max(updated_at) AS latest FROM tasks WHERE project_id = ? AND archived_at IS NULL')
      .get(row.project_id);
    const workspace = this.projectWorkspace(row.project_id);
    const excludedMembers=this.excludedMembers(row.project_id);
    const latestTask=actor==='user' && count ? this.db.prepare(`SELECT title FROM tasks WHERE project_id=? AND archived_at IS NULL
      ORDER BY updated_at DESC,rowid DESC LIMIT 1`).get(row.project_id) : null;
    const directory=actor==='user' && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_connections'").get()
      ? this.db.prepare('SELECT directory FROM project_connections WHERE project_id=?').get(row.project_id)?.directory : null;
    return {
      projectId: row.project_id,
      title: row.title,
      description: row.description,
      workspaceLabel: row.workspace_label,
      ...(workspace && { workspaceId: workspace.workspace_id }),
      tags: this.projectTags(row.project_id),
      taskCount: count,
      activeMembers: this.projectMembers(row.project_id).filter(id=>!excludedMembers.includes(id)),
      ...(actor==='user' && excludedMembers.length && {excludedMembers}),
      ...(latestTask && {recentTaskTitle:latestTask.title}),
      ...(actor==='user' && this.cloudSlots && {cloudSlots:this.cloudSlots()}),
      ...(actor==='user' && (directory || workspace?.directory) && {rootDirectory:directory || workspace.directory}),
      revision: row.revision,
      ...(row.archived_at && { archivedAt: row.archived_at }),
      updatedAt: latest && latest > row.updated_at ? latest : row.updated_at,
    };
  }

  listProjects(actor = 'user', { archived = false } = {}) {
    const archivedFilter = actor === 'user' && archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL';
    const membership = actor === 'user' ? '' : 'AND project_id IN (SELECT project_id FROM project_members WHERE member_id = ?)';
    const statement = this.db.prepare(`SELECT * FROM projects WHERE ${archivedFilter} ${membership} ORDER BY updated_at DESC, project_id`);
    return (actor === 'user' ? statement.all() : statement.all(actor)).map(row => this.projectSummary(row,actor));
  }

  getProject(projectId, actor = 'user') {
    return this.projectSummary(this.requireProject(projectId, actor),actor);
  }

  // Only the first failed, uncounted peer turn is definitely before delivery.
  // Once a previous turn crossed beforeSend, never infer safety from the last error.
  unsentGeminiTurn(runId, handoffId) {
    if (!runId || !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gemini_web_tasks'").get()) return false;
    const rows = this.db.prepare('SELECT handoff,peer,counted,state FROM gemini_web_tasks WHERE run=? LIMIT 2').all(runId);
    return rows.length === 1 && rows[0].handoff === handoffId && rows[0].peer === 1 &&
      rows[0].counted === 0 && rows[0].state === 'failed';
  }

  dispatchIssues(task) {
    const overdueStart = "o.state='starting' AND o.updated_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes')";
    const issues = this.db.prepare(`
      SELECT h.handoff_id, h.recipient, h.status, CASE
        WHEN ${LEGACY_BUDGET_RETRY} THEN 'budget_paused'
        WHEN ${overdueStart} THEN 'start_unconfirmed'
        WHEN o.state='starting' AND o.last_error='provider_session_busy' THEN 'waiting_session'
        ELSE o.state END AS state,
        o.last_error, o.run_id, o.updated_at, o.automatic
      FROM handoffs h JOIN outbox o USING (handoff_id)
      WHERE h.project_id = ? AND h.task_id = ? AND h.input_version = ? AND h.kind = 'assignment'
        AND (h.status = 'queued' AND (o.state IN ('failed', 'waiting_approval', 'budget_paused', 'waiting_session')
          OR (o.state='starting' AND o.last_error='provider_session_busy') OR (${overdueStart}) OR ${LEGACY_BUDGET_RETRY})
          OR h.status = 'reconciling' AND o.state = 'reconciling')
      ORDER BY CASE WHEN h.status='reconciling' THEN 0 ELSE 1 END, o.updated_at DESC, h.rowid DESC
    `).all(task.project_id, task.task_id, task.input_version);
    return issues.map(issue => this.describeDispatchIssue(task, issue));
  }

  describeDispatchIssue(task, issue) {
    // HubStore also supports direct use without the execution schema or an attached runner.
    const hasRuns = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_runs'").get();
    const latestRun = hasRuns && this.db.prepare(`
      SELECT run_id, created_at, started_at, json_extract(metadata,'$.sessionBusyCount') AS busy_count,
        json_extract(metadata,'$.sessionBusySince') AS busy_since FROM execution_runs
      WHERE handoff_id = ? AND source = 'automatic' ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(issue.handoff_id);
    const runId = latestRun?.run_id ?? issue.run_id;
    const cloud=issue.recipient==='gemini' && this.cloudProgress?.(task.project_id,task.task_id,issue.handoff_id,runId);
    const hasSavedReply = issue.recipient === 'gemini' && issue.status==='reconciling' &&
      this.hasGeminiReceipt?.(task.project_id,task.task_id,issue.handoff_id);
    const hasReads = !hasSavedReply && issue.recipient==='gemini' &&
      (issue.status==='reconciling' && issue.last_error==='gemini_tasks_send_timeout' ||
       issue.status==='queued' && issue.state==='failed') && this.hasGeminiReadPrefix?.(issue.handoff_id,runId);
    const unsent = !hasSavedReply && !hasReads && issue.recipient === 'gemini' && this.unsentGeminiTurn(runId, issue.handoff_id);
    const requiresLogin = issue.state === 'failed' && issue.last_error === 'provider_authentication_required';
    const needsCheck = ['budget_paused', 'reconciling', 'waiting_session', 'start_unconfirmed'].includes(issue.state);
    const canStartOnce = issue.state === 'budget_paused' && this.budgetStartCandidate(task, issue.handoff_id);
    const modelBlocked = issue.state === 'failed' && typeof issue.last_error === 'string' && issue.last_error.startsWith('model_');
    const state = requiresLogin ? 'authentication_required' : needsCheck ? 'needs_check' : modelBlocked ? 'model_blocked' : issue.state;
    const fallbackDetail = {
      failed: 'dispatch_failed',
      waiting_approval: 'dispatch_waiting_approval',
      budget_paused: 'dispatch_budget_paused',
      reconciling: 'dispatch_needs_check',
      waiting_session: 'provider_session_busy',
    };
    return {
      state,
      handoffId: issue.handoff_id,
      recipient: issue.recipient,
      ...(runId && { runId }),
      ...(cloud && {cloud}),
      detail: hasSavedReply ? 'gemini_saved_reply' : hasReads ? 'gemini_resume_reads' : issue.state === 'start_unconfirmed' ? 'dispatch_start_unconfirmed'
        : cloud?.counted && cloudTimedOut(issue.last_error) ? 'gemini_reply_timeout'
        : DISPATCH_FAILURE_CODES.has(issue.last_error) ? issue.last_error
        : unsent ? 'gemini_not_sent'
        : issue.last_error === 'Runtime ended before confirming a receipt.' ? 'dispatch_not_claimed' : fallbackDetail[issue.state],
      ...(unsent && { notSent: true }),
      attemptedAt: latestRun?.created_at ?? issue.updated_at,
      ...(['budget_paused', 'reconciling', 'waiting_session', 'start_unconfirmed'].includes(issue.state) && { waitingSince: issue.updated_at }),
      ...(issue.last_error === 'provider_session_busy' && latestRun?.busy_since && { waitingSince: latestRun.busy_since }),
      ...(issue.state === 'reconciling' && latestRun && { startConfirmed: Boolean(latestRun.started_at) }),
      ...(issue.last_error === 'provider_session_busy' && latestRun?.busy_count > 0 && { busyAttempts: latestRun.busy_count }),
      canRetry: issue.status === 'queued' && !['waiting_session','start_unconfirmed'].includes(issue.state) &&
        issue.last_error !== 'provider_task_permissions_unsupported' &&
        (issue.state !== 'budget_paused' || Boolean(issue.automatic)),
      ...(canStartOnce && { canStartOnce: true }),
      ...(issue.status === 'reconciling' && { canRecover: true }),
    };
  }

  budgetStartCandidate(task, handoffId) {
    return this.budgetStartCandidates(task).find(candidate => candidate.handoff_id === handoffId
      && (candidate.state === 'budget_paused' || task.status === 'active'));
  }

  budgetStartCandidates(task) {
    if (!['active', 'needs_review'].includes(task.status)) return [];
    const candidates = this.db.prepare(`
      SELECT h.handoff_id, h.purpose, h.step, o.state, o.attempts, o.updated_at
      FROM handoffs h JOIN outbox o USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=?
        AND h.kind='assignment' AND h.status='queued' AND h.claim_id IS NULL AND o.run_id IS NULL
        AND (o.state='budget_paused' OR ${LEGACY_BUDGET_RETRY})
        AND NOT EXISTS (
          SELECT 1 FROM handoffs related WHERE related.project_id=h.project_id AND related.task_id=h.task_id
            AND related.input_version=h.input_version AND related.status IN ('pause_requested','reconciling')
        )
      ORDER BY h.rowid
    `).all(task.project_id, task.task_id, task.input_version);
    if (!candidates.length) return [];

    const hasWorkflow = task.mode === 'workflow' && this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_workflows'"
    ).get();
    const workflow = hasWorkflow && this.db.prepare(`SELECT step,status FROM execution_workflows
      WHERE project_id=? AND task_id=?`).get(task.project_id, task.task_id);
    if (workflow?.status === 'needs_review') return [];
    const current = candidates.filter(candidate => candidate.purpose !== 'workflow'
      || (workflow?.status === 'active' && workflow.step === candidate.step));
    if (task.status === 'active') return current;

    const { latestDecision } = this.db.prepare(`
      SELECT MAX(r.submitted_at) AS latestDecision FROM handoff_receipts r JOIN handoffs h USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND r.input_version=?
        AND CASE WHEN json_valid(r.body) THEN json_extract(r.body, '$.outcome') END='decision'
    `).get(task.project_id, task.task_id, task.input_version);
    const budgetHold = current.filter(candidate => candidate.state === 'budget_paused'
      && (latestDecision === null || candidate.updated_at > latestDecision));
    return budgetHold.length ? current.filter(candidate => candidate.state === 'queued' || budgetHold.includes(candidate)) : [];
  }

  workflowDecisionReplacements(task, executeRecipient) {
    return this.db.prepare(`
      SELECT h.* FROM handoffs h JOIN outbox o USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND h.recipient=?
        AND ${MERGEABLE_DAILY_ASSIGNMENT}
      ORDER BY h.seq
    `).all(task.project_id, task.task_id, task.input_version, executeRecipient);
  }

  workflowSourceMessage(task, messageEventId) {
    const eventId = messageEventNumber(messageEventId);
    const row = this.db.prepare(`SELECT event_id,summary,input_version FROM timeline_events
      WHERE event_id=? AND project_id=? AND task_id=? AND kind='message'`)
      .get(eventId, task.project_id, task.task_id);
    if (!row) throw new HubError(404, 'workflow_message_not_found', '找不到此事项的原消息。');
    if (row.input_version !== task.input_version) {
      throw new HubError(409, 'workflow_message_version_changed', '原消息属于旧输入版本，请在当前版本重新说明。');
    }
    return { messageEventId: String(row.event_id), text: row.summary };
  }

  workflowMessageSource(task, body, recipient) {
    const result = { ...this.workflowSourceMessage(task, body.messageEventId), note: workflowMessageNote(body.note),
      ...(body.receiptId && { sourceReceiptId: body.receiptId }) };
    const row = this.db.prepare(`SELECT h.handoff_id,h.status FROM operations q
      JOIN handoffs h ON h.handoff_id=json_extract(q.response,'$.handoffId') AND h.project_id=q.project_id
      WHERE q.project_id=? AND h.task_id=? AND q.actor='user' AND q.kind='quick_dispatch'
        AND json_extract(q.response,'$.eventId')=?`).get(task.project_id, task.task_id, result.messageEventId);
    if (!row || ['cancelled', 'superseded'].includes(row.status)) {
      if (body.replaceHandoffId !== undefined) {
        throw new HubError(409, 'workflow_message_replacement_changed', '原消息关联的待办已变化，请刷新后选择。');
      }
      return result;
    }
    const replacement = this.workflowDecisionReplacements(task, recipient)
      .find(candidate => candidate.handoff_id === row.handoff_id);
    if (!replacement) {
      throw new HubError(409, 'workflow_message_already_dispatched', '这条消息已有无法合并的交办，请先处理原交办。',
        { handoffId: row.handoff_id, status: row.status });
    }
    if (body.replaceHandoffId !== row.handoff_id) {
      throw new HubError(409, 'workflow_message_merge_required', '请确认合并这条消息关联的待领交办。',
        { handoffId: row.handoff_id, status: row.status });
    }
    return { ...result, replacement };
  }

  deferWorkflowMessage(task, workflowId, body) {
    const source = this.workflowSourceMessage(task, body.messageEventId);
    const note = workflowMessageNote(body.note);
    const result = this.db.prepare(`INSERT INTO workflow_deferred_messages
      (deferred_message_id,workflow_id,source_event_id,note,created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(workflow_id,source_event_id) DO NOTHING`)
      .run(randomUUID(), workflowId, messageEventNumber(source.messageEventId), note, new Date().toISOString());
    if (result.changes) {
      this.bumpTask(task.project_id, task.task_id);
      this.addTimeline({ projectId: task.project_id, taskId: task.task_id, sender: 'user',
        kind: 'workflow', inputVersion: task.input_version, summary: '已将一条群聊消息留到下一轮。' });
    }
    const message = this.deferredWorkflowMessages(task, workflowId).find(entry => entry.messageEventId === source.messageEventId);
    return { ...message, created: Boolean(result.changes) };
  }

  deferredWorkflowMessages(task, workflowId) {
    return this.db.prepare(`SELECT d.deferred_message_id AS deferredMessageId,CAST(e.event_id AS TEXT) AS messageEventId,
      e.summary AS text,d.note,d.created_at AS createdAt,e.input_version AS sourceInputVersion
      FROM workflow_deferred_messages d JOIN timeline_events e ON e.event_id=d.source_event_id
      WHERE d.workflow_id=? AND e.project_id=? AND e.task_id=? ORDER BY d.rowid`)
      .all(workflowId, task.project_id, task.task_id);
  }

  selectDeferredWorkflowMessages(task, workflowId, ids = []) {
    const wanted = uniqueIds(ids, 'deferredMessageIds');
    if (!wanted.length) return [];
    const entries = new Map(this.deferredWorkflowMessages(task, workflowId).map(entry => [entry.deferredMessageId, entry]));
    return wanted.map(id => {
      const entry = entries.get(id);
      if (!entry) throw new HubError(409, 'workflow_deferred_message_changed', '所选暂存消息不属于待修订的事项或流程。');
      return entry;
    });
  }

  registerWorkflowRequirement(task, workflowId, handoffId, source, delivery) {
    const previous = this.workflowRequirements(workflowId, task.input_version, source)[0];
    if (previous) return { requirement: previous, created: false };
    const requirementId = randomUUID();
    const inserted = this.db.prepare(`INSERT INTO workflow_requirements
      (requirement_id,workflow_id,input_version,source_event_id,anchor_handoff_id,text,note,delivery,source_receipt_id,created_at)
      SELECT ?,?,h.input_version,e.event_id,h.handoff_id,?,?,?,?,? FROM timeline_events e
      JOIN handoffs h ON h.project_id=e.project_id AND h.task_id=e.task_id
      WHERE e.event_id=? AND h.handoff_id=? AND h.project_id=? AND h.task_id=? AND h.input_version=?
        AND h.kind='assignment' AND h.purpose='workflow'`).run(requirementId, workflowId, source.text,
        source.note ?? null, delivery, source.sourceReceiptId ?? null, new Date().toISOString(),
        messageEventNumber(source.messageEventId), handoffId, task.project_id, task.task_id, task.input_version);
    if (!inserted.changes) throw new HubError(409, 'workflow_requirement_scope_changed', '原消息与工作流交办已变化。');
    this.addTimeline({ projectId: task.project_id, taskId: task.task_id, sender: 'user', handoffId,
      kind: 'workflow', inputVersion: task.input_version, summary: '已登记本轮补充要求。' });
    return { requirement: this.workflowRequirements(workflowId, task.input_version, source)[0], created: true };
  }

  workflowRequirements(workflowId, inputVersion, { handoffId = null, messageEventId } = {}) {
    const eventId = messageEventId === undefined ? null : messageEventNumber(messageEventId);
    return this.db.prepare(`SELECT w.*, d.handoff_id, d.delivered_at, d.included_receipt_id, h.recipient
      FROM workflow_requirements w
      LEFT JOIN workflow_requirement_deliveries d ON d.rowid=(
        SELECT delivery.rowid FROM workflow_requirement_deliveries delivery
        WHERE delivery.requirement_id=w.requirement_id AND (? IS NULL OR delivery.handoff_id=?)
        ORDER BY delivery.rowid DESC LIMIT 1
      )
      LEFT JOIN handoffs h ON h.handoff_id=d.handoff_id
      WHERE w.workflow_id=? AND w.input_version=? AND (? IS NULL OR d.handoff_id=?)
        AND (? IS NULL OR w.source_event_id=?)
      ORDER BY w.rowid`).all(handoffId, handoffId, workflowId, inputVersion, handoffId, handoffId, eventId, eventId)
      .map(requirementView);
  }

  bindWorkflowRequirements(workflowId, item, { fromHandoffId = null, requirementIds = [] } = {}) {
    this.db.prepare(`INSERT INTO workflow_requirement_deliveries (requirement_id,handoff_id)
      SELECT w.requirement_id, ? FROM workflow_requirements w
      LEFT JOIN workflow_requirement_deliveries previous ON previous.rowid=(
        SELECT d.rowid FROM workflow_requirement_deliveries d WHERE d.requirement_id=w.requirement_id
        ORDER BY d.rowid DESC LIMIT 1
      )
      LEFT JOIN handoff_receipts receipt ON receipt.handoff_id=previous.handoff_id
      WHERE w.workflow_id=? AND w.input_version=? AND (
        w.requirement_id IN (SELECT value FROM json_each(?)) OR previous.handoff_id IS NULL
        OR (previous.handoff_id=? AND previous.included_receipt_id IS NULL
          AND (previous.delivered_at IS NULL OR receipt.handoff_id IS NULL))
      ) ON CONFLICT(requirement_id,handoff_id) DO NOTHING`)
      .run(item.handoff_id, workflowId, item.input_version, JSON.stringify(requirementIds), fromHandoffId);
  }

  workflowRequirementReports(item) {
    const rows = this.db.prepare(`SELECT w.requirement_id,w.source_receipt_id,r.handoff_id,h.step,r.body
      FROM workflow_requirement_deliveries d JOIN workflow_requirements w USING(requirement_id)
      JOIN handoff_receipts r ON (CASE WHEN json_valid(r.body) THEN json_extract(r.body,'$.receiptId') END)=w.source_receipt_id
      JOIN handoffs h ON h.handoff_id=r.handoff_id
      WHERE d.handoff_id=? AND h.project_id=? AND h.task_id=? AND r.input_version=? AND h.purpose='workflow'`)
      .all(item.handoff_id, item.project_id, item.task_id, item.input_version);
    return new Map(rows.map(row => {
      const envelope = JSON.parse(row.body);
      return [row.requirement_id, { receiptId: row.source_receipt_id, handoffId: row.handoff_id,
        step: row.step, outcome: envelope.outcome, result: envelope.result,
        evidenceIds: Array.isArray(envelope.evidenceIds) ? envelope.evidenceIds : [] }];
    }));
  }

  handoffRequirements(item) {
    const requirements = this.db.prepare(`SELECT w.*,d.delivered_at,d.included_receipt_id,d.handoff_id,h.recipient
      FROM workflow_requirements w JOIN workflow_requirement_deliveries d USING(requirement_id)
      JOIN handoffs h ON h.handoff_id=d.handoff_id
      WHERE d.handoff_id=? ORDER BY w.rowid`).all(item.handoff_id).map(requirementView);
    if (!requirements.some(requirement => requirement.sourceReceiptId)) return requirements;
    const reports = this.workflowRequirementReports(item);
    return requirements.map(requirement => {
      const report = reports.get(requirement.requirementId);
      return report ? { ...requirement, sourceReport: { ...report,
        evidence: report.evidenceIds.map(id => this.evidenceRef(item.project_id, id)) } } : requirement;
    });
  }

  handoffRequirementContext(item, claimId) {
    const deliver = () => {
      const update = this.db.prepare(`UPDATE workflow_requirement_deliveries
        SET delivered_claim_id=?,delivered_at=COALESCE(delivered_at,?)
        WHERE handoff_id=? AND included_receipt_id IS NULL AND delivered_claim_id IS NOT ?
          AND EXISTS (SELECT 1 FROM handoffs h WHERE h.handoff_id=? AND h.claim_id=?
            AND h.status IN ('claimed','pause_requested'))`)
        .run(claimId, new Date().toISOString(), item.handoff_id, claimId, item.handoff_id, claimId);
      if (update.changes) this.addTimeline({ projectId: item.project_id, taskId: item.task_id, sender: item.recipient,
        handoffId: item.handoff_id, kind: 'workflow', inputVersion: item.input_version, summary: '本棒已读取补充要求。' });
      return {
        requirements: this.handoffRequirements(item),
        requirementInstructions: '请在工作中核对本棒补充要求。提交完成回执时，将已纳入本次交付的 requirementId 填入 result.workflowRequirementIds 数组。',
      };
    };
    if (!this.db.prepare('SELECT 1 FROM workflow_requirement_deliveries WHERE handoff_id=? LIMIT 1').get(item.handoff_id)) {
      return {};
    }
    return this.pendingTimelineChanges === null ? this.transaction(deliver) : deliver();
  }

  completeWorkflowRequirements(item, claimId, receiptId, outcome, result) {
    const ids = result?.workflowRequirementIds;
    if (!['complete', 'no_objections'].includes(outcome) || ids === undefined) return;
    const requirements = uniqueIds(ids, 'workflowRequirementIds');
    const update = this.db.prepare(`UPDATE workflow_requirement_deliveries SET included_receipt_id=?
      WHERE requirement_id=? AND handoff_id=? AND delivered_claim_id=? AND delivered_at IS NOT NULL
        AND included_receipt_id IS NULL`);
    for (const requirementId of requirements) {
      if (!update.run(receiptId, requirementId, item.handoff_id, claimId).changes) {
        throw new HubError(409, 'workflow_requirement_not_delivered', '回执只可确认本次领取已读取的工作流要求。');
      }
    }
  }

  lastCompletedAssistant(task, actor) {
    const receipt = this.db.prepare(`
      SELECT h.recipient FROM handoffs h JOIN handoff_receipts r USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=?
        AND h.kind='assignment' AND h.status='completed' AND r.input_version=h.input_version
        AND (?<>'workflow' OR h.purpose='workflow')
        AND (h.visible=1 OR ?='user' OR h.sender=? OR h.recipient=?)
      ORDER BY r.submitted_at DESC,r.rowid DESC LIMIT 1
    `).get(task.project_id, task.task_id, task.input_version, task.mode, actor, actor, actor);
    return receipt?.recipient;
  }

  awaitingTeamReply(row) {
    return this.teamActivity(row, true, true).awaitingTeamReply === true;
  }

  teamActivity(row, waiting, discussionOnly = false) {
    // Activity follows the last actual assignment, never an unrelated historical batch.
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='team_discussions'").get()) return {};
    const last = this.db.prepare(`SELECT a.batch_id, d.batch_id AS discussion, d.launched_batch_id, h.status
      FROM team_assignments a JOIN handoffs h USING(handoff_id)
      LEFT JOIN team_discussions d USING(batch_id)
      WHERE a.current=1 AND h.handoff_id=(SELECT handoff_id FROM handoffs
        WHERE project_id=? AND task_id=? AND input_version=? AND kind='assignment' ORDER BY rowid DESC LIMIT 1)`)
      .get(row.project_id, row.task_id, row.input_version);
    if (!last) return !discussionOnly && this.delegation ? deliveryBadge(this.db,row) : {};
    if (discussionOnly && !last.discussion) return {};
    if (last.discussion) {
      if (last.launched_batch_id) return {};
      if (last.status === 'completed') return waiting ? { awaitingTeamReply:true } : {};
      if (['queued','claimed'].includes(last.status)) return { teamActivity:'讨论中' };
      return {};
    }
    const items = this.db.prepare(`SELECT a.coordinator,h.status,o.state AS dispatch FROM team_assignments a
      JOIN handoffs h USING(handoff_id) LEFT JOIN outbox o USING(handoff_id) WHERE a.current=1 AND batch_id=?`).all(last.batch_id);
    const roles = items.filter(item => !item.coordinator);
    const done = roles.filter(item => item.status === 'completed').length;
    if (!roles.length || items.every(item => ['cancelled','superseded'].includes(item.status))) return {};
    if (items.every(item => item.status === 'completed')) return { teamActivity:items.some(item => item.coordinator) ? '已汇总' : '已交齐' };
    if (items.some(item => !['queued','claimed','completed'].includes(item.status) ||
        ['failed','reconciling','budget_paused','waiting_approval'].includes(item.dispatch))) return { teamActivity:'待处理' };
    return { teamActivity:done === roles.length ? '汇总中' : `已交付 ${done}/${roles.length}` };
  }

  taskSummary(row, actor) {
    const relevant = this.db.prepare(`
      SELECT sender, recipient, status, visible, handoff_id, request_id FROM handoffs
      WHERE project_id = ? AND task_id = ? AND input_version = ? AND kind = 'assignment'
    `).all(row.project_id, row.task_id, row.input_version);
    const participating = new Set([row.initiator, row.current_owner]);
    for (const handoff of relevant) {
      if (handoff.visible || actor === 'user' || handoff.sender === actor || handoff.recipient === actor) {
        participating.add(handoff.sender);
        participating.add(handoff.recipient);
      }
    }
    const projectedStatuses = {
      active: relevant.some(handoff => ['claimed', 'pause_requested'].includes(handoff.status)) ? 'in_progress' : 'queued',
      pause_requested: 'pausing',
      needs_review: 'needs_check',
      awaiting_decisions: 'needs_check',
    };
    const status = projectedStatuses[row.status] ?? row.status;
    const archived = row.archived_at || this.requireProject(row.project_id).archived_at;
    const dispatchIssues = actor === 'user' && !archived ? this.dispatchIssues(row) : [];
    // Only group the old, explicit "start on create" checks, never unrelated turns
    // or evidence from another version of the task.
    if (dispatchIssues.length && !row.goal && row.mode === 'daily') {
      const prefix = `task-launch-${hash(row.task_id)}-`;
      const initial = relevant.filter(h => h.sender === 'user' && h.request_id === prefix + h.recipient &&
        !['cancelled','superseded'].includes(h.status));
      for (const issue of dispatchIssues) {
        if (initial.length > 1 && initial.some(h => h.handoff_id === issue.handoffId)) {
          issue.readiness = {received:initial.filter(h => h.status === 'completed').length, total:initial.length};
        }
      }
    }
    const [dispatch] = dispatchIssues;
    const allowedActions = archived ? ['refresh', 'open_inbox'] : ['refresh', 'open_inbox', 'send_message', 'send_handoff'];
    let workflowDecisionQueuedHandoffs;
    let pendingHandoffDecisions;
    if (actor === 'user' && !archived) {
      pendingHandoffDecisions = this.db.prepare(`SELECT h.handoff_id AS handoffId,d.receipt_id AS receiptId,h.recipient AS member,
        substr(COALESCE(
          CASE WHEN json_type(r.body,'$.result.question')='text' THEN nullif(trim(json_extract(r.body,'$.result.question')),'') END,
          nullif(json_extract(r.preview,'$.handoffMessage'),?),
          CASE WHEN json_type(r.body,'$.result.body')='text' THEN nullif(trim(json_extract(r.body,'$.result.body')),'') END,
          CASE WHEN json_type(r.body,'$.result')='text' THEN nullif(trim(json_extract(r.body,'$.result')),'') END,
          json_extract(r.preview,'$.handoffMessage'),h.summary,'待回复的交办'),1,500) AS summary
        FROM handoffs h JOIN handoff_decisions d USING(handoff_id) JOIN handoff_receipts r USING(handoff_id)
        WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND d.resolution IS NULL
        ORDER BY r.submitted_at,r.rowid`).all(handoffMessage(null, null, 'decision'), row.project_id, row.task_id, row.input_version)
        .map(item => ({ ...item }));
      if (pendingHandoffDecisions.length) allowedActions.push('resolve_handoff_decision');
      allowedActions.push('quick_dispatch');
      if (row.mode === 'daily') allowedActions.push('start_workflow');
      if (['paused', 'needs_review'].includes(row.status)) allowedActions.push('resume');
      if (row.mode === 'workflow' && row.status === 'needs_review' && this.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_workflows'"
      ).get()) {
        const workflow = this.db.prepare(`SELECT status,step,roles,metadata FROM execution_workflows
          WHERE project_id=? AND task_id=?`).get(row.project_id, row.task_id);
        if (workflow && canReturnWorkflowToExecute({ ...JSON.parse(workflow.metadata), ...workflow })) {
          allowedActions.push('return_to_execute');
          const executeRecipient = JSON.parse(workflow.roles).execute;
          workflowDecisionQueuedHandoffs = this.workflowDecisionReplacements(row, executeRecipient).map(item => ({
            handoffId: item.handoff_id,
            summary: item.body.trim().replace(/\s+/g, ' ').slice(0, 160) || item.summary || '待执行交办',
          }));
        }
      }
      if (row.status === 'active') allowedActions.push('pause', 'expedite');
      allowedActions.push('replace_version', 'reassign');
      if (dispatchIssues.some(issue => issue.canRetry)) allowedActions.push('retry_dispatch');
      if (dispatchIssues.some(issue => issue.canRecover)) allowedActions.push('recover');
      if (dispatchIssues.some(issue => issue.canStartOnce)) allowedActions.push('start_once');
      if (row.status !== 'completed') allowedActions.push('reset_automatic_budget');
    }
    const latest = this.db.prepare(`
      SELECT e.summary FROM timeline_events e LEFT JOIN handoffs h ON h.handoff_id = e.handoff_id
      WHERE e.project_id = ? AND e.task_id = ? AND e.kind = 'receipt'
        AND (?<>'workflow' OR h.purpose='workflow')
        AND (COALESCE(e.input_version, h.input_version) IS NULL OR COALESCE(e.input_version, h.input_version) = ?)
      ORDER BY e.event_id DESC LIMIT 1
    `).get(row.project_id, row.task_id, row.mode, row.input_version);
    return {
      projectId: row.project_id,
      taskId: row.task_id,
      title: row.title,
      goal: row.goal,
      memberModels: JSON.parse(row.member_models),
      ...(row.member_efforts && row.member_efforts !== '{}' && { memberEfforts: JSON.parse(row.member_efforts) }),
      geminiSlot: row.gemini_slot,
      ...(actor==='user' && this.cloudRoute && {cloudRoute:this.cloudRoute(row)}),
      capturedGoals: [],
      supportsGoalCapture: false,
      mode: row.mode,
      status,
      initiator: row.initiator,
      currentOwner: row.status === 'completed' && row.current_owner === 'user'
        ? this.lastCompletedAssistant(row, actor) ?? row.current_owner : row.current_owner,
      resultRecipient: row.initiator,
      participants: [...ASSISTANTS, ...DESKTOP_MEMBERS].filter(member => participating.has(member)),
      currentVersion: row.input_version,
      ...(actor === 'user' && relevant.length && this.teamActivity(row, status === 'queued' && !relevant.some(h => h.status === 'queued'))),
      revision: row.revision,
      ...(row.archived_at && { archivedAt: row.archived_at }),
      allowedActions,
      ...(workflowDecisionQueuedHandoffs && { workflowDecisionQueuedHandoffs }),
      ...(pendingHandoffDecisions && { pendingHandoffDecisions }),
      updatedAt: row.updated_at,
      ...(latest && { latestOutcome: latest.summary }),
      ...(dispatch && { dispatch }),
      ...(actor==='user' && row.mode==='daily' && {soloScope:this.soloScope(row.project_id,row.task_id)}),
      ...(dispatchIssues.length > 1 && { dispatchIssues }),
    };
  }

  listTasks(projectId, actor = 'user', { archived = false } = {}) {
    this.requireProject(projectId, actor);
    const archivedFilter = actor === 'user' && archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL';
    return this.db.prepare(`SELECT * FROM tasks WHERE project_id = ? AND ${archivedFilter} ORDER BY created_at, task_id`)
      .all(projectId).map(row => this.taskSummary(row, actor));
  }

  getTask(projectId, taskId, actor = 'user') {
    return this.taskSummary(this.requireTask(projectId, taskId, actor), actor);
  }

  verifyVersion(task, expectedVersion, expectedRevision, actor = 'user') {
    if ((expectedVersion !== undefined && expectedVersion !== task.input_version)
      || (expectedRevision !== undefined && expectedRevision !== task.revision)) {
      throw new HubError(409, 'STALE_VERSION', 'The task changed before this operation', this.taskSummary(task, actor));
    }
  }

  publishEvidence(input) {
    return this.transaction(() => this.publishEvidenceInTransaction(input));
  }

  publishEvidenceInTransaction({
    projectId, taskId, inputVersion, id, name, bytes, mediaType = 'application/octet-stream',
  }) {
    this.requireTask(projectId, taskId, 'user', { active: true });
    requireId(inputVersion, 'inputVersion');
    requireId(id, 'evidence id');
    requireText(name, 'evidence name', 240);
    if (typeof mediaType !== 'string' || !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) {
      throw new HubError(400, 'INVALID_REQUEST', 'Invalid media type');
    }
    if (typeof bytes === 'string') bytes = Buffer.from(bytes, 'utf8');
    if (!(bytes instanceof Uint8Array) || bytes.length > 10 * 1024 * 1024) {
      throw new HubError(400, 'INVALID_REQUEST', 'Evidence must be bytes up to 10 MiB');
    }
    const digest = hash(bytes);
    const existing = this.db.prepare('SELECT * FROM evidence WHERE project_id = ? AND evidence_id = ?')
      .get(projectId, id);
    if (existing) {
      if (!sameScope(existing, projectId, taskId) || existing.input_version !== inputVersion
        || existing.name !== name || existing.media_type !== mediaType || existing.sha256 !== digest) {
        throw new HubError(409, 'EVIDENCE_CONFLICT', 'The evidence ID already identifies a different snapshot');
      }
      return evidenceRef(existing);
    }
    this.db.prepare(`
      INSERT INTO evidence (project_id, task_id, evidence_id, input_version, name, media_type, sha256, bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, taskId, id, inputVersion, name, mediaType, digest, bytes, new Date().toISOString());
    return this.evidenceRef(projectId, id);
  }

  evidenceRef(projectId, id) {
    const row = this.db.prepare(`
      SELECT project_id, task_id, evidence_id, name, media_type, input_version, sha256
      FROM evidence WHERE project_id = ? AND evidence_id = ?
    `).get(projectId, id);
    return row ? evidenceRef(row) : { id, name: id, mimeType: 'application/octet-stream', accessStatus: 'unavailable' };
  }

  evidence(projectId, evidenceId, actor = 'user', handoffId = null) {
    this.requireProject(projectId, actor);
    requireId(evidenceId, 'evidenceId');
    const row = this.db.prepare('SELECT * FROM evidence WHERE project_id = ? AND evidence_id = ?')
      .get(projectId, evidenceId);
    if (!row) throw new HubError(404, 'EVIDENCE_NOT_FOUND', 'Evidence not found');
    if (actor !== 'user') {
      const handoff = this.db.prepare(`
        SELECT h.* FROM handoffs h JOIN tasks t USING (project_id, task_id)
        WHERE h.project_id = ? AND h.handoff_id = ? AND h.recipient = ?
          AND t.archived_at IS NULL AND h.input_version = t.input_version AND h.status IN ('claimed', 'pause_requested')
      `).get(projectId, handoffId, actor);
      const fromDecision = handoff && this.db.prepare(`SELECT 1 FROM handoff_decisions d
        JOIN handoff_receipts r ON r.handoff_id=d.handoff_id JOIN json_each(r.body,'$.evidenceIds') e
        WHERE d.next_handoff_id=? AND e.value=?`).get(handoffId,evidenceId);
      const sameVersion = sameScope(handoff, projectId, row.task_id) && handoff.input_version === row.input_version;
      const ownCapture = sameVersion && this.db.prepare(`SELECT 1 FROM operations WHERE project_id=? AND actor=?
        AND json_extract(response,'$.handoffId')=? AND (
          (kind='local:browser_page' AND json_extract(response,'$.evidenceId')=?) OR
          (kind='submit_evidence' AND json_extract(response,'$.id')=?)) LIMIT 1`)
        .get(projectId, actor, handoffId, evidenceId, evidenceId);
      const fromHandoff = sameVersion && (JSON.parse(handoff.evidence_ids).includes(evidenceId) || fromDecision);
      const fromWorkflowReport = sameVersion && !fromHandoff && handoff.purpose === 'workflow'
        && this.workflowRequirementReports(handoff).values().some(report => report.evidenceIds.includes(evidenceId));
      if (!fromHandoff && !fromWorkflowReport && !ownCapture) {
        throw new HubError(403, 'FORBIDDEN', 'Evidence is outside this member’s current claim');
      }
    }
    return {
      ...evidenceRef(row),
      projectId,
      taskId: row.task_id,
      inputVersion: row.input_version,
      mediaType: row.media_type,
      bytes: Buffer.from(row.bytes),
      createdAt: row.created_at,
    };
  }

  addTimeline({
    projectId, taskId, sender, recipient = null, handoffId = null,
    summary, kind, status = 'info', inputVersion = null, activityPhase, activityDetail = null,
  }) {
    if (handoffId !== null) {
      const handoff = this.db.prepare('SELECT project_id, task_id, visible FROM handoffs WHERE handoff_id = ?')
        .get(handoffId);
      if (!sameScope(handoff, projectId, taskId)) {
        throw new HubError(400, 'INVALID_REQUEST', 'Timeline handoff belongs to a different task');
      }
      if (!handoff.visible && status !== 'tool_blocked') return null;
    }
    const result = this.db.prepare(`
      INSERT INTO timeline_events (project_id, task_id, sender, recipient, handoff_id, summary, kind, status, input_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, taskId, sender, recipient, handoffId, summary, kind, status, inputVersion, new Date().toISOString());
    if (kind === 'status') {
      this.db.prepare('INSERT INTO timeline_activity (event_id, phase, detail) VALUES (?, ?, ?)')
        .run(result.lastInsertRowid, activityPhase, activityDetail);
    }
    const key = JSON.stringify([projectId, taskId]);
    if (this.pendingTimelineChanges) this.pendingTimelineChanges.add(key);
    else this.publishTimelineChange(key);
    return String(result.lastInsertRowid);
  }

  timeline(projectId, taskId, actor = 'user', { after = 0, limit = -1 } = {}) {
    const task = this.requireTask(projectId, taskId, actor);
    const rows = this.db.prepare(`
      SELECT e.event_id, e.sender, CASE WHEN q.request_id IS NOT NULL THEN h.recipient ELSE e.recipient END AS recipient,
        COALESCE(e.handoff_id,h.handoff_id) AS handoff_id, e.summary, e.kind, q.request_id AS quick_dispatch,
        h.kind AS handoff_kind, h.purpose AS handoff_purpose,
        CASE WHEN q.request_id IS NOT NULL AND ${MERGEABLE_DAILY_ASSIGNMENT} THEN 1 ELSE 0 END AS quick_can_merge,
        CASE WHEN e.kind='handoff' AND h.purpose='workflow' THEN h.step END AS workflow_stage,
        CASE WHEN e.kind = 'handoff' OR q.request_id IS NOT NULL THEN COALESCE(h.status, e.status) ELSE e.status END AS status,
        COALESCE(e.input_version, h.input_version) AS input_version, e.created_at, a.phase, a.detail,
        r.preview AS receipt_preview,
        CASE WHEN ?='user' AND r.deliver_to='user' AND h.purpose='daily' AND json_valid(r.body)
          AND json_type(r.body,'$.result.body')='text' THEN length(json_extract(r.body,'$.result.body')) END AS receipt_length,
        CASE WHEN ?='user' AND h.purpose='daily' AND h.recipient IN ('workbuddy','workbuddy-intl') AND json_valid(r.body)
          THEN json_extract(r.body,'$.result.body') END AS desktop_reply,
        w.requirement_id, d.handoff_id AS requirement_handoff_id,
        d.delivered_at, d.included_receipt_id, stash.deferred_message_id
      FROM timeline_events e LEFT JOIN operations q ON e.kind='message' AND e.sender='user'
        AND q.actor='user' AND q.kind='quick_dispatch' AND q.project_id=e.project_id
        AND json_extract(q.response,'$.eventId')=CAST(e.event_id AS TEXT)
      LEFT JOIN handoffs h ON h.handoff_id=COALESCE(e.handoff_id,json_extract(q.response,'$.handoffId'))
        AND h.project_id=e.project_id AND h.task_id=e.task_id
      LEFT JOIN outbox o ON o.handoff_id=h.handoff_id
      LEFT JOIN timeline_activity a ON a.event_id = e.event_id
      LEFT JOIN handoff_receipts r ON r.handoff_id=e.handoff_id AND e.kind='receipt' AND h.visible=1
      LEFT JOIN workflow_requirements w ON ?='user' AND e.kind='message' AND w.rowid=(
        SELECT w2.rowid FROM workflow_requirements w2 WHERE w2.source_event_id=e.event_id
          AND EXISTS (SELECT 1 FROM handoffs anchor WHERE anchor.handoff_id=w2.anchor_handoff_id
            AND anchor.project_id=e.project_id AND anchor.task_id=e.task_id)
        ORDER BY w2.rowid DESC LIMIT 1
      )
      LEFT JOIN workflow_requirement_deliveries d ON d.rowid=(
        SELECT delivery.rowid FROM workflow_requirement_deliveries delivery WHERE delivery.requirement_id=w.requirement_id
        ORDER BY delivery.rowid DESC LIMIT 1
      )
      LEFT JOIN workflow_deferred_messages stash ON ?='user' AND e.kind='message' AND stash.rowid=(
        SELECT stash2.rowid FROM workflow_deferred_messages stash2 WHERE stash2.source_event_id=e.event_id
        ORDER BY stash2.rowid DESC LIMIT 1
      )
      WHERE e.project_id = ? AND e.task_id = ? AND e.event_id > ?
        AND (? = 'user' OR h.visible IS NOT 0 OR e.status <> 'tool_blocked') ORDER BY e.event_id LIMIT ?
    `).all(actor, actor, actor, actor, projectId, taskId, after, actor, limit);
    return rows.map(row => ({
      eventId: String(row.event_id),
      projectId,
      taskId,
      ...(row.handoff_id && { handoffId: row.handoff_id }),
      eventType: row.kind,
      ...(actor === 'user' && !task.archived_at && row.quick_dispatch && row.input_version === task.input_version &&
        canWithdrawDailyHandoff(row.handoff_kind, row.handoff_purpose, row.sender, row.status) && { canWithdraw: true }),
      ...(actor === 'user' && row.quick_dispatch && row.handoff_id && { quickDispatch: {
        handoffId: row.handoff_id, recipient: row.recipient, status: row.status,
        canMerge: !task.archived_at && row.input_version === task.input_version && Boolean(row.quick_can_merge),
      } }),
      ...(row.requirement_id && { workflowRequirement: {
        requirementId: row.requirement_id, status: requirementStatus(row),
        ...(row.requirement_handoff_id && { handoffId: row.requirement_handoff_id }),
      } }),
      ...(row.deferred_message_id && { deferredMessageId: row.deferred_message_id }),
      ...(row.workflow_stage && { workflowStage: row.workflow_stage }),
      sender: row.sender,
      ...(row.recipient && (row.kind === 'receipt' ? { deliverTo: row.recipient } : { recipient: row.recipient })),
      summary: typeof row.desktop_reply === 'string' ? row.desktop_reply : row.summary,
      ...(row.receipt_preview && { receiptPreview: { ...JSON.parse(row.receipt_preview),
        ...(row.receipt_length>0 && {bodyLength:row.receipt_length}) } }),
      status: row.status,
      ...(row.phase && { activityPhase: row.phase }),
      ...(row.detail && { activityDetail: row.detail }),
      ...(row.input_version && { inputVersion: row.input_version }),
      ...(row.input_version && row.input_version !== task.input_version && { isSupersededVersion: true }),
      ...(row.kind === 'message' && row.summary.includes('@') && { containsLiteralAt: true }),
      createdAt: row.created_at,
    }));
  }

  inbox(projectId, recipient, actor = 'user', { taskId = null } = {}) {
    const project = this.requireProject(projectId, actor);
    if (recipient === 'user') {
      if (actor !== 'user') throw new HubError(403, 'FORBIDDEN', 'Only the operator can open the operator inbox');
      return this.operatorInbox(projectId, { taskId, includeArchived: Boolean(project.archived_at) });
    }
    const bridgeHistory = isDesktopMember(recipient) && actor === 'user' && taskId &&
      (this.workBuddyPaired?.(projectId, recipient) === true ||
        this.db.prepare('SELECT 1 FROM handoffs WHERE project_id=? AND task_id=? AND recipient=? LIMIT 1').get(projectId, taskId, recipient));
    if (!bridgeHistory && !ASSISTANTS.includes(recipient)) throw new HubError(404, 'INBOX_NOT_FOUND', 'Member inbox not found');
    if (!bridgeHistory && !this.projectMembers(projectId).includes(recipient)) {
      throw new HubError(403, 'FORBIDDEN', 'This member cannot access this project');
    }
    if (actor !== 'user' && actor !== recipient) {
      throw new HubError(403, 'FORBIDDEN', 'This member cannot open another member’s inbox');
    }
    // The operator can inspect incoming returns alongside the member's assignments.
    // Native assistant queues retain their original assignment-only contract.
    const clauses = ['h.project_id = ?', '(h.recipient = ? OR (? AND r.deliver_to = ?))', '(t.archived_at IS NULL OR ?)'];
    const params = [projectId, recipient, Number(actor === 'user'), recipient, Number(actor === 'user' && Boolean(project.archived_at))];
    if (taskId) {
      clauses.push('h.task_id = ?');
      params.push(taskId);
    }
    return this.db.prepare(`
      SELECT h.*, t.title AS task_title, ${receiptColumns} FROM handoffs h JOIN tasks t USING (project_id, task_id)
      LEFT JOIN handoff_receipts r USING (handoff_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY ${actor === 'user' ? 'julianday(COALESCE(r.submitted_at, h.created_at)) DESC, h.handoff_id' : 'h.seq'}
    `).all(...params).map(row => ({
      ...this.handoffSummary(row),
      assignedTo: row.recipient, recipient,
      ...(row.receipt_at && { submittedAt: row.receipt_at, deliverTo: row.receipt_recipient, receiptPreview: inboxReceiptPreview(row) }),
      ...(row.recipient !== recipient && { kind: 'notice' }),
      taskTitle: row.task_title,
      evidenceCount: JSON.parse(row.evidence_ids).length,
      hasAccess: true,
    }));
  }

  /**
   * 操作者「我的收件箱」：所有已经提交回执、等待操作者核对的交接。
   * 只在当前项目（可选当前事项）范围内返回，避免跨项目/跨事项串扰。
   */
  operatorInbox(projectId, { taskId = null, includeArchived = false } = {}) {
    const clauses = ['h.project_id = ?', "r.deliver_to = 'user'", '(t.archived_at IS NULL OR ?)'];
    const params = [projectId, Number(includeArchived)];
    if (taskId) {
      clauses.push('h.task_id = ?');
      params.push(taskId);
    }
    return this.db.prepare(`
      SELECT h.*, t.title AS task_title, ${receiptColumns}
      FROM handoffs h
      JOIN tasks t USING (project_id, task_id)
      JOIN handoff_receipts r USING (handoff_id)
      WHERE ${clauses.join(' AND ')}
      ORDER BY julianday(r.submitted_at) DESC, h.handoff_id
    `).all(...params).map(row => ({
      ...this.handoffSummary(row),
      assignedTo: row.recipient, submittedAt: row.receipt_at, deliverTo: row.receipt_recipient,
      receiptPreview: inboxReceiptPreview(row),
      recipient: 'user',
      kind: 'notice',
      status: 'completed',
      taskTitle: row.task_title,
      evidenceCount: JSON.parse(row.evidence_ids).length,
      hasAccess: true,
    }));
  }

  handoffSummary(row) {
    return {
      projectId: row.project_id,
      taskId: row.task_id,
      handoffId: row.handoff_id,
      sender: row.sender,
      recipient: row.recipient,
      sequence: row.seq,
      kind: row.kind,
      purpose: row.purpose,
      ...(row.step && { step: row.step }),
      status: row.status,
      inputVersion: row.input_version,
      requestedModel: typeof row.requested_model === 'string' ? row.requested_model : null,
      createdAt: row.created_at,
    };
  }

  handoff(projectId, recipient, handoffId, actor = 'user', { taskId = null } = {}) {
    this.requireProject(projectId, actor);
    requireId(handoffId, 'handoffId');
    let row;
    if (recipient === 'user') {
      if (actor !== 'user') throw new HubError(403, 'FORBIDDEN', 'Only the operator can open the operator inbox');
      row = this.db.prepare(`SELECT h.* FROM handoffs h JOIN handoff_receipts r USING (handoff_id)
        WHERE h.project_id = ? AND h.handoff_id = ?`).get(projectId, handoffId);
    } else {
      row = this.db.prepare(`SELECT h.* FROM handoffs h LEFT JOIN handoff_receipts r USING(handoff_id)
        WHERE h.project_id=? AND h.handoff_id=? AND (h.recipient=? OR (? AND r.deliver_to=?))`)
        .get(projectId, handoffId, recipient, Number(actor === 'user'), recipient);
    }
    if (!row) throw new HubError(404, 'HANDOFF_NOT_FOUND', 'Handoff not found');
    if (actor !== 'user') this.requireTask(projectId, row.task_id, actor);
    if (recipient === 'user') {
      const delivered = this.db.prepare('SELECT deliver_to FROM handoff_receipts WHERE handoff_id = ?').get(handoffId);
      if (!delivered || delivered.deliver_to !== 'user') {
        throw new HubError(404, 'HANDOFF_NOT_FOUND', 'This receipt is not waiting for the operator');
      }
    }
    if (taskId && row.task_id !== taskId) throw new HubError(404, 'HANDOFF_NOT_FOUND', 'Handoff not found in this task');
    if (recipient !== 'user' && actor !== 'user' && actor !== row.recipient && actor !== row.sender) {
      throw new HubError(403, 'FORBIDDEN', 'This member cannot open this handoff');
    }
    const receipt = this.db.prepare(`SELECT r.*, ${receiptColumns} FROM handoff_receipts r JOIN handoffs h USING(handoff_id)
      WHERE r.handoff_id=?`).get(handoffId);
    let envelope = null;
    let receiptResult;
    let responseBody = receipt?.body;
    if (receipt) {
      try {
        envelope = JSON.parse(receipt.body);
        receiptResult = envelope?.result ?? envelope;
        responseBody = typeof receiptResult === 'string'
          ? receiptResult
          : typeof receiptResult?.body === 'string' ? receiptResult.body : JSON.stringify(receiptResult);
      } catch {
        receiptResult = receipt.body;
      }
    }
    const base = this.handoffSummary(row);
    const requirements = row.purpose === 'workflow' ? this.handoffRequirements(row) : [];
    return {
      ...base,
      assignedTo: row.recipient,
      ...(recipient !== row.recipient && { recipient, kind: 'notice' }),
      body: row.body,
      ...(requirements.length && { requirements }),
      evidence: JSON.parse(row.evidence_ids).map(id => {
        const ref = this.evidenceRef(projectId, id);
        const purpose = evidencePurpose(row.body, ref);
        return purpose ? { ...ref, summary: purpose } : ref;
      }),
      ...((receipt && (recipient === 'user' || ['user', row.recipient, receipt.deliver_to].includes(actor))) && {
        receipt: {
          ...inboxReceiptPreview({ ...row, ...receipt }),
          ...(envelope?.audit ?? {}),
          ...(envelope?.receiptId && { receiptId: envelope.receiptId }),
          ...(Array.isArray(envelope?.evidenceIds) && {
            evidenceIds: envelope.evidenceIds,
            evidence: envelope.evidenceIds.map(id => this.evidenceRef(projectId, id)),
          }),
          body: responseBody,
          result: receiptResult,
          deliverTo: receipt.deliver_to,
          submittedAt: receipt.submitted_at,
          verifiedVersion: receipt.input_version,
        },
      }),
    };
  }

  send(projectId, taskId, actor, body) {
    objectPayload(body);
    if (body.kind === 'quick_dispatch') {
      if (actor !== 'user') throw new HubError(403, 'FORBIDDEN', 'Quick dispatch requires an operator');
      return this.operation(projectId, actor, body.requestId, 'quick_dispatch', { taskId, body }, () => {
        if (typeof body.expectedVersion !== 'string' || !body.expectedVersion
          || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) {
          throw new HubError(428, 'task_snapshot_required', 'Quick dispatch requires the current task version and revision',
            this.getTask(projectId, taskId, actor));
        }
        const task = this.requireTask(projectId, taskId, actor, { active: true });
        this.verifyVersion(task, body.expectedVersion, body.expectedRevision, actor);
        if (body.captureToGoal !== undefined && body.captureToGoal !== false) {
          throw new HubError(400, 'GOAL_CAPTURE_UNSUPPORTED', 'This Hub does not support capturing messages as goals');
        }
        if (!ASSISTANTS.includes(body.recipient)) {
          throw new HubError(400, 'INVALID_REQUEST', 'Quick dispatch requires a project assistant');
        }
        if(body.recipient==='gemini') this.requireCloudAccount(task,body.expectedGeminiSlot);
        const text = requireText(body.text, 'quick dispatch text');
        const eventId = this.addTimeline({
          projectId, taskId, sender: actor, summary: text, kind: 'message', inputVersion: task.input_version,
        });
        const receipt = this.sendInTransaction(projectId, taskId, actor, {
          kind: 'assignment', requestId: body.requestId, recipient: body.recipient, body: text,
          summary: `已派办给${ASSISTANT_NAMES[body.recipient]}`, visibility: 'public',
          expectedVersion: body.expectedVersion, expectedRevision: body.expectedRevision,
          ...(body.requestedModel !== undefined ? { requestedModel: validateModelId(body.requestedModel) } : {}),
        });
        if (body.requestedEffort !== undefined) {
          normalizeMemberEfforts({ [body.recipient]: body.requestedEffort });
          this.db.prepare('UPDATE handoffs SET effort_override=? WHERE handoff_id=?')
            .run(body.requestedEffort ?? 'default', receipt.handoffId);
        }
        this.delegation?.registerTask(task, this.db.prepare('SELECT * FROM handoffs WHERE handoff_id=?').get(receipt.handoffId), body);
        return { ...receipt, eventId };
      });
    }
    return this.operation(projectId, actor, body.requestId, 'send', { taskId, body }, () => {
      if (body.purpose !== undefined || body.step !== undefined || body.automatic !== undefined) {
        throw new HubError(400, 'INVALID_REQUEST', 'Internal dispatch fields are not accepted');
      }
      const receipt = this.sendInTransaction(projectId, taskId, actor, body);
      if (actor === 'user' && body.kind === 'assignment') {
        this.delegation?.registerTask(this.requireTask(projectId,taskId,actor),
          this.db.prepare('SELECT * FROM handoffs WHERE handoff_id=?').get(receipt.handoffId), body);
      }
      return receipt;
    });
  }

  sendInTransaction(projectId, taskId, actor, body, { synthesizedWorkflowEvidence = false, desktopDelivery = false, sessionScope = 'shared' } = {}) {
    const task = this.requireTask(projectId, taskId, actor, { active: true });
    const { requestId, kind, recipient, summary = null, purpose = 'daily', step = null } = body;
    requireId(requestId, 'requestId');
    this.verifyVersion(task, body.expectedVersion ?? body.targetVersion, body.expectedRevision, actor);
    const sender = body.sender ?? actor;
    if (actor !== 'user' && actor !== sender) {
      throw new HubError(403, 'FORBIDDEN', 'A member must send from their own identity');
    }
    this.requireProject(projectId, sender);
    if (kind === 'group') {
      if (body.captureToGoal !== undefined && typeof body.captureToGoal !== 'boolean') {
        throw new HubError(400, 'INVALID_REQUEST', 'captureToGoal must be a boolean');
      }
      if (body.captureToGoal) {
        throw new HubError(400, 'GOAL_CAPTURE_UNSUPPORTED', 'This Hub does not support capturing messages as goals');
      }
      const message = requireText(body.text ?? body.body ?? summary, 'group text');
      const eventId = this.addTimeline({
        projectId, taskId, sender, summary: message, kind: 'message', inputVersion: task.input_version,
      });
      this.bumpTask(projectId, taskId);
      return { requestId, eventId, status: 'info', created: true };
    }
    if(kind==='assignment') this.requireDispatchAllowed(projectId,recipient);
    if(kind==='assignment' && recipient==='gemini' && actor==='user' && purpose==='daily')
      this.requireCloudAccount(task,body.expectedGeminiSlot);
    const workflowDesktop = desktopDelivery && synthesizedWorkflowEvidence && isDesktopMember(recipient) && purpose === 'workflow' && STAGES.includes(step);
    if (workflowDesktop && (this.canAssignWorkBuddyWorkflow?.(projectId, taskId, recipient) !== true || typeof this.registerWorkBuddyWorkflowHandoff !== 'function')) {
      throw new HubError(409, 'WORKBUDDY_WORKFLOW_UNAVAILABLE', ASSISTANT_NAMES[recipient] + ' 桌面岗位尚未就绪，请核对项目配对和事项执行权限。');
    }
    const dailyDesktop = actor === 'user' && isDesktopMember(recipient) && purpose === 'daily';
    if (!['notice', 'assignment'].includes(kind) || (!ASSISTANTS.includes(recipient) && !dailyDesktop && !workflowDesktop)) {
      throw new HubError(400, 'INVALID_REQUEST', 'Expected an assignment or notice to a project member');
    }
    if (dailyDesktop) {
      this.requireDesktopPairing(projectId, recipient);
      if (body.evidenceIds?.length) {
        throw new HubError(400, 'WORKBUDDY_INVALID_DISPATCH', 'WorkBuddy 日常派办仅接收事项文本。');
      }
    }
    this.requireProject(projectId, recipient);
    requireText(body.body, 'directed body');
    if (summary !== null) requireText(summary, 'public summary', 2000);
    const visibility = body.visibility ?? (summary === null ? 'direct' : 'public');
    if (!['private', 'direct', 'public'].includes(visibility) || visibility === 'public' && summary === null) {
      throw new HubError(400, 'INVALID_REQUEST', 'Public handoffs require a public summary');
    }
    const dependencies = uniqueIds(body.dependencies ?? [], 'dependency');
    const evidenceLimit = synthesizedWorkflowEvidence && actor === 'user' && purpose === 'workflow' ? Infinity : 100;
    const evidenceIds = uniqueIds(body.evidenceIds ?? [], 'evidence ID', evidenceLimit);
    for (const dependency of dependencies) {
      const row = this.db.prepare(`
        SELECT h.* FROM handoffs h JOIN tasks t USING (project_id, task_id)
        WHERE h.handoff_id = ? AND h.project_id = ? AND h.input_version = t.input_version
      `)
        .get(dependency, projectId);
      if (!row || row.kind !== 'assignment' || row.status === 'superseded'
        || !row.visible && actor !== 'user' && row.sender !== actor && row.recipient !== actor) {
        throw new HubError(409, 'INVALID_DEPENDENCY', 'Dependency is unavailable');
      }
    }
    for (const evidenceId of evidenceIds) {
      const row = this.db.prepare('SELECT * FROM evidence WHERE project_id = ? AND evidence_id = ?')
        .get(projectId, evidenceId);
      if (!sameScope(row, projectId, taskId) || row.input_version !== task.input_version) {
        throw new HubError(409, 'INVALID_EVIDENCE', 'Evidence must belong to the task’s current input version');
      }
      if (actor !== 'user' && body.purpose !== 'workflow') {
        const scopes = this.db.prepare(`
          SELECT evidence_ids FROM handoffs WHERE project_id = ? AND task_id = ? AND recipient = ?
            AND input_version = ? AND status IN ('claimed', 'pause_requested')
        `).all(projectId, taskId, actor, task.input_version);
        if (!scopes.some(claim => JSON.parse(claim.evidence_ids).includes(evidenceId))) {
          throw new HubError(403, 'FORBIDDEN', 'Cannot share evidence outside a current claim');
        }
      }
    }
    const handoffId = randomUUID();
    const requestedModel = kind === 'assignment' && body.requestedModel === undefined
      ? JSON.parse(task.member_models)[recipient] ?? null
      : validateMemberModel(recipient, body.requestedModel);
    const { seq } = this.db.prepare(`
      SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM handoffs WHERE project_id = ? AND recipient = ?
    `).get(projectId, recipient);
    const visible = visibility === 'public';
    const now = new Date().toISOString();
    const status = kind === 'assignment' ? 'queued' : 'info';
    this.db.prepare(`
      INSERT INTO handoffs (
        handoff_id, project_id, task_id, request_id, sender, recipient, kind, purpose, step, input_version,
        status, dependencies, visible, seq, body, summary, evidence_ids, requested_model, model_override, created_at, updated_at, session_scope
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      handoffId, projectId, taskId, requestId, sender, recipient, kind, purpose, step, task.input_version,
      status, JSON.stringify(dependencies), Number(visible), seq, body.body, visible ? summary : null,
      JSON.stringify(evidenceIds), requestedModel, Number(body.requestedModel !== undefined), now, now, sessionScope,
    );
    if (kind === 'assignment') {
      this.db.prepare(`
        INSERT INTO outbox (handoff_id, created_at, updated_at, automatic) VALUES (?, ?, ?, ?)
      `).run(handoffId, now, now, Number(body.automatic !== false));
      if (task.mode === 'daily' && !['paused', 'pause_requested', 'needs_review'].includes(task.status)) {
        const existingAssignment = this.db.prepare(`
          SELECT 1 FROM handoffs WHERE project_id = ? AND task_id = ? AND input_version = ?
            AND handoff_id <> ? AND status IN ('queued', 'claimed', 'pause_requested', 'reconciling') LIMIT 1
        `).get(projectId, taskId, task.input_version, handoffId);
        if (!existingAssignment) {
          this.db.prepare("UPDATE tasks SET current_owner = ?, status = 'active' WHERE project_id = ? AND task_id = ?")
            .run(recipient, projectId, taskId);
        }
      }
    }
    if (visible) this.addTimeline({
      projectId, taskId, sender, recipient, handoffId, summary,
      kind: 'handoff', status, inputVersion: task.input_version,
    });
    if (workflowDesktop) this.registerWorkBuddyWorkflowHandoff(projectId, taskId, handoffId, recipient);
    if (dailyDesktop && kind === 'assignment') this.registerWorkBuddyDailyHandoff(projectId, taskId, handoffId, recipient);
    this.bumpTask(projectId, taskId);
    return { requestId, handoffId, sequence: seq, status, inputVersion: task.input_version, created: true };
  }
}
