import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { executable, fixture } from './fixtures/workbuddy-paths.mjs';
import { promisify } from 'node:util';
import test from 'node:test';
import { startHub } from './server.mjs';
import { ASSISTANTS } from './store.mjs';

const operatorToken = 'isolated-workbuddy-test-operator';
const alpha = '/api/v1/projects/alpha/workbuddy';
const beta = '/api/v1/projects/beta/workbuddy';
const project = { projectId: 'alpha', title: 'Alpha' };

function api(hub, path, method = 'GET', body, token = operatorToken) {
  return fetch(hub.origin + path, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }) });
}

function client(command, stateDir, lines = [], editionArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [command, '--state-dir', stateDir, ...editionArgs], { windowsHide: true, timeout: 20_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`Windows bridge ${command} failed: ${stderr.trim()}`));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(lines.join('\n') + '\n');
  });
}

test('standard Hub leaves WorkBuddy off and remains usable with an unavailable bridge identity', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-wb-default-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const requested of [false, true]) {
    const errors = [];
    const hub = await startHub({ filename: ':memory:', port: 0, operatorToken, reportError: error => errors.push(error.message),
      workBuddy: requested ? { certPath: join(directory, 'missing.crt'), keyPath: join(directory, 'missing.key') } : null });
    try {
      assert.equal((await api(hub, '/api/v1/projects', 'POST', project)).status, 201);
      assert.deepEqual(await (await api(hub, alpha)).json(),
        requested ? { available: false, reason: 'bridge_unavailable' } : { available: false });
      assert.equal((await api(hub, alpha, 'POST', {})).status, 503);
      assert.equal((await api(hub, alpha, 'GET', undefined, 'unknown')).status, 401);
      assert.deepEqual(hub.store.projectMembers('alpha'), ASSISTANTS);
      assert.equal(hub.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workbuddy_pairings'").get(), undefined);
      assert.equal(errors.length, requested ? 1 : 0);
    } finally { await hub.close(); }
  }
});

