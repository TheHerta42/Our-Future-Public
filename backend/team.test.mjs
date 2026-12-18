import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { installTeamSchema, teamCommand, teamContext, teamModelEntries, teamView, hasOpenTeam,
  cancelDependentCoordinator, copyTeamAssignment } from './team.mjs';

const project = 'game', task = 'starlight';
const author = { id: 'story', name: '剧情', duty: '写出可挽回的结局。', member: 'codex', effort: 'high', model: 'planner' };
const designer = { id: 'cards', name: '玩法', duty: '设计首轮卡牌。', member: 'deepseek', model: 'default' };
const lead = { id: 'lead', name: '总策划', duty: '复核两份成果。', member: 'codex', model: 'planner' };
const plan = { brief: '打通社区文化节序章。', roles: [author, designer], coordinator: lead, parallelism: 2 };

function fixture(t) {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const execution = new HubExecution(store);
  const { db } = store;
  installTeamSchema(db);
  store.registerProject({ projectId: project, title: '西幻卡牌' });
  store.createTask({ projectId: project, taskId: task, title: '社区文化节', memberModels: { deepseek: 'task-model' } });
  const view = () => teamView(store, project, task);
  const command = (changes = {}) => teamCommand(store, execution, project, task,
    { action: 'launch', requestId: randomUUID(), expectedVersion: 'v1', plan, ...changes });
  const read = item => execution.getHandoff(project, item.handoffId);
  const context = item => teamContext(store, read(item))?.team;
  return { store, db, view, command, read, context, execution };
}

test('atomic launch, exact request replay and template changes never modify the issued roster', t => {
  const { db, command, view, read, context } = fixture(t);
  assert.deepEqual(view(), { plan: null, batches: [] });
  const requestId = randomUUID();
  const first = command({ requestId });
  assert.deepEqual(command({ requestId }), first);
  assert.equal(first.batches.length, 1);
  const [a, b, c] = first.batches[0].items;
  assert.equal(read(a).requested_model, 'planner');
  assert.equal(read(b).requested_model, null);
  assert.notEqual(read(a).session_scope, read(c).session_scope);
  assert.deepEqual(JSON.parse(read(c).dependencies), [a.handoffId, b.handoffId]);
  assert.equal(c.status, 'waiting_dependencies');
  assert.equal(context(a).results, undefined);
  assert.throws(() => context(c), { code: 'TEAM_RESULTS_PENDING' });
  assert.throws(() => command(), { code: 'TEAM_IN_PROGRESS' });
  assert.throws(() => command({ requestId, plan: { ...plan, brief: '另一个目标' } }), { code: 'REQUEST_CONFLICT' });
  const changed = command({ action: 'save', plan: { ...plan, brief: '', roles: [designer] } });
  assert.equal(changed.plan.brief, '');
  assert.equal(changed.batches[0].brief, plan.brief);
  assert.equal(context(a).name, author.name);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM team_assignments').get().n, 3);
});

test('validation rejects unknown members, cross-role settings and unavailable task states without partial assignments', t => {
  const { db, store, command, view } = fixture(t);
  for (const entry of [
    { ...plan, roles: [] }, { ...plan, roles: [author, author] },
    { ...plan, coordinator: { ...lead, name: author.name } }, { ...plan, roles: [{ ...author, id: 'x:y' }] },
    { ...plan, roles: [{ ...author, member: 'workbuddy' }] },
    { ...plan, roles: [{ ...designer, member: 'antigravity' }] },
    { ...plan, roles: [{ ...designer, effort: 'medium' }] }, { ...plan, parallelism: 9 },
    { ...plan, roles: [{ ...designer, member:'gemini', effort:'high' }] },
    { ...plan, roles: Array.from({ length: 17 }, (_, i) => ({ ...author, id: 'id' + i, name: '岗' + i })) },
    { ...plan, brief: ' ' }, { ...plan, roles: [{ ...designer, duty: ' ' }] },
  ]) assert.throws(() => command({ plan: entry }), { code: 'INVALID_TEAM_PLAN' });
  for (const roleIds of [[], ['lead'], ['story', 'story'], ['not-found']]) {
    assert.throws(() => command({ roleIds }), { code: 'INVALID_TEAM_PLAN' });
  }
  assert.throws(() => command({ expectedVersion: 'v0' }), { code: 'STALE_VERSION' });
  assert.throws(() => command({ expectedVersion: undefined }), { code: 'VERSION_REQUIRED' });
  assert.throws(() => command({ plan: { ...plan, roles: [{ ...author, model: 'malformed model' }] } }), { code: 'INVALID_MODEL' });
  assert.deepEqual(teamModelEntries(plan), [['codex', 'planner']]);
  assert.deepEqual(teamModelEntries({ ...plan,roles:[{...designer,effort:'max'}] }), [['codex','planner']]);
  assert.deepEqual(teamModelEntries(plan, ['cards']), []);
  db.prepare("UPDATE tasks SET status='paused'").run();
  assert.throws(() => command(), { code: 'TEAM_TASK_UNAVAILABLE' });
  db.prepare("UPDATE tasks SET status='active'").run();
  db.prepare("DELETE FROM project_members WHERE member_id='deepseek'").run();
  assert.throws(() => command(), { code: 'INVALID_TEAM_PLAN' });
  assert.deepEqual(view(), { plan: null, batches: [] });
  assert.equal(store.inbox(project, 'codex').length, 0);
});

