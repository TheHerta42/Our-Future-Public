import { HubError } from './store.mjs';
import { sessionSettings } from './workflow-sessions.mjs';
import { stageModelSettings } from './workflow-models.mjs';

export const WORKFLOW_REVISION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS execution_workflow_revisions (
    workflow_id TEXT PRIMARY KEY,
    base_workflow_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    base_input_version TEXT NOT NULL,
    base_artifact_version TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (project_id, task_id, base_workflow_id),
    FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id)
  );
`;

export function deferWorkflowMessage(store, execution, projectId, taskId, body) {
  return store.operation(projectId, 'user', body.requestId, 'control:defer_workflow_message', { taskId, body }, () => {
    const task = store.requireTask(projectId, taskId, 'user', { active: true });
    const current = execution.workflow(projectId, taskId);
    if (!current || current.workflow_id !== body.workflowId || task.input_version !== body.expectedVersion) {
      throw new HubError(409, 'WORKFLOW_REVISION_CONFLICT', '当前工作流已变化，请刷新后重新选择消息。');
    }
    return store.deferWorkflowMessage(task, current.workflow_id, body);
  });
}

export function reviseCompletedWorkflow(store, execution, projectId, taskId, body, beforeRoleChange) {
  return store.operation(projectId, 'user', body.requestId, 'control:revise_completed_workflow', { taskId, body }, () => {
    const task = store.requireTask(projectId, taskId, 'user', { active: true });
    const current = execution.workflow(projectId, taskId);
    if (current?.status !== 'completed' || current.workflow_id !== body.workflowId || task.input_version !== body.expectedVersion) {
      throw new HubError(409, 'WORKFLOW_REVISION_CONFLICT', '当前完成版本已变化，请刷新后重新选择。');
    }
    const state = execution.workflowContext(current);
    const artifactVersion = state.artifactVersion;
    const artifact = artifactVersion && store.db.prepare(`SELECT 1 FROM evidence
      WHERE project_id=? AND task_id=? AND input_version=? AND evidence_id=?`)
      .get(projectId, taskId, task.input_version, artifactVersion);
    if (artifactVersion !== body.artifactVersion || !artifact) {
      throw new HubError(409, 'WORKFLOW_REVISION_BASE_UNAVAILABLE', '找不到当前终审确认的固定成果。');
    }
    if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > 2000) {
      throw new HubError(400, 'INVALID_WORKFLOW_REVISION_NOTE', '请填写本次修订要求，最多 2000 字。');
    }
    const oldRun = store.db.prepare(`SELECT 1 FROM execution_runs r JOIN handoffs h USING(handoff_id)
      WHERE h.project_id=? AND h.task_id=? AND h.purpose='workflow' AND r.ended_at IS NULL
        AND r.state IN ('starting','running','waiting_approval','closing','reconciling') LIMIT 1`).get(projectId, taskId);
    if (oldRun) {
      throw new HubError(409, 'WORKFLOW_REVISION_BASE_RUNNING', '上一轮仍有回合在收尾，请等它结束再发起修订。');
    }
    const deferred = store.selectDeferredWorkflowMessages(task, current.workflow_id, body.deferredMessageIds);

    const time = new Date().toISOString();
    const revision = execution.startWorkflow(task, {
      roles: state.roles,
      ...sessionSettings(state), ...stageModelSettings(state),
      autoFinalize: state.autoFinalizeEnabled === true,
      evidenceIds: [artifactVersion],
      operatorInput: body.note.trim(),
    }, time, current, beforeRoleChange);
    for (const source of deferred) {
      store.registerWorkflowRequirement(task, revision.workflowId, revision.handoffId, source, 'next_handoff');
    }
    if (deferred.length) {
      store.bindWorkflowRequirements(revision.workflowId, execution.getHandoff(projectId, revision.handoffId));
    }
    store.db.prepare(`INSERT INTO execution_workflow_revisions
      (workflow_id,base_workflow_id,project_id,task_id,base_input_version,base_artifact_version,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(revision.workflowId, current.workflow_id, projectId, taskId, task.input_version, artifactVersion, time);
    store.addTimeline({
      projectId, taskId, sender: 'user', kind: 'workflow', inputVersion: task.input_version, summary: '已基于上一轮终审成果发起修订。',
    });
    return { ...revision, baseWorkflowId: current.workflow_id, baseArtifactVersion: artifactVersion };
  });
}

export function workflowRevisionHistory(store, projectId, taskId) {
  return store.db.prepare(`SELECT * FROM execution_workflow_revisions
    WHERE project_id=? AND task_id=? ORDER BY rowid DESC`).all(projectId, taskId).map(row => ({
    workflowId: row.base_workflow_id,
    revisionWorkflowId: row.workflow_id,
    inputVersion: row.base_input_version,
    artifactVersion: row.base_artifact_version,
    artifact: store.evidenceRef(projectId, row.base_artifact_version),
    revisedAt: row.created_at,
  }));
}
