// A handoff, not an execution attempt, is the unit displayed in the workbench.
// This module is a read-only projection. It never claims a job or touches the queue.
import { combine,counters,organizeUsage } from '../relay-kit/meter.mjs';
import { ASSISTANTS } from './store.mjs';
import { DESKTOP_MEMBERS } from './desktop-members.mjs';
import { normalizeModelFields } from './execution.mjs';
import { safeModelLabel, summarizeJobs } from '../relay-kit/core.mjs';

export const stationMembers = [...ASSISTANTS, ...DESKTOP_MEMBERS];
const order = ['running','review','queued','waiting','failed','completed'];
const safeState = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,60}$/i.test(value) ? value : null;

export function dispatchState(job) {
  const {status,dispatch} = job;
  if (['completed','replied'].includes(status)) return ['completed','已完成'];
  if (status === 'reconciling' || dispatch === 'reconciling') return ['review','待核对回执'];
  if (status === 'waiting_rebind') return ['review','待重新关联'];
  if (dispatch === 'waiting_approval') return ['review','待批准'];
  if (status === 'paused' || dispatch === 'budget_paused') return ['waiting',dispatch === 'budget_paused' ? '达到启动上限' : '已暂停'];
  if (status === 'pause_requested') return ['running','暂停中'];
  if (status === 'failed' || dispatch === 'failed') return ['failed','执行失败'];
  if (dispatch === 'waiting_session') return ['waiting','等会话空闲'];
  if (dispatch === 'starting') return ['running','启动中'];
  if (status === 'claimed' || dispatch === 'running' || dispatch === 'closing') return ['running',dispatch === 'closing' ? '收尾中' : '执行中'];
  if (job.blocked > 0) return ['waiting','等待前置任务'];
  if (status === 'open' && !job.automatic) return ['waiting','等待接话'];
  return ['queued',job.automatic ? '排队中' : '等待领取'];
}


// A handoff may have been retried or resumed. Reports are keyed to execution IDs.
// For an unmetered completed handoff, count the visible pair just once.
function tokenDetails(db) {
  const measured=db.prepare(`SELECT h.handoff_id AS id,m.reading,json_extract(r.metadata,'$.effectiveModel') AS effectiveModel,
    json_extract(r.metadata,'$.modelSource') AS modelSource,json_extract(r.metadata,'$.model') AS model,
    json_extract(r.metadata,'$.provider') AS provider,json_extract(r.metadata,'$.launchMode') AS mode
    FROM execution_runs r JOIN handoffs h USING(handoff_id)
    JOIN projects p USING(project_id) JOIN tasks t USING(project_id,task_id)
    LEFT JOIN station_meter m ON m.scope='run' AND m.ref=r.run_id
    WHERE h.visible=1 AND h.status NOT IN ('cancelled','superseded') AND h.kind='assignment'
    AND p.archived_at IS NULL AND t.archived_at IS NULL AND r.started_at IS NOT NULL
    AND (? IS NULL OR h.project_id=?) ORDER BY r.rowid`);
  const estimate=db.prepare(`SELECT reading FROM station_meter WHERE scope=? AND ref=? AND stamp=?`);
  const decode=text=>{try{return text?JSON.parse(text):null;}catch{return null;}};
  return projectId=>{
    const groups=new Map();
    for(const row of measured.all(projectId,projectId)) {
      if (!groups.has(row.id)) groups.set(row.id,[]);
      groups.get(row.id).push(row);
    }
    return (row,state)=>{
      const chat=row.purpose==='chat';
      if (chat && state==='completed') {
        const v=decode(estimate.get('chat',row.id,'direct')?.reading);
        const amounts=counters(v);
        if (amounts) return {...amounts,kind:'reported',sources:[v.source],runs:1,reportedRuns:1,model:null,
          transport:v.source==='codex.exec'?'codex-cli':v.source==='acp.prompt'?
            (row.member==='deepseek'?'deepseek-harness-acp':'antigravity-acp'):'chat'};
      }
      const parts=chat?[]:groups.get(row.id)??[];
      const runs=parts.length;
      const last=parts.at(-1);
      const transport=chat?'chat':last?.mode==='deepseek_desktop_bridge'?'deepseek-desktop':
        ['codex-cli','codex-app-server','deepseek-harness-acp','antigravity-acp','antigravity-native',
        'gemini-hub-session','workbuddy-desktop'].includes(last?.provider)?last.provider:null;
      const samples=parts.map(r=>decode(r.reading)).filter(Boolean);
      const totals=combine(samples);
      if (totals) {
        const sources=[...new Set(samples.map(p=>p.source))];
        const models=new Set(parts.filter(p=>p.reading).map(p=>safeModelLabel(normalizeModelFields(p).effectiveModel)));
        return {...totals,kind:runs>samples.length?'partial':'reported',sources,transport,runs,
          reportedRuns:samples.length,model:models.size>1?'多个模型':models.values().next().value,
          calls:samples.every(p=>p.calls>0)?samples.reduce((n,p)=>n+p.calls,0):null};
      }
      if (!['completed','failed','review'].includes(state)) return {kind:'pending',transport,runs};
      if (state==='completed') {
        const v=counters(decode(estimate.get(chat?'chat':'handoff',row.id,row.stamp)?.reading));
        if (v) return {...v,kind:'estimated',transport,runs};
      }
      return {kind:'unknown',transport,runs};
    };
  };
}

