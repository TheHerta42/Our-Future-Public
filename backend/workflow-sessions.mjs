import { HubError } from './store.mjs';
import { STAGES, stageLabel } from './workflow.mjs';

export const SESSION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS execution_task_sessions (
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, member TEXT NOT NULL,
    provider TEXT NOT NULL, external_id TEXT NOT NULL, workspace_dir TEXT NOT NULL, native_project_id TEXT,
    created_at TEXT NOT NULL, model_override_active INTEGER, effort_override_active INTEGER NOT NULL DEFAULT 0,
    session_scope TEXT NOT NULL DEFAULT 'shared', pressure_tokens INTEGER, context_window INTEGER,
    PRIMARY KEY (project_id, task_id, member, session_scope), UNIQUE (provider, external_id),
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
  ) STRICT;
`;

// Called inside the same transaction as the other Hub migrations.
export function migrateSessionBindings(db) {
  const columns = db.prepare('PRAGMA table_info(execution_task_sessions)').all();
  if (columns.some(col => col.name === 'session_scope')) {
    if (!columns.some(col => col.name === 'effort_override_active')) {
      db.exec('ALTER TABLE execution_task_sessions ADD COLUMN effort_override_active INTEGER NOT NULL DEFAULT 0');
    }
    return;
  }
  const override = columns.some(col => col.name === 'model_override_active') ? 'model_override_active' : 'NULL';
  db.exec(`ALTER TABLE execution_task_sessions RENAME TO execution_legacy_sessions;
    ${SESSION_SCHEMA}
    INSERT INTO execution_task_sessions(project_id,task_id,member,provider,external_id,workspace_dir,
      native_project_id,created_at,model_override_active)
    SELECT project_id,task_id,member,provider,external_id,workspace_dir,native_project_id,created_at,${override}
    FROM execution_legacy_sessions;
    DROP TABLE execution_legacy_sessions;`);
}

export function sessionSettings({ sessionPolicy = 'stage', sessionGroups }) {
  if (!['stage','shared','custom'].includes(sessionPolicy)) {
    throw new HubError(400, 'INVALID_SESSION_POLICY', '请选择岗位独立、共享会话或自定义分组。');
  }
  if (sessionGroups !== undefined && (sessionPolicy !== 'custom' || !sessionGroups ||
      typeof sessionGroups !== 'object' || Array.isArray(sessionGroups) ||
      Object.entries(sessionGroups).some(([step, group]) => !STAGES.includes(step) || !STAGES.includes(group)))) {
    throw new HubError(400, 'INVALID_SESSION_GROUPS', '请在自定义分组中使用有效的岗位编号。');
  }
  return { sessionPolicy, ...(sessionPolicy === 'custom' && { sessionGroups: { ...sessionGroups } }) };
}

// Older workflows have no strategy. Their in-flight and returned steps must keep the original thread.
export function scopeFor(state, step) {
  if (!state?.sessionPolicy || state.sessionPolicy === 'shared') return 'shared';
  const group = state.sessionPolicy === 'custom' ? state.sessionGroups?.[step] ?? step : step;
  return `wf:${state.sessionEpoch ?? state.workflowId}:${group}:1`;
}

export function sessionDetails(state, member, scope) {
  if (scope === 'shared') return {};
  if (scope.startsWith('agent:')) return {roleName:scope.includes(':review:')?'协作审批':'对话分工',generation:1,currentRound:true};
  const [prefix, epoch, group, generation] = scope.split(':');
  const currentRound = !!state && epoch === (state.sessionEpoch ?? state.workflowId);
  const stages = currentRound ? STAGES.filter(step => state.roles[step] === member &&
    scopeFor(state, step) === `${prefix}:${epoch}:${group}:1`) : [];
  return { currentRound, stages, generation: Number(generation), roundId: epoch };
}

export function scopeTitle(state, member, scope, step) {
  if (scope === 'shared') return '';
  if (scope.startsWith('agent:')) return '对话分工';
  const { stages, generation } = sessionDetails(state, member, scope);
  const label = stages.map(stageLabel).join(' / ') || stageLabel(step);
  return `${label}${generation > 1 ? ' · 续 ' + generation : ''}`;
}

// Only advance at an assignment boundary with a durable receipt. Never abandon a paused turn,
// an uncertain start, a retry, or a client that does not report native context measurements.
export function prepareSession(db, item) {
  const scope = item.session_scope;
  if (scope === 'shared' || scope.startsWith('agent:') || item.claimed_at ||
      db.prepare('SELECT 1 FROM execution_runs WHERE handoff_id=?').get(item.handoff_id)) return scope;
  const base = scope.slice(0, scope.lastIndexOf(':') + 1);
  const prior = db.prepare(`SELECT session_scope,pressure_tokens,context_window FROM execution_task_sessions
    WHERE project_id=? AND task_id=? AND member=? AND session_scope GLOB ?
    ORDER BY rowid DESC LIMIT 1`).get(item.project_id, item.task_id, item.recipient, base + '*');
  if (!prior) return scope;
  let target = prior.session_scope;
  if (prior.context_window > 0 && prior.pressure_tokens >= 0.85 * prior.context_window) {
    const last = db.prepare(`SELECT h.status,h.visible,r.preview FROM handoffs h LEFT JOIN handoff_receipts r USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND h.recipient=? AND h.session_scope=?
      AND EXISTS (SELECT 1 FROM execution_runs x WHERE x.handoff_id=h.handoff_id)
      ORDER BY h.rowid DESC LIMIT 1`)
      .get(item.project_id, item.task_id, item.input_version, item.recipient, target);
    if (last?.status === 'completed' && last.visible && last.preview) target = base + (Number(target.slice(base.length)) + 1);
  }
  if (target !== scope) db.prepare('UPDATE handoffs SET session_scope=? WHERE handoff_id=?').run(target, item.handoff_id);
  return target;
}

export function sessionContinuation(db, item) {
  if (item.session_scope === 'shared' || (item.purpose !== 'workflow' && !item.session_scope.startsWith('team:'))) return null;
  const base = item.session_scope.slice(0, item.session_scope.lastIndexOf(':') + 1);
  const generation = Number(item.session_scope.slice(base.length));
  if (generation < 2) return null;
  if (db.prepare(`SELECT 1 FROM handoffs WHERE project_id=? AND task_id=? AND recipient=? AND session_scope=?
    AND status='completed' AND handoff_id<>? LIMIT 1`)
    .get(item.project_id, item.task_id, item.recipient, item.session_scope, item.handoff_id)) return null;
  const prior = db.prepare(`SELECT h.step, r.preview FROM handoffs h JOIN handoff_receipts r USING(handoff_id)
    WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND h.recipient=? AND h.session_scope=?
      AND h.visible=1 AND h.status='completed' ORDER BY h.rowid DESC LIMIT 1`)
    .get(item.project_id, item.task_id, item.input_version, item.recipient, base + (generation - 1));
  if (!prior?.preview) return null;
  const { receiptId, handoffMessage, outcome } = JSON.parse(prior.preview);
  return { sessionHandoff: { reason: 'context_pressure', previousStep: prior.step, receiptId, outcome,
    summary: handoffMessage?.slice(0, 1000), instruction: '已切换到新会话。以当前任务版本、验收项和交接证据为准。' } };
}
