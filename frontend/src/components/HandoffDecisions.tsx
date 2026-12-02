import { useId, useRef, useState } from 'react';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile } from '../constants/members';
import type { PendingHandoffDecision, TaskControlRequest, TaskSummary } from '../types/hub';

interface DecisionProps {
  task: TaskSummary;
  onControl: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
  onOpenReceipt: (decision: PendingHandoffDecision) => void;
}

function DecisionRow({ task, decision, onControl, onRefresh, onOpenReceipt }:
  DecisionProps & { decision: PendingHandoffDecision }) {
  const noteId = useId();
  const member = getMemberProfile(decision.member).name;
  const [note, setNote] = useState('');
  const [feedback, setFeedback] = useState<{ busy?: boolean; message?: string; error?: string }>({});
  const pending = useRef<TaskControlRequest | null>(null);
  const inFlight = useRef(false);
  const disabled = Boolean(feedback.busy || feedback.message);

  async function submit(resolution: 'continue' | 'close') {
    if (inFlight.current || disabled) return;
    const text = note.trim() || undefined;
    let request = pending.current;
    if (!request || request.resolution !== resolution || request.note !== text) {
      request = {
        projectId: task.projectId, taskId: task.taskId, action: 'resolve_handoff_decision',
        handoffId: decision.handoffId, receiptId: decision.receiptId, expectedVersion: task.currentVersion,
        note: text, resolution, requestId: globalThis.crypto?.randomUUID?.() ?? `decision-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    }
    pending.current = request;
    inFlight.current = true;
    setFeedback({ busy: true });
    try {
      await onControl(request);
      setFeedback({ message: resolution === 'continue' ? `已交给${member}继续处理。` : '已结束这条交办。' });
      onRefresh();
    } catch (error) {
      if (error instanceof HubAdapterError && error.status === 409) onRefresh();
      setFeedback({ error: error instanceof Error ? error.message : '提交未确认，请重试。' });
    } finally {
      inFlight.current = false;
    }
  }

  return <details className="handoff-decision-row" id={`handoff-decision-${decision.receiptId}`}>
    <summary><strong>{member}</strong>{decision.summary && <span> · {decision.summary}</span>}</summary>
    <div className="handoff-decision-body">
      <button type="button" className="desk-inline-link" onClick={() => onOpenReceipt(decision)}>查看这条回执</button>
      <label className="workflow-decision-field" htmlFor={noteId}>给{member}的留言（选填）
        <textarea id={noteId} rows={2} maxLength={2000} value={note} disabled={disabled}
          onChange={event => setNote(event.target.value)} />
      </label>
      <div className="workflow-decision-actions">
        <button type="button" className="ink-button" disabled={disabled}
          onClick={() => void submit('continue')}>交给{member}继续</button>
        <button type="button" className="subtle-button" disabled={disabled}
          onClick={() => void submit('close')}>结束这条交办</button>
        {feedback.busy && <span role="status">正在提交…</span>}
        {feedback.message && <span role="status">{feedback.message}</span>}
        {feedback.error && <span role="alert">{feedback.error}</span>}
      </div>
    </div>
  </details>;
}

export function HandoffDecisions(props: DecisionProps) {
  const { task } = props;
  const decisions = task.pendingHandoffDecisions;
  if (task.archivedAt || !task.allowedActions.includes('resolve_handoff_decision') || !decisions?.length) return null;
  return <section className="desk-strip desk-strip-warn handoff-decisions" aria-label="待拍板的交办">
    <strong>交办待拍板（{decisions.length}）</strong>
    <div className="handoff-decision-list">
      {decisions.map(decision => <DecisionRow key={decision.receiptId} {...props} decision={decision} />)}
    </div>
  </section>;
}
