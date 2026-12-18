import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile, getTimelineStatusLabel, WORKFLOW_STAGES } from '../constants/members';
import type {
  PublicTimelineEvent, TaskControlRequest, TaskSummary, WorkflowDelivery, WorkflowInfo,
  WorkflowRequirementStatus, WorkflowStageId,
} from '../types/hub';
import { ExecutorHandoffConfirmation, readExecutorHandoff } from './TaskExecutionPermissions';

const REQUIREMENT_LABELS: Record<WorkflowRequirementStatus, string> = {
  registered: '已登记',
  delivered: '已随交办送达',
  included: '已纳入本次交付',
};

export function workflowRequirementLabel(status: WorkflowRequirementStatus) {
  return REQUIREMENT_LABELS[status];
}

function stageLabel(stage: WorkflowStageId | null | undefined) {
  return WORKFLOW_STAGES.find(item => item.id === stage)?.label ?? '';
}

function stageMember(workflow: WorkflowInfo, step: WorkflowStageId) {
  return getMemberProfile(workflow.roles[step]).name;
}

export function workflowMessageSources(events: PublicTimelineEvent[], task: TaskSummary) {
  return events.filter(event => event.eventType === 'message' && event.summary.trim()
    && event.projectId === task.projectId && event.taskId === task.taskId
    && event.inputVersion === task.currentVersion && !event.isSupersededVersion
    && event.status !== 'superseded');
}

export type WorkflowAdjustmentChoice =
  | { action: 'add_workflow_requirement'; source?: PublicTimelineEvent }
  | { action: 'return_workflow_stage'; target: WorkflowStageId; source?: PublicTimelineEvent; report?: PublicTimelineEvent };

export type WorkflowAdjustmentDraft = WorkflowAdjustmentChoice & { anchor: string; scope: string; generation: number };

export function workflowControlAnchor(task: TaskSummary, workflow: WorkflowInfo) {
  return JSON.stringify([task.projectId, task.taskId, task.currentVersion, workflow.workflowId, workflow.currentHandoffId]);
}

export function requestContext(task: TaskSummary, workflow: WorkflowInfo) {
  return {
    projectId: task.projectId, taskId: task.taskId, workflowId: workflow.workflowId,
    handoffId: workflow.currentHandoffId, expectedVersion: task.currentVersion, expectedRevision: task.revision,
  };
}

type Request = Omit<TaskControlRequest, 'requestId'>;
type Submit = (request: TaskControlRequest) => Promise<void>;

