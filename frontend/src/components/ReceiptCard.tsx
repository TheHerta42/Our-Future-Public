import { useId, useState } from 'react';
import { Check, Circle, X } from 'lucide-react';
import { WORKFLOW_STAGES } from '../constants/members';
import { receiptDecisionDisplay, receiptTransitionLabel } from '../lib/workflowPresentation';
import type { EvidenceRef, InboxHandoffDetail, ReceiptDetail, ReceiptPreview, TaskSummary, WorkflowInfo } from '../types/hub';
import { MemberBadge } from './MemberBadge';
import { ReceiptDocument } from './ReceiptDocument';
import './ReceiptCard.css';

export function ReceiptOverview({ receipt, decision }: {
  receipt: Partial<ReceiptPreview> & { summary?: string };
  decision?: ReturnType<typeof receiptDecisionDisplay>;
}) {
  const stage = WORKFLOW_STAGES.find(item => item.id === receipt.stage);
  const next = decision?.label ?? (receipt.outcome && receiptTransitionLabel({ ...receipt, stage: receipt.stage ?? null, outcome: receipt.outcome }));
  const stats = receipt.checkStats;
  return <span className="receipt-overview">
    <span className="receipt-route">
      {receipt.memberId ? <MemberBadge memberId={receipt.memberId} size="sm" /> : <strong>交接回执</strong>}
      {stage && <span className="receipt-stage">{stage.label}</span>}
      {stage && next && <span aria-hidden="true">→</span>}
      {next && <span className="receipt-stage" data-action={decision ? decision.tone : receipt.transition?.action}>{next}</span>}
      {stats && stats.total > 0 && <span className="receipt-check-count">{stats.passed}/{stats.total} 项通过</span>}
    </span>
    <span className="receipt-summary">{receipt.handoffMessage?.trim() || receipt.summary?.trim() || '早期回执，展开成果与验收查看原文。'}</span>
  </span>;
}

function deliveryText(receipt: ReceiptDetail) {
  const result = receipt.result;
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const source = result as Record<string, unknown>;
    const body = [source.body, source.markdown, source.text].find(value => typeof value === 'string' && value.trim());
    const patch = [source.diff, source.patch].find(value => typeof value === 'string' && value.trim());
    return { body: typeof body === 'string' ? body : '', patch: typeof patch === 'string' && patch !== body ? patch : '' };
  }
  return { body: receipt.body, patch: '' };
}

function ReceiptEvidence({ evidence, onOpen }: { evidence: EvidenceRef[]; onOpen: (item: EvidenceRef) => void }) {
  return <ul className="receipt-evidence">
    {evidence.map(item => <li key={item.id}>
      <div><strong>{item.name}</strong>
        {item.summary && <p>{item.summary}</p>}
        {item.authorization && <small>授权对象：{item.authorization.subject === 'user' ? '你（操作者）' : '指定成员'} · {item.authorization.granted ? '只读打开' : '不可用'}</small>}
        {item.unavailableReason && item.accessStatus !== 'authorized' && <p>{item.unavailableReason}</p>}
      </div>
      <button className="text-toggle-button" type="button" onClick={() => onOpen(item)}>
        {item.accessStatus === 'authorized' ? '打开授权证据' : '查看不可用原因'}
      </button>
    </li>)}
  </ul>;
}

interface ReceiptCardProps {
  detail: InboxHandoffDetail;
  receipt: ReceiptDetail;
  preview?: ReceiptPreview;
  openDelivery?: boolean;
  task?: TaskSummary | null;
  workflow?: WorkflowInfo | null;
  onOpenDecision?: (receiptId?: string) => void;
  onOpenEvidence: (item: EvidenceRef) => void;
}

