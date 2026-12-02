import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { buildBrandPngBuffer } = require('../trayIcon.cjs');
const {
  clampWindowBounds,
  loadWindowState,
  saveWindowState,
} = require('../windowState.cjs');
const { HubManager, parseHubOutputLine, resolveHubPort } = require('../hubManager.cjs');

test('formal desktop uses the DeepSeek bridge origin while isolated launches and port overrides still work', () => {
  assert.equal(resolveHubPort(), '4318');
  for (const option of [{ live: true }, { dev: true }, { smokeTest: true }, { dbPath: 'other.sqlite' }]) {
    assert.equal(resolveHubPort(option), '0');
  }
  assert.equal(resolveHubPort({ environmentPort: '4320' }), '4320');
  assert.equal(resolveHubPort({ requestedPort: '0', environmentPort: '4320' }), '0');
});

test('trayIcon generates a valid 32x32 RGBA PNG buffer', () => {
  const png = buildBrandPngBuffer(32);
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual(
    [...png.subarray(0, 8)],
    [137, 80, 78, 71, 13, 10, 26, 10],
    'PNG signature must be valid',
  );
  assert.equal(png.readUInt32BE(16), 32);
  assert.equal(png.readUInt32BE(20), 32);
});

test('windowState clamps off-screen coordinates back to primary display and persists safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-winstate-'));
  try {
    const file = join(dir, 'window-state.json');
    const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];

    // Saved window on a disconnected second monitor at x=2600 must clamp back onto primary screen
    saveWindowState(file, {
      width: 1400,
      height: 880,
      x: 2600,
      y: 100,
      isMaximized: false,
    });
    const loaded = loadWindowState(file, displays);
    assert.equal(loaded.width, 1400);
    assert.equal(loaded.height, 880);
    assert.ok(loaded.x >= 0 && loaded.x < 1920);
    assert.ok(loaded.y >= 0 && loaded.y < 1040);

    // Valid on-screen coordinates are preserved verbatim
    const clampedValid = clampWindowBounds(
      { width: 1200, height: 760, x: 120, y: 80, isMaximized: true },
      displays,
    );
    assert.deepEqual(clampedValid, {
      width: 1200,
      height: 760,
      x: 120,
      y: 80,
      isMaximized: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseHubOutputLine handles both Hub 1.0.0 text output and future JSON ready line', () => {
  const textOrigin = parseHubOutputLine(
    'Our Future Hub 1.0.0 · http://127.0.0.1:54321',
  );
  assert.equal(textOrigin.version, '1.0.0');
  assert.equal(textOrigin.origin, 'http://127.0.0.1:54321');

  const textUrl = parseHubOutputLine(
    '控制台启动链接 http://127.0.0.1:54321/open?token=abc_123-XYZ',
  );
  assert.equal(
    textUrl.operatorUrl,
    'http://127.0.0.1:54321/open?token=abc_123-XYZ',
  );

  const jsonReady = parseHubOutputLine(
    JSON.stringify({
      type: 'hub_ready',
      version: '1.1.0',
      origin: 'http://127.0.0.1:4319',
      operatorUrl: 'http://127.0.0.1:4319/open?token=tok12345678901234',
    }),
  );
  assert.equal(jsonReady.origin, 'http://127.0.0.1:4319');
  assert.equal(
    jsonReady.operatorUrl,
    'http://127.0.0.1:4319/open?token=tok12345678901234',
  );
});

test('HubManager starts real backend/server.mjs on dynamic port, answers health, restarts, and stops cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-hubmgr-'));
  const dbPath = join(dir, 'hub.sqlite');
  const manager = new HubManager({
    port: 0,
    dbPath,
    logDir: join(dir, 'logs'),
  });

  t.after(async () => {
    await manager.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const info1 = await manager.start();
  assert.equal(info1.status, 'running');
  assert.match(info1.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(info1.operatorUrl, /\/open\?token=/);

  const healthRes = await fetch(`${info1.origin}/api/v1/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');

  const info2 = await manager.restart();
  assert.equal(info2.status, 'running');
  const healthRes2 = await fetch(`${info2.origin}/api/v1/health`);
  assert.equal(healthRes2.status, 200);

  await Promise.all([manager.stop(), manager.stop()]);
  assert.equal(manager.getInfo().status, 'stopped');
  assert.equal(manager.getInfo().pid, null);
  assert.equal(manager.getInfo().origin, null);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM hub_lease').get().count, 0);
  } finally {
    db.close();
  }
  const persistedLog = await readFile(info1.logFile, 'utf8');
  for (const info of [info1, info2]) {
    const token = new URL(info.operatorUrl).searchParams.get('token');
    assert.ok(token);
    assert.ok(!persistedLog.includes(token));
    assert.ok(manager.getRecentLogs().every(line => !line.includes(token)));
  }
  assert.match(persistedLog, /token=\[redacted\]/);
});

test('HubManager reports a same-database conflict and retries after the owner closes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-hub-conflict-'));
  const options = {
    dbPath: join(dir, 'hub.sqlite'),
  };
  const owner = new HubManager({ ...options, logDir: join(dir, 'owner') });
  const contender = new HubManager({ ...options, logDir: join(dir, 'contender') });
  t.after(async () => {
    await Promise.all([owner.stop(), contender.stop()]);
    await rm(dir, { recursive: true, force: true });
  });

  const ownerInfo = await owner.start();
  await assert.rejects(contender.start(), /当前数据库已被另一个运行中的 Hub 实例占用/);
  assert.equal(contender.getInfo().origin, null);
  assert.equal((await fetch(`${ownerInfo.origin}/api/v1/health`)).status, 200);
  await owner.stop();
  assert.equal((await contender.start()).status, 'running');
});