export function useWorkflowRequest(onControl: Submit, onRefresh: () => void) {
  const [feedback, setFeedback] = useState<{ busy?: boolean; error?: string }>({});
  const [confirmation, setConfirmation] = useState<ReturnType<typeof readExecutorHandoff>>(null);
  const pending = useRef<{ key: string; request: TaskControlRequest } | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function cancelConfirmation() {
    setConfirmation(null);
    pending.current = null;
  }

  async function submit(input: Request, choice?: TaskControlRequest['executionPermissionHandoff']) {
    if (inFlight.current) return false;
    const key = JSON.stringify(input);
    if (choice && (!confirmation || pending.current?.key !== key)) {
      cancelConfirmation();
      setFeedback({ error: '交接状态已变化。请核对当前负责人后重新提交。' });
      onRefresh();
      return false;
    }
    if (pending.current?.key !== key) {
      const requestId = globalThis.crypto?.randomUUID?.() ?? `workflow-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      pending.current = { key, request: { ...input, requestId } };
    }
    const { request } = pending.current;
    inFlight.current = true;
    setFeedback({ busy: true });
    try {
      await onControl(choice && confirmation ? {
        ...request, executionPermissionHandoff: choice, executionPermissionConfirmation: confirmation.confirmation,
      } : request);
      pending.current = null;
      if (!mounted.current) return false;
      setConfirmation(null);
      setFeedback({});
      onRefresh();
      return true;
    } catch (error) {
      if (!mounted.current) return false;
      const permission = readExecutorHandoff(error);
      if (permission) {
        setConfirmation(permission);
        setFeedback({});
      } else if (error instanceof HubAdapterError && error.status === 409) {
        cancelConfirmation();
        setFeedback({ error: '交接状态已变化。请根据最新阶段重新确认。' });
        onRefresh();
      } else {
        setFeedback({ error: error instanceof Error ? error.message : '这次操作尚未确认。' });
      }
      return false;
    } finally {
      inFlight.current = false;
    }
  }

  return { ...feedback, confirmation, cancelConfirmation, submit };
}

export function workflowHandoffLabel(workflow: WorkflowInfo) {
  const { step, pendingAdjustment: pending } = workflow;
  if (!step || !workflow.currentHandoffId) return '';
  if (pending) return pending.state === 'reconciling'
    ? `结果待核对 · 确认原交办已停止后${pending.action === 'return' ? '退回' : pending.action === 'retarget' ? '重新交接' : '续做'}${stageLabel(pending.targetStep)}`
    : `正在停止 · ${stageLabel(pending.targetStep)}待接手`;
  if (workflow.status === 'held') {
    const next = workflow.heldNextStage ?? workflow.nextStage;
    return `${stageLabel(step)}已完成 · ${workflow.heldRecipientChanged ? '下一位接棒人发生变化，合并的要求等待你确认交接' : '等你决定'}${next ? ` · 放行后交给${stageMember(workflow, next)}` : ''}`;
  }
  if (workflow.status !== 'active') return '';
  if (workflow.holdAfterHandoffId === workflow.currentHandoffId) return '本棒完成后停在交接处';
  if (workflow.nextStage) return `完成后将交给${stageMember(workflow, workflow.nextStage)} · ${stageLabel(workflow.nextStage)}`;
  return step === 'approve' ? '本棒完成后结案' : '';
}

export function WorkflowControlBar({ task, workflow, onControl, onRefresh, onAdjust, extraActions, actions }: {
  task: TaskSummary;
  workflow: WorkflowInfo;
  onControl: Submit;
  onRefresh: () => void;
  onAdjust: (choice: WorkflowAdjustmentChoice) => void;
  extraActions?: ReactNode;
  actions?: ReactNode;
}) {
  const { busy, error, submit } = useWorkflowRequest(onControl, onRefresh);
  const [accepted, setAccepted] = useState<string>();
  const [stopConfirmed, setStopConfirmed] = useState(false);
  const step = workflow.step;
  const isHeld = workflow.status === 'held';
  const isActive = workflow.status === 'active';
  const needsDecision = workflow.status === 'needs_review';
  const pending = workflow.pendingAdjustment;
  const armed = workflow.holdAfterHandoffId === workflow.currentHandoffId;
  const canHold = isActive && step !== 'approve' && workflow.currentHandoffStatus !== 'reconciling'
    && workflow.currentHandoffStatus !== 'pause_requested';
  const targets = workflow.returnTargets ?? [];
  const phase = JSON.stringify([workflow.status, armed, pending?.state, task.revision]);
  const disabled = Boolean(busy || accepted === phase);

  if (task.archivedAt || !step || !workflow.currentHandoffId
    || (!isActive && !isHeld && !needsDecision && !pending)) return actions
      ? <div className="workflow-control-buttons" role="group" aria-label="工作流操作">{actions}</div> : null;

  async function act(action: 'set_workflow_hold' | 'release_workflow_hold' | 'recover') {
    const fields = action === 'set_workflow_hold' ? { hold: !armed }
      : action === 'recover' ? { discardRunningClaim: true as const } : { receiptId: workflow.heldReceiptId };
    if (await submit({ ...requestContext(task, workflow), action, ...fields })) setAccepted(phase);
  }

  return (
    <div className="workflow-control-bar">
        <div className="workflow-control-buttons" role="group" aria-label="工作流操作">
          {!pending && (isActive || isHeld || needsDecision) && (
            <details className="workflow-action-menu">
              <summary className="ghost-mini-btn">调整本棒</summary>
              <div className="workflow-action-menu-body">
                {(isActive || isHeld || needsDecision) && <button type="button" className="timeline-row-action"
                  onClick={event => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    onAdjust({ action: 'add_workflow_requirement' });
                  }}>选一条消息用于本棒</button>}
                {targets.map(target => <button key={target} type="button" className="timeline-row-action"
                  onClick={event => {
                    event.currentTarget.closest('details')?.removeAttribute('open');
                    onAdjust({ action: 'return_workflow_stage', target });
                  }}>退回{stageLabel(target)}</button>)}
                {extraActions}
              </div>
            </details>
          )}
          {canHold && (
            <button className="ghost-mini-btn" type="button" disabled={disabled}
              onClick={() => void act('set_workflow_hold')}>{armed ? '取消完成后等待' : '完成后等我'}</button>
          )}
          {isHeld && (
            <button className="ink-button" type="button" disabled={disabled}
              onClick={() => void act('release_workflow_hold')}>放行</button>
          )}
          {actions}
        </div>
      {isHeld && workflow.heldDesktopMember && <p role="status">
        本棒回执已保存，下一棒等待 {getMemberProfile(workflow.heldDesktopMember).name}。恢复配对后可放行。
      </p>}
      {(pending || task.status === 'needs_check') && workflow.lastCheckpoint && (
        <details className="workflow-requirement-list">
          <summary>最近保存的进度</summary>
          {Number.isFinite(Date.parse(workflow.lastCheckpoint.at)) && (
            <time dateTime={workflow.lastCheckpoint.at}>{new Date(workflow.lastCheckpoint.at).toLocaleString('zh-CN')}</time>
          )}
          {workflow.lastCheckpoint.note && <p>{workflow.lastCheckpoint.note}</p>}
          {workflow.lastCheckpoint.completed.length > 0 && <p>已做 · {workflow.lastCheckpoint.completed.join('、')}</p>}
          {workflow.lastCheckpoint.remaining.length > 0 && <p>剩余 · {workflow.lastCheckpoint.remaining.join('、')}</p>}
          {workflow.lastCheckpoint.evidenceCount > 0 && <p>已保存 {workflow.lastCheckpoint.evidenceCount} 份证据</p>}
        </details>
      )}
      {pending?.state === 'reconciling' && (
        <div className="workflow-stop-verification">
          <label><input type="checkbox" checked={stopConfirmed} onChange={event => setStopConfirmed(event.target.checked)} />
            我已核对原运行已停止，确认现有文件可以交接</label>
          <button type="button" className="subtle-button" disabled={!stopConfirmed || disabled}
            onClick={() => void act('recover')}>确认停稳并交接</button>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
      {Boolean(workflow.requirements?.length) && (
        <details className="workflow-requirement-list">
          <summary>交接要求（{workflow.requirements?.length}）</summary>
          <ul>
            {workflow.requirements?.map(requirement => (
              <li key={requirement.requirementId}>
                <strong>{workflowRequirementLabel(requirement.status)}
                  {requirement.recipient && ` · ${getMemberProfile(requirement.recipient).name}`}</strong>
                <p>{requirement.text}</p>
                {requirement.note && <p>{requirement.note}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function WorkflowAdjustmentForm({ task, workflow, draft, events, onControl, onRefresh, onClose, onRetarget }: {
  task: TaskSummary;
  workflow: WorkflowInfo | null;
  draft: WorkflowAdjustmentDraft;
  events: PublicTimelineEvent[];
  onControl: Submit;
  onRefresh: () => void;
  onClose: () => void;
  onRetarget: () => void;
}) {
  const { busy, error, confirmation, cancelConfirmation, submit } = useWorkflowRequest(onControl, onRefresh);
  const headingId = useId();
  const [note, setNote] = useState('');
  const [sourceId, setSourceId] = useState(draft.source?.eventId ?? '');
  const [delivery, setDelivery] = useState<WorkflowDelivery>('next_handoff');
  const [mergeId, setMergeId] = useState('');
  const returning = draft.action === 'return_workflow_stage';
  const target = returning ? draft.target : undefined;
  const report = returning ? draft.report : undefined;
  const selectedSource = events.find(event => event.eventId === sourceId);
  const source = selectedSource ?? (draft.source?.eventId === sourceId ? draft.source : undefined);
  const adoptsExisting = Boolean(!returning && (source?.workflowRequirement
    || workflow?.requirements?.some(requirement => requirement.messageEventId === sourceId)));
  const stale = !workflow || draft.anchor !== workflowControlAnchor(task, workflow);
  const allowed = Boolean(!task.archivedAt && workflow?.currentHandoffId
    && (target ? workflow.returnTargets?.includes(target) : ['active', 'held', 'needs_review'].includes(workflow.status)));
  const canPause = Boolean(!returning && workflow?.status === 'active'
    && (workflow.currentHandoffStarted || workflow.currentHandoffStatus === 'claimed'));
  const mustPause = canPause && workflow?.step === 'approve';
  const mode = mustPause ? 'pause_and_resume' : canPause ? delivery : 'next_handoff';
  const queued = workflow?.status === 'active' && !workflow.currentHandoffStarted && workflow.currentHandoffStatus === 'queued';
  const recipientStep = target ?? (mode === 'pause_and_resume' || queued ? workflow?.step
    : workflow?.status === 'needs_review' ? workflow.step : workflow?.heldNextStage ?? workflow?.nextStage);
  const actualRecipient = workflow && recipientStep ? workflow.roles[recipientStep] : undefined;
  const recipientName = actualRecipient ? getMemberProfile(actualRecipient).name : undefined;
  const quick = source?.quickDispatch;
  const quickOpen = Boolean(quick && quick.status !== 'cancelled' && quick.status !== 'superseded');
  const canMerge = quick && quick.status === 'queued' && quick.canMerge && quick.recipient === actualRecipient;
  const replaceHandoffId = canMerge && mergeId === quick.handoffId ? mergeId : undefined;
  const sourceInvalid = Boolean(sourceId && (!source || source.inputVersion !== task.currentVersion || source.isSupersededVersion));
  const disabled = stale || !allowed || Boolean(busy || sourceInvalid || adoptsExisting || quickOpen && !replaceHandoffId)
    || (returning ? !sourceId && !note.trim() && !report : !sourceId);

  const title = target ? `退回${stageLabel(target)}` : '用于本棒';
  const effect = target === 'execute' && workflow ? `保留定稿 · 新成果由${stageMember(workflow, 'supervise')}复验`
    : target === 'finalize' ? '核对旧成果及阻塞 · 更新定稿后重新执行'
      : mode === 'pause_and_resume' ? '停稳后带着要求续做'
        : queued ? '领取当前交办时读取' : workflow?.status === 'needs_review' ? '待裁决后移交' : '下次正式交接时读取';
  const preview = [recipientName ? `交给${recipientName}${target ? stageLabel(target) : ''}` : '接收人由实际交接确定', effect].join(' · ');

  async function confirm(choice?: TaskControlRequest['executionPermissionHandoff']) {
    if (!workflow || disabled) return;
    const fields = {
      messageEventId: sourceId || undefined,
      note: note.trim() || undefined,
      replaceHandoffId,
    };
    const outcome = returning ? { step: target, receiptId: report?.receiptPreview?.receiptId }
      : { delivery: mode };
    if (await submit({ ...requestContext(task, workflow), ...fields, ...outcome, action: draft.action }, choice)) onClose();
  }

  return (
    <form className="workflow-adjustment-composer" aria-labelledby={headingId}
      onSubmit={event => { event.preventDefault(); void confirm(); }}>
      <div className="workflow-adjustment-header">
        <strong id={headingId} tabIndex={-1} data-workflow-adjustment-focus>{title}</strong>
        <button type="button" className="ghost-mini-btn" disabled={busy} onClick={onClose}>收起调整</button>
      </div>
      {stale && (
        <div className="workflow-adjustment-warning" role="status">
          原阶段已有变化，草稿保留。
          {allowed && <button type="button" className="subtle-button" disabled={busy}
            onClick={() => { cancelConfirmation(); onRetarget(); }}>改用当前阶段</button>}
        </div>
      )}
      <label className="workflow-decision-field">
        {returning ? '引用原消息（选填）' : '原消息'}
        <select value={sourceId} disabled={Boolean(busy || confirmation)}
          onChange={event => { setSourceId(event.target.value); setMergeId(''); }}>
          <option value="">{returning ? '只发送下方的说明' : '选择讨论中的一条消息'}</option>
          {source && !selectedSource && <option value={source.eventId}>{source.summary}</option>}
          {events.map(event => <option value={event.eventId} key={event.eventId}>
            {getMemberProfile(event.sender).name} · {event.summary.length > 75 ? `${event.summary.slice(0, 75)}…` : event.summary}
          </option>)}
        </select>
      </label>
      {source && <blockquote className="workflow-adjustment-quote">{source.summary}</blockquote>}
      {report && <div>随交办引用{stageLabel(report.receiptPreview?.stage)}报告：{report.summary}</div>}
      <label className="workflow-decision-field">
        {target === 'finalize' ? '阻塞说明' : '补充说明（选填）'}
        <textarea value={note} disabled={Boolean(busy || confirmation)} maxLength={2000} rows={2}
          onChange={event => setNote(event.target.value)} />
      </label>
      {canPause && (
        <label className="workflow-decision-field">
          生效时机
          <select value={mode} disabled={Boolean(busy || confirmation)}
            onChange={event => { setDelivery(event.target.value as WorkflowDelivery); setMergeId(''); }}>
            {!mustPause && <option value="next_handoff">下次接手时读取</option>}
            <option value="pause_and_resume">暂停并带要求续做</option>
          </select>
        </label>
      )}
      {quick && (
        <div className="workflow-adjustment-warning">
          原消息的快捷交办：{getMemberProfile(quick.recipient).name} · {getTimelineStatusLabel(quick.status)}
          {canMerge && <label><input type="checkbox" checked={Boolean(replaceHandoffId)} disabled={Boolean(busy || confirmation)}
            onChange={event => setMergeId(event.target.checked ? quick.handoffId : '')} /> 合并这条待领取交办</label>}
          {quickOpen && !canMerge && <span>{quick.status === 'completed'
            ? '原交办已完成，请另发一条消息说明这次要改的内容。'
            : '请先处理原交办，再提交这次正式调整。'}</span>}
        </div>
      )}
      {adoptsExisting && <span className="workflow-adjustment-warning">这条消息已用于本轮工作流。</span>}
      {sourceInvalid && <span className="workflow-adjustment-warning">请选择当前事项版本中的消息。</span>}
      {error && <span role="alert">{error}</span>}
      {confirmation && !stale && <ExecutorHandoffConfirmation handoff={confirmation} busy={Boolean(busy)}
        onChoose={choice => void confirm(choice)} onCancel={cancelConfirmation} />}
      <div className="workflow-adjustment-footer">
        <span>{preview}</span>
        <button type="submit" className="ink-button" disabled={disabled || Boolean(confirmation)}>
          {busy ? '正在提交…' : returning ? title : '确认采纳'}
        </button>
      </div>
    </form>
  );
}
