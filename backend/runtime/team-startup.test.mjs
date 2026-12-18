import assert from 'node:assert/strict';
import test from 'node:test';
import { coordinateCodexTeamStartup } from './project-integrations.mjs';

const team = { parallelism: 4, coordinator: false };
const session = { provider: 'codex-app-server' };

test('concurrent cold starts wait for one native session, then overlap before its first reply', async () => {
  const gates = [];
  const received = [];
  const run = coordinateCodexTeamStartup(async (job, hooks) => {
    const reply = Promise.withResolvers();
    gates.push({ hooks, reply });
    return reply.promise;
  });
  const jobs = [1, 2, 3, 4].map(id => run({ team }, { onSession: metadata => received.push([id, metadata]) }));
  assert.equal(gates.length, 1);
  gates[0].hooks.onSession(session);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gates.length, 4);
  assert.deepEqual(received, [[1, session]]);
  gates.forEach((gate, index) => gate.reply.resolve(index));
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3]);
});

test('failed initialization hands off to exactly one waiter, cancellation does not launch a process', async () => {
  const starts = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const run = coordinateCodexTeamStartup(async (job, hooks) => {
    starts.push(job.id);
    if (job.id === 1) return first.promise;
    if (job.id === 3) await second.promise;
    hooks.onSession?.(session);
    return job.id;
  });
  const controller = new AbortController();
  const failed = run({ team, id: 1 });
  const cancelled = run({ team, id: 2 }, { signal: controller.signal });
  const next = run({ team, id: 3 });
  const last = run({ team, id: 4 });
  controller.abort();
  assert.equal((await cancelled).state, 'cancelled');
  assert.deepEqual(starts, [1]);
  first.reject(new Error('failed startup'));
  await assert.rejects(failed, /failed startup/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts, [1, 3]);
  second.resolve();
  assert.deepEqual(await Promise.all([next, last]), [3, 4]);
  assert.deepEqual(starts, [1, 3, 4]);
});

test('a single job or an ordinary non-team assignment incurs no extra launch', async () => {
  let calls = 0;
  const run = coordinateCodexTeamStartup((_job, hooks) => { calls++; return hooks; });
  const hooks = {};
  assert.equal(await run({}, hooks), hooks);
  assert.equal(await run({ team: { ...team, coordinator: true } }, hooks), hooks);
  assert.equal(await run({ team: { ...team, parallelism: 1 } }, hooks), hooks);
  assert.equal(calls, 3);
});
