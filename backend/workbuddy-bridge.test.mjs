import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { HubStore } from './store.mjs';
import { startWorkBuddyBridge } from './workbuddy-bridge.mjs';
import { startHub } from './server.mjs';

function openssl() {
  if (process.platform !== 'win32') return 'openssl';
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    for (const file of [join(directory, 'openssl.exe'), resolve(directory, '../usr/bin/openssl.exe')]) {
      if (existsSync(file)) return file;
    }
  }
  throw new Error('Windows pairing tests require OpenSSL on PATH or Git for Windows.');
}

async function identity(directory, label, server = false) {
  const keyPath = join(directory, label + '.key');
  const certPath = join(directory, label + '.crt');
  execFileSync(openssl(), ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=' + label,
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'keyUsage=critical,digitalSignature',
    '-addext', 'extendedKeyUsage=' + (server ? 'serverAuth' : 'clientAuth'),
    ...(server ? ['-addext', 'subjectAltName=IP:127.0.0.1'] : [])], { stdio: 'pipe', windowsHide: true });
  return { keyPath, certPath, key: await readFile(keyPath), cert: await readFile(certPath, 'utf8') };
}

function call(origin, path, body, tls, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(new URL(path, origin), {
      method: 'POST', agent: false, ...tls, headers: { 'content-type': 'application/json', ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

test('WorkBuddy requires a paired device and project across restart, expiration, archive and revocation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-workbuddy-'));
  const store = new HubStore(join(dir, 'temporary.sqlite'));
  let bridge;
  t.after(async () => {
    await bridge?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const hub = await identity(dir, 'local-hub', true);
  const device = await identity(dir, 'local-device');
  const other = await identity(dir, 'other-device');
  const enrolledTls = { key: device.key, cert: device.cert, ca: hub.cert };
  const otherTls = { key: other.key, cert: other.cert, ca: hub.cert };
  for (const projectId of ['alpha', 'beta']) store.registerProject({ projectId, title: projectId });
  const membersBefore = store.projectMembers('alpha');
  const start = () => startWorkBuddyBridge({ store, keyPath: hub.keyPath, certPath: hub.certPath });
  bridge = await start();
  assert.deepEqual(bridge.view('alpha'), { available: true, enabled: false, state: 'disabled' });
  assert.throws(() => bridge.invite('missing', { deviceCertificate: device.cert }), { code: 'PROJECT_NOT_FOUND' });
  assert.throws(() => bridge.invite('alpha', { deviceCertificate: hub.cert }), { code: 'BRIDGE_CERTIFICATE_INVALID' });
  assert.throws(() => bridge.invite('alpha', { deviceCertificate: device.cert + other.cert }), { code: 'BRIDGE_CERTIFICATE_INVALID' });
  const first = bridge.invite('alpha', { deviceCertificate: device.cert });
  assert.equal(first.hubFingerprint, createHash('sha256').update(new X509Certificate(hub.cert).raw).digest('hex'));
  assert.equal(first.deviceFingerprint, createHash('sha256').update(new X509Certificate(device.cert).raw).digest('hex'));
  assert.equal(first.origin, bridge.origin);
  assert.equal(bridge.view('alpha').state, 'pending');
  assert.throws(() => bridge.invite('alpha', { deviceCertificate: other.cert }), { code: 'BRIDGE_INVITATION_PENDING' });
  assert.equal(bridge.view('beta').enabled, false);
  const stored = store.db.prepare('SELECT code_hash FROM workbuddy_pairings WHERE project_id=?').get('alpha');
  assert.deepEqual(Buffer.from(stored.code_hash), createHash('sha256').update(first.pairingCode).digest());
  const status = (projectId, tls = enrolledTls) => call(bridge.origin, '/v1/status', { projectId }, tls);
  const pair = (projectId, code, tls = enrolledTls) => call(bridge.origin, '/v1/pair', { projectId, pairingCode: code }, tls);

  await assert.rejects(status('alpha', { ca: hub.cert }));
  await assert.rejects(status('alpha', otherTls));
  await assert.rejects(status('alpha', { ...enrolledTls, ca: other.cert }));
  assert.equal((await status('alpha')).status, 403);
  assert.equal((await pair('beta', first.pairingCode)).status, 403);
  assert.equal((await pair('alpha', 'not-a-pairing-code')).status, 403);
  assert.equal((await call(bridge.origin, '/mcp', {}, enrolledTls)).status, 404);
  assert.equal((await call(bridge.origin, '/v1/pair', {}, enrolledTls, { origin: 'http://localhost' })).status, 403);
  store.db.prepare('UPDATE workbuddy_pairings SET invite_until=0 WHERE project_id=?').run('alpha');
  assert.equal((await pair('alpha', first.pairingCode)).status, 403);
  assert.equal(bridge.view('alpha').enabled, false);
  const active = bridge.invite('alpha', { deviceCertificate: device.cert });
  assert.equal((await pair('alpha', first.pairingCode)).status, 403);
  const replies = await Promise.all([pair('alpha', active.pairingCode), pair('alpha', active.pairingCode)]);
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 403]);
  assert.deepEqual((await status('alpha')).data, { projectId: 'alpha', paired: true, deviceFingerprint: active.deviceFingerprint });
  assert.equal((await status('beta')).status, 403);
  assert.equal(bridge.view('alpha').state, 'paired');
  assert.throws(() => bridge.invite('alpha', { deviceCertificate: other.cert }), { code: 'BRIDGE_ALREADY_PAIRED' });
  assert.equal(store.db.prepare('SELECT code_hash FROM workbuddy_pairings WHERE project_id=?').get('alpha').code_hash, null);
  assert.deepEqual(store.projectMembers('alpha'), membersBefore);

  await bridge.close();
  bridge = await start();
  assert.equal((await status('alpha')).status, 200);
  // A valid device paired with another project still has no access to alpha.
  const second = bridge.invite('beta', { deviceCertificate: other.cert });
  assert.equal((await pair('beta', second.pairingCode, otherTls)).status, 200);
  assert.equal((await status('alpha', otherTls)).status, 403);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ...enrolledTls });
  t.after(() => agent.destroy());
  assert.equal((await status('alpha', { agent })).status, 200);
  bridge.revoke('alpha');
  await assert.rejects(status('alpha', { agent }));
  await assert.rejects(pair('alpha', active.pairingCode));
  assert.equal((await status('beta', otherTls)).status, 200);
  store.db.prepare('UPDATE projects SET archived_at=? WHERE project_id=?').run(new Date().toISOString(), 'beta');
  assert.equal((await status('beta', otherTls)).status, 403);
  assert.equal(bridge.view('beta').enabled, false);
  store.db.prepare('UPDATE projects SET archived_at=NULL WHERE project_id=?').run('beta');
  assert.equal((await status('beta', otherTls)).status, 403);
});
test('legacy domestic enrollment survives an upgrade and both editions keep independent task scopes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-editions-'));
  let hub;
  t.after(async () => { await hub?.close(); await rm(dir, { recursive: true, force: true }); });
  const host = await identity(dir, 'editions-hub', true);
  const cn = await identity(dir, 'domestic-device');
  const intl = await identity(dir, 'international-device');
  const projectId = 'alpha', taskId = 'shared', domestic = 'workbuddy', international = 'workbuddy-intl';
  const opts = { filename: join(dir, 'upgrade.sqlite'), operatorToken: 'test-editions-operator', port: 0,
    workBuddy: { keyPath: host.keyPath, certPath: host.certPath, port: 0 } };
  const legacy = new HubStore(opts.filename);
  legacy.registerProject({ projectId, title: '测试项目' });
  legacy.createTask({ projectId, taskId, title: '两个桌面助手共用的事项' });
  legacy.db.exec(`CREATE TABLE workbuddy_pairings (
    project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE, device_fingerprint TEXT NOT NULL,
    certificate TEXT NOT NULL, valid_until INTEGER NOT NULL, code_hash BLOB, invite_until INTEGER,
    CHECK ((code_hash IS NULL) = (invite_until IS NULL))) STRICT`);
  const oldCert = new X509Certificate(cn.cert);
  legacy.db.prepare('INSERT INTO workbuddy_pairings VALUES (?,?,?,?,NULL,NULL)').run(projectId,
    createHash('sha256').update(oldCert.raw).digest('hex'), cn.cert, oldCert.validToDate.getTime());
  legacy.close();

  hub = await startHub(opts);
  const http = async (path, method = 'GET', body) => {
    const res = await fetch(hub.origin + '/api/v1/projects/' + projectId + path, { method,
      headers: { authorization: 'Bearer ' + opts.operatorToken, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) });
    return { status: res.status, data: await res.json() };
  };
  const issue = (member, device) => http('/' + member, 'POST', { deviceCertificate: device.cert });
  assert.equal((await http('/' + domestic)).data.state, 'paired');
  assert.equal((await http('/' + international)).data.state, 'disabled');
  assert.equal((await issue(international, cn)).data.code, 'BRIDGE_DEVICE_EDITION_CONFLICT');
  const invite = (await issue(international, intl)).data;
  assert.equal(invite.member, international);
  opts.workBuddy.port = Number(new URL(invite.origin).port);
  const post = (device, member, action, body = {}) => call(invite.origin, '/v1/' + action,
    { projectId, ...(member && { member }), ...body }, { cert: device.cert, key: device.key, ca: host.cert });
  assert.equal((await post(cn, undefined, 'status')).status, 200);
  assert.equal((await post(cn, international, 'pair', { pairingCode: invite.pairingCode })).status, 403);
  assert.equal((await post(intl, undefined, 'pair', { pairingCode: invite.pairingCode })).status, 403);
  assert.equal((await post(intl, international, 'pair', { pairingCode: invite.pairingCode })).data.member, international);
  assert.equal((await post(intl, undefined, 'status')).status, 403);
  assert.equal((await post(cn, international, 'status')).status, 403);
  const guardedOwner = await http('/tasks', 'POST', { taskId: 'guarded-desktop-owner', title: '需要工具逐次审批',
    currentOwner: international, executionPermissions: { workspaceToolPolicy: 'ask' } });
  assert.equal(guardedOwner.status, 409);
  assert.equal(guardedOwner.data.code, 'WORKBUDDY_DAILY_MANAGED');
  assert.equal((await http('/tasks/guarded-desktop-owner')).status, 404);
  const goalTask = await http('/tasks', 'POST', { taskId: 'desktop-launch-goal', title: '桌面启动准备', goal: '开始测试',
    currentOwner: international, launchMembers: [international] });
  assert.equal(goalTask.status, 201, JSON.stringify(goalTask));
  assert.equal((await http('/tasks/desktop-launch-goal/goal', 'DELETE', { expectedRevision: goalTask.data.revision })).status, 200);
  const [goalLaunch] = (await http('/tasks/desktop-launch-goal/' + international)).data.deliveries;
  assert.match(goalLaunch.text, /请回复“已就绪”/u);
  assert.doesNotMatch(goalLaunch.text, /finish/);
  const path = '/tasks/' + taskId;
  const enqueue = (member, requestId, text) => {
    const task = hub.store.requireTask(projectId, taskId);
    return http(path + '/messages', 'POST', { requestId, recipient: member, kind: 'quick_dispatch', text,
      expectedVersion: task.input_version, expectedRevision: task.revision });
  };
  assert.equal((await enqueue(domestic, 'wrong-edition', '@WorkBuddy AI test')).data.code, 'BRIDGE_RECIPIENT_MISMATCH');
  const editions = [
    { member: domestic, device: cn, wire: undefined, message: '国内消息', mention: '@WorkBuddy' },
    { member: international, device: intl, wire: international, message: '国际消息', mention: '@WorkBuddy AI（国际版）' },
  ];
  for (const edition of editions) {
    const queued = await enqueue(edition.member, 'enqueue-' + edition.member, edition.mention + ' ' + edition.message);
    assert.equal(queued.status, 200, JSON.stringify(queued));
    edition.id = queued.data.handoffId;
    const lease = await post(edition.device, edition.wire, 'lease', { taskId });
    assert.equal(lease.status, 200);
    const delivery = lease.data.delivery;
    assert.equal(delivery.handoffId, edition.id);
    assert.equal(delivery.text, edition.message);
    assert.equal(delivery.member, edition.wire);
    edition.bridgeTask = delivery.bridgeTaskId;
    edition.scope = { taskId, handoffId: edition.id, runId: delivery.runId, claimId: delivery.claimId, inputVersion: delivery.inputVersion };
  }
  const [a, b] = editions;
  assert.equal(a.bridgeTask, createHash('sha256').update(JSON.stringify([projectId, taskId])).digest('hex'));
  assert.notEqual(a.bridgeTask, b.bridgeTask);
  for (const edition of editions) {
    const other = edition === a ? b : a;
    const wrong = await post(edition.device, edition.wire, 'transition', { ...other.scope, state: 'sending', requestId: 'wrong' });
    assert.equal(wrong.status, 403);
    assert.equal((await post(edition.device, edition.wire, 'recovery',
      { taskId, handoffId: other.id, turnToken: randomBytes(12).toString('hex').toUpperCase() })).status, 403);
    assert.equal((await http(path + '/' + edition.member + '/' + other.id, 'DELETE')).status, 404);
    const history = (await http(path + '/' + edition.member)).data;
    assert.deepEqual(history.deliveries.map(d => d.handoffId), [edition.id]);
    for (const state of ['sending', 'awaiting_reply']) {
      assert.equal((await post(edition.device, edition.wire, 'transition', { ...edition.scope, requestId: state, state })).status, 200);
    }
    edition.reply = { ...edition.scope, text: edition.message + '的回执', requestId: 'same-id-in-each-edition' };
    assert.equal((await post(edition.device, edition.wire, 'reply', { ...other.scope, text: 'wrong', requestId: 'wrong' })).status, 403);
    const received = await post(edition.device, edition.wire, 'reply', edition.reply);
    assert.equal(received.status, 200, JSON.stringify(received));
    edition.receiptId = received.data.receiptId;
  }
  assert.notEqual(a.receiptId, b.receiptId);
  await hub.close();
  hub = await startHub(opts);
  for (const edition of editions) {
    const history = (await http(path + '/' + edition.member)).data;
    assert.deepEqual(history.deliveries.map(d => [d.handoffId, d.reply, d.receiptId]), [[edition.id, edition.reply.text, edition.receiptId]]);
    assert.equal((await post(edition.device, edition.wire, 'reply', edition.reply)).data.receiptId, edition.receiptId);
  }

  await t.test('an international reply can be recovered on the original unconfirmed handoff without sending again', async () => {
    const question = '核对这一轮国际版交办';
    const answer = '国际版原回复已核实';
    const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
    const send = (...args) => post(intl, international, ...args);
    const queued = await enqueue(international, 'recover-original-intl', '@WorkBuddy国际版 ' + question);
    assert.equal(queued.status, 200);
    const original = (await send('lease', { taskId })).data.delivery;
    assert.equal(original.handoffId, queued.data.handoffId);
    const { handoffId, runId, claimId, inputVersion } = original;
    const scope = { projectId, taskId, handoffId, runId, claimId, inputVersion };
    const transition = (state, requestId = state + '-' + claimId) => send('transition', { ...scope, state, requestId });
    assert.equal((await transition('sending')).status, 200);
    assert.equal((await transition('needs_review')).status, 200);
    const turnToken = randomBytes(12).toString('hex').toUpperCase();
    const lookup = { taskId, handoffId, turnToken };
    assert.equal((await send('recovery', lookup)).status, 409);
    const grant = await http(path + '/' + international + '/' + handoffId + '/recovery', 'POST', {
      ...scope, turnToken, confirmedVisibleExchange: true, requestId: 'approve-original-intl',
      expectedTextHash: hash(question), expectedReplyHash: hash(answer),
    });
    assert.equal(grant.status, 200, JSON.stringify(grant));
    assert.equal((await send('recovery', lookup)).data.delivery.handoffId, handoffId);
    assert.equal((await transition('sending', 'forbidden-intl-resend')).status, 409);
    const reply = { ...scope, turnToken, text: answer, requestId: 'accept-original-intl' };
    assert.equal((await send('recover-reply', { ...reply, text: '别的回复' })).data.code, 'BRIDGE_RECOVERY_REPLY_MISMATCH');
    const accepted = await send('recover-reply', reply);
    assert.equal(accepted.status, 200, JSON.stringify(accepted));
    const replay = await send('recover-reply', reply);
    assert.equal(replay.data.receiptId, accepted.data.receiptId);
    const { deliveries } = (await http(path + '/' + international)).data;
    assert.equal(deliveries.length, 2);
    assert.deepEqual(deliveries.filter(row => row.handoffId === handoffId).map(row => [row.state, row.reply, row.receiptId]),
      [['completed', answer, accepted.data.receiptId]]);
  });

  await t.test('two editions alternate the six formal stages and retain only their assigned turns', async () => {
    const id = 'alternating-stages';
    const stages = ['draft', 'review', 'finalize', 'execute', 'supervise', 'approve'];
    const roles = Object.fromEntries(stages.map((stage, i) => [stage, editions[(i + 1) % 2].member]));
    const created = await http('/tasks', 'POST', { taskId: id, title: '双版本交接测试', goal: '核对交付文本', workflow: { roles } });
    assert.equal(created.status, 201, JSON.stringify(created));
    for (const [index, stage] of stages.entries()) {
      const edition = editions[(index + 1) % 2], other = editions[index % 2];
      const wf = (await http('/tasks/' + id + '/workflow')).data;
      const request = { taskId: id, workflowHandoffId: wf.currentHandoffId };
      assert.equal((await post(other.device, other.wire, 'lease', request)).data.delivery, null);
      const lease = await post(edition.device, edition.wire, 'lease', request);
      assert.equal(lease.status, 200, JSON.stringify(lease));
      const d = lease.data.delivery, envelope = JSON.parse(d.text);
      assert.equal(envelope.member, edition.wire);
      assert.equal(envelope.step, stage);
      if (stage === 'supervise') assert.ok(envelope.evidence.some(e => e.text === '交付数据已核对。'));
      const scope = { taskId: id, handoffId: d.handoffId, inputVersion: d.inputVersion, runId: d.runId, claimId: d.claimId };
      for (const state of ['sending','awaiting_reply']) {
        assert.equal((await post(edition.device, edition.wire, 'transition', { ...scope, state, requestId: state + stage })).status, 200);
      }
      const receipt = { workflowId: envelope.workflowId, step: stage, inputVersion: d.inputVersion,
        outcome: 'complete', body: stage === 'execute' ? '交付数据已核对。' : '岗位已核对 ' + stage };
      for (const key of envelope.requiredVersionFields) receipt[key] = envelope[key];
      if (stage === 'draft' || stage === 'finalize') receipt.requiredChecks = ['c1'];
      if (stage === 'supervise') receipt.passedChecks = ['c1'];
      const write = await post(edition.device, edition.wire, 'reply', { ...scope, requestId: 'reply' + stage, text: JSON.stringify(receipt) });
      assert.equal(write.status, 200, JSON.stringify(write));
    }
    for (const edition of editions) {
      const history = (await http('/tasks/' + id + '/' + edition.member)).data.deliveries;
      assert.deepEqual(history.map(d => d.workflowStage), stages.filter(stage => roles[stage] === edition.member));
      assert.ok(history.every(d => d.state === 'completed'));
    }
  });

  await t.test('both desktop editions can answer ordinary prompts without advancing a formal workflow stage', async () => {
    const taskId = 'workflow-side-text';
    const taskPath = '/tasks/' + taskId;
    const create = await http('/tasks', 'POST', { taskId, title: '工作流并行咨询', goal: '完成初拟后继续',
      workflow: { roles: { draft: 'codex', review: 'antigravity', finalize: 'codex', execute: 'deepseek', supervise: 'antigravity', approve: 'codex' } } });
    assert.equal(create.status, 201, JSON.stringify(create));
    const formal = (await http(taskPath + '/workflow')).data;
    for (const edition of editions) {
      const item = (await http(taskPath)).data;
      const deliver = (action, body) => post(edition.device, edition.wire, action, body);
      assert.equal((await http(taskPath + '/' + edition.member)).data.canDispatch, true);
      let queued;
      if (edition.member === international) {
        const original = await http(taskPath + '/handoffs', 'POST', { kind: 'assignment', recipient: 'deepseek', body: edition.message,
          summary: '工作流侧边咨询', visibility: 'public', requestId: 'native-side-original', expectedVersion: item.currentVersion });
        assert.equal(original.status, 200, JSON.stringify(original));
        const next = (await http(taskPath)).data;
        queued = await http(taskPath + '/control', 'POST', { action: 'reassign', recipient: international,
          handoffId: original.data.handoffId, requestId: 'intl-side-reassign', expectedVersion: next.currentVersion,
          expectedRevision: next.revision });
        assert.equal((await http(taskPath)).data.currentOwner, 'codex');
        assert.equal(queued.data.oldHandoffId, original.data.handoffId);
      } else {
        queued = await http(taskPath + '/messages', 'POST', { kind: 'quick_dispatch', recipient: edition.member,
          text: edition.mention + ' ' + edition.message, requestId: 'side-' + edition.member, expectedVersion: item.currentVersion,
          expectedRevision: item.revision });
      }
      assert.equal(queued.status, 200, JSON.stringify(queued));
      const lease = (await deliver('lease', { taskId })).data.delivery;
      assert.equal(lease.handoffId, queued.data.handoffId);
      assert.equal(lease.text, edition.message);
      assert.equal(lease.workflowStage, undefined);
      const { handoffId, runId, claimId, inputVersion } = lease;
      const scope = { taskId, handoffId, runId, claimId, inputVersion };
      for (const state of ['sending', 'awaiting_reply']) {
        assert.equal((await deliver('transition', { ...scope, state, requestId: state + '-' + claimId })).status, 200);
      }
      const text = '侧边咨询答复 ' + edition.message;
      assert.equal((await deliver('reply', { ...scope, text, requestId: 'reply-' + claimId })).status, 200);
      const card = (await http(taskPath + '/workflow')).data;
      assert.equal(card.currentHandoffId, formal.currentHandoffId);
      assert.equal(card.step, formal.step);
      assert.equal((await http(taskPath)).data.currentOwner, 'codex');
      const timeline = (await http(taskPath + '/timeline')).data;
      assert.equal(timeline.find(event => event.handoffId === handoffId && event.eventType === 'receipt').summary, text);
    }
  });

  for (const edition of editions) {
    assert.equal((await enqueue(edition.member, 'second-' + edition.member, '下一条')).status, 200);
  }
  assert.equal((await http('/' + international, 'DELETE')).data.state, 'disabled');
  assert.equal((await http(path + '/' + international)).data.deliveries.at(-1).state, 'cancelled');
  assert.equal((await http(path + '/' + domestic)).data.deliveries.at(-1).state, 'queued');
  assert.equal((await post(cn, undefined, 'lease', { taskId })).data.delivery.text, '下一条');
  assert.equal((await issue(international, cn)).data.code, 'BRIDGE_DEVICE_EDITION_CONFLICT');
  assert.equal((await http('/' + domestic, 'DELETE')).data.state, 'disabled');
  assert.equal((await issue(domestic, intl)).data.code, 'BRIDGE_DEVICE_EDITION_CONFLICT');
});

