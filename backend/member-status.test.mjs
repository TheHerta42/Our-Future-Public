import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executable } from './fixtures/workbuddy-paths.mjs';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createMemberStatusReporter } from './member-status.mjs';
import { startHub } from './server.mjs';
import { HubStore } from './store.mjs';
import { createWorkBuddyClientLauncher, parseTasklistCsv } from './workbuddy-launcher.mjs';

const operatorToken = 'member-status-operator-token';

function runBridge(command, stateDir, lines = [], editionArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [command, '--state-dir', stateDir, ...editionArgs], { windowsHide: true, timeout: 20_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) return reject(new Error(`bridge ${command} failed: ${stderr.trim()}`));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(lines.join('\n') + '\n');
  });
}

test('parseTasklistCsv and createWorkBuddyClientLauncher track running state and cooldowns', async () => {
  const names = parseTasklistCsv([
    '"System Idle Process","0","Services","0","8 K"',
    '"WorkBuddy-app.exe","24060","Console","1","120,000 K"',
    '"WorkBuddyAI.exe","12596","Console","1","90,000 K"',
  ].join('\r\n'));
  assert.equal(names.has('workbuddy-app.exe'), true);
  assert.equal(names.has('workbuddyai.exe'), true);

  let running = { workbuddy: true, 'workbuddy-intl': false };
  const spawns = [];
  const launcher = createWorkBuddyClientLauncher({
    platform: 'win32',
    statusCacheMs: 0,
    launchCooldownMs: 60_000,
    findRunning: async () => running,
    resolveExecutable: async member => (member === 'workbuddy-intl' ? 'C:\\Example\\WorkBuddyAI.exe' : 'C:\\Example\\WorkBuddy.exe'),
    spawnClient: exe => { spawns.push(exe); },
    exists: () => true,
  });

  assert.equal(await launcher.isRunning('workbuddy'), true);
  assert.equal(await launcher.isRunning('workbuddy-intl'), false);
  assert.equal(await launcher.hasClient('workbuddy-intl'), true);

  // Already running -> does not spawn
  assert.deepEqual(await launcher.ensureRunning('workbuddy'), { running: true, launched: false });
  assert.deepEqual(spawns, []);

  // Not running -> spawns once, then respects cooldown
  const first = await launcher.ensureRunning('workbuddy-intl');
  assert.deepEqual(first, { running: false, launched: true, executable: 'C:\\Example\\WorkBuddyAI.exe' });
  const second = await launcher.ensureRunning('workbuddy-intl');
  assert.deepEqual(second, { running: false, launched: false, coolingDown: true });
  assert.deepEqual(spawns, ['C:\\Example\\WorkBuddyAI.exe']);

  // A missing window in the tray can be restored once on an explicit refresh.
  const restored = await launcher.ensureRunning('workbuddy', { reopen: true });
  assert.equal(restored.running, true);
  assert.equal(restored.launched, true);
  assert.equal((await launcher.ensureRunning('workbuddy', { reopen: true })).coolingDown, true);
  assert.equal((await launcher.ensureRunning('workbuddy')).launched, false);
  assert.deepEqual(spawns, ['C:\\Example\\WorkBuddyAI.exe', 'C:\\Example\\WorkBuddy.exe']);
});

