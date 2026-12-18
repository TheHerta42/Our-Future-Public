import {Worker} from 'node:worker_threads';
import {counters,report} from './meter.mjs';

export function initTokenStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS station_meter(
    scope TEXT NOT NULL, ref TEXT NOT NULL, stamp TEXT NOT NULL, reading TEXT,
    PRIMARY KEY(scope,ref)
  ) STRICT;`);
}

// Persistent derived data. Never edit handoffs, receipts, task versions or
// client stores. Cache misses as well as hits, so refresh does no rescanning.
export function createTokenStore(db,{roots={},enabled=true,relay=false}={}) {
  initTokenStore(db);
  const put=db.prepare(`INSERT INTO station_meter(scope,ref,stamp,reading) VALUES(?,?,?,?)
    ON CONFLICT(scope,ref) DO UPDATE SET stamp=excluded.stamp,reading=excluded.reading
    WHERE station_meter.stamp<>excluded.stamp AND station_meter.stamp<>'direct'`);
  const changes=db.prepare('SELECT total_changes() AS n');
  const outstanding=relay ? db.prepare(`
    SELECT t.id AS ref,t.id AS handoff,'codex' AS provider,
      CASE WHEN json_valid(s.upstream) THEN json_extract(s.upstream,'$.conversationId') END AS id,
      t.created AS created,t.updated AS start,t.updated AS end,t.updated AS stamp
    FROM turns t JOIN sessions s ON s.id=t.session
    LEFT JOIN usage_entries u ON u.id=t.id
    LEFT JOIN station_meter m ON m.scope='run' AND m.ref=t.id
    WHERE s.provider='codex' AND t.status='completed' AND u.total_tokens IS NULL AND m.ref IS NULL
    ORDER BY t.updated DESC LIMIT 250`) : db.prepare(`
    SELECT r.run_id AS ref,r.handoff_id AS handoff,h.recipient AS provider,
      json_extract(r.metadata,'$.externalRunId') AS id,
      r.created_at AS created,r.started_at AS start,r.ended_at AS end,r.ended_at AS stamp
    FROM execution_runs r JOIN handoffs h USING(handoff_id)
    JOIN projects p USING(project_id) JOIN tasks t USING(project_id,task_id)
    LEFT JOIN station_meter m ON m.scope='run' AND m.ref=r.run_id
    WHERE h.visible=1 AND h.kind='assignment' AND h.status NOT IN ('cancelled','superseded')
      AND t.archived_at IS NULL AND p.archived_at IS NULL
      AND r.ended_at IS NOT NULL AND r.started_at IS NOT NULL AND m.ref IS NULL
      AND ((h.recipient='codex' AND json_extract(r.metadata,'$.provider') IN ('codex-app-server','codex-cli'))
        OR (h.recipient='deepseek' AND json_extract(r.metadata,'$.provider')='deepseek-harness-acp'))
      AND length(json_extract(r.metadata,'$.externalRunId'))=36
    ORDER BY r.ended_at DESC LIMIT 250`);
  const textQuery=db.prepare(relay?`
    SELECT 'relay' AS scope,t.id AS ref,t.updated AS stamp,
      CASE WHEN length(t.prompt)<=1000000 THEN t.prompt END AS input,
      CASE WHEN length(t.result)<=1000000 THEN t.result END AS output
    FROM turns t LEFT JOIN usage_entries u ON u.id=t.id
    LEFT JOIN station_meter r ON r.scope='run' AND r.ref=t.id AND r.stamp=t.updated
    LEFT JOIN station_meter m ON m.scope='relay' AND m.ref=t.id
    WHERE t.status='completed' AND u.total_tokens IS NULL AND r.reading IS NULL AND (m.ref IS NULL OR m.stamp<>t.updated)
    ORDER BY t.updated DESC LIMIT 24`:`
    SELECT 'handoff' AS scope,h.handoff_id AS ref,h.updated_at AS stamp,h.body AS input,
      (SELECT CASE WHEN json_valid(e.body) THEN json_extract(e.body,'$.body') ELSE e.body END
       FROM execution_receipt_history e WHERE e.handoff_id=h.handoff_id AND e.accepted=1 ORDER BY e.rowid DESC LIMIT 1) AS output
    FROM handoffs h JOIN projects p USING(project_id) JOIN tasks t USING(project_id,task_id)
    LEFT JOIN station_meter m ON m.scope='handoff' AND m.ref=h.handoff_id
    WHERE h.visible=1 AND h.kind='assignment' AND h.status='completed' AND p.archived_at IS NULL AND t.archived_at IS NULL
      AND (m.ref IS NULL OR m.stamp<>h.updated_at) AND NOT EXISTS(
        SELECT 1 FROM execution_runs r JOIN station_meter x ON x.scope='run' AND x.ref=r.run_id
        WHERE r.handoff_id=h.handoff_id AND x.reading IS NOT NULL)
    UNION ALL
    SELECT 'chat',c.id,c.replied_at,c.body,c.reply_body FROM chat_messages c
    JOIN projects p USING(project_id) LEFT JOIN station_meter m ON m.scope='chat' AND m.ref=c.id
    WHERE c.status='replied' AND c.replied_at IS NOT NULL AND p.archived_at IS NULL AND (m.ref IS NULL OR m.stamp NOT IN ('direct',c.replied_at))
    LIMIT 120`);
  let worker=null,idleTimer,timer,guard,closed=false,busy=false,previous=-1,failed=false;
  function retire() {
    clearTimeout(guard);clearTimeout(idleTimer);
    const last=worker;worker=null;
    void last?.terminate().catch(()=>{});
  }
  function fail() { retire();failed=true;busy=false; }
  function save(rows) {
    clearTimeout(guard);
    if (closed) return;
    try {
      db.exec('SAVEPOINT station_measurements');
      try {
        for (const {scope,ref,stamp,usage} of rows) {
          const safe=scope==='run'?report(usage,usage?.source):counters(usage);
          put.run(scope,ref,stamp,safe ? JSON.stringify(safe) : null);
        }
        db.exec('RELEASE station_measurements');
      } catch (e) {
        db.exec('ROLLBACK TO station_measurements; RELEASE station_measurements');
        throw e;
      }
      busy=false;
      idleTimer=setTimeout(retire,30000);
      idleTimer.unref();
      schedule(35);
    } catch { fail(); }
  }
  function scan() {
    timer=undefined;
    if (closed || busy || failed) return;
    try {
      const n=changes.get().n;
      if (previous===n) return;
      previous=n;
      const runs=(outstanding?.all()??[]).map(r=>({...r,created:Date.parse(r.created),
        start:Date.parse(r.start),end:Date.parse(r.end),relay}));
      // Only bring visible text into the worker after exhausting the more
      // reliable sources. Measured jobs are excluded by the next query.
      const texts=runs.length?[]:textQuery.all();
      if (!texts.length && !runs.length) return;
      busy=true;
      clearTimeout(idleTimer);
      if (!worker) {
        const own=worker=new Worker(new URL('./measure-worker.mjs',import.meta.url),{execArgv:[],env:{}});
        own.on('message',rows=>{ if (worker===own) save(rows); });
        own.on('error',()=>{ if (worker===own) fail(); });
        own.on('exit',()=>{ if (worker===own) fail(); });
        own.unref();
      }
      guard=setTimeout(fail,90000);guard.unref();
      worker.postMessage({roots,runs,texts});
    } catch { fail(); }
  }
  function schedule(delay=650) {
    if (closed || failed || !enabled || timer || busy) return;
    if (changes.get().n===previous) return;
    timer=setTimeout(scan,delay);timer.unref();
  }
  function record(ref,usage,scope='run') {
    if (closed) return;
    try {
      const safe=report(usage,usage?.source);
      if (safe && ['run','chat'].includes(scope)) put.run(scope,ref,'direct',JSON.stringify(safe));
      schedule(1500);
    } catch { /* Accounting is never part of the delivery decision. */ }
  }
  function close() { closed=true;clearTimeout(timer);retire(); }
  return {schedule,record,close,status:()=>failed?'unavailable':timer||busy?'preparing':'ready'};
}
