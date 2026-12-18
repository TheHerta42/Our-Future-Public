import { HubError } from './store.mjs';

// Never pass raw provider errors (paths, diagnostic payloads, etc.) to the client.
const failureReasons = new Map([
  ['provider_native_project_required', '原生项目关联失效。请在「助手项目关联」中核对项目目录，重新关联对应的原生项目后再试。'],
  ['provider_authentication_required', '助手需要登录。请在本机客户端登录后再试。'],
  ['provider_executable_or_workspace_missing', '请检查本机助手和已关联的项目目录是否仍可用。'],
  ['provider_session_resume_unsupported', '当前连接不支持续接此会话，请检查助手的原生会话配置。'],
  ['provider_task_permissions_unsupported', '当前助手无法按事项授权运行，请选择支持这些权限的助手。'],
  ['provider_rate_limited', '助手暂时限流，请稍后重试或调低并发上限。'],
  ['provider_quota_exhausted', '助手的可用额度不足，请检查额度或换一位助手。'],
  ['model_unavailable', '当前模型不可用，请刷新模型列表并重新选择。'],
]);

export function teamFailureDetail(db, handoffId) {
  const failed = db.prepare("SELECT last_error FROM outbox WHERE handoff_id=? AND state='failed'").get(handoffId);
  if (failed) return failureReasons.get(failed.last_error) ?? '派发未完成，请在事项的派发状态中查看原因。';
}

// Inspect *all* seats including old assignments. An earlier claim is not safe to
// forget just because a replacement has not been picked up yet.
function recoverable(db, batchId) {
  if (typeof batchId !== 'string' || !batchId) return;
  const rows = db.prepare(`SELECT b.project_id,b.task_id,b.input_version,a.handoff_id,o.state,
    (a.current=1 AND h.project_id=b.project_id AND h.task_id=b.task_id AND h.input_version=b.input_version
      AND h.kind='assignment' AND h.purpose='daily' AND h.status='queued'
      AND h.claim_id IS NULL AND h.claimed_at IS NULL AND o.run_id IS NULL AND o.state IN ('failed','queued')
      AND NOT EXISTS (SELECT 1 FROM execution_claims c WHERE c.handoff_id=a.handoff_id)
      AND NOT EXISTS (SELECT 1 FROM handoff_receipts r WHERE r.handoff_id=a.handoff_id)
      AND NOT EXISTS (SELECT 1 FROM execution_runs r WHERE r.handoff_id=a.handoff_id
        AND (r.ended_at IS NULL OR r.started_at IS NOT NULL OR r.state<>'failed'))
      AND NOT EXISTS (SELECT 1 FROM execution_resumes r WHERE r.after_handoff_id=a.handoff_id)
    ) AS safe
    FROM team_batches b JOIN team_assignments a USING(batch_id)
    JOIN tasks t ON t.project_id=b.project_id AND t.task_id=b.task_id
    JOIN projects p ON p.project_id=b.project_id
    LEFT JOIN handoffs h ON h.handoff_id=a.handoff_id LEFT JOIN outbox o ON o.handoff_id=a.handoff_id
    WHERE b.batch_id=? AND t.input_version=b.input_version AND t.archived_at IS NULL AND p.archived_at IS NULL`)
    .all(batchId);
  if (!rows.some(row => row.state === 'failed') || !rows.every(row => row.safe)) return;
  return rows;
}

export function canCloseFailedBatch(db, batchId) {
  return !!recoverable(db, batchId);
}

// Called inside store.operation's BEGIN IMMEDIATE. Never rely on a prior UI snapshot.
export function closeFailedBatch(store, execution, task, batchId) {
  const { db } = store;
  if (!db.isTransaction) throw new Error('结束失败批次需要在事项事务内执行。');
  const rows = recoverable(db, batchId);
  const { project_id: projectId, task_id: taskId, input_version: version } = task;
  if (!rows || rows[0].project_id !== projectId || rows[0].task_id !== taskId || rows[0].input_version !== version) {
    throw new HubError(409, 'TEAM_BATCH_NOT_CLOSABLE', '批次已变化或已有岗位启动，请刷新协作进度并逐岗核对。');
  }
  const time = new Date().toISOString();
  const cancel = db.prepare("UPDATE outbox SET state='cancelled',updated_at=? WHERE handoff_id=?");
  for (const row of rows) {
    execution.setHandoff(row.handoff_id, 'cancelled', time);
    cancel.run(time, row.handoff_id); // Retain last_error, attempts, and the original execution records.
  }
  // Any newly dependent work outside this batch must wait for its own reassignment.
  for (const row of rows) execution.holdDependentHandoffs(execution.getHandoff(projectId, row.handoff_id), time);
  execution.reconcileTask(projectId, taskId);
  store.addTimeline({ projectId, taskId, inputVersion: version, sender: 'user', kind: 'status',
    activityPhase: 'done', status: 'cancelled', summary: '已结束未启动的协作批次，分工与失败记录已保留。' });
  return { batchId, status: 'cancelled' };
}