function usageGroups(list) {
  const since=Date.now(), groups=new Map();
  for (const row of list) {
    if (row.usage.kind==='pending') continue;
    const model=Object.hasOwn(row.usage,'model') ? row.usage.model : row.effectiveModel??null;
    if (!groups.has(model)) groups.set(model,[]);
    groups.get(model).push(row);
  }
  return Array.from(groups,([model,items])=>{
    const within=days=>organizeUsage(items.filter(r=>!days||since-Date.parse(r.updatedAt)<=days*86400000).map(r=>r.usage));
    return {model,all:within(0),week:within(7),day:within(1)};
  });
}

export function createJobView(db, chatEpoch) {
  const details=tokenDetails(db);
  const table = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?');
  const team = !!table.get('team_assignments');
  const dependencies = db.prepare(`SELECT h.recipient AS member,h.status,o.state AS dispatch,
    o.attempts,${team?'a.name':'NULL'} AS role
    FROM handoffs owner JOIN json_each(owner.dependencies) dep
    JOIN handoffs h ON h.handoff_id=dep.value AND h.project_id=owner.project_id AND h.task_id=owner.task_id
    LEFT JOIN outbox o ON o.handoff_id=h.handoff_id
    ${team?'LEFT JOIN team_assignments a ON a.handoff_id=h.handoff_id':''}
    WHERE owner.handoff_id=? AND h.visible=1 AND h.status NOT IN ('completed','cancelled','superseded')
    ORDER BY dep.key LIMIT 32`);
  const query = db.prepare(`SELECT h.handoff_id AS id,h.project_id AS projectId,p.title AS project,
    h.task_id AS taskId,t.title,h.recipient AS member,h.status,h.purpose,h.step,t.mode,h.input_version AS version,h.updated_at AS stamp,
    h.created_at AS createdAt,coalesce(r.started_at,h.claimed_at) AS startedAt,r.ended_at AS endedAt,
    max(h.updated_at,coalesce(o.updated_at,''),coalesce(r.ended_at,''),coalesce(r.started_at,'')) AS updatedAt,
    o.automatic,o.state AS dispatch,o.attempts,
    CASE WHEN h.status='queued' THEN (SELECT count(*) FROM json_each(h.dependencies) d
      LEFT JOIN handoffs pre ON pre.handoff_id=d.value WHERE pre.status IS NOT 'completed') ELSE 0 END AS blocked,
    coalesce(r.requested_model,h.requested_model) AS requestedModel,r.run_id AS runId,
    json_extract(r.metadata,'$.effectiveModel') AS effectiveModel,json_extract(r.metadata,'$.model') AS model,
    json_extract(r.metadata,'$.modelSource') AS modelSource,
    (SELECT e.receipt_id FROM execution_receipt_history e WHERE e.handoff_id=h.handoff_id
      AND e.accepted=1 ORDER BY e.rowid DESC LIMIT 1) AS receipt,
    ${team ? 'a.name AS role,a.batch_id AS batchId,a.coordinator' : 'NULL AS role,NULL AS batchId,NULL AS coordinator'}
    FROM handoffs h JOIN tasks t USING(project_id,task_id) JOIN projects p USING(project_id)
    LEFT JOIN outbox o USING(handoff_id)
    LEFT JOIN execution_runs r ON r.run_id=coalesce(o.run_id, (SELECT x.run_id FROM execution_runs x
      WHERE x.handoff_id=h.handoff_id ORDER BY x.rowid DESC LIMIT 1)) AND r.handoff_id=h.handoff_id
    ${team ? 'LEFT JOIN team_assignments a ON a.handoff_id=h.handoff_id' : ''}
    WHERE h.kind='assignment' AND h.visible=1 AND h.status NOT IN ('cancelled','superseded')
      AND p.archived_at IS NULL AND t.archived_at IS NULL AND (? IS NULL OR h.project_id=?)`);
  const chats = db.prepare(`SELECT m.id,m.project_id AS projectId,p.title AS project,'聊天' AS title,
    coalesce(m.claimed_by,m.recipient) AS member,m.status,m.created_at AS createdAt,
    m.replied_at AS endedAt,m.replied_at AS stamp,coalesce(m.replied_at,m.opened_at,m.created_at) AS updatedAt,
    'chat' AS purpose,(m.automatic_epoch=?) AS automatic
    FROM chat_messages m JOIN projects p USING(project_id)
    WHERE p.archived_at IS NULL AND (? IS NULL OR m.project_id=?)`);
  return function jobs(projectId=null) {
    const map = new Map(stationMembers.map(id=>[id,[]]));
    const tokenInfo=details(projectId);
    const rows = [...query.all(projectId,projectId), ...chats.all(chatEpoch ?? '',projectId,projectId)];
    for (const raw of rows) {
      if (!map.has(raw.member)) continue;
      const [state, label] = dispatchState(raw);
      const fields = normalizeModelFields(raw);
      const { model, status, stamp, automatic, ...rest } = raw;
      const blockers=raw.blocked>0 ? dependencies.all(raw.id).filter(dep=>map.has(dep.member)).map(dep=>{
        const [state,label]=dispatchState(dep);
        return {member:dep.member,role:dep.role,state,label,attempts:dep.attempts??0};
      }) : [];
      map.get(raw.member).push({ ...rest, state, label, usage:tokenInfo(raw,state), automatic:Boolean(automatic), ...(blockers.length && {blockers}),
        dispatch:safeState(raw.dispatch), requestedModel:safeModelLabel(raw.requestedModel),
        effectiveModel:safeModelLabel(fields.effectiveModel), modelSource:fields.modelSource });
    }
    const since = new Date(Date.now()-86_400_000).toISOString();
    return stationMembers.map(id=>{
      const list = map.get(id).sort((a,b)=> b.updatedAt.localeCompare(a.updatedAt));
      const totals = summarizeJobs(list);
      const counts = summarizeJobs(list.filter(job=>job.updatedAt >= since || !['failed','completed'].includes(job.state)));
      const jobs = [...list].sort((a,b)=>order.indexOf(a.state)-order.indexOf(b.state)).slice(0,100);
      return { id, counts, totals, jobs, usage:organizeUsage(list.map(r=>r.usage)),usageByModel:usageGroups(list),lastAt:list[0]?.updatedAt ?? null,
        model:list.find(job=>job.effectiveModel)?.effectiveModel ?? null };
    });
  };
}
