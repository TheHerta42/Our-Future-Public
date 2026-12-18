import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { startHub } from './server.mjs';

const operatorToken = 'operator-http-test-token';
const assistantTokens = {
  codex: 'codex-http-test-token',
  antigravity: 'antigravity-http-test-token',
  deepseek: 'deepseek-http-test-token',
};

const root = '/api/v1';
const project = `${root}/projects/ledger-demo`;
const otherProject = `${root}/projects/ledger-other`;
const task = `${project}/tasks/check-totals`;
const otherTask = `${otherProject}/tasks/check-totals`;
const inbox = `${project}/inboxes/antigravity`;
const otherInbox = `${otherProject}/inboxes/antigravity`;

function assertStatus(response, ...statuses) {
  assert.ok(statuses.includes(response.status), `${response.url}: expected ${statuses.join(' or ')}, received ${response.status}`);
}

test('operator API scopes data, preserves request identity and keeps private bodies out of public views', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-http-'));
  let hub;
  t.after(async () => {
    try {
      await hub?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  hub = await startHub({
    filename: join(directory, 'hub.sqlite'),
    port: 0,
    operatorToken,
    assistantTokens,
    frontendDir: null,
    demo: true,
  });
  const read = (path, options = {}) => fetch(`${hub.origin}${path}`, options);
  const operatorRead = (path) => read(path, {
    headers: { Authorization: `Bearer ${operatorToken}` },
  });
  const send = (body) => read(`${task}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${operatorToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  await t.test('health and the operator bootstrap lead to separate permission scopes', async () => {
    const health = await read(`${root}/health`);
    assertStatus(health, 200);
    assert.equal(typeof (await health.json()).version, 'string');

    assertStatus(await read(`${root}/projects`), 401, 403);
    assertStatus(await read(`${project}/evidence/ledger-v1`), 401, 403);
    assertStatus(await read(`${root}/projects`, {
      headers: { Authorization: `Bearer ${assistantTokens.antigravity}` },
    }), 401, 403);

    const bootstrap = await fetch(hub.operatorUrl, { redirect: 'manual' });
    assertStatus(bootstrap, 303);
    assert.equal(bootstrap.headers.get('location'), '/?source=hub');
    const session = bootstrap.headers.get('set-cookie');
    assert.ok(session, 'operator bootstrap sets a session cookie');
    assert.ok(/(?:^|;\s*)HttpOnly(?:;|$)/i.test(session), 'operator cookie is HttpOnly');
    const cookie = session.split(';', 1)[0];
    const projects = await read(`${root}/projects`, {
      headers: { Cookie: cookie },
    });
    assertStatus(projects, 200);
    assert.ok(Array.isArray(await projects.json()));
    assertStatus(await read(`${root}/projects`, {
      headers: { Cookie: cookie, Origin: 'http://127.0.0.1:5179' },
    }), 403);
  });

  await t.test('projects with identical task IDs retain separate data', async () => {
    const projects = await operatorRead(`${root}/projects`);
    assertStatus(projects, 200);
    const projectRows = await projects.json();
    assert.ok(projectRows.some((row) => row.projectId === 'ledger-demo'));
    assert.ok(projectRows.some((row) => row.projectId === 'ledger-other'));

    for (const projectId of ['ledger-demo', 'ledger-other']) {
      const response = await operatorRead(`${root}/projects/${projectId}/tasks`);
      assertStatus(response, 200);
      const rows = await response.json();
      assert.ok(rows.every((row) => row.projectId === projectId));
      const selected = rows.find((row) => row.taskId === 'check-totals');
      assert.equal(selected?.mode, 'daily');
      assert.equal(selected.currentVersion, 'v1');
      assert.ok(Array.isArray(selected.allowedActions));
    }
  });

  const assignment = {
    requestId: 'assign-ledger-http-test',
    kind: 'assignment',
    recipient: 'antigravity',
    summary: 'Public ledger question',
    body: 'Private assignment body used only by the recipient',
    visibility: 'public',
    expectedVersion: 'v1',
    evidenceIds: ['ledger-v1'],
  };
  let handoffId;

  await t.test('ten equivalent concurrent sends produce one visible handoff', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => send(assignment)));
    const results = await Promise.all(responses.map((response) => {
      assertStatus(response, 200, 201, 202);
      return response.json();
    }));
    handoffId = results[0].handoffId;
    assert.equal(typeof handoffId, 'string');
    assert.ok(handoffId.length > 0);
    assert.ok(results.every((result) => result.handoffId === handoffId));

    const receipt = await operatorRead(`${project}/operations/${assignment.requestId}`);
    assertStatus(receipt, 200);
    assert.equal((await receipt.json()).handoffId, handoffId);
    assertStatus(await operatorRead(`${otherProject}/operations/${assignment.requestId}`), 404);

    const conflicting = await send({ ...assignment, body: 'Different content with the same request ID' });
    assertStatus(conflicting, 409);
    const stale = await send({ ...assignment, requestId: 'stale-ledger-http-test', expectedVersion: 'stale' });
    assertStatus(stale, 409);
  });

  await t.test('only authorized detail exposes a body and evidence', async () => {
    const privateNotice = {
      ...assignment,
      requestId: 'private-ledger-http-test',
      kind: 'notice',
      summary: 'Private notice title',
      body: 'Private notice body not shown on the timeline',
      visibility: 'private',
      evidenceIds: [],
    };
    assertStatus(await send(privateNotice), 200, 201, 202);

    const timelineResponse = await operatorRead(`${task}/timeline`);
    assertStatus(timelineResponse, 200);
    const timeline = await timelineResponse.json();
    assert.equal(timeline.filter((event) => event.handoffId === handoffId).length, 1);
    assert.ok(timeline.some((event) => event.summary === assignment.summary));
    for (const privateText of [assignment.body, privateNotice.body, privateNotice.summary]) {
      assert.ok(!JSON.stringify(timeline).includes(privateText), 'public timeline omits private data');
    }

    const listResponse = await operatorRead(inbox);
    assertStatus(listResponse, 200);
    const entries = await listResponse.json();
    assert.equal(entries.filter((item) => item.handoffId === handoffId).length, 1);
    assert.ok(entries.some((item) => item.kind === 'notice'));
    assert.ok(!JSON.stringify(entries).includes(assignment.body), 'inbox summary omits body');

    const detailPath = `${inbox}/handoffs/${encodeURIComponent(handoffId)}`;
    assertStatus(await read(detailPath), 401, 403);
    const detailResponse = await operatorRead(detailPath);
    assertStatus(detailResponse, 200);
    const detail = await detailResponse.json();
    assert.equal(detail.body, assignment.body);
    assert.equal(detail.handoffId, handoffId);
    assert.equal(detail.inputVersion, 'v1');
    assert.ok(detail.evidence.some((item) => item.id === 'ledger-v1'));

    const evidenceResponse = await operatorRead(`${project}/evidence/ledger-v1`);
    assertStatus(evidenceResponse, 200);
    const evidence = await evidenceResponse.json();
    assert.equal(evidence.projectId, 'ledger-demo');
    assert.equal(evidence.id, 'ledger-v1');
    assert.deepEqual(evidence.contentPreview.trim().split(/\r?\n/), ['amount', '12', '18']);

    const otherTimeline = await operatorRead(`${otherTask}/timeline`);
    assertStatus(otherTimeline, 200);
    assert.ok(!(await otherTimeline.json()).some((event) => event.handoffId === handoffId));
    assertStatus(await operatorRead(`${otherInbox}/handoffs/${encodeURIComponent(handoffId)}`), 404);
    assertStatus(await operatorRead(`${project}/inboxes/deepseek/handoffs/${encodeURIComponent(handoffId)}`), 404);

    const otherEvidence = await operatorRead(`${otherProject}/evidence/ledger-v1`);
    assertStatus(otherEvidence, 200);
    const alternate = await otherEvidence.json();
    assert.equal(alternate.projectId, 'ledger-other');
    assert.deepEqual(alternate.contentPreview.trim().split(/\r?\n/), ['amount', '12', '19']);
  });

  await t.test('two operator sessions cannot replace or reassign from a stale task snapshot', async () => {
    async function openWindow() {
      const session = await fetch(hub.operatorUrl, { redirect: 'manual' });
      const cookie = session.headers.get('set-cookie').split(';', 1)[0];
      return {
        current: async () => (await read(task, { headers: { Cookie: cookie } })).json(),
        control: (body) => read(`${task}/control`, {
          method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      };
    }

    hub.store.publishEvidence({ projectId: 'ledger-demo', taskId: 'check-totals', inputVersion: 'v2',
      id: 'ledger-v2-http-test', name: 'ledger-v2.csv', bytes: 'amount\n12\n19\n', mediaType: 'text/csv' });
    const [windowA, windowB] = await Promise.all([openWindow(), openWindow()]);
    const [a, b] = await Promise.all([windowA.current(), windowB.current()]);
    assert.equal(a.currentVersion, 'v1');
    assert.equal(a.revision, b.revision);
    const incomplete = await windowA.control({ action: 'reassign', requestId: 'two-window-missing',
      handoffId, recipient: 'deepseek', expectedVersion: a.currentVersion });
    assertStatus(incomplete, 428);
    assert.equal((await incomplete.json()).current.revision, a.revision);

    const reassigned = await windowA.control({ action: 'reassign', requestId: 'two-window-reassign',
      handoffId, recipient: 'deepseek', expectedVersion: a.currentVersion, expectedRevision: a.revision });
    assertStatus(reassigned, 200);
    const assigned = await reassigned.json();
    const replace = { action: 'replace_version', newVersion: 'v2', evidenceIds: ['ledger-v2-http-test'] };
    const stale = await windowB.control({ ...replace, requestId: 'two-window-stale-replace',
      expectedVersion: b.currentVersion, expectedRevision: b.revision });
    assertStatus(stale, 409);
    const staleResult = await stale.json();
    assert.equal(staleResult.current.currentOwner, 'deepseek');
    assert.equal(staleResult.current.currentVersion, 'v1');

    const refreshed = await windowB.current();
    assert.equal(refreshed.revision, staleResult.current.revision);
    const replaced = await windowB.control({ ...replace, requestId: 'two-window-refreshed-replace',
      targetVersion: refreshed.currentVersion, expectedRevision: refreshed.revision });
    assertStatus(replaced, 200);
    const outdated = await windowA.control({ action: 'reassign', requestId: 'two-window-stale-reassign',
      handoffId: assigned.handoffId, recipient: 'codex', expectedVersion: refreshed.currentVersion,
      expectedRevision: refreshed.revision });
    assertStatus(outdated, 409);
    const current = (await outdated.json()).current;
    assert.equal(current.currentVersion, 'v2');
    assert.equal(current.currentOwner, 'deepseek');
    assert.deepEqual(await windowB.current(), current);
  });
});
