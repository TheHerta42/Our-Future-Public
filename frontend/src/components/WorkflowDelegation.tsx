import { useEffect, useId, useState } from 'react';
import type { AdapterCallOptions } from '../api/hubAdapter';
import { getMemberProfile, isWorkBuddyMember } from '../constants/members';
import { modelAvailabilityNote } from '../lib/modelAvailability';
import type { AssistantMemberId, RunnerModelCapabilities, TaskControlRequest, TaskSummary, WorkflowAssistance, WorkflowInfo } from '../types/hub';
import { ExecutorHandoffConfirmation } from './TaskExecutionPermissions';
import { requestContext, useWorkflowRequest, workflowControlAnchor } from './WorkflowControls';

export type WorkflowDelegationChoice =
  | { kind: 'retarget' | 'assist' }
  | { kind: 'adopt'; assistanceId: string };

export type WorkflowDelegationDraft = WorkflowDelegationChoice & { anchor: string };
export type WorkflowModelLookup = (member: AssistantMemberId, options?: AdapterCallOptions) =>
  Promise<RunnerModelCapabilities | null>;

const CLIENT_MODEL = '@client-default';
const ASSISTANCE_STATUS: Record<WorkflowAssistance['status'], string> = {
  queued: '待领取',
  working: '协助中',
  needs_reply: '等你补充',
  answered: '已回复',
  cancelled: '已结束',
  check: '待核对',
};

export function WorkflowAssistanceHistory({ task, workflow, onControl, onRefresh, onAdopt, onOpenInbox }: {
  task: TaskSummary;
  workflow: WorkflowInfo;
  onControl?: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
  onAdopt?: (assistanceId: string) => void;
  onOpenInbox: (member: AssistantMemberId, handoffId: string) => void;
}) {
  const entries = workflow.assistance ?? [];
  if (!entries.length) return null;
  return <details className="workflow-requirement-list">
    <summary>协助记录（{entries.length}）</summary>
    <ul>
      {entries.map(entry => <li key={entry.assistanceId}>
        <strong>{getMemberProfile(entry.recipient).name} · {entry.adopted ? '已采纳' : ASSISTANCE_STATUS[entry.status]}</strong>
        <p>{entry.question}</p>
        {entry.answer && <p>{entry.answer}</p>}
        <button className="subtle-button" type="button"
          onClick={() => onOpenInbox(entry.recipient, entry.helperHandoffId)}>查看协助交办</button>
        {onControl && workflow.currentHandoffId && entry.mode === 'wait' && entry.status !== 'answered' && !entry.stoppedWaiting && (
          <StopWaitingButton task={task} workflow={workflow} assistanceId={entry.assistanceId}
            onControl={onControl} onRefresh={onRefresh} />
        )}
        {onAdopt && entry.receiptId && entry.answer && !entry.adopted && (
          <button className="subtle-button" type="button" onClick={() => onAdopt(entry.assistanceId)}>将回复用作要求</button>
        )}
      </li>)}
    </ul>
  </details>;
}

function StopWaitingButton({ task, workflow, assistanceId, onControl, onRefresh }: {
  task: TaskSummary;
  workflow: WorkflowInfo;
  assistanceId: string;
  onControl: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
}) {
  const { busy, error, submit } = useWorkflowRequest(onControl, onRefresh);
  return <>
    <button className="subtle-button" type="button" disabled={busy} onClick={() => void submit({
      ...requestContext(task, workflow), action: 'stop_waiting_for_workflow_assistance', assistanceId,
    })}>不再等待回复</button>
    {error && <span role="alert">{error}</span>}
  </>;
}

