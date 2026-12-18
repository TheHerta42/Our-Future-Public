import { describe, expect, it } from 'vitest';
import { normalizeInboxDetail, normalizeInboxEntry, normalizeTimelineEvent, normalizeWorkflowInfo } from './normalize';

const scope = { projectId: 'studio', taskId: 'mail', handoffId: 'handoff-1', recipient: 'user', inputVersion: 'v2' };
const message = '空列表还有一个判断待补，退回执行。';
const preview = {
  memberId: 'antigravity', stage: 'supervise', outcome: 'return', handoffMessage: message, receiptId: 'receipt-1',
  transition: { action: 'return', nextStage: 'execute', nextMember: 'deepseek', status: 'active' },
  checkStats: { passed: 1, total: 3 },
};

describe('receipt transport', () => {
  it('shares only the public view between list and timeline, keeping authorized raw data in the mailbox detail', () => {
    const result = { body: '定向核验记录', patch: '-old\n+new' };
    const checks = [{ id: 'input', status: 'passed' }, { id: 'empty', status: 'failed', reason: '空列表报错' },
      { id: 'history', status: 'pending' }];
    const evidence = [{ id: 'diff-1', name: 'mail.patch', accessStatus: 'authorized' }];
    const wire = { ...preview, result, checks, evidence, planVersion: 'plan-1' };
    const entry = normalizeInboxEntry({ ...scope, receiptPreview: wire });
    const event = normalizeTimelineEvent({ ...scope, eventId: 'event-1', eventType: 'receipt', summary: '已提交', receiptPreview: wire });
    expect(entry?.receiptPreview).toEqual(preview);
    expect(event?.receiptPreview).toEqual(preview);
    expect(event?.summary).toBe(message);
    expect(normalizeInboxEntry({ ...scope, hasAccess: false, receiptPreview: wire })?.receiptPreview).toBeUndefined();
    const detail = normalizeInboxDetail({ ...scope, receipt: wire });
    expect(detail?.receipt).toMatchObject({ ...preview, result, checks, evidence, planVersion: 'plan-1', rawMetadata: wire });
  });

  it.each(['workbuddy','workbuddy-intl'])('keeps the authorized desktop answer for %s in a daily conversation',sender=>{
    const entry={...scope,eventId:'message-29',sender,eventType:'receipt',summary:'已接收的摘要原文',
      receiptPreview:{memberId:sender,handoffMessage:'已完成交办并回传回复。',outcome:'complete',result:{body:'私有内容'}}};
    const event=normalizeTimelineEvent(entry);
    expect(event?.summary).toBe(entry.summary);
    expect(JSON.stringify(event)).not.toContain('私有内容');
    expect(normalizeTimelineEvent({...entry,summary:'',receiptPreview:entry.receiptPreview})?.summary).toBe(entry.receiptPreview.handoffMessage);
    expect(normalizeTimelineEvent({...entry,receiptPreview:{...entry.receiptPreview,stage:'supervise'}})?.summary).toBe(entry.receiptPreview.handoffMessage);
  });

  it('preserves a legacy public summary without substituting the directed reply or inventing a check outcome', () => {
    const receipt = { summary: '已转交', body: '仅交办人可见', checkStats: { passed: 5, total: 2 } };
    const detail = normalizeInboxDetail({ ...scope, receipt });
    expect(detail?.receipt?.handoffMessage).toBe('已转交');
    expect(detail?.receipt?.checkStats).toBeUndefined();
    expect(detail?.receipt?.outcome).toBeUndefined();
    expect(normalizeInboxEntry({ ...scope, receiptPreview: { memberId: 'codex', handoffMessage: '早期回执' } })?.receiptPreview)
      .toMatchObject({ memberId: 'codex', handoffMessage: '早期回执', outcome: undefined });
    expect(normalizeInboxDetail({ ...scope, receipt: { body: receipt.body } })?.receipt?.handoffMessage).toBeUndefined();
    expect(normalizeTimelineEvent({ ...scope, eventId: 'event-2', eventType: 'status', receiptPreview: preview })?.receiptPreview).toBeUndefined();
  });

  it('keeps the last three valid public turns in Hub order and preserves legacy workflow compatibility', () => {
    const turns = [1, 2, 3, 4].map(i => ({
      stage: 'draft', memberId: 'codex', outcome: 'complete', message: '交接 ' + i,
      handoffId: 'h' + i, receiptId: 'r' + i, at: 'time-' + i, privateResult: 'directed text',
    }));
    const flow = normalizeWorkflowInfo({ workflowId: 'workflow', inputVersion: 'v2', status: 'needs_review',
      waitingReceiptId: 'r4', waitingHandoffId: 'h4', recentChatter: [...turns, { ...turns[0], stage: 'nonsense' }] });
    expect(flow?.recentChatter?.map(turn => turn.message)).toEqual(['交接 2', '交接 3', '交接 4']);
    expect(flow?.recentChatter?.at(-1)).toMatchObject({ memberName: 'Codex', handoffId: 'h4', receiptId: 'r4' });
    expect(flow?.recentChatter?.at(-1)).not.toHaveProperty('privateResult');
    expect(flow).toMatchObject({ waitingReceiptId: 'r4', waitingHandoffId: 'h4', inputVersion: 'v2' });
    expect(normalizeWorkflowInfo({ workflowId: 'old' })?.recentChatter).toBeUndefined();
  });
});
