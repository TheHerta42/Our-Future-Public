// Only a reservation from the server may grant simultaneous turns. A separate
// native thread per role and a read-only tool set are prerequisites for Codex.
export function assignmentTeam(db, item) {
  if (!item?.session_scope?.startsWith('team:')) return null;
  const role = db.prepare(`SELECT a.batch_id AS batchId,role_id AS roleId,name,coordinator,parallelism,effort,b.read_only,
    d.batch_id IS NOT NULL AS discussion FROM team_assignments a JOIN team_batches b USING(batch_id)
    LEFT JOIN team_discussions d USING(batch_id) WHERE handoff_id=?`).get(item.handoff_id);
  if (!role) throw new Error('专业交办缺少职位记录，未派发。');
  const { read_only, discussion, ...seat } = role;
  return { ...seat, coordinator: Boolean(role.coordinator), ...(read_only && { readOnly: true }),
    ...(discussion && { discussion: true }) };
}

// Check both SQLite reservations (including unclaimed and reconciling jobs)
// and live adapters still shutting down after the receipt has been accepted.
export function canScheduleTeam(item, team, active, allowParallel) {
  let parallel = 0;
  for (const other of active) {
    // A browser account owns a separate session and its own lock. Missing slot information is exclusive.
    const distinctBrowsers = item.recipient === 'gemini' && other.member === 'gemini' &&
      ['chrome','edge'].includes(item.cloud_slot) && ['chrome','edge'].includes(other.cloudSlot) &&
      item.cloud_slot !== other.cloudSlot;
    const sameMember = item.recipient === other.member && !distinctBrowsers;
    const sameProject = item.project_id === other.projectId;
    const sameTask = sameProject && item.task_id === other.taskId;
    const sameBatch = team && sameTask && team.batchId === other.team?.batchId;
    if (sameBatch) {
      if (team.coordinator || other.team.coordinator || team.roleId === other.team.roleId) return false;
      if (sameMember && (!allowParallel || item.recipient !== 'codex')) return false;
      if (++parallel >= team.parallelism) return false;
    } else if (sameMember || (sameTask && (team || other.team)) ||
        (sameProject && (team?.coordinator || other.team?.coordinator))) return false;
  }
  return true;
}

export function canReserve(db, item, { exceptRun = null, allowParallel = true } = {}) {
  const team = assignmentTeam(db, item);
  const active = db.prepare(`SELECT h.project_id AS projectId,h.task_id AS taskId,h.recipient AS member,
      json_extract(r.metadata,'$.cloudSlot') AS cloudSlot,a.batch_id,a.coordinator,a.role_id
    FROM execution_runs r JOIN handoffs h USING(handoff_id)
    LEFT JOIN team_assignments a USING(handoff_id)
    WHERE h.project_id=? AND r.ended_at IS NULL AND (? IS NULL OR r.run_id<>?)
      AND r.state IN ('starting','running','closing','reconciling','waiting_approval')`)
    .all(item.project_id, exceptRun, exceptRun)
    .map(row => ({ ...row, team: row.batch_id && {
      batchId: row.batch_id, roleId: row.role_id, coordinator: Boolean(row.coordinator),
    } }));
  return canScheduleTeam(item, team, active, allowParallel);
}

export function teamSessionDetails(db, projectId, taskId, member, scope) {
  const role = db.prepare(`SELECT a.name,a.coordinator,a.role_id FROM team_assignments a
    JOIN handoffs h USING(handoff_id)
    WHERE h.project_id=? AND h.task_id=? AND h.recipient=? AND h.session_scope=?
    ORDER BY h.rowid DESC LIMIT 1`).get(projectId, taskId, member, scope);
  const generation = Number(scope.slice(scope.lastIndexOf(':') + 1));
  if (!role) return { roleName: '专业协作', generation };
  const latest = db.prepare(`SELECT h.session_scope FROM team_assignments a JOIN handoffs h USING(handoff_id)
    JOIN execution_runs r USING(handoff_id) WHERE h.project_id=? AND h.task_id=? AND a.role_id=?
      AND h.recipient=? AND a.coordinator=? ORDER BY h.rowid DESC LIMIT 1`)
    .get(projectId, taskId, role.role_id, member, role.coordinator);
  return { roleName: role.name, coordinator: Boolean(role.coordinator), generation,
    currentRound: !latest || latest.session_scope === scope };
}
