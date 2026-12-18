import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { teamCommand, teamView, hasOpenTeam } from './team.mjs';
import { canCloseFailedBatch, closeFailedBatch, teamFailureDetail } from './team-recovery.mjs';

const role = id => ({ id, name: id, member: 'codex', duty: '核对本岗' });
const plan = { brief: '试跑', roles: ['a','b','c','d'].map(role), coordinator: role('lead'), parallelism: 4 };
const blocked = { code: 'TEAM_BATCH_NOT_CLOSABLE' };

function setup(t) {
  const store = new HubStore(':memory:');
  const execution = new HubExecution(store);
  const { db } = store;
  t.after(() => store.close());
  store.registerProject({ projectId: 'p', title: '试验' });
  store.createTask({ projectId: 'p', taskId: 't', title: '协作' });
  const launch = () => teamCommand(store, execution, 'p', 't',
    { action: 'launch', requestId: randomUUID(), expectedVersion: 'v1', plan }).batches[0];
  const { id, items } = launch();
  const task = () => store.requireTask('p', 't', 'user', {active: true});
  const close = (target = task(), key = randomUUID()) =>
    store.operation('p', 'user', key, 'recover-test', { id }, () => closeFailedBatch(store, execution, target, id));
  const reserve = i => execution.reserveDispatch({ handoffId: items[i].handoffId, members: ['codex'] });
  const fail = (i, detail = 'provider_native_project_required') => execution.markDispatchFailed(reserve(i).runId, detail);
  return { id, items, db, store, execution, task, close, reserve, fail, launch };
}

test('four pre-claim failures and their waiting coordinator close atomically, retain history and allow a fresh launch', t => {
  const { id, items, db, store, close, fail, launch } = setup(t);
  assert.equal(canCloseFailedBatch(db, id), false);
  assert.throws(() => close(), blocked);
  for (let i = 0; i < 4; i++) fail(i);
  assert.equal(canCloseFailedBatch(db, id), true);
  assert.match(teamFailureDetail(db, items[0].handoffId), /原生项目关联失效.*助手项目关联/);
  assert.equal(teamFailureDetail(db, items[4].handoffId), undefined);
  const key = randomUUID();
  assert.equal(close(undefined, key).status, 'cancelled');
  assert.equal(close(undefined, key).replayed, true);
  assert.equal(canCloseFailedBatch(db, id), false);
  assert.throws(() => close(), blocked);
  assert.equal(hasOpenTeam(db, 'p', 't'), false);
  assert.equal(teamView(store,'p','t').batches[0].status, 'cancelled');
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE state='cancelled'").get().n, 5);
  assert.equal(db.prepare("SELECT count(*) n FROM execution_runs WHERE state='failed' AND ended_at IS NOT NULL").get().n, 4);
  assert.equal(db.prepare("SELECT count(*) n FROM timeline_events WHERE status='cancelled'").get().n, 1);
  assert.notEqual(launch().id, id);
});

test('a reservation, a live claim or a completed specialist invalidates the earlier close option', t => {
  const { id, db, execution, close, fail, reserve } = setup(t);
  fail(0);
  assert.equal(canCloseFailedBatch(db, id), true);
  const { handoffId, runId } = reserve(1);
  assert.throws(() => close(), blocked);
  execution.markStarted(runId);
  const { claimId } = execution.claimNext('p','codex',{ handoffId, runId, requestId: randomUUID() });
  assert.throws(() => close(), blocked);
  const receipt = execution.finish('p','codex',{ handoffId, runId, claimId, requestId: randomUUID(),
    inputVersion:'v1', outcome:'complete', result:{ body:'核对完成' }, summary:'核对完成' });
  assert.equal(receipt.accepted, true);
  assert.throws(() => close(), blocked);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE state='cancelled'").get().n, 0);
});

test('invalid ownership, prior version, pending approval, paused and untrusted error details', t => {
  const { id, db, items, task, close, fail } = setup(t);
  fail(0, 'unsafe-local-error');
  assert.doesNotMatch(teamFailureDetail(db,items[0].handoffId), /unsafe-local-error/);
  for (const field of ['project_id','task_id','input_version']) assert.throws(() => close({ ...task(), [field]:'other' }), blocked);
  assert.equal(canCloseFailedBatch(db, 'unknown'), false);
  for (const state of ['waiting_approval','waiting_session','paused','reconciling','budget_paused','cancelled']) {
    db.prepare('UPDATE outbox SET state=? WHERE handoff_id=?').run(state, items[2].handoffId);
    assert.throws(() => close(), blocked);
  }
  db.prepare("UPDATE outbox SET state='queued' WHERE handoff_id=?").run(items[2].handoffId);
  const stale = task();
  db.prepare("UPDATE tasks SET input_version='v2'").run();
  assert.equal(canCloseFailedBatch(db,id), false);
  assert.throws(() => close(stale), blocked);
});

test('an exception before commit rolls back the closure of every seat', t => {
  const { id, db, execution, close, fail } = setup(t);
  fail(0);
  execution.reconcileTask = () => { throw new Error('simulated interruption'); };
  assert.throws(() => close(), /simulated interruption/);
  assert.equal(canCloseFailedBatch(db,id), true);
  assert.equal(db.prepare("SELECT count(*) n FROM handoffs WHERE status='queued'").get().n, 5);
});

test('operator closure checks version, supports idempotent requests and unblocks a fresh planning discussion', t => {
  const { id, store, execution, fail } = setup(t);
  const send = data => teamCommand(store, execution, 'p','t', { requestId: randomUUID(), expectedVersion:'v1', ...data });
  fail(0);
  const [failed] = teamView(store,'p','t').batches;
  assert.equal(failed.canClose, true);
  assert.match(failed.items[0].detail, /助手项目关联/);
  const close = { action:'closeFailed', batchId:id, requestId:randomUUID() };
  assert.throws(() => send({ ...close, expectedVersion:'v0' }), { code:'STALE_VERSION' });
  const closed = send(close);
  assert.equal(closed.batches[0].status,'cancelled');
  assert.deepEqual(send(close), closed);

  const discuss = { action:'discuss', member:'codex', message:'先确定目标', turnId:null };
  const turn = send(discuss).turns[0];
  const job = execution.reserveDispatch({ members:['codex'] });
  execution.markDispatchFailed(job.runId,'provider_native_project_required');
  assert.equal(teamView(store,'p','t').turns[0].canClose, true);
  assert.equal(send({ action:'closeFailed', batchId:turn.id }).turns[0].status,'cancelled');
  const next = send({ ...discuss, turnId:turn.id });
  assert.equal(next.turns.at(-1).status,'queued');
  assert.equal(next.batches.length,1);
});