test('createMemberStatusReporter reports all 6 members across online, auto-standby, disconnected, and working states', async () => {
  const store = new HubStore(':memory:');
  try {
    store.db.exec('CREATE TABLE IF NOT EXISTS workbuddy_pairings (project_id TEXT PRIMARY KEY, device_fingerprint TEXT NOT NULL, certificate TEXT NOT NULL, valid_until INTEGER NOT NULL, code_hash BLOB, invite_until INTEGER) STRICT');
    store.db.exec('CREATE TABLE IF NOT EXISTS workbuddy_intl_pairings (project_id TEXT PRIMARY KEY, device_fingerprint TEXT NOT NULL, certificate TEXT NOT NULL, valid_until INTEGER NOT NULL, code_hash BLOB, invite_until INTEGER) STRICT');
    store.registerProject({ projectId: 'alpha', title: 'Alpha' });
    store.db.prepare('INSERT INTO workbuddy_pairings VALUES (?,?,?,?,NULL,NULL)')
      .run('alpha', 'fp1', 'cert1', Date.now() + 3600_000);
    store.db.prepare('INSERT INTO workbuddy_intl_pairings VALUES (?,?,?,?,NULL,NULL)')
      .run('alpha', 'fp2', 'cert2', Date.now() + 3600_000);

    const activeRuns = new Map([['run-1', { member: 'codex' }]]);
    let geminiLive = true;
    const reporter = createMemberStatusReporter({
      store,
      integrations: {
        statusProbes: {
          codex: async () => ({ state: 'connected', channelLabel: 'Codex App Server', detail: 'ready' }),
          antigravity: async () => ({ state: 'connected', channelLabel: 'Antigravity 原生 Sidecar', detail: 'online', lastSeenAt: '12:00:00' }),
          deepseek: async () => ({ state: 'disconnected', channelLabel: 'DeepSeek', detail: 'offline' }),
        },
      },
      activeRuns,
      gemini: { slot: () => ({ busy: false }) },
      geminiMember: true,
      workBuddyBridge: {},
      workBuddyClientLauncher: {
        isRunning: async member => member === 'workbuddy',
        hasClient: async member => member === 'workbuddy-intl',
      },
      autoLaunchGemini: true,
      autoLaunchWorkBuddy: true,
      probeGemini: async port => {
        if (!geminiLive || port !== 9223) throw new Error('offline');
        return { browser: 'Chrome/158.0' };
      },
      resolveGeminiBrowser: port => (port === 9223 ? { port: 9223 } : null),
      cacheMs: 0,
    });

    const first = await reporter.snapshot();
    assert.deepEqual(first.map(m => m.memberId), ['codex', 'antigravity', 'deepseek', 'gemini', 'workbuddy', 'workbuddy-intl']);
    assert.equal(first.find(m => m.memberId === 'codex')?.state, 'working');
    assert.equal(first.find(m => m.memberId === 'antigravity')?.state, 'connected');
    assert.equal(first.find(m => m.memberId === 'antigravity')?.lastSeenAt, '12:00:00');
    assert.equal(first.find(m => m.memberId === 'deepseek')?.state, 'disconnected');
    assert.equal(first.find(m => m.memberId === 'gemini')?.state, 'connected');
    assert.match(first.find(m => m.memberId === 'gemini')?.channelLabel, /浏览器在线/);
    assert.equal(first.find(m => m.memberId === 'workbuddy')?.state, 'connected');
    assert.match(first.find(m => m.memberId === 'workbuddy')?.channelLabel, /在线/);
    assert.equal(first.find(m => m.memberId === 'workbuddy-intl')?.state, 'connected');
    assert.match(first.find(m => m.memberId === 'workbuddy-intl')?.channelLabel, /自动待命/);

    // When Gemini CDP is down, autoLaunchGemini keeps it in auto-standby ('connected')
    geminiLive = false;
    activeRuns.clear();
    const standby = await reporter.snapshot();
    assert.equal(standby.find(m => m.memberId === 'codex')?.state, 'connected');
    assert.equal(standby.find(m => m.memberId === 'gemini')?.state, 'connected');
    assert.match(standby.find(m => m.memberId === 'gemini')?.channelLabel, /自动待命/);

    // Without auto-launch and without live browser/client, disconnected is reported
    const strictReporter = createMemberStatusReporter({
      store,
      geminiMember: true,
      workBuddyBridge: {},
      workBuddyClientLauncher: {
        isRunning: async () => false,
        hasClient: async () => true,
      },
      autoLaunchGemini: false,
      autoLaunchWorkBuddy: false,
      probeGemini: async () => { throw new Error('offline'); },
      resolveGeminiBrowser: () => null,
      cacheMs: 0,
    });
    const offline = await strictReporter.snapshot();
    assert.equal(offline.find(m => m.memberId === 'gemini')?.state, 'disconnected');
    assert.equal(offline.find(m => m.memberId === 'workbuddy')?.state, 'disconnected');
    assert.equal(offline.find(m => m.memberId === 'workbuddy-intl')?.state, 'disconnected');
  } finally {
    store.close();
  }
});

