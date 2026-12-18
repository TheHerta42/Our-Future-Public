import { createHash } from 'node:crypto';
import { operationFingerprint, HubError } from './store.mjs';
import { isDesktopMember } from './desktop-members.mjs';

const canReceive = scope => ['read', 'edit', 'work'].includes(scope);

// The old submit_evidence response in a daily chat did not include a handoff ID.
// Reproduce the original operation digest from its exact immutable snapshot and
// the accepted claim. A guessed ID, an input, or a different run will not match.
function matchesSubmission(row) {
  const bytes = Buffer.from(row.bytes);
  if (bytes.length > 1024 * 1024 || createHash('sha256').update(bytes).digest('hex') !== row.sha256) return false;
  const common = { handoffId:row.handoff_id, claimId:row.claim_id, requestId:row.request_id,
    inputVersion:row.input_version, name:row.name, mimeType:row.media_type };
  const text = bytes.toString('utf8');
  const formats = Buffer.from(text).equals(bytes) ? [{ text }] : [];
  formats.push({ contentBase64:bytes.toString('base64') });
  return formats.some(content => [row.run_id, undefined].some(runId =>
    operationFingerprint({ ...common, runId, ...content }) === row.fingerprint));
}

// Share only explicitly submitted outputs of this stage with its designated
// recipient. No globally visible task attachments, private drafts, browser
// captures, other workers' inputs or referenced files are copied.
export function returnEvidence(desk, b, rows, access) {
  if (!b.task || !canReceive(access) || isDesktopMember(b.lead)) return [];
  const settings = desk.rootSettings(b);
  if (settings.mode !== 'free' || !canReceive(settings.scope) || settings.direct?.files?.length) return [];
  const ids = new Set();
  let lookup;
  for (const source of rows) {
    if (source.ordinal < 0 || !canReceive(source.access) || source.outcome !== 'complete' ||
        !source.replied || !source.evidence?.length || !source.grant?.consumed || source.grant.revoked) continue;
    lookup ??= desk.db.prepare(`SELECT h.handoff_id,h.input_version,c.claim_id,c.run_id,o.request_id,o.fingerprint,
        e.name,e.media_type,e.sha256,e.bytes
      FROM handoffs h JOIN handoff_receipts r USING(handoff_id)
      JOIN execution_receipt_history a ON a.handoff_id=h.handoff_id AND a.receipt_id=json_extract(r.body,'$.receiptId')
      JOIN execution_claims c ON c.claim_id=a.claim_id AND c.handoff_id=h.handoff_id AND c.recipient=h.recipient
      JOIN evidence e ON e.project_id=h.project_id AND e.task_id=h.task_id AND e.input_version=h.input_version
      JOIN operations o ON o.project_id=h.project_id AND o.actor=h.recipient AND o.kind='submit_evidence'
        AND json_extract(o.response,'$.id')=e.evidence_id
      WHERE h.project_id=? AND h.task_id=? AND h.input_version=? AND h.handoff_id=? AND h.recipient=?
        AND h.purpose='daily' AND h.visible=1 AND h.status='completed' AND e.evidence_id=?
        AND r.input_version=h.input_version AND a.input_version=h.input_version AND c.input_version=h.input_version
        AND a.accepted=1 AND a.outcome='complete'
        AND EXISTS (SELECT 1 FROM json_each(r.body,'$.evidenceIds') WHERE value=e.evidence_id)`);
    for (const id of source.evidence) {
      if (ids.has(id)) continue;
      const row = lookup.get(b.project,b.task,b.version,source.outputId ?? source.id,source.member,id);
      if (row && matchesSubmission(row)) ids.add(id);
      if (ids.size > 100) throw new HubError(409,'DELEGATION_OUTPUT_LIMIT','本阶段交付的附件超过 100 份，请分批交接。');
    }
  }
  return [...ids];
}
