import { isModelId } from './model-id.mjs';
import { readGeminiReply } from './runtime/gemini-reply.mjs';
const asModelId = model => isModelId(model) ? model : null;

// Only an isolated text body is useful as a draft. This never participates
// in the protocol used to acknowledge a receipt, transfer work or run tools.
export function readableBody(text) {
  if(typeof text!=='string' || !text.trim() || text.length>262144) return;
  try {
    const {reply}=readGeminiReply(text);
    if (!reply.tool && !reply.delegation && !reply.result?.delegation && typeof reply.body==='string' && reply.body.trim())
      return reply.body;
  } catch { /* Incomplete JSON and unrecognized messages stay out of previews. */ }
}

// The operator sees only the browser slot and changes in the page's state.
// Never copy a title, query, link, target id or arbitrary DOM text to run metadata.
const phases = new Set(['sent','unlinked','linked','working','responding','finishing','answered','cancelled','failed']);
const timeoutMessages = new Set(['The operation was aborted due to timeout','gemini_reply_timeout']);
export const cloudTimedOut = code => timeoutMessages.has(code);

export function installCloudProgress(store) {
  const db=store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS gemini_web_progress(
    id TEXT PRIMARY KEY, sent_at TEXT, observed_at TEXT, changed_at TEXT,
    phase TEXT NOT NULL, page_model TEXT, page_effort TEXT,
    FOREIGN KEY(id) REFERENCES gemini_web_tasks(id) ON DELETE CASCADE
  ) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS gemini_web_previews(
    id TEXT PRIMARY KEY REFERENCES gemini_web_tasks(id) ON DELETE CASCADE,
    body TEXT NOT NULL, observed_at TEXT NOT NULL
  ) STRICT`);
  const update=db.prepare(`INSERT INTO gemini_web_progress(id,sent_at,observed_at,changed_at,phase,page_model,page_effort)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    observed_at=excluded.observed_at,phase=excluded.phase,
    changed_at=CASE WHEN phase<>excluded.phase THEN excluded.changed_at ELSE changed_at END`);
  function observe(job,phase,model,effort) {
    if(!phases.has(phase)) return;
    const now=Date.now();
    // Reuse the existing browser observation. Do not poll faster, write on every
    // tick or misleadingly report a repeated observation as new progress.
    if(job.seenPhase===phase && now-job.seenAt<60_000) return;
    const stamp=new Date(now).toISOString();
    update.run(job.row.id,phase==='sent'?stamp:null,stamp,stamp,phase,
      asModelId(model), ['low','medium','high','max'].includes(effort)?effort:null);
    job.seenAt=now;
    job.seenPhase=phase;
  }
  const state=db.prepare(`SELECT g.slot,g.counted,g.state,g.conversation IS NOT NULL AS linked,
    g.submitted,p.phase,p.page_model,p.page_effort,p.sent_at,p.changed_at,p.observed_at,
    g.response IS NOT NULL AND g.state IN ('done','fetched') AS answer,
    EXISTS(SELECT 1 FROM gemini_web_previews d WHERE d.id=g.id) AS draft
    FROM gemini_web_tasks g LEFT JOIN gemini_web_progress p USING(id)
    WHERE g.run=? AND g.handoff=? AND g.project=? AND g.task=? AND g.peer=1 AND g.assistant IS NULL
    ORDER BY g.rowid DESC LIMIT 1`);
  const legacy=db.prepare(`SELECT created_at FROM timeline_events
    WHERE project_id=? AND task_id=? AND handoff_id=? AND status='gemini_submitted'
      AND created_at>=? AND (? IS NULL OR created_at<=?) ORDER BY event_id DESC LIMIT 1`);
  const receipt=db.prepare(`SELECT 1 FROM handoff_receipts r JOIN execution_claims c ON c.handoff_id=r.handoff_id
    JOIN execution_receipt_history e ON e.handoff_id=r.handoff_id AND e.claim_id=c.claim_id
    WHERE r.handoff_id=? AND c.run_id=? AND e.accepted=1`);
  store.cloudProgress=(project,task,handoff,run,until=null)=>{
    if(!run || !handoff) return;
    const row=state.get(run,handoff,project,task);
    if(!row || !['edge','chrome'].includes(row.slot)) return;
    const sentAt=row.sent_at ?? (row.counted && !row.phase ?
      legacy.get(project,task,handoff,row.submitted,until,until)?.created_at : null);
    return { slot:row.slot, state:row.state, phase:row.phase ?? null,
      submittedAt:sentAt ?? null, lastProgressAt:row.changed_at ?? sentAt ?? null,
      checkedAt:row.observed_at ?? null, linked:!!row.linked, counted:!!row.counted,
      webStopped:['done','fetched','cancelled','confirmed_stopped'].includes(row.state),
      answerSaved:!!row.answer, ...(row.draft && {draftSaved:true}), receiptSaved:!!receipt.get(handoff,run),
      pageModel:asModelId(row.page_model), pageEffort:row.page_effort ?? null };
  };
  // A local preview is deliberately separate from accepting, stopping or retrying.
  // The lookup is bound to the current run, claim and version. It must never show
  // the previous draft, a tool invocation, or another project's response.
  store.cloudPreview=(project,task,handoff)=>{
    const row=db.prepare(`SELECT g.response,g.slot,g.state,g.conversation,d.body AS draft FROM handoffs h
      JOIN tasks t USING(project_id,task_id) JOIN outbox o USING(handoff_id)
      JOIN execution_runs r ON r.handoff_id=h.handoff_id AND r.run_id=o.run_id
      JOIN gemini_web_tasks g ON g.run=r.run_id AND g.handoff=h.handoff_id AND g.project=h.project_id
        AND g.task=h.task_id AND g.claim=h.claim_id AND g.peer=1 AND g.assistant IS NULL
      LEFT JOIN gemini_web_previews d ON d.id=g.id
      WHERE h.project_id=? AND h.task_id=? AND h.handoff_id=? AND h.recipient='gemini' AND h.input_version=t.input_version
      AND h.status='reconciling' AND t.archived_at IS NULL AND r.state='reconciling'
      ORDER BY g.rowid DESC LIMIT 1`).get(project,task,handoff);
    if(row?.draft && row.conversation && ['uncertain','confirmed_stopped'].includes(row.state))
      return {body:row.draft,slot:row.slot,taskId:task,handoffId:handoff,projectId:project,unconfirmed:true};
    if(!row?.response || !['done','fetched'].includes(row.state)) return;
    try {
      const body=readableBody(JSON.parse(row.response).text);
      if(body) return {body,slot:row.slot,taskId:task,handoffId:handoff,projectId:project};
    } catch { /* Unknown formats remain local. */ }
  };
  return observe;
}
