import {DesktopReadback} from './DesktopReadback';
import { useState } from 'react';
import type { WorkBuddyMember } from '../types/hub';
import { getMemberProfile, WORKFLOW_STAGES } from '../constants/members';
import type { DeliveryState, WorkBuddyTask, WorkBuddyTaskApi } from '../api/workBuddyTask';

const labels: Record<DeliveryState, string> = {
  queued: '等待桌面桥领取', leased: '已领取', sending: '正在发送', awaiting_reply: '等待 WorkBuddy 回复',
  needs_review: '发送或回复状态待核对', paused: '已暂停，等待恢复', completed: '已回传', cancelled: '已结束',
};

export function WorkBuddyHistory({ task, api, projectId, taskId, refresh, member = 'workbuddy' }: {
  member?: WorkBuddyMember;
  task: WorkBuddyTask; api: WorkBuddyTaskApi; projectId: string; taskId: string; refresh(): void;
}) {
  const name = getMemberProfile(member).name;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function cancel(handoffId: string) {
    setBusy(true);
    setError('');
    try { await api.cancel(projectId, taskId, handoffId); refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '结束交办失败。'); }
    finally { setBusy(false); }
  }
  const review=task.deliveries.filter(d=>d.state==='needs_review').length;
  return <details className="workbuddy-history" data-review={!!review}>
    <summary>{name} 收发记录（{task.deliveries.length}）{review>0 && <strong> · {review} 条待核对</strong>}</summary>
    <div className="workbuddy-turns">{task.deliveries.map(turn => <article key={turn.handoffId}>
      <header>{turn.workflowStage && <span>{WORKFLOW_STAGES.find(stage => stage.id === turn.workflowStage)?.label}</span>}
        <strong>{labels[turn.state]}</strong><code title="交办编号">{turn.handoffId}</code></header>
      <p>{turn.text}</p>
      {turn.detail && <p>{turn.detail}</p>}
      {turn.rejectedReply && <details><summary>查看未通过校验的回复原文</summary><p>{turn.rejectedReply}</p></details>}
      {turn.reply !== null && <p><strong>{name}</strong><br />{turn.reply}</p>}
      {turn.state === 'needs_review' && turn.workflowStage && <p>请核对桌面会话，并在当前工作流阶段处理这条交办。</p>}
      {turn.state === 'needs_review' && !turn.workflowStage && <>
        {task.paired && api.readback?<DesktopReadback api={api.readback} project={projectId} task={taskId} member={member}
          handoff={turn.handoffId} refresh={refresh}/>:<p>请核对桌面会话。结束这条交办后可继续处理队列。</p>}
        <button type="button" className="ghost-mini-btn" disabled={busy} onClick={() => void cancel(turn.handoffId)}>结束这条待核对交办</button>
      </>}
    </article>)}</div>
    {error && <p role="alert">{error}</p>}
  </details>;
}