test('paired device uses one frozen role envelope and one accepted receipt per workflow stage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-workflow-mtls-'));
  let hub;
  t.after(async () => { await hub?.close(); await rm(dir, { recursive: true, force: true }); });
  const host = await identity(dir, 'workflow-hub', true);
  const device = await identity(dir, 'workflow-device');
  const tls = { key: device.key, cert: device.cert, ca: host.cert };
  const operator = 'isolated-workflow-operator';
  hub = await startHub({ filename: join(dir,'hub.sqlite'), operatorToken: operator, port: 0,
    workBuddy: { keyPath: host.keyPath, certPath: host.certPath, port: 0 } });
  hub.store.registerProject({ projectId: 'alpha', title: 'A' });
  hub.store.registerProject({ projectId: 'beta', title: 'B' });
  const http = async (url, body) => {
    const r = await fetch(hub.origin + '/api/v1/projects/' + url, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + operator, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    return { status: r.status, data: await r.json() };
  };
  const stages = ['draft','review','finalize','execute','supervise','approve'];
  const roles = Object.fromEntries(stages.map(step => [step,'workbuddy']));
  const projectId = 'alpha', taskId = 'same-id';
  const create = () => http('alpha/tasks', { taskId, title:'text workflow', goal:'text result only', workflow:{roles} });
  assert.notEqual((await create()).status,201);
  const invite = (await http('alpha/workbuddy', {deviceCertificate:device.cert})).data;
  const post = (action,body) => call(invite.origin, '/v1/' + action, { projectId, ...body },tls);
  assert.equal((await post('pair',{pairingCode:invite.pairingCode})).status,200);
  assert.equal((await http('alpha/workbuddy')).data.canAssignWorkflow,true);
  const created = await create();
  assert.equal(created.status,201,JSON.stringify(created.data));
  assert.equal((await http('alpha/tasks/'+taskId+'/workbuddy')).data.canAssignWorkflow,true);
  assert.equal((await post('lease',{projectId:'beta',taskId})).status,403);
  const firstHandoff=hub.store.db.prepare("SELECT handoff_id,body FROM handoffs WHERE project_id=? AND task_id=? AND step='draft'").get(projectId,taskId);
  const exact={ taskId,handoffId:firstHandoff.handoff_id,expectedTextHash:createHash('sha256').update(firstHandoff.body).digest('hex') };
  assert.deepEqual((await post('lease',exact)).data,{delivery:null});
  assert.equal(hub.store.db.prepare('SELECT claim_id FROM handoffs WHERE handoff_id=?').get(exact.handoffId).claim_id,null);
  const other = hub.store.createTask({projectId,taskId:'other',title:'secret fixture'});
  hub.store.publishEvidence({projectId,taskId:other.taskId,inputVersion:'v1',id:'private-elsewhere',name:'private',bytes:'never-export',mediaType:'text/plain'});
  const workflowLease = (workflowHandoffId, overrides = {}) => post('lease', { taskId, workflowHandoffId, ...overrides });
  await t.test('exact workflow lease binds the unsent current stage to its paired project, task and role', async () => {
    const id = firstHandoff.handoff_id;
    for (const bad of ['', id.slice(1), id + ' ', null]) assert.equal((await workflowLease(bad)).status, 400);
    for (const fields of [{ handoffId: id }, { expectedTextHash: exact.expectedTextHash }, exact]) {
      assert.equal((await workflowLease(id, fields)).status, 400);
    }
    assert.equal((await workflowLease(id, { projectId: 'beta' })).status, 403);
    const beta = (await http('beta/workbuddy', { deviceCertificate: device.cert })).data;
    assert.equal((await post('pair', { projectId: 'beta', pairingCode: beta.pairingCode })).status, 200);
    assert.equal((await http('beta/tasks', { taskId, title: 'Same task ID in beta', workflow: { roles } })).status, 201);
    assert.deepEqual((await workflowLease(id, { projectId: 'beta' })).data, { delivery: null });
    assert.deepEqual((await workflowLease(id, { taskId: other.taskId })).data, { delivery: null });
    assert.deepEqual((await workflowLease(id, { taskId: 'missing-task' })).data, { delivery: null });
    assert.equal((await http('alpha/tasks', { taskId: 'other-role', title: 'Waiting for native draft',
      workflow: { roles: { review: 'workbuddy' } } })).status, 201);
    const role = (await http('alpha/tasks/other-role/workflow')).data.currentHandoffId;
    assert.deepEqual((await workflowLease(role)).data, { delivery: null });
    assert.deepEqual((await workflowLease(role, { taskId: 'other-role' })).data, { delivery: null });
    assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM execution_claims').get().n, 0);
    const [first, replay] = await Promise.all([workflowLease(id.toUpperCase()), workflowLease(id)]);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data.delivery, replay.data.delivery);
    assert.equal(first.data.delivery.handoffId, id);
    assert.equal(first.data.delivery.state, 'leased');
    assert.equal(first.data.delivery.workflowStage, 'draft');
    assert.equal(JSON.parse(first.data.delivery.text).handoffId, id);
    assert.deepEqual((await workflowLease(role)).data, { delivery: null });
    const betaStage = (await http('beta/tasks/' + taskId + '/workflow')).data.currentHandoffId;
    assert.deepEqual((await workflowLease(betaStage, { projectId: 'beta' })).data, { delivery: null });
    assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM execution_claims').get().n, 1);
  });
  for (const step of stages) {
    const response = await post('lease',{taskId});
    assert.equal(response.status,200,JSON.stringify(response));
    const d = response.data.delivery;
    assert.ok(d,step);
    const e = JSON.parse(d.text);
    assert.equal(e.step,step);
    assert.equal(e.handoffId,d.handoffId);
    assert.equal((await post('lease',{taskId})).data.delivery.text,d.text);
    assert.ok(!d.text.includes('never-export'));
    if (step === 'supervise') assert.ok(e.evidence.some(ref => ref.text === '完整成果'),JSON.stringify(e.evidence));
    const scope = {projectId,taskId,handoffId:d.handoffId,inputVersion:d.inputVersion,runId:d.runId,claimId:d.claimId};
    for (const state of ['sending','awaiting_reply']) {
      assert.equal((await post('transition',{...scope,state,requestId:state+'-'+step})).status,200);
      assert.deepEqual((await workflowLease(d.handoffId)).data, { delivery: null });
    }
    const payload = { workflowId:e.workflowId,step,inputVersion:e.inputVersion,outcome:'complete',body:step==='execute'?'完整成果':'证据 '+step };
    for (const field of e.requiredVersionFields) payload[field]=e[field];
    if (step === 'draft' || step === 'finalize') payload.requiredChecks=['c1'];
    if (step === 'supervise') {
      const invalid = {...scope,requestId:'bad-check',text:JSON.stringify(payload)};
      assert.equal((await post('reply',invalid)).data.code,'BRIDGE_WORKFLOW_RECEIPT_INVALID');
      const view = (await http('alpha/tasks/'+taskId+'/workbuddy')).data.deliveries.at(-1);
      assert.equal(view.state,'needs_review');
      assert.deepEqual((await workflowLease(d.handoffId)).data, { delivery: null });
      assert.equal(view.rejectedReply,invalid.text);
      assert.equal(hub.store.db.prepare('SELECT COUNT(*) AS n FROM handoff_receipts WHERE handoff_id=?').get(d.handoffId).n,0);
      payload.passedChecks=['c1'];
    }
    const args = {...scope,requestId:'reply-'+step,text:JSON.stringify(payload)};
    const accepted=await post('reply',args);
    assert.equal(accepted.status,200,JSON.stringify(accepted));
    assert.equal(accepted.data.accepted,true);
    assert.equal((await post('reply',args)).data.receiptId,accepted.data.receiptId);
    assert.deepEqual((await workflowLease(d.handoffId)).data, { delivery: null });
  }
  const history=(await http('alpha/tasks/'+taskId+'/workbuddy')).data.deliveries;
  assert.deepEqual(history.map(row=>row.workflowStage),stages);
  assert.ok(history.every(row=>row.state==='completed'));
  assert.ok(!JSON.stringify(hub.store.timeline(projectId,taskId,'user')).includes('完整成果'));
  for (const valid of [true, false]) await t.test(valid ?
    'visible exchange recovery requires the leased workflow envelope and replays its receipt' :
    'rejected visible workflow recovery cannot accept another answer through the ordinary reply endpoint', async () => {
    const id = valid ? 'visible-workflow' : 'invalid-visible-workflow';
    const path = 'alpha/tasks/' + id;
    assert.equal((await http('alpha/tasks', { taskId: id, title: '核验桌面草拟', workflow: { roles: { draft: 'workbuddy' } } })).status, 201);
    const message = await http(path + '/messages', { kind: 'group', requestId: id + '-note', text: '补充说明草案的范围。' });
    const task = (await http(path)).data;
    const workflow = (await http(path + '/workflow')).data;
    const registered = await http(path + '/control', {
      action: 'add_workflow_requirement', requestId: id + '-requirement', workflowId: workflow.workflowId,
      handoffId: workflow.currentHandoffId, expectedVersion: task.currentVersion, expectedRevision: task.revision,
      messageEventId: message.data.eventId, delivery: 'next_handoff',
    });
    assert.equal(registered.status, 200, JSON.stringify(registered));
    const lease = (await post('lease', { taskId: id })).data.delivery;
    const envelope = JSON.parse(lease.text);
    assert.deepEqual(envelope.requirements.map(req => req.requirementId), [registered.data.requirement.requirementId]);
    const { handoffId, runId, claimId, inputVersion } = lease;
    const scope = { projectId, taskId: id, handoffId, runId, claimId, inputVersion };
    for (const state of ['sending', 'needs_review']) {
      assert.equal((await post('transition', { ...scope, state, requestId: state + '-' + claimId })).status, 200);
    }
    const correct = JSON.stringify({ workflowId: workflow.workflowId, step: 'draft', inputVersion, outcome: 'complete',
      body: '已将补充的事项范围纳入草案。', workflowRequirementIds: [registered.data.requirement.requirementId] });
    const text = valid ? correct : JSON.stringify({ ...JSON.parse(correct), step: 'supervise' });
    const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
    const turnToken = randomBytes(12).toString('hex').toUpperCase();
    const check = { projectId, taskId: id, handoffId, turnToken };
    const url = path + '/workbuddy/' + handoffId + '/recovery';
    const permit = { ...scope, requestId: id + '-grant', turnToken, confirmedVisibleExchange: true,
      expectedTextHash: hash(lease.text), expectedReplyHash: hash(text) };
    assert.equal((await post('recovery', check)).status, 409);
    assert.equal((await http(url, { ...permit, claimId: 'other-claim' })).status, 403);
    for (const wrongPrompt of [envelope.assignment, lease.text + ' ']) {
      assert.equal((await http(url, { ...permit, expectedTextHash: hash(wrongPrompt) })).data.code, 'BRIDGE_RECOVERY_UNAVAILABLE');
    }
    assert.equal((await http(url, permit)).status, 200);
    const original = (await post('recovery', check)).data.delivery;
    assert.equal(original.claimId, claimId);
    assert.equal(original.text, lease.text);
    assert.equal((await post('transition', { ...scope, state: 'sending', requestId: id + '-resend' })).status, 409);
    const reply = { ...scope, turnToken, text, requestId: id + '-recover-reply' };
    assert.equal((await post('recover-reply', { ...reply, text: text + ' ' })).data.code, 'BRIDGE_RECOVERY_REPLY_MISMATCH');
    const receipt = (await post('recover-reply', reply)).data;
    if (!valid) {
      assert.equal(receipt.code, 'BRIDGE_WORKFLOW_RECEIPT_INVALID');
      assert.equal((await post('reply', { ...scope, text: correct, requestId: id + '-correction' })).data.code, 'BRIDGE_STATE_CONFLICT');
      assert.equal((await http(path + '/workflow')).data.step, 'draft');
      assert.equal((await http(path + '/workbuddy')).data.deliveries[0].rejectedReply, text);
      const binding = hub.store.db.prepare('SELECT delivered_claim_id FROM workflow_requirement_deliveries WHERE handoff_id=?').get(handoffId);
      assert.equal(binding.delivered_claim_id, null);
      // Retire the isolated test turn through the workflow controller before leasing another task.
      const taskAfterReview = (await http(path)).data;
      const changed = await http(path + '/control', { action: 'retarget_workflow', workflowId: workflow.workflowId,
        handoffId, recipient: 'codex', expectedVersion: inputVersion, expectedRevision: taskAfterReview.revision, requestId: id + '-retarget' });
      assert.equal(changed.data.adjustmentState, 'reconciling');
      const recoveryTask = (await http(path)).data;
      assert.equal((await http(path + '/control', { action: 'recover', handoffId, discardRunningClaim: true,
        expectedVersion: inputVersion, expectedRevision: recoveryTask.revision, requestId: id + '-close' })).status, 200);
      return;
    }
    assert.equal(receipt.accepted, true, JSON.stringify(receipt));
    assert.equal((await post('recover-reply', reply)).data.receiptId, receipt.receiptId);
    assert.equal((await http(path + '/workflow')).data.step, 'review');
    const [delivery] = (await http(path + '/workbuddy')).data.deliveries;
    assert.equal(delivery.receiptId, receipt.receiptId);
    assert.equal(delivery.reply, JSON.parse(text).body);
    const binding = hub.store.db.prepare('SELECT delivered_claim_id,included_receipt_id FROM workflow_requirement_deliveries WHERE handoff_id=?').get(handoffId);
    assert.equal(binding.delivered_claim_id, claimId);
    assert.equal(binding.included_receipt_id, receipt.receiptId);
  });
  const next = 'revoke-stage';
  assert.equal((await http('alpha/tasks',{taskId:next,title:next,workflow:{roles}})).status,201);
  const leased=(await post('lease',{taskId:next})).data.delivery;
  const revoked=await fetch(hub.origin+'/api/v1/projects/alpha/workbuddy',{method:'DELETE',headers:{authorization:'Bearer '+operator}});
  assert.equal(revoked.status,200);
  const retained=hub.store.db.prepare('SELECT status,claim_id FROM handoffs WHERE handoff_id=?').get(leased.handoffId);
  assert.equal(retained.status,'paused');
  assert.equal(retained.claim_id,null);
  assert.equal(hub.store.db.prepare('SELECT state FROM workbuddy_deliveries WHERE handoff_id=?').get(leased.handoffId).state,'cancelled');
});

