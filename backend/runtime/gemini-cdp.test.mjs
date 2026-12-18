import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureGeminiBrowser, parseGeminiAccountDom, resolveGeminiBrowserSpec } from './gemini-cdp.mjs';

test('resolveGeminiBrowserSpec resolves Edge (9222), Chrome (9223), env overrides, and invalid inputs', () => {
  const baseEnv = {
    LOCALAPPDATA: 'C:\\Users\\Tester\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  };

  assert.equal(resolveGeminiBrowserSpec(9224, baseEnv, () => true), null);
  assert.equal(resolveGeminiBrowserSpec(9223, { ...baseEnv, LOCALAPPDATA: 'relative\\path' }, () => true), null);

  const edgeSpec = resolveGeminiBrowserSpec(9222, baseEnv, path => path === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(edgeSpec?.port, 9222);
  assert.equal(edgeSpec?.executable, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(edgeSpec?.userDataDir, 'C:\\Users\\Tester\\AppData\\Local\\Our Future\\Gemini Edge');
  assert.ok(edgeSpec?.args.includes('--remote-debugging-port=9222'));

  const chromeOverride = resolveGeminiBrowserSpec(
    9223,
    { ...baseEnv, OUR_FUTURE_GEMINI_CHROME_EXE: 'D:\\Custom\\chrome.exe' },
    path => path === 'D:\\Custom\\chrome.exe',
  );
  assert.equal(chromeOverride?.executable, 'D:\\Custom\\chrome.exe');
  assert.equal(chromeOverride?.userDataDir, 'C:\\Users\\Tester\\AppData\\Local\\Our Future\\Gemini Chrome');
  assert.ok(chromeOverride?.args.includes('--remote-debugging-port=9223'));

  assert.equal(resolveGeminiBrowserSpec(9223, baseEnv, () => false), null);
});

test('ensureGeminiBrowser skips launch when browser is already reachable', async () => {
  let launches = 0;
  const info = await ensureGeminiBrowser(9223, {
    autoLaunch: true,
    probe: async () => ({ browser: 'Chrome/158.0', socketUrl: 'ws://127.0.0.1:9223/devtools/browser/1' }),
    launch: async () => { launches++; },
  });
  assert.equal(launches, 0);
  assert.equal(info.browser, 'Chrome/158.0');
});

test('ensureGeminiBrowser launches once for concurrent callers and waits for readiness', async () => {
  let launches = 0;
  let ready = false;
  const spec = { port: 9223, executable: 'C:\\chrome.exe', userDataDir: 'C:\\Gemini Chrome', args: ['--remote-debugging-port=9223'] };
  const probe = async () => {
    if (!ready) throw new Error('ECONNREFUSED');
    return { browser: 'Chrome/158.0', socketUrl: 'ws://127.0.0.1:9223/devtools/browser/2' };
  };
  const launch = async (given) => {
    assert.deepEqual(given, spec);
    launches++;
    setTimeout(() => { ready = true; }, 30);
  };

  const [a, b] = await Promise.all([
    ensureGeminiBrowser(9223, { autoLaunch: true, probe, resolveSpec: () => spec, launch, pollMs: 10, timeoutMs: 2000 }),
    ensureGeminiBrowser(9223, { autoLaunch: true, probe, resolveSpec: () => spec, launch, pollMs: 10, timeoutMs: 2000 }),
  ]);
  assert.equal(launches, 1);
  assert.equal(a.socketUrl, b.socketUrl);
});

test('ensureGeminiBrowser respects autoLaunch=false, slot mismatch errors, and timeouts', async () => {
  let launches = 0;
  await assert.rejects(
    ensureGeminiBrowser(9222, {
      autoLaunch: false,
      probe: async () => { throw new Error('ECONNREFUSED'); },
      launch: async () => { launches++; },
    }),
    /ECONNREFUSED/,
  );
  await assert.rejects(
    ensureGeminiBrowser(9222, {
      autoLaunch: true,
      probe: async () => { throw new Error('CDP 浏览器或回环地址与槽位不符。'); },
      launch: async () => { launches++; },
    }),
    /槽位不符/,
  );
  assert.equal(launches, 0);

  await assert.rejects(
    ensureGeminiBrowser(9222, {
      autoLaunch: true,
      probe: async () => { throw new Error('ECONNREFUSED'); },
      resolveSpec: () => ({ port: 9222, executable: 'C:\\msedge.exe', userDataDir: 'C:\\Gemini Edge', args: [] }),
      launch: async () => { launches++; },
      pollMs: 10,
      timeoutMs: 40,
    }),
    /等待 Gemini 调试端口就绪超时/,
  );
  assert.equal(launches, 1);
});

test('parseGeminiAccountDom detects Chinese/English Google accounts, SignOutOptions, login prompts, and unknown state', () => {
  assert.deepEqual(
    parseGeminiAccountDom({
      url: 'https://gemini.google.com/app',
      labels: [
        { href: 'https://accounts.google.com/SignOutOptions?hl=zh-CN', label: 'Google 账号：示例用户\n(Alice@Example.test)', text: '' },
      ],
    }),
    { authStatus: 'authenticated', email: 'alice@example.test', accountName: '示例用户' },
  );

  assert.deepEqual(
    parseGeminiAccountDom({
      url: 'https://gemini.google.com/app',
      labels: [
        { href: '', label: 'Google Account: Example User (bob@example.com)', text: '' },
      ],
    }),
    { authStatus: 'authenticated', email: 'bob@example.com', accountName: 'Example User' },
  );

  assert.deepEqual(
    parseGeminiAccountDom({
      url: 'https://gemini.google.com/app',
      labels: [
        { href: 'https://accounts.google.com/SignOutOptions', label: 'work.user@example.org', text: '' },
      ],
    }),
    { authStatus: 'authenticated', email: 'work.user@example.org', accountName: null },
  );

  assert.deepEqual(
    parseGeminiAccountDom({
      url: 'https://gemini.google.com/app',
      labels: [
        { href: 'https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app', label: '登录', text: '登录' },
      ],
    }),
    { authStatus: 'login_required', email: null, accountName: null },
  );

  assert.deepEqual(
    parseGeminiAccountDom({ url: 'https://accounts.google.com/v3/signin/identifier', labels: [] }),
    { authStatus: 'login_required', email: null, accountName: null },
  );

  assert.deepEqual(
    parseGeminiAccountDom({ url: 'https://gemini.google.com/app', labels: [] }),
    { authStatus: 'unknown', email: null, accountName: null },
  );
});
