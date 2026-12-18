import { createHash,createHmac,randomBytes,randomUUID } from 'node:crypto';
import { readFileSync,lstatSync } from 'node:fs';
import { join } from 'node:path';
import { HubError } from './store.mjs';
import { readGeminiReply,isPlainReceipt } from './runtime/gemini-reply.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const deny=message=>{throw new HubError(409,'GEMINI_READBACK',message);};
const missing='没有符合当前交办的完整文字回执。请核对账号、事项版本与原始记录。';
const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// Operator-confirmed import of an archived answer. A retry may have closed
// the original claim. Never reopen it, run old tool calls or trust client text.
// Only read-only seats may borrow a prior attempt on the SAME handoff.
export function createGeminiReadback({store,execution,runRoot,active=()=>false}) {
  const db=store.db, key=randomBytes(32);
  const match=db.prepare( `SELECT h.rowid AS seq,h.*,t.revision,c.run_id AS currentRun,
    json_extract(r.metadata,'$.cloudSlot') AS slot,s.batch,s.ordinal,s.access,b.lead
    FROM handoffs h JOIN tasks t USING(project_id,task_id)
    JOIN projects p USING(project_id) JOIN project_connections pc USING(project_id)
    JOIN outbox o USING(handoff_id) JOIN execution_claims c ON c.claim_id=h.claim_id AND c.handoff_id=h.handoff_id
    JOIN execution_runs r ON r.handoff_id=h.handoff_id AND r.run_id=o.run_id AND c.run_id=r.run_id
    JOIN delegate_seats s ON s.id=h.handoff_id JOIN delegate_batches b ON b.id=s.batch
    WHERE h.project_id=? AND h.task_id=? AND h.handoff_id=? AND h.visible=1
      AND t.archived_at IS NULL AND p.archived_at IS NULL AND h.rowid>pc.after_handoff
      AND t.mode='daily' AND t.status='needs_review' AND h.kind='assignment' AND h.purpose='daily'
      AND h.input_version=t.input_version AND c.input_version=h.input_version
      AND h.recipient='gemini' AND c.recipient=h.recipient AND c.state='active'
      AND o.state='reconciling' AND h.status='reconciling' AND r.state='reconciling' AND r.ended_at IS NULL
      AND r.source='automatic' AND json_extract(r.metadata,'$.provider')='gemini-hub-session'
      AND s.member=h.recipient AND s.slot=json_extract(r.metadata,'$.cloudSlot') AND s.ordinal>=0
      AND b.project=h.project_id AND b.task=h.task_id AND b.version=h.input_version AND b.state='running'
      AND NOT EXISTS(SELECT 1 FROM handoff_receipts WHERE handoff_id=h.handoff_id)
      AND NOT EXISTS(SELECT 1 FROM delegate_drafts WHERE handoff=h.handoff_id)
      AND NOT EXISTS(SELECT 1 FROM execution_completion_journal WHERE claim_id=h.claim_id)
      AND NOT EXISTS(SELECT 1 FROM gemini_web_tasks g WHERE g.handoff=h.handoff_id AND
        (g.state IN ('preparing','running','applying','uncertain') OR g.counted=1 AND g.state<>'fetched'))
    `);
  const candidates=db.prepare(`SELECT g.id,g.response,g.run,g.claim,g.slot,e.created_at AS receivedAt
    FROM gemini_web_tasks g JOIN execution_claims c ON c.claim_id=g.claim AND c.run_id=g.run AND c.handoff_id=g.handoff
    JOIN execution_runs r ON r.run_id=g.run AND r.handoff_id=g.handoff
    JOIN timeline_activity a ON a.detail=g.id JOIN timeline_events e ON e.event_id=a.event_id AND e.handoff_id=g.handoff
    WHERE g.project=? AND g.task=? AND g.handoff=? AND g.slot=? AND c.input_version=?
      AND c.recipient='gemini' AND g.peer=1 AND g.assistant IS NULL AND g.state='fetched' AND g.counted=1
      AND e.status IN ('gemini_fetched','gemini_reply_read') AND e.sender='gemini' AND e.input_version=c.input_version
      AND g.slot=json_extract(r.metadata,'$.cloudSlot') AND json_extract(r.metadata,'$.provider')='gemini-hub-session'
      AND ((r.run_id=? AND c.state='active') OR (? IN ('text','read') AND c.state='revoked' AND r.state='ended' AND r.ended_at IS NOT NULL))
      AND g.files='[]' AND length(g.response) <= 524288 ORDER BY g.rowid DESC LIMIT 48`);
  function inspect(project,task,handoff,verify) {
    const current=match.get(project,task,handoff);
    if(!current || active(current.currentRun)) return;
    for(const row of candidates.iterate(project,task,handoff,current.slot,current.input_version,current.currentRun,current.access)) {
      let raw,reply,repaired;
      try {
        const response=JSON.parse(row.response);
        if(!Array.isArray(response.files) || response.files.length || typeof response.text!=='string') continue;
        raw=response.text;
        ({reply,repaired}=readGeminiReply(raw));
      } catch { continue; }
      if(!isPlainReceipt(reply) || reply.outcome!=='complete' || !uuid.test(row.run) || !uuid.test(row.id)) continue;
      if(verify) {
        const path=join(runRoot,row.run,'gemini-artifacts',row.id,'result.md');
        let intact=false;
        try {
          const info=lstatSync(path);
          intact=info.isFile() && info.size===Buffer.byteLength(raw) && readFileSync(path,'utf8')===raw;
        } catch {}
        if(!intact) deny('本机归档与工作台保存的回复不一致，未取回，也没有重新派发。');
      }
      const source={geminiTaskId:row.id,sourceRunId:row.run,slot:row.slot,receivedAt:row.receivedAt,
        sha256:hash(raw),layoutRepaired:repaired,earlierAttempt:row.run!==current.currentRun};
      return {current,source,reply};
    }
  }
  function proofOf({current,source,reply},expires) {
    return createHmac('sha256',key).update(JSON.stringify([current,source,reply,expires])).digest('hex');
  }
  function readback(project,task,handoff,input) {
    store.requireTask(project,task,'user',{active:true});
    if(input?.action==='preview' && Object.keys(input).length===1) {
      const preview=inspect(project,task,handoff,true);
      if(!preview) deny(missing);
      const expires=Date.now()+300000;
      const {source,reply}=preview;
      return {summary:reply.summary,body:reply.body,slot:source.slot,receivedAt:source.receivedAt,
        earlierAttempt:source.earlierAttempt,layoutRepaired:source.layoutRepaired,proof:proofOf(preview,expires),expires};
    }
    if(input?.action!=='confirm' || !uuid.test(input.requestId) || !Number.isSafeInteger(input.expires) ||
        typeof input.proof!=='string' || Object.keys(input).some(k=>!['action','proof','expires','requestId'].includes(k))) {
      deny('请先预览工作台保存的原回复。');
    }
    return store.operation(project,'user',input.requestId,'gemini_recover_reply',{task,handoff,input},()=>{
      const preview=inspect(project,task,handoff,true);
      if(!preview || Date.now()>=input.expires || proofOf(preview,input.expires)!==input.proof) deny('交办或预览已变化，请重新核对。');
      const {current,source,reply}=preview;
      const evidence=store.publishEvidenceInTransaction({projectId:project,taskId:task,inputVersion:current.input_version,
        id:randomUUID(),name:'reply.md',bytes:reply.body,mediaType:'text/markdown'});
      execution.publishActivity(current,'working','gemini_reply_recovered','经你核对，取回了本机保存的原回复',source.geminiTaskId);
      const receipt=execution.finishInTransaction(project,'gemini',{handoffId:handoff,claimId:current.claim_id,runId:current.currentRun,
        inputVersion:current.input_version,outcome:reply.outcome,summary:reply.summary,evidenceIds:[evidence.id],
        result:{body:reply.body,operatorRecovery:{...source,confirmedAt:new Date().toISOString()}}});
      if(!receipt.accepted) deny('原交办已变化，未写入回执。');
      const next=store.delegation.batch(current.batch);
      if(!next || next.state==='blocked') deny(next?.note || '分工已变化，请核对接手人。');
      return {recovered:true,receiptId:receipt.receiptId,handoffId:handoff,nextHandoffId:next.summary_id};
    });
  }
  return {available:(project,task,handoff)=>!!inspect(project,task,handoff,false),readback};
}
