import { useEffect, useId, useRef, useState } from 'react';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile, isWorkBuddyMember, WORKFLOW_STAGES } from '../constants/members';
import type { AssistantMemberId, TaskControlRequest, TaskSummary, WorkflowInfo } from '../types/hub';
import { ExecutorHandoffConfirmation, readExecutorHandoff } from './TaskExecutionPermissions';

type DecisionAction = 'resume' | 'return_to_execute';

interface WorkflowDecisionProps {
  task: TaskSummary;
  workflow: WorkflowInfo;
  members?: AssistantMemberId[];
  onControl?: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
}

export function WorkflowDecision({ task, workflow, members = [], onControl, onRefresh }: WorkflowDecisionProps) {
  const noteId = useId();
  const replacementId = useId();
  const [note, setNote] = useState('');
  const [selectedReplacement, setSelectedReplacement] = useState('');
  const [recipient, setRecipient] = useState<AssistantMemberId | ''>('');
  const [feedback, setFeedback] = useState<{ busy?: boolean; error?: string; message?: string }>({});
  const [confirmation, setConfirmation] = useState<ReturnType<typeof readExecutorHandoff>>(null);
  const pending = useRef<TaskControlRequest | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const step = workflow.step;
  const stage = WORKFLOW_STAGES.find(candidate => candidate.id === step);
  const canResume = task.allowedActions.includes('resume');
  const canReturn = task.allowedActions.includes('return_to_execute');
  if (!onControl || task.revision === undefined || task.archivedAt || task.status !== 'needs_check' ||
    workflow.status !== 'needs_review' || !step || !stage || (!canResume && !canReturn)) return null;

  const stageName = stage.label;
  const candidates = canReturn && (!recipient || recipient === workflow.roles.execute) ? task.workflowDecisionQueuedHandoffs ?? [] : [];
  const selected = candidates.find(candidate => candidate.handoffId === selectedReplacement);
  const currentOwner = getMemberProfile(recipient || workflow.roles[step]).name;
  const executeOwner = getMemberProfile(recipient || workflow.roles.execute).name;
  const disabled = Boolean(feedback.busy || feedback.message);
  const unavailable = (action: DecisionAction) => {
    const target = recipient || workflow.roles[action === 'resume' ? step : 'execute'];
    return isWorkBuddyMember(target) && !members.includes(target);
  };

  async function submit(action: DecisionAction, choice?: TaskControlRequest['executionPermissionHandoff']) {
    if (!onControl || task.revision === undefined || inFlight.current || disabled || unavailable(action)) return;
    const text = note.trim() || undefined;
    const replaceHandoffId = action === 'return_to_execute' ? selected?.handoffId : undefined;
    let request = pending.current;
    if (choice && (!confirmation || !request || request.expectedVersion !== task.currentVersion ||
      request.expectedRevision !== task.revision)) {
      setConfirmation(null);
      setFeedback({ error: '事项状态已变化。请核对最新状态后再提交。' });
      onRefresh();
      return;
    }
    if (!request || request.action !== action || request.note !== text || request.recipient !== (recipient || undefined) ||
      request.replaceHandoffId !== replaceHandoffId ||
      request.expectedVersion !== task.currentVersion || request.expectedRevision !== task.revision) {
      request = {
        projectId: task.projectId,
        taskId: task.taskId,
        action,
        note: text,
        replaceHandoffId,
        ...(workflow.waitingReceiptId && { receiptId: workflow.waitingReceiptId, workflowId: workflow.workflowId }),
        ...(recipient && { recipient }),
        expectedVersion: task.currentVersion,
        expectedRevision: task.revision,
        requestId: globalThis.crypto?.randomUUID?.() ?? `decision-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
    }
    pending.current = request;
    inFlight.current = true;
    setFeedback({ busy: true });
    try {
      await onControl(choice && confirmation ? {
        ...request, executionPermissionHandoff: choice, executionPermissionConfirmation: confirmation.confirmation,
      } : request);
      pending.current = null;
      if (!mounted.current) return;
      setConfirmation(null);
      setFeedback({ message: action === 'return_to_execute' ? '已退回执行，等待领取。' : `已恢复${stageName}，等待领取。` });
      onRefresh();
    } catch (error) {
      if (!mounted.current) return;
      const handoff = readExecutorHandoff(error);
      if (handoff) {
        setConfirmation(handoff);
        setFeedback({});
      } else if (error instanceof HubAdapterError && error.status === 409) {
        pending.current = null;
        setConfirmation(null);
        setFeedback({ error: error.serverCode === 'workflow_writer_stopping' ? error.message : '事项状态已变化。请核对最新状态后再提交。' });
        onRefresh();
      } else {
        setFeedback({ error: error instanceof Error ? error.message : '尚未确认这次决定。' });
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <section id="workflow-decision-controls" tabIndex={-1}
      className="desk-strip desk-strip-warn workflow-decision" aria-label="工作流裁决">
      <div className="workflow-decision-summary">
        <strong>{stageName}等待裁决</strong>
        <span>
          {canResume && `继续由${currentOwner}处理${stageName}。`}
          {canReturn && `退回后，由${executeOwner}重新执行，相关报告一并交接。`}
        </span>
      </div>
      {workflow.waitingReceiptId && (members.length > 1 || members.length > 0 && (unavailable('resume') || unavailable('return_to_execute'))) && <label className="workflow-decision-field">
        下一棒负责人
        <select value={recipient} disabled={disabled || Boolean(confirmation)} onChange={event => {
          setRecipient(members.find(member => member === event.target.value) ?? '');
          setSelectedReplacement('');
        }}>
          <option value="">沿用该岗位负责人</option>
          {isWorkBuddyMember(recipient) && !members.includes(recipient) && <option value={recipient} disabled>{getMemberProfile(recipient).name}（当前不可派）</option>}
          {members.map(member => <option key={member} value={member}>{getMemberProfile(member).name}</option>)}
        </select>
      </label>}
      <label className="workflow-decision-field" htmlFor={noteId}>
        留言（选填）
        <textarea id={noteId} rows={2} maxLength={2000} value={note} disabled={disabled || Boolean(confirmation)}
          onChange={event => setNote(event.target.value)} placeholder="留言将随这次交办发送" />
      </label>
      {candidates.length > 0 && (
        <label className="workflow-decision-field" htmlFor={replacementId}>
          退回时合并待派交办（选填）
          <select id={replacementId} value={selected?.handoffId ?? ''} disabled={disabled || Boolean(confirmation)}
            onChange={event => setSelectedReplacement(event.target.value)}>
            <option value="">保留所有待派交办</option>
            {candidates.map(candidate => (
              <option key={candidate.handoffId} value={candidate.handoffId}>
                {candidate.summary || '待派交办'} · {candidate.handoffId.slice(0, 8)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="workflow-decision-actions">
        {canResume && <button type="button" className="subtle-button" disabled={disabled || Boolean(confirmation) || unavailable('resume')} onClick={() => void submit('resume')}>{recipient && recipient !== workflow.roles[step] ? `改由${currentOwner}继续` : '继续'}</button>}
        {canReturn && <button type="button" className="ink-button" disabled={disabled || Boolean(confirmation) || unavailable('return_to_execute')} onClick={() => void submit('return_to_execute')}>{recipient && recipient !== workflow.roles.execute ? `退回给${executeOwner}执行` : '退回执行'}</button>}
        {feedback.busy && <span role="status">正在提交决定…</span>}
        {feedback.message && <span role="status">{feedback.message}</span>}
        {feedback.error && <span role="alert">{feedback.error}</span>}
      </div>
      {confirmation && <ExecutorHandoffConfirmation handoff={confirmation} busy={Boolean(feedback.busy)}
        onChoose={choice => void submit(pending.current?.action === 'resume' ? 'resume' : 'return_to_execute', choice)} onCancel={() => {
          pending.current = null;
          setConfirmation(null);
          setFeedback({});
        }} />}
    </section>
  );
}
