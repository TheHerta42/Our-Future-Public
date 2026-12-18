import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createGeminiDriver } from './gemini-web-driver.mjs';

test('Gemini reconstructs history only from the verified handoff’s session and browser account', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE project_connections (project_id, after_handoff);
    INSERT INTO project_connections VALUES ('p', 0);
    CREATE TABLE handoffs (handoff_id, project_id, task_id, input_version, recipient, sender, visible, body, session_scope);
    CREATE TABLE timeline_events (event_id,project_id,task_id,handoff_id,status,created_at);
    CREATE TABLE execution_claims (handoff_id,claim_id,run_id);
    CREATE TABLE execution_runs (run_id,handoff_id,state,created_at,ended_at,metadata);
    CREATE TABLE handoff_receipts (handoff_id);
    CREATE TABLE execution_receipt_history (handoff_id,body,accepted,claim_id);
  `);
  const permissions = {
    claim: (project, member, args) => ({
      item: db.prepare('SELECT * FROM handoffs WHERE project_id=? AND recipient=? AND handoff_id=?')
        .get(project, member, args.handoffId),
    }),
  };
  const driver = createGeminiDriver({ store: { db }, permissions, filename: ':memory:',
    browser: () => assert.fail('Unexpected browser call') });
  t.after(async () => { await driver.close(); db.close(); });

  function add(id, scope, slot = 'edge') {
    db.prepare("INSERT INTO handoffs VALUES (?, 'p', 't', 'v1', 'gemini', 'user', 1, ?, ?)").run(id, id, scope);
    db.prepare('INSERT INTO execution_receipt_history(handoff_id,body,accepted) VALUES (?, ?, 1)').run(id, JSON.stringify({ body: id }));
    db.prepare(`INSERT INTO gemini_web_tasks(id,project,task,handoff,claim,run,request,digest,slot,submitted,state,peer)
      VALUES (?, 'p', 't', ?, 'claim', 'run', 'req', 'digest', ?, 'now', 'fetched', 1)`).run(id, id, slot);
  }
  const history = id => driver.previousReplies({
    projectId: 'p', taskId: 't', handoffId: id, sessionScope: 'shared',
  }, 'claim', 'edge').map(row => row.reply);

  add('old daily', 'shared');
  add('draft', 'rnd1:plan');
  add('review', 'rnd1:review');
  add('other account', 'rnd1:plan', 'chrome');
  add('finalize', 'rnd1:plan');
  assert.deepEqual(history('finalize'), ['draft']);
  add('finalize again', 'rnd1:plan');
  assert.deepEqual(history('finalize again'), ['draft', 'finalize']);
  add('next draft', 'rnd2:plan');
  assert.deepEqual(history('next draft'), []);
  add('new daily', 'shared');
  assert.deepEqual(history('new daily'), ['old daily']);
});
