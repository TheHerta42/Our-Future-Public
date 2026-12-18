const closed = new Set(['completed','cancelled','superseded','revoked','rejected','interrupted']);
const waiting = new Set(['failed','budget_paused','reconciling','waiting_approval','waiting_rebind','paused','pause_requested']);

const answerOf = row => {
  const result=row?.body && JSON.parse(row.body)?.result;
  return [result,result?.body,result?.answer,result?.question].find(v=>typeof v==='string');
};
function handoff(db, id) {
  return db.prepare(`SELECT h.status, h.recipient, o.state AS dispatch,r.body,d.resolution
    FROM handoffs h LEFT JOIN outbox o USING(handoff_id)
    LEFT JOIN handoff_receipts r USING(handoff_id) LEFT JOIN handoff_decisions d USING(handoff_id)
    WHERE h.handoff_id=?`).get(id);
}
function jobState(h) {
  if (!h || h.resolution==='close') return 'cancelled';
  if (h.body && JSON.parse(h.body).outcome==='decision' && !h.resolution) return 'needs_reply';
  if (closed.has(h.status)) return h.status;
  if (waiting.has(h.dispatch)) return h.dispatch;
  return h.status==='claimed' ? 'running' : h.status;
}

export function deliveryView(db, turnId) {
  const link=db.prepare('SELECT * FROM team_deliveries WHERE discussion_id=?').get(turnId);
  if (!link) return;
  const intro={route:link.route,brief:link.brief,handoffId:link.current_id,createdAt:link.created_at};
  if (link.route==='workflow') {
    const workflow=db.prepare('SELECT step,status FROM execution_workflows WHERE workflow_id=?').get(link.workflow_id);
    const status=link.final_id ? 'completed' : workflow?.status ?? 'superseded';
    return {...intro, workflowId:link.workflow_id,status,step:workflow?.step,
      ...(link.final_id && {result:answerOf(handoff(db,link.final_id))})};
  }
  const job=handoff(db,link.current_id);
  const group=db.prepare('SELECT id,state,summary_id,note FROM delegate_batches WHERE origin=?').get(link.current_id);
  const config=db.prepare('SELECT settings,policy FROM delegate_origins WHERE id=?').get(link.current_id);
  const settings=config && JSON.parse(config.settings);
  const root={...intro, member:job?.recipient,scope:settings?.scope,management:settings?.mode,solo:config?.policy==='solo'};
  if (!group) return {...root,status:jobState(job),result:answerOf(job)};
  const row=db.prepare(`SELECT count(*) AS total,count(r.handoff_id) AS received FROM delegate_seats s
    LEFT JOIN handoff_receipts r ON r.handoff_id=s.id WHERE s.batch=? AND s.ordinal>=0`).get(group.id);
  const final=group.summary_id && handoff(db,group.summary_id);
  const held=db.prepare(`SELECT b.state,o.state AS dispatch,h.status FROM delegate_batches b
    LEFT JOIN delegate_seats s ON s.batch=b.id LEFT JOIN handoffs h ON h.handoff_id=s.id
    LEFT JOIN outbox o ON o.handoff_id=s.id WHERE b.root=? AND b.state NOT IN ('completed','rejected','revoked') AND
    (b.state IN ('pending','blocked') OR o.state IN ('failed','budget_paused','reconciling','waiting_approval')
    OR h.status IN ('paused','waiting_rebind','reconciling','cancelled','superseded'))
    ORDER BY CASE WHEN b.state='pending' THEN 0 ELSE 1 END LIMIT 1`).get(group.id);
  const status=group.state==='completed' && final ? jobState(final) :
    closed.has(group.state) ? group.state : held?.state==='pending' ? 'pending' :
    group.state==='blocked' ? 'blocked' : held ? 'attention' : group.state;
  return {...root,...row,delegationId:group.id,status,note:group.note ?? undefined,result:answerOf(final)};
}

export function activeTeamDelivery(db, task) {
  if (!task) return false;
  const latest=db.prepare(`SELECT d.discussion_id FROM team_deliveries d JOIN team_batches b ON b.batch_id=d.discussion_id
    WHERE b.project_id=? AND b.task_id=? AND b.input_version=? ORDER BY b.rowid DESC LIMIT 1`)
    .get(task.project_id,task.task_id,task.input_version);
  return !!latest && !closed.has(deliveryView(db,latest.discussion_id).status);
}

// Only show the delivery associated with the latest assignment. A separate
// project conversation or a later independent workflow clears its indicator.
export function deliveryBadge(db,row) {
  const link=db.prepare(`WITH last AS (
    SELECT handoff_id,project_id,task_id,purpose FROM handoffs
      WHERE project_id=? AND task_id=? AND input_version=? AND kind='assignment'
      ORDER BY rowid DESC LIMIT 1)
    SELECT d.discussion_id FROM last h
    LEFT JOIN delegate_seats s ON s.id=h.handoff_id
    LEFT JOIN delegate_batches child ON child.id=s.batch
    LEFT JOIN delegate_batches root ON root.id=child.root
    LEFT JOIN execution_workflows w ON h.purpose='workflow' AND w.project_id=h.project_id AND w.task_id=h.task_id
    JOIN team_deliveries d ON d.current_id=COALESCE(root.origin,h.handoff_id) OR d.workflow_id=w.workflow_id
    JOIN team_batches b ON b.batch_id=d.discussion_id
    WHERE b.project_id=h.project_id AND b.task_id=h.task_id AND b.input_version=? LIMIT 1`)
    .get(row.project_id,row.task_id,row.input_version,row.input_version);
  if(!link) return {};
  const d=deliveryView(db,link.discussion_id);
  if (d.status==='completed') return {teamActivity:'已交付'};
  if (closed.has(d.status)) return {teamActivity:'已结束'};
  if (d.status==='pending') return {teamActivity:'待你审批'};
  if (d.status==='needs_reply') return {teamActivity:'待你拍板'};
  if (['summarizing','reviewing'].includes(d.status)) return {teamActivity:d.status==='summarizing'?'汇总中':'审批中'};
  if (d.status==='held') return {teamActivity:'等你放行'};
  if (waiting.has(d.status) || ['needs_review','attention','blocked'].includes(d.status)) return {teamActivity:'待处理'};
  if (d.route==='workflow') return {teamActivity:'工作流进行中'};
  if (d.total) return {teamActivity:'已交回 '+d.received+'/'+d.total};
  return {teamActivity:d.solo?'执行中':'统筹中'};
}