test('GET /api/v1/system/members enforces auth/method and returns live member connections', async () => {
  const hub = await startHub({
    filename: ':memory:',
    port: 0,
    operatorToken,
    geminiMember: true,
    memberStatusOptions: {
      autoLaunchGemini: false,
      probeGemini: async () => { throw new Error('offline'); },
      resolveGeminiBrowser: () => null,
    },
  });
  try {
    const unauth = await fetch(`${hub.origin}/api/v1/system/members`);
    assert.equal(unauth.status, 401);

    const badMethod = await fetch(`${hub.origin}/api/v1/system/members`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get('allow'), 'GET');

    const ok = await fetch(`${hub.origin}/api/v1/system/members`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(Array.isArray(body.members), true);
    assert.deepEqual(body.members.map(m => m.memberId), ['codex', 'antigravity', 'deepseek', 'gemini', 'workbuddy', 'workbuddy-intl']);
    assert.equal(body.members.find(m => m.memberId === 'gemini')?.state, 'disconnected');
  } finally {
    await hub.close();
  }
});

test('autoConnectProjects automatically pairs both WorkBuddy editions on project creation', {
  skip: process.platform !== 'win32' || !existsSync(executable) ? 'Requires Windows Release workbuddy-bridge.exe.' : false,
  timeout: 60_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-wb-autoconnect-'));
  const stateDir = join(dir, 'state');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const identity = await runBridge('init-hub', stateDir);
  const localInvoke = async (_file, args, lines) => {
    const intl = args.includes('intl');
    return runBridge(args[0], stateDir, lines, intl ? ['--edition', 'intl'] : []);
  };

  // 1. Default (autoConnectProjects omitted) keeps new projects unpaired
  const hubDefault = await startHub({
    filename: join(dir, 'default.sqlite'),
    port: 0,
    operatorToken,
    workBuddy: {
      certPath: identity.certPath,
      keyPath: identity.keyPath,
      port: 0,
      local: { executable, stateDir, invoke: localInvoke },
    },
  });
  try {
    const createRes = await fetch(`${hubDefault.origin}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'manual-proj', title: 'Manual' }),
    });
    assert.equal(createRes.status, 201);
    const cn = await (await fetch(`${hubDefault.origin}/api/v1/projects/manual-proj/workbuddy`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    })).json();
    assert.equal(cn.state, 'disabled');
  } finally {
    await hubDefault.close();
  }

  // 2. autoConnectProjects: true auto-connects both domestic & international WorkBuddy
  const hubAuto = await startHub({
    filename: join(dir, 'auto.sqlite'),
    port: 0,
    operatorToken,
    workBuddy: {
      certPath: identity.certPath,
      keyPath: identity.keyPath,
      port: 0,
      local: { executable, stateDir, invoke: localInvoke, autoConnectProjects: true },
    },
  });
  try {
    const createRes = await fetch(`${hubAuto.origin}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'auto-proj', title: 'Auto' }),
    });
    assert.equal(createRes.status, 201);
    for (const edition of ['workbuddy', 'workbuddy-intl']) {
      const status = await (await fetch(`${hubAuto.origin}/api/v1/projects/auto-proj/${edition}`, {
        headers: { Authorization: `Bearer ${operatorToken}` },
      })).json();
      assert.equal(status.state, 'paired');
      assert.equal(status.managedHere, true);
    }
  } finally {
    await hubAuto.close();
  }
});