export function ReceiptCard({ detail, receipt, preview, openDelivery = false, task, workflow, onOpenDecision, onOpenEvidence }: ReceiptCardProps) {
  const [archiveOpen, setArchiveOpen] = useState(false);
  const archiveId = useId();
  const { body, patch } = deliveryText(receipt);
  const outputEvidence = receipt.evidence ?? [];
  const outputIds = new Set(outputEvidence.map(item => item.id));
  const inputs = detail.evidence.filter(item => !outputIds.has(item.id));
  const checks = receipt.checks ?? [];
  const decision = receiptDecisionDisplay(preview ?? receipt, detail, task, workflow);
  const canDecide = decision?.pending === 'handoff'
    ? task?.allowedActions.includes('resolve_handoff_decision')
    : decision?.pending === 'workflow' && task?.revision !== undefined
      && (task.allowedActions.includes('resume') || task.allowedActions.includes('return_to_execute'));
  const stageReceipt = receipt.memberId || detail.recipient === 'user' ? receipt : { ...receipt, memberId: detail.recipient };
  return <section className="receipt-card" aria-label="交接回执详情">
    {!preview && <ReceiptOverview receipt={stageReceipt} decision={decision} />}
    {canDecide && onOpenDecision && <button className="ink-button receipt-decision" type="button"
      onClick={() => decision?.pending === 'handoff' ? onOpenDecision(preview?.receiptId ?? receipt.receiptId) : onOpenDecision()}>需要操作者确认 · 去回复指示</button>}
    <details className="receipt-delivery" data-testid="receipt-delivery" open={openDelivery || undefined}>
      <summary>成果与验收</summary>
      <div className="receipt-delivery-body">
        {body.trim() && <ReceiptDocument text={body} />}
        {patch && <ReceiptDocument text={patch} format="diff" />}
        {checks.length > 0 && <div><h4>逐项验收</h4><ul className="receipt-checks">
          {checks.map((check, index) => {
            const Icon = check.status === 'passed' ? Check : check.status === 'failed' ? X : Circle;
            const status = check.status === 'passed' ? '已通过' : check.status === 'failed' ? '未通过' : '待核验';
            return <li key={check.id} data-status={check.status}>
              <Icon size={15} aria-hidden="true" />
              <span><strong>{check.id || `验收项 ${index + 1}`}</strong> · {status}{check.reason && <small>{check.reason}</small>}</span>
            </li>;
          })}
        </ul></div>}
        {outputEvidence.length > 0 && <div><h4>本轮交付物</h4><ReceiptEvidence evidence={outputEvidence} onOpen={onOpenEvidence} /></div>}
        {detail.body && detail.body !== body && <div><h4>原交办正文</h4><p className="receipt-directed">{detail.body}</p></div>}
        {inputs.length > 0 && <div><h4>随交办附上的材料</h4><ReceiptEvidence evidence={inputs} onOpen={onOpenEvidence} /></div>}
        {!body.trim() && !patch && !checks.length && !outputEvidence.length && !inputs.length && !detail.body &&
          <p>这封回执没有附交付物或逐项验收记录。</p>}
      </div>
    </details>
    <div className="receipt-archive">
      <button type="button" className="text-toggle-button" aria-expanded={archiveOpen} aria-controls={archiveId}
        onClick={() => setArchiveOpen(previous => !previous)}>{archiveOpen ? '收起技术详情' : '技术详情'}</button>
      {archiveOpen && <div id={archiveId} className="receipt-archive-body">
        <div>交接编号：<code>{detail.handoffId}</code></div>
        <div>发送人编号：<code>{detail.sender}</code></div>
        <div>收件人编号：<code>{detail.recipient}</code></div>
        {Array.from(new Set([...(receipt.evidenceIds ?? []), ...outputEvidence.map(item => item.id), ...inputs.map(item => item.id)]))
          .map(id => <div key={id}>证据编号：{id}</div>)}
        <pre aria-label="原始回执 JSON">{JSON.stringify({
          handoffId: detail.handoffId, projectId: detail.projectId, taskId: detail.taskId,
          inputVersion: detail.inputVersion, sequence: detail.sequence, receipt: receipt.rawMetadata ?? receipt,
        }, null, 2)}</pre>
      </div>}
    </div>
  </section>;
}