export function WorkflowDelegationForm({
  draft, task, workflow, members, getModels, onOpenTaskModels, onControl, onRefresh, onClose,
}: {
  draft: WorkflowDelegationDraft;
  task: TaskSummary;
  workflow: WorkflowInfo;
  members: AssistantMemberId[];
  getModels?: WorkflowModelLookup;
  onOpenTaskModels?: () => void;
  onControl: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const owner = workflow.step ? workflow.roles[workflow.step] : undefined;
  const [recipient, setRecipient] = useState<AssistantMemberId | ''>(draft.kind === 'retarget' ? owner ?? '' : '');
  const [text, setText] = useState('');
  const [model, setModel] = useState('');
  const [probed, setProbed] = useState<{ member: AssistantMemberId; result: RunnerModelCapabilities | null }>();
  const [wait, setWait] = useState(false);
  const { busy, error, confirmation, cancelConfirmation, submit } = useWorkflowRequest(onControl, onRefresh);

  const stale = draft.anchor !== workflowControlAnchor(task, workflow);
  const active = workflow.status === 'active' && Boolean(workflow.currentHandoffId);
  const answer = draft.kind === 'adopt' ? workflow.assistance?.find(entry => entry.assistanceId === draft.assistanceId) : undefined;
  const modelCaps = probed?.member === recipient ? probed.result : undefined;
  const candidates = modelCaps?.switchSupported ? modelCaps.candidates ?? [] : [];
  const recipients = draft.kind === 'assist' ? members.filter(member => member !== owner) : members;
  const canPause = active && (workflow.currentHandoffStarted || workflow.currentHandoffStatus === 'claimed');
  const adoptNeedsPause = canPause && workflow.step === 'approve';
  const canSubmit = !task.archivedAt && !stale && (draft.kind === 'adopt' ?
    Boolean(answer?.receiptId && !answer.adopted && ['active', 'held', 'needs_review'].includes(workflow.status)) :
    active && Boolean(recipient && recipients.includes(recipient) &&
      (draft.kind === 'assist' ? text.trim() : recipient !== owner || model)));

  useEffect(() => {
    if (draft.kind !== 'retarget' || !recipient || isWorkBuddyMember(recipient) || !getModels) return;
    const controller = new AbortController();
    const member = recipient;
    void getModels(member, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setProbed({ member, result });
    }, () => {
      if (!controller.signal.aborted) setProbed({ member, result: null });
    });
    return () => controller.abort();
  }, [draft.kind, getModels, recipient, task.projectId]);

  async function confirm(choice?: TaskControlRequest['executionPermissionHandoff']) {
    if (!canSubmit || busy) return;
    const scope = requestContext(task, workflow);
    if (draft.kind === 'adopt' && answer?.receiptId) {
      if (await submit({ ...scope, action: 'adopt_workflow_assistance', assistanceId: answer.assistanceId,
        receiptId: answer.receiptId, note: text.trim() || undefined,
        delivery: adoptNeedsPause || wait ? 'pause_and_resume' : 'next_handoff' }, choice)) onClose();
    } else if (draft.kind === 'assist' && recipient) {
      if (await submit({ ...scope, action: 'request_workflow_assistance', recipient, question: text.trim(),
        mode: wait ? 'wait' : 'continue' }, choice)) onClose();
    } else if (draft.kind === 'retarget' && recipient) {
      if (await submit({ ...scope, action: 'retarget_workflow', recipient, note: text.trim() || undefined,
        ...(model && { requestedModel: model === CLIENT_MODEL ? null : model }) }, choice)) onClose();
    }
  }

  const title = draft.kind === 'assist' ? '请人协助' : draft.kind === 'adopt' ? '将回复用作要求' : '更换接手人或模型';
  const disabled = Boolean(busy || confirmation || stale);
  return <form className="workflow-adjustment-composer" aria-labelledby={titleId}
    onSubmit={event => { event.preventDefault(); void confirm(); }}>
    <div className="workflow-adjustment-header">
      <strong id={titleId} tabIndex={-1} data-workflow-adjustment-focus>{title}</strong>
      <button type="button" className="ghost-mini-btn" disabled={busy} onClick={onClose}>收起调整</button>
    </div>
    {stale && <div className="workflow-adjustment-warning" role="status">当前交办已变化，草稿仍在。请从当前阶段重新选择。</div>}
    {draft.kind !== 'adopt' && <label className="workflow-decision-field">
      {draft.kind === 'assist' ? '协助人' : '接手人'}
      <select value={recipient} disabled={disabled}
        onChange={event => { setRecipient(event.target.value as AssistantMemberId | ''); setProbed(undefined); setModel(''); }}>
        <option value="">请选择助手</option>
        {isWorkBuddyMember(recipient) && !recipients.includes(recipient) && <option value={recipient} disabled>{getMemberProfile(recipient).name}（当前不可派）</option>}
        {recipients.map(member => <option value={member} key={member}>{getMemberProfile(member).name}</option>)}
      </select>
    </label>}
    {draft.kind === 'retarget' && isWorkBuddyMember(recipient) && <span>使用 {getMemberProfile(recipient).name} 桌面客户端当前模型。</span>}
    {draft.kind === 'retarget' && !isWorkBuddyMember(recipient) && <>
      <label className="workflow-decision-field">本棒模型
        <select value={model} disabled={disabled} onChange={event => setModel(event.target.value)}>
          <option value="">{recipient === owner ? '保留当前设置' : '沿用接手人的事项设置'}</option>
          <option value={CLIENT_MODEL}>使用客户端默认模型</option>
          {candidates.map(id => <option value={id} key={id}>{id}</option>)}
        </select>
      </label>
      {recipient && getModels && !probed && <span role="status">正在读取模型列表…</span>}
      {modelAvailabilityNote(modelCaps) && <span>{modelAvailabilityNote(modelCaps)}</span>}
      {onOpenTaskModels && <button className="subtle-button" type="button" onClick={onOpenTaskModels}>修改后续交办默认模型</button>}
    </>}
    {answer?.answer && <blockquote className="workflow-adjustment-quote">{answer.answer}</blockquote>}
    <label className="workflow-decision-field">
      {draft.kind === 'assist' ? '希望协助人核对的问题' : draft.kind === 'retarget' ? '进度与阻塞说明（选填）' : '补充说明（选填）'}
      <textarea value={text} rows={2} maxLength={2000} disabled={disabled} onChange={event => setText(event.target.value)} />
    </label>
    {(draft.kind === 'assist' || draft.kind === 'adopt' && canPause) && <label className="workflow-decision-field">
      {draft.kind === 'assist' ? '当前负责人如何继续' : '生效时机'}
      <select value={wait || adoptNeedsPause ? 'wait' : 'continue'} disabled={disabled}
        onChange={event => setWait(event.target.value === 'wait')}>
        {!adoptNeedsPause && <option value="continue">{draft.kind === 'assist' ? '继续做其他部分' : '下次接手时读取'}</option>}
        <option value="wait">{draft.kind === 'assist' ? '停稳并等回复' : '暂停并带要求续做'}</option>
      </select>
    </label>}
    {error && <span role="alert">{error}</span>}
    {confirmation && !stale && <ExecutorHandoffConfirmation handoff={confirmation} busy={Boolean(busy)}
      onChoose={choice => void confirm(choice)} onCancel={cancelConfirmation} />}
    <div className="workflow-adjustment-footer">
      <span>{draft.kind === 'assist' ? '原负责人继续负责本棒' : draft.kind === 'retarget'
        ? '停稳后交接本棒，模型选择只用于这次交办' : '回复将写入正式接手要求'}</span>
      <button className="ink-button" type="submit" disabled={!canSubmit || disabled}>{busy ? '正在提交…'
        : draft.kind === 'assist' ? '发出协助请求' : draft.kind === 'retarget' ? '确认更换' : '确认采纳'}</button>
    </div>
  </form>;
}