test('upgrading a four-slot database preserves active and previous assignments, historical order and uniqueness', t => {
  const { db, command, read, view, store } = fixture(t);
  const table = db.prepare("SELECT sql FROM sqlite_schema WHERE name='team_assignments'").get().sql;
  // Install a v1 table before writing any handoffs.
  db.exec(`DROP TABLE team_assignments;
    ${table.replace('BETWEEN 1 AND 8', 'BETWEEN 1 AND 4')};
    CREATE UNIQUE INDEX team_current_role ON team_assignments(batch_id,role_id) WHERE current=1;`);
  const [prior] = command().batches[0].items;
  const next = store.transaction(() => {
    const replacement = store.sendInTransaction(project, task, 'user', {
      recipient: 'codex', requestId: randomUUID(), kind: 'assignment', body: '补充剧情',
    });
    db.prepare("UPDATE handoffs SET status='superseded' WHERE handoff_id=?").run(prior.handoffId);
    copyTeamAssignment(db, prior.handoffId, replacement.handoffId);
    return replacement;
  });
  const rows = () => db.prepare('SELECT rowid,* FROM team_assignments ORDER BY rowid').all();
  const before = rows(), oldView = view();
  assert.throws(() => db.exec('UPDATE team_assignments SET parallelism=5'), /CHECK/);
  store.transaction(() => installTeamSchema(db));
  installTeamSchema(db);
  assert.deepEqual(rows(), before);
  assert.deepEqual(view(), oldView);
  assert.equal(read(next).status, 'queued');
  assert.throws(() => db.exec('UPDATE team_assignments SET current=1'), /UNIQUE/);
  db.exec('UPDATE team_assignments SET parallelism=8');
  assert.throws(() => db.exec('UPDATE team_assignments SET parallelism=9'), /CHECK/);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('replacement follows the new assignment, strips foreign options and cancels only an orphaned collector', t => {
  const { db, store, command, view, read, context } = fixture(t);
  const [first, second, collector] = command().batches[0].items;
  const next = store.transaction(() => {
    const replacement = store.sendInTransaction(project, task, 'user', {
      recipient: 'deepseek', requestId: randomUUID(), kind: 'assignment', body: '接手剧情',
    });
    db.prepare("UPDATE handoffs SET status='superseded' WHERE handoff_id=?").run(first.handoffId);
    copyTeamAssignment(db, first.handoffId, replacement.handoffId);
    return replacement;
  });
  assert.equal(context(first), undefined);
  assert.equal(context(next).name, first.name);
  assert.notEqual(read(first).session_scope, read(next).session_scope);
  const latest = view().batches[0].items[0];
  assert.equal(latest.member, 'deepseek');
  assert.equal(latest.effort, undefined);
  assert.equal(latest.model, undefined);
  assert.equal(latest.handoffId, next.handoffId);
  db.prepare("UPDATE handoffs SET status='cancelled' WHERE handoff_id=?").run(next.handoffId);
  cancelDependentCoordinator(db, read(next), new Date().toISOString());
  assert.equal(read(collector).status, 'cancelled');
  assert.equal(read(second).status, 'queued');
  assert.equal(hasOpenTeam(db, project, task), true);
  db.prepare("UPDATE handoffs SET status='cancelled' WHERE handoff_id=?").run(second.handoffId);
  assert.equal(hasOpenTeam(db, project, task), false);
  assert.equal(view().batches[0].status, 'cancelled');
});

test('targeted rounds keep the saved roster, limit history to twenty and partition by task input version', t => {
  const { command, read, db, view } = fixture(t);
  const prior = [];
  for (let index = 0; index < 21; index++) {
    const launched = command({ roleIds: ['story'], plan: { ...plan, brief: '第' + index + '轮' } });
    assert.equal(launched.batches[0].items.length, 1);
    assert.deepEqual(launched.plan.roles, plan.roles);
    const [issued] = launched.batches[0].items;
    prior.push(read(issued).session_scope);
    db.prepare("UPDATE handoffs SET status='cancelled' WHERE handoff_id=?").run(issued.handoffId);
  }
  assert.equal(new Set(prior).size, 1);
  assert.equal(view().batches.length, 20);
  assert.equal(view().batches.at(-1).brief, '第1轮');
  db.prepare("UPDATE tasks SET input_version='v2'").run();
  const next = command({ expectedVersion: 'v2', roleIds: ['story'] });
  assert.notEqual(read(next.batches[0].items[0]).session_scope, prior[0]);
});