test('paired desktop receives one task-scoped send and commits precisely one ordinary Hub receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workbuddy-delivery-test-'));
  let hub;
  t.after(async () => { await hub?.close(); await rm(dir, { recursive: true, force: true }); });
  const host = await identity(dir, 'delivery-hub', true);
  const device = await identity(dir, 'delivery-device');
  const tls = { key: device.key, cert: device.cert, ca: host.cert };
  const opts = { filename: join(dir, 'hub.sqlite'), port: 0, operatorToken: 'desktop-operator-test-token',
    workBuddy: { keyPath: host.keyPath, certPath: host.certPath, port: 0 } };
  hub = await startHub(opts);
  const http = async (path, method = 'GET', body) => {
    const res = await fetch(hub.origin + '/api/v1/projects' + path, { method,
      headers: { authorization: 'Bearer ' + opts.operatorToken, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) });
    return { status: res.status, data: await res.json() };
  };
  hub.store.registerProject({ projectId: 'alpha', title: 'A' });
  hub.store.registerProject({ projectId: 'beta', title: 'B' });
  for (const projectId of ['alpha','beta']) for (const taskId of ['first','second']) {
    hub.store.createTask({ projectId, taskId, title: taskId });
  }
  const taskPath = '/alpha/tasks/first';
  const enqueue = (taskId, id, text) => {
    const task = hub.store.requireTask('alpha', taskId);
    return http('/alpha/tasks/' + taskId + '/messages', 'POST', { requestId: id, recipient: 'workbuddy',
      kind: 'quick_dispatch', text, expectedVersion: task.input_version, expectedRevision: task.revision });
  };
  assert.equal((await enqueue('first', 'not-paired', 'test')).status, 409);
  const invite = (await http('/alpha/workbuddy', 'POST', { deviceCertificate: device.cert })).data;
  opts.workBuddy.port = Number(new URL(invite.origin).port);
  const post = (path, body) => call(invite.origin, '/v1/' + path, { projectId: 'alpha', ...body }, tls);
  await post('pair', { pairingCode: invite.pairingCode });
  await t.test('exact lease respects queue order, body, claim and send intent', async () => {
    const taskId = 'exact-lease';
    hub.store.createTask({ projectId: 'alpha', taskId, title: taskId });
    const text = '请核对\n第二行 🐱 e\u0301';
    const expectedTextHash = createHash('sha256').update(text, 'utf8').digest('hex');
    const first = (await enqueue(taskId, 'exact-first', '@WorkBuddy ' + text)).data.handoffId;
    const next = (await enqueue(taskId, 'exact-second', text)).data.handoffId;
    const exact = (handoffId, fields = {}) => post('lease', { taskId, handoffId, expectedTextHash, ...fields });
    assert.deepEqual((await post('lease', { taskId, workflowHandoffId: first })).data, { delivery: null });
    assert.equal((await post('lease', { taskId, handoffId: first })).status, 400);
    assert.equal((await post('lease', { taskId, expectedTextHash })).status, 400);
    assert.equal((await exact(first, { expectedTextHash: 'not-a-hash' })).status, 400);
    assert.equal((await exact(first, { taskId: 'first' })).data.delivery, null);
    assert.equal((await exact(first, { projectId: 'beta' })).status, 403);
    assert.equal((await exact(next)).data.delivery, null);
    assert.equal((await exact(first, { expectedTextHash: createHash('sha256').update(text.normalize('NFC')).digest('hex') })).data.delivery, null);
    const none = hub.store.db.prepare('SELECT count(*) AS n FROM execution_runs WHERE handoff_id IN (?,?)').get(first,next);
    assert.equal(none.n, 0);
    const lease = (await exact(first)).data.delivery;
    assert.equal(lease.handoffId, first);
    assert.equal(lease.text, text);
    assert.equal((await exact(first)).data.delivery.claimId, lease.claimId);
    assert.equal((await exact(next)).data.delivery, null);
    assert.equal((await exact(first, { expectedTextHash: '0'.repeat(64) })).data.delivery, null);
    const scope = { taskId, handoffId: first, inputVersion: lease.inputVersion, claimId: lease.claimId, runId: lease.runId };
    await post('transition', { ...scope, state: 'sending', requestId: 'exact-sending' });
    assert.equal((await exact(first)).data.delivery, null);
    assert.equal((await post('lease', { taskId })).data.delivery.state, 'sending');
    await post('transition', { ...scope, state: 'awaiting_reply', requestId: 'exact-await' });
    assert.equal((await post('reply', { ...scope, text: '确认', requestId: 'exact-done' })).data.accepted, true);
    assert.equal((await exact(first)).data.delivery, null);
    assert.equal((await http('/alpha/tasks/' + taskId + '/workbuddy')).data.deliveries.at(-1).state, 'queued');
  });
  const first = await enqueue('first', 'first-round', '@WorkBuddy 第一轮');
  assert.equal(first.status, 200, JSON.stringify(first));
  const originalRequest = { requestId: 'first-round', text: '@WorkBuddy 第一轮', expectedVersion: 'v1', expectedRevision: 1 };
  assert.equal((await http(taskPath + '/workbuddy', 'POST', originalRequest)).data.handoffId, first.data.handoffId);
  assert.notEqual((await http('/beta/tasks/first/workbuddy')).data.bridgeTaskId, (await http(taskPath + '/workbuddy')).data.bridgeTaskId);
  assert.equal((await enqueue('second', 'other-round', '其他事项')).status, 200);
  assert.equal((await post('lease', { projectId: 'beta', taskId: 'first' })).status, 403);
  const leased = (await post('lease', { taskId: 'first' })).data.delivery;
  assert.equal(leased.state, 'leased');
  assert.equal(leased.text, '第一轮');
  assert.equal(leased.handoffId, first.data.handoffId);
  assert.equal((await post('lease', { taskId: 'second' })).data.delivery, null);
  const { projectId, taskId, runId, handoffId, claimId, inputVersion } = leased;
  const scope = { projectId, taskId, runId, handoffId, claimId, inputVersion };
  const signal = (state, requestId) => post('transition', { ...scope, state, requestId });
  assert.equal((await post('transition', { ...scope, taskId: 'second', state: 'sending', requestId: 'foreign' })).status, 403);
  assert.equal((await signal('sending','begin-send')).status, 200);
  assert.equal((await signal('sending','begin-send')).data.replayed, true);
  assert.equal((await signal('sending','competing-send')).status, 409);
  await hub.close();
  hub = await startHub(opts);
  assert.equal((await post('lease', { taskId })).data.delivery.state, 'sending');
  assert.equal((await signal('awaiting_reply','sent')).status, 200);
  const privateMarker = '仅事项历史可见的回复段落';
  const body = { ...scope, text: `${privateMarker}。\n${'回复正文'.repeat(160)}\n结束。`, requestId: 'return-reply' };
  const reply = await post('reply', body);
  assert.equal(reply.data.accepted, true, JSON.stringify(reply));
  assert.equal((await post('reply', body)).data.receiptId, reply.data.receiptId);
  assert.equal((await post('reply', { ...body, text: '同一请求但正文不同' })).status, 409);
  assert.equal((await http(taskPath + '/workbuddy')).data.deliveries[0].reply, body.text);
  const timeline = (await http(taskPath + '/timeline')).data;
  const receiptEvent = timeline.find(event => event.eventType === 'receipt' && event.handoffId === handoffId);
  assert.equal(receiptEvent.summary, body.text);
  const memberTimeline = hub.store.timeline(projectId, taskId, 'codex');
  assert.ok(!JSON.stringify(memberTimeline).includes(privateMarker));
  assert.equal((await http(taskPath + '/inboxes/workbuddy/handoffs/' + handoffId)).data.receipt.result.body, body.text);
  assert.equal((await http('/alpha/tasks/second/inboxes/workbuddy/handoffs/' + handoffId)).status, 404);
  assert.equal(hub.store.db.prepare('SELECT COUNT(*) AS n FROM execution_receipt_history WHERE handoff_id=? AND accepted=1').get(handoffId).n, 1);
  const second = (await post('lease', { taskId: 'second' })).data.delivery;
  hub.store.db.prepare('UPDATE workbuddy_deliveries SET updated_at=? WHERE handoff_id=?')
    .run('2020-01-01T00:00:00.000Z', second.handoffId);
  assert.equal((await post('lease', { taskId: 'second' })).data.delivery.state, 'needs_review');
  assert.equal((await post('recovery', { taskId: 'second', handoffId: second.handoffId, turnToken: 'A'.repeat(24) })).status, 409);
  assert.equal((await http('/alpha/tasks/second/workbuddy/' + second.handoffId, 'DELETE')).data.state, 'cancelled');
  hub.store.db.prepare('INSERT INTO task_execution_permissions(project_id,task_id,managed) VALUES (?,?,1)').run('alpha','second');
  assert.equal((await enqueue('second','managed','不能凭文本取得执行权限')).data.code, 'BRIDGE_TASK_UNAVAILABLE');
  assert.equal((await http('/alpha/tasks/second/workbuddy')).data.canDispatch, false);
  assert.equal((await enqueue('first','after-complete','second')).status, 200);
  const next = (await post('lease', { taskId })).data.delivery;
  assert.equal(next.state, 'leased');
  assert.equal(next.bridgeTaskId, leased.bridgeTaskId);
  const oldAssignments = [];
  for (const member of ['codex', 'antigravity', 'deepseek']) {
    const result = await http(taskPath + '/handoffs', 'POST', { kind: 'assignment', recipient: member,
      body: '继续核对台账', summary: '核对台账', expectedVersion: 'v1', requestId: 'old-' + member });
    assert.equal(result.status, 200, JSON.stringify(result));
    oldAssignments.push(result.data.handoffId);
  }
  hub.store.publishEvidence({ projectId, taskId, id: 'ledger-v2', inputVersion: 'v2',
    name: 'ledger.csv', bytes: 'value\n2\n', mediaType: 'text/csv' });
  const taskBefore = (await http(taskPath)).data;
  const change = await http(taskPath + '/control', 'POST', { action: 'replace_version', newVersion: 'v2',
    expectedVersion: taskBefore.currentVersion, expectedRevision: taskBefore.revision,
    evidenceIds: ['ledger-v2'], requestId: 'mixed-version-change' });
  assert.equal(change.status, 200, JSON.stringify(change));
  assert.deepEqual(change.data.replacements.map(r => r.previousHandoffId), oldAssignments);
  for (const { handoffId: id, previousHandoffId } of change.data.replacements) {
    const assignment = hub.execution.getHandoff(projectId, id);
    assert.equal(assignment.recipient, hub.execution.getHandoff(projectId, previousHandoffId).recipient);
    assert.equal(assignment.input_version, 'v2');
  }
  assert.equal(hub.execution.getRun(next.runId).state, 'ended');
  assert.equal(hub.store.db.prepare('SELECT state FROM workbuddy_deliveries WHERE handoff_id=?').get(next.handoffId).state, 'cancelled');
  assert.equal((await http(taskPath + '/workbuddy')).data.deliveries.at(-1).state, 'cancelled');
  assert.equal((await post('lease', { taskId })).data.delivery, null);
  const obsolete = await post('transition', { projectId, taskId, claimId: next.claimId, runId: next.runId,
    inputVersion: next.inputVersion, handoffId: next.handoffId, state: 'sending', requestId: 'obsolete' });
  assert.equal(obsolete.data.code, 'BRIDGE_DELIVERY_CLOSED');
  for (const legacy of [false, true]) {
    await t.test('recover only a confirmed sent desktop reply, legacy=' + legacy, async () => {
      const id = 'recover-' + legacy;
      const path = '/alpha/tasks/' + id;
      hub.store.createTask({ projectId, taskId: id, title: id });
      const job = await enqueue(id, id + '-send', '同题重复交办');
      const turnToken = randomBytes(12).toString('hex').toUpperCase();
      const check = { projectId, taskId: id, handoffId: job.data.handoffId, turnToken };
      assert.equal((await post('recovery', check)).status, 409);
      const turn = (await post('lease', { taskId: id })).data.delivery;
      assert.equal(turn.state, 'leased');
      const scope = { projectId, taskId: id, handoffId: turn.handoffId, inputVersion: turn.inputVersion, runId: turn.runId, claimId: turn.claimId };
      const transition = (state, extra={}) => post('transition', { ...scope, state, requestId: state + '-' + turn.claimId, ...extra });
      await transition('sending');
      assert.equal((await transition('needs_review', { reviewReason: 'reply_read_failed' })).status, 409);
      assert.equal((await transition('awaiting_reply', legacy ? {} : { turnToken })).status, 200);
      assert.equal((await transition('needs_review', legacy ? {} : { reviewReason: 'reply_read_failed' })).status, 200);
      if (legacy) {
        const approval = { ...scope, turnToken, confirmedReadbackFailure: true, requestId: id + '-approve' };
        const authorize = path + '/workbuddy/' + turn.handoffId + '/recovery';
        // Unclassified failures reported by a current worker never qualify for a legacy exception.
        assert.equal((await http(authorize,'POST',approval)).status, 409);
        // Recreate the old persisted schema in this ephemeral test DB. The original, unmodified
        // request fingerprints and responses were generated through the real mTLS requests above.
        hub.store.db.prepare("UPDATE execution_runs SET metadata=json_remove(metadata,'$.desktopReviewReason') WHERE run_id=?").run(turn.runId);
        assert.equal((await post('recovery',check)).status, 409);
        assert.equal((await http(authorize,'POST',{ ...approval, claimId: 'another', requestId: id + '-bad' })).status, 403);
        const grant = await http(authorize,'POST',approval);
        assert.equal(grant.status, 200, JSON.stringify(grant));
        assert.ok(grant.data.expiresAt > Date.now());
        assert.equal((await http(authorize,'POST',{ ...approval, requestId: id + '-another' })).status,409);
      }
      assert.equal((await post('recovery', { ...check, turnToken: 'F'.repeat(24) })).status, 403);
      assert.equal((await post('recovery',check)).data.delivery.claimId, turn.claimId);
      assert.equal((await post('transition',{ ...scope, state:'sending', requestId:id+'-retry-send' })).status,409);
      const result = { ...scope, requestId: id + '-receipt', text: '只读取得的原回复' };
      assert.equal((await post('reply',result)).status, 409);
      assert.equal((await post('recover-reply',{ ...result, turnToken: 'F'.repeat(24) })).status,403);
      const accepted = await post('recover-reply',{ ...result,turnToken });
      assert.equal(accepted.data.accepted,true,JSON.stringify(accepted));
      assert.equal((await post('recover-reply',{ ...result,turnToken })).data.receiptId,accepted.data.receiptId);
      assert.equal((await post('recover-reply',{ ...result,turnToken,text:'内容变更' })).status,409);
      assert.equal((await http(path + '/workbuddy')).data.deliveries[0].reply,result.text);
      assert.equal((await post('recovery',check)).status,409);
    });
  }
  await t.test('only the operator can attest a visible exchange after an unconfirmed send', async sub => {
    const clock = Date.now();
    sub.mock.timers.enable({ apis: ['Date'], now: clock });
    const hash = value => createHash('sha256').update(value,'utf8').digest('hex');
    const question = '跨行问题\n🐱';
    const answer = '原回复的完整正文\n末行。';
    for (const scenario of ['missing-intent','late','expired','interrupted','verified']) {
      const id = 'visible-' + scenario;
      const path = '/alpha/tasks/' + id;
      assert.equal((await http('/alpha/tasks','POST',{ taskId:id,title:id,mode:'daily' })).status,201);
      const job = await enqueue(id,id+'-send',question);
      assert.equal(job.status,200);
      const turn = (await post('lease',{ taskId:id })).data.delivery;
      const scope = { projectId,taskId:id,handoffId:turn.handoffId,runId:turn.runId,claimId:turn.claimId,inputVersion:turn.inputVersion };
      const token = randomBytes(12).toString('hex').toUpperCase();
      const check = { projectId,taskId:id,handoffId:turn.handoffId,turnToken:token };
      const permit = { ...scope,turnToken:token,expectedTextHash:hash(question),expectedReplyHash:hash(answer),confirmedVisibleExchange:true,requestId:id+'-permit' };
      const authorize = path + '/workbuddy/' + turn.handoffId + '/recovery';
      const signal = state => post('transition',{ ...scope,state,requestId:state+'-'+turn.claimId });
      if (scenario !== 'missing-intent') assert.equal((await signal('sending')).status,200);
      if (scenario === 'late') sub.mock.timers.setTime(Date.now()+61_000);
      assert.equal((await signal('needs_review')).status,200);
      const reply = { ...scope,requestId:id+'-recover',text:answer,turnToken:token };
      assert.equal((await post('recovery',check)).status,409);
      assert.equal((await post('recover-reply',reply)).status,409);
      assert.equal((await http(authorize,'POST',{ ...permit,expectedTextHash:'0'.repeat(64) })).status,409);
      const grant = await http(authorize,'POST',permit);
      if (scenario === 'missing-intent' || scenario === 'late') {
        assert.equal(grant.status,409);
      } else {
        assert.equal(grant.status,200,JSON.stringify(grant));
        assert.equal((await post('recovery',check)).data.delivery.claimId,turn.claimId);
        assert.equal((await post('transition',{ ...scope,state:'sending',requestId:id+'-no-resend' })).status,409);
        assert.equal((await post('transition',{ ...scope,state:'awaiting_reply',requestId:id+'-no-reopen' })).status,409);
        if (scenario === 'expired') sub.mock.timers.setTime(grant.data.expiresAt);
        if (scenario === 'interrupted') {
          const task = (await http(path)).data;
          assert.equal((await http(path+'/control','POST',{ action:'interrupt',expectedVersion:task.currentVersion,
            expectedRevision:task.revision,requestId:id+'-interrupt' })).status,200);
        }
        if (scenario === 'verified') {
          assert.equal((await post('recover-reply',{ ...reply,text:answer+' ' })).data.code,'BRIDGE_RECOVERY_REPLY_MISMATCH');
          const accepted = (await post('recover-reply',reply)).data;
          assert.equal(accepted.accepted,true);
          assert.equal((await post('recover-reply',reply)).data.receiptId,accepted.receiptId);
          assert.equal((await http(path+'/workbuddy')).data.deliveries[0].reply,answer);
          continue;
        }
        assert.equal((await post('recovery',check)).status,409);
        assert.equal((await post('recover-reply',reply)).status,409);
      }
      assert.equal((await http(path+'/workbuddy/'+turn.handoffId,'DELETE')).data.state,'cancelled');
      assert.equal((await post('recover-reply',reply)).status,409);
    }
  });
  for (const action of ['pause', 'interrupt']) {
    await t.test('mixed task ' + action + ' preserves send uncertainty and resumes ordinary assistants', async () => {
      const id = 'controls-' + action;
      const path = '/alpha/tasks/' + id;
      hub.store.createTask({ projectId, taskId: id, title: id });
      const ordinary = [];
      for (const member of ['codex','antigravity','deepseek']) {
        const job = await http(path + '/handoffs', 'POST', { kind: 'assignment', recipient: member,
          body: '原助手交办', summary: '核对', expectedVersion: 'v1', requestId: id + '-' + member });
        assert.equal(job.status, 200);
        ordinary.push({ member, handoffId: job.data.handoffId });
      }
      assert.equal((await enqueue(id, id + '-desktop', '桌面交办')).status, 200);
      let request = 0;
      const control = async (name, fields = {}) => {
        const task = (await http(path)).data;
        return http(path + '/control', 'POST', { action: name, ...fields, expectedVersion: task.currentVersion,
          expectedRevision: task.revision, requestId: id + '-control-' + (++request) });
      };
      const lease = async () => (await post('lease', { taskId: id })).data.delivery;
      const beforeSend = await lease();
      assert.equal(beforeSend.state, 'leased');
      assert.equal((await control(action)).status, 200);
      assert.equal((await http(path + '/workbuddy')).data.deliveries[0].state, 'paused');
      assert.equal((await control('resume')).status, 200);
      const fresh = await lease();
      assert.equal(fresh.handoffId, beforeSend.handoffId);
      assert.notEqual(fresh.claimId, beforeSend.claimId);
      const transition = (turn, state) => post('transition', { projectId, taskId: id, handoffId: turn.handoffId,
        claimId: turn.claimId, runId: turn.runId, inputVersion: turn.inputVersion, state, requestId: id + '-' + state + '-' + turn.claimId });
      assert.equal((await transition(beforeSend, 'sending')).data.code, 'BRIDGE_DELIVERY_SCOPE');
      assert.equal((await transition(fresh, 'sending')).status, 200);
      if (action === 'interrupt') assert.equal((await transition(fresh, 'awaiting_reply')).status, 200);
      assert.equal((await control(action)).status, 200);
      assert.equal((await http(path + '/workbuddy')).data.deliveries[0].state, 'needs_review');
      assert.equal((await control('resume', { handoffId: fresh.handoffId })).data.code, 'BRIDGE_STATE_CONFLICT');
      assert.equal((await control('resume')).status, 200);
      assert.equal((await http(path)).data.status, 'queued');
      assert.equal((await lease()).state, 'needs_review');
      assert.equal((await transition(fresh, 'sending')).data.code, 'BRIDGE_DELIVERY_CLOSED');
      for (const job of ordinary) {
        const detail = await http(path + '/inboxes/' + job.member + '/handoffs/' + job.handoffId);
        assert.equal(detail.data.status, 'queued');
        const reserved = hub.execution.reserveDispatch({ handoffId: job.handoffId, members: [job.member] });
        assert.equal(reserved?.handoffId, job.handoffId);
        const claim = hub.execution.claimNext(projectId, job.member, { ...reserved, requestId: id + '-claim-' + job.member });
        const done = hub.execution.finish(projectId, job.member, { ...claim, requestId: id + '-finish-' + job.member, result: '已完成' });
        assert.equal(done.accepted, true);
        hub.execution.endRun(reserved.runId, 'ended', null);
      }
      assert.equal((await http(path + '/workbuddy/' + fresh.handoffId, 'DELETE')).data.state, 'cancelled');
    });
  }
  assert.equal((await enqueue('first','revocable','third')).status, 200);
  assert.equal((await post('lease', { taskId })).data.delivery.state, 'leased');
  await http('/alpha/workbuddy','DELETE');
  assert.deepEqual((await http(taskPath + '/workbuddy')).data.deliveries.map(d => d.state), ['completed','cancelled','cancelled']);
  assert.equal((await http(taskPath + '/inboxes/workbuddy')).status, 200);
  await hub.close();
  hub = await startHub({ ...opts, workBuddy: null });
  assert.equal((await http(taskPath + '/workbuddy')).data.deliveries[0].receiptId, reply.data.receiptId);
});
