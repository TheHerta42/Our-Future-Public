import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readGeminiReply } from './gemini-reply.mjs';

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const peerDigest=(prompt,model)=>createHash('sha256')
  .update(JSON.stringify(model?[prompt,null,model]:[prompt,null])).digest('hex');

export function changedReadContext() {
  return Object.assign(new Error('交办、账号、文件或归档已变化，未继续发送。请核对后重试。'),{code:'GEMINI_READ_CONTEXT_CHANGED'});
}

// A failed last turn can follow several successful project reads. The last
// turn MUST have stopped before beforeSend(). Never replay a model command
// that could have effects, a completed response, or a non-project read.
export function readPrefix(db,runRoot,handoff,runId,{verify=false,slot,follow=true}={}) {
  const source=db.prepare(`SELECT r.run_id, h.project_id, h.task_id, h.input_version, c.claim_id, json_extract(r.metadata,'$.cloudSlot') slot
    FROM execution_runs r JOIN execution_claims c ON c.run_id=r.run_id AND c.handoff_id=r.handoff_id
    JOIN handoffs h ON h.handoff_id=r.handoff_id JOIN tasks t USING(project_id,task_id)
    JOIN project_connections pc ON pc.project_id=h.project_id
    WHERE r.handoff_id=? AND r.run_id=? AND r.source='automatic' AND json_extract(r.metadata,'$.provider')='gemini-hub-session'
    AND r.requested_model IS h.requested_model AND h.visible=1 AND h.rowid>pc.after_handoff
    AND h.recipient='gemini' AND h.kind='assignment' AND h.purpose='daily' AND t.mode='daily'
    AND c.recipient=h.recipient AND c.input_version=h.input_version AND t.input_version=h.input_version
    AND ((r.state IN ('ended','failed') AND c.state='revoked' AND r.ended_at IS NOT NULL) OR
    (r.state='reconciling' AND c.state='active' AND h.claim_id=c.claim_id AND h.status='reconciling'))
    AND NOT EXISTS (SELECT 1 FROM handoff_receipts WHERE handoff_id=h.handoff_id)
    AND NOT EXISTS (SELECT 1 FROM execution_completion_journal WHERE claim_id=c.claim_id)`).get(handoff,runId);
  if(!source || !uuid.test(runId) || !['edge','chrome'].includes(source.slot)) return;
  const rows=db.prepare('SELECT id,project,task,handoff,claim,slot,peer,assistant,state,counted,target,digest,files,conversation,'+
    'CASE WHEN length(response) <= 16384 THEN response END AS data,response IS NULL AS empty FROM gemini_web_tasks WHERE run=? ORDER BY rowid LIMIT 10').all(runId);
  if(!rows.length || rows.length>9 || rows.some(r=>r.project!==source.project_id || r.task!==source.task_id ||
    r.handoff!==handoff || r.claim!==source.claim_id || r.slot!==source.slot || r.peer!==1 || r.assistant!==null ||
    !uuid.test(r.id) || !/^[a-f\d]{64}$/.test(r.digest))) return;
  const last=rows.pop();
  if(last.state!=='failed' || last.counted!==0 || last.target!==null || last.conversation!==null || !last.empty) return;
  if(!rows.length) {
    // A repeat interruption can itself be pre-send. Only follow the explicit
    // restoration event for this run, and never jump over a submitted turn.
    if(!follow) return;
    const earlier=db.prepare(`SELECT g.run FROM execution_runs r JOIN timeline_events e ON e.handoff_id=r.handoff_id
      JOIN timeline_activity a USING(event_id) JOIN gemini_web_tasks g ON a.detail=g.id AND g.handoff=r.handoff_id
      WHERE r.run_id=? AND e.status='gemini_reads_restored' AND e.sender='gemini' AND e.input_version=?
      AND e.created_at BETWEEN r.created_at AND r.ended_at AND g.run<>r.run_id AND g.slot=? AND g.digest=?
      AND g.state='failed' AND g.counted=0 AND g.submitted<=r.created_at
      AND NOT EXISTS (SELECT 1 FROM gemini_web_tasks t WHERE t.handoff=g.handoff AND t.rowid>g.rowid
        AND (t.state<>'failed' OR t.counted<>0 OR t.digest<>g.digest OR t.slot<>g.slot))
      ORDER BY e.rowid DESC LIMIT 1`).get(runId,source.input_version,source.slot,last.digest);
    if(!earlier) return;
    const original=readPrefix(db,runRoot,handoff,earlier.run,{verify,slot,follow:false});
    if(!original || original.nextDigest!==last.digest) throw changedReadContext();
    return original;
  }
  const reads=[];
  for(const row of rows) {
    if(row.state!=='fetched' || row.counted!==1 || row.files!=='[]' || !row.data) return;
    let raw,reply;
    try {
      const result=JSON.parse(row.data);
      if(!Array.isArray(result.files) || result.files.length || typeof result.text!=='string') return;
      raw=result.text;
      ({reply}=readGeminiReply(raw));
    } catch { return; }
    if(reply.tool!=='read_project_file' || Object.keys(reply).length!==2 || !reply.arguments ||
      Object.keys(reply.arguments).length!==1 || typeof reply.arguments.path!=='string' || !reply.arguments.path.trim()) return;
    if(verify) {
      const archive=join(runRoot,runId,'gemini-artifacts',row.id,'result.md');
      try {
        const info=lstatSync(archive);
        if(!info.isFile() || info.size!==Buffer.byteLength(raw) || readFileSync(archive,'utf8')!==raw) throw changedReadContext();
      } catch { throw changedReadContext(); }
    }
    reads.push({digest:row.digest,path:reply.arguments.path});
  }
  if(slot && source.slot!==slot) throw changedReadContext();
  return {reads,nextDigest:last.digest,unsentId:last.id};
}

// Reread through the current claim's MCP permissions. Verify the previous
// outbound payload before each read AND the unsent payload before transmission.
export async function restoreReads(prefix,instructions,model,read) {
  const history=[];
  const matches=digest=>peerDigest([...instructions,...history].join('\n\n'),model)===digest;
  for(const {path,digest} of prefix.reads) {
    if(!matches(digest)) throw changedReadContext();
    let result;
    try { result=await read(path); } catch { throw changedReadContext(); }
    if(typeof result?.text!=='string' || typeof result.sha256!=='string') throw changedReadContext();
    history.push(JSON.stringify({tool:'read_project_file',arguments:{path},result}));
  }
  if(!matches(prefix.nextDigest)) throw changedReadContext();
  return history;
}
