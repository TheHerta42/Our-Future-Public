import { useState } from 'react';
import type { EvidenceRef, PublicTimelineEvent, TaskControlRequest, TaskSummary, WorkflowInfo } from '../types/hub';
import { useWorkflowRequest } from './WorkflowControls';

type Submit = (request: TaskControlRequest) => Promise<void>;

export function DeferWorkflowMessage({ task, workflow, message, onControl, onRefresh }: {
  task: TaskSummary;
  workflow: WorkflowInfo;
  message: PublicTimelineEvent;
  onControl: Submit;
  onRefresh: () => void;
}) {
  const { busy, error, submit } = useWorkflowRequest(onControl, onRefresh);
  const [saved, setSaved] = useState(false);

  async function defer(button: HTMLButtonElement) {
    if (await submit({
      projectId: task.projectId, taskId: task.taskId, action: 'defer_workflow_message',
      workflowId: workflow.workflowId, expectedVersion: task.currentVersion, messageEventId: message.eventId,
    })) {
      setSaved(true);
      button.closest('details')?.removeAttribute('open');
    }
  }

  return <>
    <button type="button" className="timeline-row-action" disabled={busy || saved}
      onClick={event => void defer(event.currentTarget)}>{saved ? '已留到下一轮' : '留到下一轮'}</button>
    {error && <small role="alert">{error}</small>}
  </>;
}

export function WorkflowRevisionPanel({ task, workflow, onControl, onRefresh, onOpenEvidence }: {
  task: TaskSummary;
  workflow: WorkflowInfo;
  onControl?: Submit;
  onRefresh: () => void;
  onOpenEvidence: (evidence: EvidenceRef) => void;
}) {
  const { busy, error, submit } = useWorkflowRequest(onControl ?? (async () => {}), onRefresh);
  const [source, setSource] = useState<{ workflowId: string; inputVersion: string; artifactVersion: string } | null>(null);
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const deferred = workflow.deferredMessages ?? [];
  const history = workflow.revisionHistory ?? [];
  const current = workflow.status === 'completed' ? workflow.finalArtifact : null;
  const canRevise = Boolean(onControl && !task.archivedAt && current?.accessStatus === 'authorized' && workflow.artifactVersion);
  const stale = source && (!canRevise || workflow.workflowId !== source.workflowId || task.currentVersion !== source.inputVersion
    || workflow.artifactVersion !== source.artifactVersion);

  if (!deferred.length && !history.length && !current && !source) return null;

  function open() {
    if (!workflow.artifactVersion || !canRevise) return;
    setSource({ workflowId: workflow.workflowId, inputVersion: task.currentVersion, artifactVersion: workflow.artifactVersion });
  }

  async function revise() {
    if (!source || !canRevise || stale || !note.trim()) return;
    const deferredMessageIds = deferred.filter(message => selected.includes(message.deferredMessageId))
      .map(message => message.deferredMessageId);
    if (await submit({
      projectId: task.projectId, taskId: task.taskId, action: 'revise_completed_workflow',
      workflowId: source.workflowId, expectedVersion: source.inputVersion, artifactVersion: source.artifactVersion,
      deferredMessageIds, note: note.trim(),
    })) {
      setNote('');
      setSelected([]);
      setSource(null);
    }
  }

  return (
    <section className="workflow-revisions-panel" aria-label="工作流成果与修订">
      <div className="workflow-control-row">
        {current && <button type="button" className="desk-inline-link" onClick={() => onOpenEvidence(current)}>
          查看本轮终审成果
        </button>}
        {canRevise && !source && (
          <button type="button" className="ghost-mini-btn" onClick={open}>基于此版修订</button>
        )}
        {deferred.length > 0 && !source && <details className="workflow-requirement-list">
          <summary>留到下一轮（{deferred.length}）</summary>
          <ul>{deferred.map(message => <li key={message.deferredMessageId}>
            <p>{message.text}</p>{message.note && <p>{message.note}</p>}
          </li>)}</ul>
        </details>}
        {history.length > 0 && <details className="workflow-requirement-list">
          <summary>历史成果（{history.length}）</summary>
          <ul>{history.map(revision => <li key={revision.workflowId}>
            <button type="button" className="desk-inline-link" onClick={() => onOpenEvidence(revision.artifact)}>
              查看 {revision.inputVersion} · {revision.artifact.name}
            </button>
          </li>)}</ul>
        </details>}
      </div>
      {source && (
        <form className="workflow-adjustment-composer workflow-revision-form" aria-label="发起修订"
          onSubmit={event => { event.preventDefault(); void revise(); }}>
          <label className="workflow-decision-field">
            这次需要修订什么
            <textarea value={note} onChange={event => setNote(event.target.value)} rows={2} maxLength={2000}
              disabled={busy} />
          </label>
          {deferred.length > 0 && <fieldset className="workflow-deferred-selection">
            <legend>带入暂存消息（选填）</legend>
            {deferred.map(message => (
              <label key={message.deferredMessageId}>
                <input type="checkbox" disabled={busy} checked={selected.includes(message.deferredMessageId)}
                  onChange={event => setSelected(previous => event.target.checked
                    ? [...previous, message.deferredMessageId] : previous.filter(id => id !== message.deferredMessageId))} />
                <span>{message.text}</span>
              </label>
            ))}
          </fieldset>}
          {stale && <div role="status">成果已有变化，修订草稿已保留。
            {canRevise && <button type="button" className="ghost-mini-btn" onClick={open}>改以当前成果为基础</button>}
          </div>}
          {error && <div role="alert">{error}</div>}
          <div className="workflow-adjustment-footer">
            <span>本次终审成果将随新一轮初拟交办，旧版可在历史成果查看。</span>
            <div className="workflow-control-buttons">
              <button type="button" className="ghost-mini-btn" disabled={busy} onClick={() => setSource(null)}>收起修订</button>
              <button type="submit" className="ink-button" disabled={!note.trim() || Boolean(busy || stale)}>
                {busy ? '正在发起…' : '发起修订'}
              </button>
            </div>
          </div>
        </form>
      )}
    </section>
  );
}