test('one local device change requires confirmation, an idle edition and a verified new connection', {
  skip: process.platform !== 'win32' || !existsSync(executable), timeout: 65_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-wb-transfer-'));
  const original = join(directory, 'original');
  const identity = await client('init-hub', original);
  let device = original, simulateLoss = false, probes = 0;
  const local = { executable, stateDir: original, interval: 120_000, async invoke(file,args,lines) {
    assert.ok(['local-status','device','pair'].includes(args[0]));
    if (args[0] === 'local-status') probes++;
    if (args[0] === 'pair' && simulateLoss) throw Error('offline before exchange');
    return client(args[0], device, lines, args.includes('intl') ? ['--edition','intl'] : []);
  } };
  const hub = await startHub({filename: ':memory:', port:0, operatorToken, workBuddy: {
    certPath: identity.certPath, keyPath:identity.keyPath, port:0, local }});
  t.after(async () => {await hub.close(); await rm(directory,{recursive:true,force:true});});
  await api(hub,'/api/v1/projects','POST',project);
  const last = await (await api(hub,alpha,'POST',{action:'connect_local'})).json();
  assert.equal(last.localVerified,true);
  const replace = {action:'rebind_local', expectedDevice:last.deviceFingerprint};
  assert.equal((await api(hub,alpha,'POST',replace)).status,409);
  const task = {taskId:'text',title:'A text task',currentOwner:'workbuddy'};
  const tasks = '/api/v1/projects/alpha/tasks';
  const queued = await api(hub,tasks,'POST',{...task,launchMembers:['workbuddy']});
  assert.equal(queued.status,201);
  const waiting = (await (await api(hub,tasks+'/text/workbuddy')).json()).deliveries[0];
  device = join(directory,'replacement');
  const refresh = await api(hub,'/api/v1/system/station?projectId=alpha&refresh=1');
  assert.equal(refresh.status,200);
  const checked = probes;
  const changed = await (await api(hub,alpha)).json();
  assert.equal(changed.state,'paired');
  assert.equal(changed.localVerified,false);
  assert.equal(changed.canAssignWorkflow,false);
  assert.equal((await (await api(hub,tasks+'/text/workbuddy')).json()).canDispatch,false);
  const rejected = await api(hub,tasks,'POST',{...task,taskId:'unsafe'});
  assert.equal((await rejected.json()).code,'WORKBUDDY_DEVICE_UNVERIFIED');
  assert.equal(probes,checked);
  assert.equal((await api(hub,alpha,'POST',replace,'other-actor')).status,401);
  assert.equal((await (await api(hub,alpha,'POST',replace)).json()).code,'BRIDGE_DEVICE_BUSY');
  // Simulate an interrupted desktop delivery on this isolated in-memory Hub, then resolve it through the operator control.
  assert.equal(hub.store.db.prepare("UPDATE workbuddy_deliveries SET state='needs_review' WHERE handoff_id=? AND state='queued'")
    .run(waiting.handoffId).changes,1);
  assert.equal((await api(hub,tasks+'/text/workbuddy/'+waiting.handoffId,'DELETE')).status,200);
  assert.equal((await api(hub,alpha,'POST',{...replace,expectedDevice:'a'.repeat(64)})).status,409);
  simulateLoss = true;
  assert.equal((await api(hub,alpha,'POST',replace)).status,503);
  const saved = await (await api(hub,alpha)).json();
  assert.equal(saved.deviceFingerprint,last.deviceFingerprint);
  assert.equal(saved.managedHere,true);
  simulateLoss = false;
  const recovered = await (await api(hub,alpha,'POST',replace)).json();
  assert.equal(recovered.localVerified,true);
  assert.notEqual(recovered.deviceFingerprint,last.deviceFingerprint);
  assert.equal(recovered.canAssignWorkflow,true);
  assert.equal((await api(hub,alpha,'POST',replace)).status,409);
  assert.equal((await api(hub,tasks,'POST',{...task,taskId:'recovered'})).status,201);
  assert.equal(hub.store.db.prepare('select count(*) n from handoffs').get().n,1);
  assert.equal((await (await api(hub,tasks+'/text/workbuddy')).json()).deliveries[0].state,'cancelled');
});