test('createMemberStatusReporter reflects Gemini authenticated email and login_required auth state', async () => {
  const store = new HubStore(':memory:');
  try {
    let activeSlot = 'chrome';
    const reporter = createMemberStatusReporter({
      store,
      gemini: { slot: () => ({ activeSlot, busy: false }) },
      geminiMember: true,
      autoLaunchGemini: false,
      inspectGemini: async port => (port === 9223
        ? { port: 9223, reachable: true, browser: 'Chrome/158.0', authStatus: 'login_required', email: null, accountName: null }
        : { port: 9222, reachable: true, browser: 'Edg/158.0', authStatus: 'authenticated', email: 'alice@example.test', accountName: 'Alice' }),
      resolveGeminiBrowser: () => null,
      cacheMs: 0,
    });

    const needLogin = await reporter.snapshot();
    const gemNeedLogin = needLogin.find(m => m.memberId === 'gemini');
    assert.equal(gemNeedLogin?.state, 'auth_required');
    assert.match(gemNeedLogin?.detail ?? '', /尚未登录 Google/);
    assert.match(gemNeedLogin?.detail ?? '', /alice@example\.test/);

    activeSlot = 'edge';
    const loggedIn = await reporter.snapshot();
    const gemLoggedIn = loggedIn.find(m => m.memberId === 'gemini');
    assert.equal(gemLoggedIn?.state, 'connected');
    assert.equal(gemLoggedIn?.channelLabel, 'Gemini Tasks · 已登录');
    assert.match(gemLoggedIn?.detail ?? '', /alice@example\.test/);
  } finally {
    store.close();
  }
});

test('GET / POST /api/v1/system/gemini-accounts inspects slots, switches default, opens windows, and guards auth', async () => {
  const openedPorts = [];
  const hub = await startHub({
    filename: ':memory:',
    port: 0,
    operatorToken,
    geminiMember: true,
    memberStatusOptions: {
      autoLaunchGemini: true,
      inspectGemini: async port => (port === 9223
        ? { port: 9223, reachable: true, browser: 'Chrome/158.0', authStatus: 'authenticated', email: 'bob@example.test', accountName: 'Bob' }
        : { port: 9222, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null }),
      resolveGeminiBrowser: port => ({ port }),
      openGeminiWindow: async port => {
        openedPorts.push(port);
        return { port, reachable: true, browser: 'Edg/158.0', authStatus: 'login_required', email: null, accountName: null };
      },
    },
  });
  try {
    assert.equal((await fetch(`${hub.origin}/api/v1/system/gemini-accounts`)).status, 401);

    const badMethod = await fetch(`${hub.origin}/api/v1/system/gemini-accounts`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get('allow'), 'GET, POST');

    const initialRes = await fetch(`${hub.origin}/api/v1/system/gemini-accounts`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    });
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.activeSlot, 'edge');
    assert.equal(initial.accounts.length, 2);
    assert.equal(initial.accounts[1].email, 'bob@example.test');
    assert.equal(initial.accounts[0].canAutoLaunch, true);

    const badAction = await fetch(`${hub.origin}/api/v1/system/gemini-accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'unknown', slot: 'chrome' }),
    });
    assert.equal(badAction.status, 400);

    const switchedRes = await fetch(`${hub.origin}/api/v1/system/gemini-accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'switch', slot: 'chrome' }),
    });
    assert.equal(switchedRes.status, 200);
    const switched = await switchedRes.json();
    assert.equal(switched.activeSlot, 'chrome');
    assert.equal(switched.accounts.find(a => a.slot === 'chrome')?.active, true);

    const openedRes = await fetch(`${hub.origin}/api/v1/system/gemini-accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'open', slot: 'edge' }),
    });
    assert.equal(openedRes.status, 200);
    assert.deepEqual(openedPorts, [9222]);
  } finally {
    await hub.close();
  }
});