test('the workbench connects two local editions from the regular project API and runs scoped handoffs', {
  skip: process.platform !== 'win32' || !existsSync(executable) || !existsSync(fixture) ? 'Requires both Windows Release builds.' : false,
  timeout: 90_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-wb-managed-'));
  const stateDir = join(directory, 'private-state');
  const run = promisify(execFile);
  const invocations = [];
  let failPair;
  let hub;
  t.after(async () => {
    try { await hub?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const identity = await client('init-hub', stateDir);
  const availableModels = { workbuddy: 'CN Test Balanced', 'workbuddy-intl': 'Global Test Pro' };
  const memberModels = Object.fromEntries(Object.entries(availableModels)
    .map(([member, label]) => [member, JSON.stringify([member, label])]));
  const local = { executable, stateDir, interval: 100, async invoke(file, args, lines, { signal, longRunning }) {
    assert.equal(file, executable);
    const intl = args.includes('intl');
    if (args[0] === 'model-capabilities') {
      const member = intl ? 'workbuddy-intl' : 'workbuddy';
      return { member, defaultLabel: availableModels[member], models: [availableModels[member]], switchSupported: true };
    }
    if (args[0] === 'pair' && failPair === lines[2]) throw new Error('simulated local pairing failure');
    if (longRunning) {
      invocations.push([intl, ...lines]);
      await run(fixture, [intl ? '--fixture-one-intl' : '--fixture-one', stateDir, ...lines], { windowsHide: true, signal });
      return 0;
    }
    try { return await client(args[0], stateDir, lines, intl ? ['--edition', 'intl'] : []); }
    catch (error) { t.diagnostic(`${intl ? 'intl' : 'cn'} ${args[0]}: ${error.message}`); throw error; }
  } };
  const errors = [];
  const config = { filename: join(directory, 'test.sqlite'), port: 0, operatorToken,
    assistantTokens: { deepseek: 'isolated-fish-token' }, reportError: error => errors.push(error.message),
    workBuddy: { certPath: identity.certPath, keyPath: identity.keyPath, port: 0, local } };
  hub = await startHub(config);
  assert.equal((await api(hub, '/api/v1/projects', 'POST', project)).status, 201);
  assert.equal((await api(hub, '/api/v1/projects', 'POST', { projectId: 'beta', title: 'Beta' })).status, 201);
  const international = alpha + '-intl';
  const connect = { action: 'connect_local' };
  assert.deepEqual(errors, []);
  assert.equal((await (await api(hub, alpha)).json()).localDeviceAvailable, true);
  assert.equal((await api(hub, alpha, 'POST', connect, 'isolated-fish-token')).status, 401);
  assert.equal((await api(hub, alpha, 'POST', { ...connect, executable: 'other.exe' })).status, 400);
  const tasksPath = '/api/v1/projects/alpha/tasks';
  const unpaired = await api(hub, tasksPath, 'POST', {
    taskId: 'unpaired-owner', title: '未关联的事项负责人', currentOwner: 'workbuddy-intl',
  });
  assert.equal(unpaired.status, 409);
  assert.equal((await unpaired.json()).code, 'WORKBUDDY_NOT_PAIRED');
  assert.equal((await api(hub, `${tasksPath}/unpaired-owner`)).status, 404);
  const unpairedExecutor = await api(hub, tasksPath, 'POST', {
    taskId: 'unpaired-executor', title: '未关联的事项执行者', executionPermissions: { executor: 'workbuddy' },
  });
  assert.equal(unpairedExecutor.status, 409);
  assert.equal((await unpairedExecutor.json()).code, 'WORKBUDDY_NOT_PAIRED');

  failPair = 'beta';
  assert.equal((await api(hub, beta, 'POST', connect)).status, 503);
  assert.equal((await (await api(hub, beta)).json()).state, 'disabled');
  failPair = null;
  const manualDevice = await client('device', join(directory, 'other-device'));
  const invite = await (await api(hub, beta, 'POST', { deviceCertificate: manualDevice.deviceCertificate })).json();
  await client('pair', join(directory, 'other-device'), [invite.origin, invite.hubFingerprint, 'beta', invite.pairingCode]);
  assert.equal((await api(hub, beta, 'POST', connect)).status, 409);
  assert.equal((await (await api(hub, beta)).json()).deviceFingerprint, manualDevice.deviceFingerprint);

  const paired = await Promise.all([alpha, international].map(async path => {
    const response = await api(hub, path, 'POST', connect);
    const status = await response.json();
    assert.equal(response.status, 200, JSON.stringify(status));
    assert.equal(status.state, 'paired');
    assert.equal(status.managedHere, true);
    assert.equal('pairingCode' in status, false);
    return status;
  }));
  assert.notEqual(paired[0].deviceFingerprint, paired[1].deviceFingerprint);
  for (const [member, model] of Object.entries(memberModels)) {
    const capabilities = await api(hub, `/api/v1/projects/alpha/models?member=${member}`);
    assert.equal(capabilities.status, 200, await capabilities.clone().text());
    assert.deepEqual((await capabilities.json()).candidates, [model]);
  }
  const wrongEdition = await api(hub, tasksPath, 'POST', {
    taskId: 'wrong-desktop-model-edition', title: '另一版模型', memberModels: { workbuddy: memberModels['workbuddy-intl'] },
  });
  assert.equal(wrongEdition.status, 400);
  const unavailableModel = await api(hub, tasksPath, 'POST', {
    taskId: 'unavailable-desktop-model', title: '尚未开放的模型', memberModels: { workbuddy: JSON.stringify(['workbuddy', 'Unavailable']) },
  });
  assert.equal(unavailableModel.status, 409);
  const taskPath = tasksPath + '/scope';
  assert.equal((await api(hub, tasksPath, 'POST', { taskId: 'scope', title: 'Managed round' })).status, 201);
  for (const [member, mention] of [['workbuddy', '@WorkBuddy'], ['workbuddy-intl', '@WorkBuddy国际版']]) {
    const task = await (await api(hub, taskPath)).json();
    const response = await api(hub, `${taskPath}/messages`, 'POST', { kind: 'quick_dispatch', recipient: member,
      requestId: `managed-${member}`, text: `${mention} 第一行\nsecond line`, expectedVersion: task.currentVersion, expectedRevision: task.revision });
    assert.equal(response.status < 300, true, await response.text());
  }
  const members = ['workbuddy', 'workbuddy-intl'];
  async function received(path, member) {
    let delivery;
    for (let attempt = 0; attempt < 100; attempt++) {
      [delivery] = (await (await api(hub, `${path}/${member}`)).json()).deliveries;
      if (delivery?.state === 'completed') break;
      await delay(100);
    }
    assert.equal(delivery?.state, 'completed');
    assert.ok(delivery.receiptId);
  }
  for (const member of members) await received(taskPath, member);
  assert.deepEqual(invocations, [[false, 'alpha', 'scope'], [true, 'alpha', 'scope']]);

  const ownerOnly = await api(hub, tasksPath, 'POST', {
    taskId: 'workbuddy-owner', title: '仅创建并指定国际版', currentOwner: 'workbuddy-intl',
    executionPermissions: { executor: 'workbuddy' },
  });
  assert.equal(ownerOnly.status, 201, await ownerOnly.clone().text());
  assert.equal((await ownerOnly.json()).currentOwner, 'workbuddy-intl');
  assert.deepEqual((await (await api(hub, tasksPath + '/workbuddy-owner/workbuddy-intl')).json()).deliveries, []);
  assert.deepEqual(await (await api(hub, tasksPath + '/workbuddy-owner/execution-permissions')).json(),
    { executor: 'workbuddy', grants: [], workspaceToolPolicy: 'workspace' });
  const deniedExecutor = await api(hub, tasksPath, 'POST', {
    taskId: 'invalid-executor-grant', title: '桌面助手不能接受项目写权限',
    executionPermissions: { executor: 'workbuddy-intl', projectWrite: true },
  });
  assert.equal(deniedExecutor.status, 409);
  assert.equal((await deniedExecutor.json()).code, 'WORKBUDDY_DAILY_MANAGED');

  const simultaneous = { taskId: 'shared-launch', title: '用原新建入口同时启动两版',
    currentOwner: 'workbuddy-intl', launchMembers: members, memberModels, goal: '第一行\nsecond line' };
  for (let index = 0; index < 2; index++) {
    const created = await api(hub, tasksPath, 'POST', simultaneous);
    assert.equal(created.status, 201, await created.clone().text());
    assert.deepEqual((await created.json()).memberModels, memberModels);
  }
  const launchPath = tasksPath + '/shared-launch';
  for (const member of members) {
    await received(launchPath, member);
    assert.equal((await (await api(hub, launchPath + '/' + member)).json()).deliveries.length, 1);
  }
  assert.deepEqual(invocations.slice(2).sort(), [[false, 'alpha', 'shared-launch'], [true, 'alpha', 'shared-launch']]);
  const runs = await (await api(hub, `${launchPath}/runs`)).json();
  for (const member of members) {
    const completed = runs.find(run => run.recipient === member);
    assert.equal(completed?.requestedModel, memberModels[member]);
    assert.equal(completed?.effectiveModel, memberModels[member]);
    assert.equal(completed?.modelSource, 'client_reported');
  }

  assert.equal((await api(hub, international, 'DELETE')).status, 200);
  assert.equal((await (await api(hub, international)).json()).managedHere, false);
  config.workBuddy.port = Number(new URL(invite.origin).port);
  delete config.workBuddy.local.invoke;
  await hub.close();
  hub = await startHub(config);
  assert.equal((await (await api(hub, alpha)).json()).managedHere, true);
  assert.equal((await (await api(hub, international)).json()).managedHere, false);
  const reconnected = await api(hub, international, 'POST', connect);
  assert.equal(reconnected.status, 200, await reconnected.clone().text());
  assert.equal((await reconnected.json()).managedHere, true);
  assert.deepEqual(hub.store.projectMembers('alpha'), ASSISTANTS);
  assert.deepEqual(errors, []);
});

test('Windows executable pairs through the normal operator API, reconnects, and honors project revocation', {
  skip: process.platform !== 'win32' || !existsSync(executable) ? 'Requires the Windows Release build of workbuddy-bridge.' : false,
  timeout: 90_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-wb-e2e-'));
  const stateDir = join(directory, 'private-state');
  let hub;
  t.after(async () => {
    try { await hub?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const identity = await client('init-hub', stateDir);
  const device = await client('device', stateDir);
  assert.equal((await client('device', stateDir)).deviceFingerprint, device.deviceFingerprint);
  const opts = { filename: join(directory, 'test.sqlite'), operatorToken, assistantTokens: { codex: 'isolated-test-codex-token' }, port: 0,
    workBuddy: { certPath: identity.certPath, keyPath: identity.keyPath, port: 0 } };
  hub = await startHub(opts);
  assert.equal((await api(hub, '/api/v1/projects', 'POST', project)).status, 201);
  assert.equal((await api(hub, '/api/v1/projects', 'POST', { projectId: 'beta', title: 'Beta', members: ['codex'] })).status, 201);
  assert.equal((await api(hub, alpha, 'POST', { deviceCertificate: device.deviceCertificate }, 'isolated-test-codex-token')).status, 401);
  const setup = await api(hub, alpha, 'POST', { deviceCertificate: device.deviceCertificate });
  assert.equal(setup.status, 201);
  const invite = await setup.json();
  assert.equal(invite.hubFingerprint, identity.hubFingerprint);
  assert.equal(invite.deviceFingerprint, device.deviceFingerprint);
  assert.equal((await (await api(hub, alpha)).json()).state, 'pending');
  const connect = (pin, projectId, code = invite.pairingCode) => client('pair', stateDir, [invite.origin, pin, projectId, code]);
  await assert.rejects(connect('0'.repeat(64), 'alpha'));
  await assert.rejects(connect(identity.hubFingerprint, 'beta'));
  await assert.rejects(connect(identity.hubFingerprint, 'alpha', 'x'.repeat(43)));
  assert.deepEqual(await connect(identity.hubFingerprint, 'alpha'),
    { projectId: 'alpha', paired: true, deviceFingerprint: device.deviceFingerprint });
  await assert.rejects(connect(identity.hubFingerprint, 'alpha'));
  await client('status', stateDir, ['alpha']);
  // Simulate a lost pairing ACK during a rebind. Only the public pending route is current.
  const route = join(stateDir, 'connections', createHash('sha256').update('alpha').digest('hex').toUpperCase());
  const saved = JSON.parse(await readFile(route + '.json', 'utf8'));
  await copyFile(route + '.json', route + '.pending.json');
  await writeFile(route + '.json', JSON.stringify({ ...saved, HubFingerprint: '0'.repeat(64) }));
  await client('status', stateDir, ['alpha']);
  assert.deepEqual(JSON.parse(await readFile(route + '.json', 'utf8')), saved);
  assert.equal(existsSync(route + '.pending.json'), false);
  assert.equal((await (await api(hub, alpha)).json()).state, 'paired');
  assert.equal((await (await api(hub, beta)).json()).enabled, false);
  assert.equal((await api(hub, '/api/v1/projects', 'POST', project)).status, 201);
  assert.deepEqual(hub.store.projectMembers('alpha'), ASSISTANTS);
  assert.deepEqual(hub.store.projectMembers('beta'), ['codex']);
  opts.workBuddy.port = Number(new URL(invite.origin).port);
  await hub.close();
  hub = await startHub(opts);
  await client('status', stateDir, ['alpha']);
  const revoked = await api(hub, alpha, 'DELETE');
  assert.equal((await revoked.json()).state, 'disabled');
  await assert.rejects(client('status', stateDir, ['alpha']));
  assert.equal((await api(hub, '/api/v1/projects')).status, 200);
});
