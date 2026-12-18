import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const inFlightLaunches = new Map();

const endpoint = port => {
  if (![9222, 9223].includes(port)) throw new Error('Gemini CDP 端口无效。');
  return 'http://127.0.0.1:' + port;
};

export async function probeGeminiBrowser(port, { timeoutMs = 3000 } = {}) {
  const response = await fetch(endpoint(port) + '/json/version', {
    redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error('CDP /json/version HTTP ' + response.status);
  const version = await response.json();
  const url = new URL(version.webSocketDebuggerUrl);
  if (url.origin !== 'ws://127.0.0.1:' + port || !url.pathname.startsWith('/devtools/browser/') ||
      (port === 9222 ? !/^(Edg|Microsoft Edge)\//.test(version.Browser) : !/^Chrome\//.test(version.Browser))) {
    throw new Error('CDP 浏览器或回环地址与槽位不符。');
  }
  return { browser: version.Browser, socketUrl: url.href };
}

export function resolveGeminiBrowserSpec(port, env = process.env, exists = existsSync) {
  if (![9222, 9223].includes(port)) return null;
  const localAppData = env.LOCALAPPDATA;
  if (typeof localAppData !== 'string' || !isAbsolute(localAppData)) return null;

  const isEdge = port === 9222;
  const envOverride = isEdge ? env.OUR_FUTURE_GEMINI_EDGE_EXE : env.OUR_FUTURE_GEMINI_CHROME_EXE;
  const candidates = isEdge
    ? [
        join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]
    : [
        join(env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ];

  const allCandidates = typeof envOverride === 'string' && isAbsolute(envOverride)
    ? [envOverride, ...candidates]
    : candidates;
  const executable = allCandidates.find(candidate => exists(candidate));
  if (!executable) return null;

  const userDataDir = join(localAppData, 'Our Future', isEdge ? 'Gemini Edge' : 'Gemini Chrome');
  return {
    port,
    executable,
    userDataDir,
    args: [
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      'https://gemini.google.com/app',
    ],
  };
}

function defaultLaunchBrowser(spec) {
  const child = spawn(spec.executable, spec.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.on('error', () => {});
  child.unref();
}

export async function ensureGeminiBrowser(port, {
  probe = probeGeminiBrowser,
  resolveSpec = resolveGeminiBrowserSpec,
  launch = defaultLaunchBrowser,
  timeoutMs = 15_000,
  pollMs = 300,
  autoLaunch = process.platform === 'win32' && process.env.OUR_FUTURE_GEMINI_AUTO_LAUNCH !== '0',
} = {}) {
  try {
    return await probe(port);
  } catch (error) {
    if (!autoLaunch || /CDP 浏览器或回环地址与槽位不符|Gemini CDP 端口无效/.test(error?.message ?? '')) {
      throw error;
    }
  }

  let pending = inFlightLaunches.get(port);
  if (!pending) {
    pending = (async () => {
      try {
        return await probe(port);
      } catch (error) {
        if (/CDP 浏览器或回环地址与槽位不符|Gemini CDP 端口无效/.test(error?.message ?? '')) throw error;
      }

      const spec = resolveSpec(port);
      if (!spec) throw new Error('未找到对应的专用浏览器程序，无法自动拉起Gemini。');
      await launch(spec);

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          return await probe(port);
        } catch (error) {
          if (/CDP 浏览器或回环地址与槽位不符/.test(error?.message ?? '')) throw error;
        }
        await delay(pollMs);
      }
      throw new Error('已自动启动专用浏览器，但等待 Gemini 调试端口就绪超时，请确认浏览器窗口已打开。');
    })().finally(() => {
      if (inFlightLaunches.get(port) === pending) inFlightLaunches.delete(port);
    });
    inFlightLaunches.set(port, pending);
  }
  return pending;
}

async function connectWs(socketUrl, connectTimeoutMs = 4000) {
  const ws = new WebSocket(socketUrl);
  const pending = new Map();
  const events = new Set();
  let seq = 0;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('CDP 连接超时。')); }, connectTimeoutMs);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP 连接失败。')); };
  });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const handler = pending.get(message.id);
    if (handler) handler(message);
    else if (message.method) for (const fn of events) fn(message);
  };
  ws.onclose = () => {
    for (const handler of pending.values()) handler({ error: { message: 'CDP 连接已关闭。' } });
  };
  function call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('CDP 连接已关闭。'));
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('CDP 超时 ' + method));
      }, method === 'Runtime.evaluate' && params.expression?.length>32000 ? 90000
        : method === 'Runtime.evaluate' || method === 'Page.navigate' ? 20000 : 5000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        if (message.error) reject(new Error(method + ' ' + message.error.message));
        else resolve(message.result);
      });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  return { call, events, close: () => ws.close() };
}

async function connect(port) {
  const { socketUrl } = await ensureGeminiBrowser(port);
  return connectWs(socketUrl, 4000);
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

export function parseGeminiAccountDom({ url = '', labels = [] } = {}) {
  const entries = Array.isArray(labels) ? labels : [];
  for (const entry of entries) {
    const href = typeof entry?.href === 'string' ? entry.href : '';
    const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
    if (!href && !label) continue;
    if (href.includes('accounts.google.com/ServiceLogin')) continue;

    const isAccountBadge =
      href.includes('accounts.google.com/SignOutOptions') ||
      /Google\s*(?:Account|账号|帳號)/i.test(label) ||
      (href.includes('accounts.google.com') && EMAIL_RE.test(label));
    if (!isAccountBadge) continue;

    const emailMatch = label.match(EMAIL_RE);
    const email = emailMatch ? emailMatch[0].toLowerCase() : null;
    const cleanedName = label
      .replace(/^Google\s*(?:Account|账号|帳號)\s*[:：]?\s*/i, '')
      .replace(/\(\s*[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\s*\)/gi, '')
      .replace(/（\s*[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\s*）/gi, '')
      .replace(new RegExp(EMAIL_RE.source, 'gi'), '')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      authStatus: 'authenticated',
      email,
      accountName: cleanedName || null,
    };
  }

  const isLoginPrompt =
    (typeof url === 'string' && url.startsWith('https://accounts.google.com/')) ||
    entries.some(entry => {
      const href = typeof entry?.href === 'string' ? entry.href : '';
      const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
      const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
      return (
        href.includes('accounts.google.com/ServiceLogin') ||
        /^(?:Sign in|登录|登入)$/i.test(label) ||
        /^(?:Sign in|登录|登入)$/i.test(text)
      );
    });

  if (isLoginPrompt) {
    return { authStatus: 'login_required', email: null, accountName: null };
  }
  return { authStatus: 'unknown', email: null, accountName: null };
}

function findGeminiTab(tabs, port) {
  if (!Array.isArray(tabs)) return null;
  const pageWsPrefix = `ws://127.0.0.1:${port}/devtools/page/`;
  const candidates = tabs.filter(
    t =>
      t?.type === 'page' &&
      typeof t.url === 'string' &&
      typeof t.webSocketDebuggerUrl === 'string' &&
      t.webSocketDebuggerUrl.startsWith(pageWsPrefix) &&
      (t.url.startsWith('https://gemini.google.com') || t.url.startsWith('https://accounts.google.com/')),
  );
  return (
    candidates.find(t => t.url.startsWith('https://gemini.google.com/app')) ??
    candidates.find(t => t.url.startsWith('https://gemini.google.com')) ??
    candidates[0] ??
    null
  );
}

export async function inspectGeminiAccount(port, { timeoutMs = 2000 } = {}) {
  let browser;
  try {
    ({ browser } = await probeGeminiBrowser(port, { timeoutMs: Math.min(timeoutMs, 1500) }));
  } catch {
    return { port, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null };
  }

  try {
    const res = await fetch(endpoint(port) + '/json/list', {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error('CDP /json/list HTTP ' + res.status);
    const tabs = await res.json();
    const tab = findGeminiTab(tabs, port);
    if (!tab) {
      return { port, reachable: true, browser, authStatus: 'no_gemini_tab', email: null, accountName: null };
    }
    if (tab.url.startsWith('https://accounts.google.com/')) {
      return { port, reachable: true, browser, authStatus: 'login_required', email: null, accountName: null };
    }

    const client = await connectWs(tab.webSocketDebuggerUrl, Math.min(timeoutMs, 2000));
    try {
      const expression = `(() => {
        const els = [...document.querySelectorAll('a[aria-label], button[aria-label], a[href*="accounts.google.com"], [role="button"][aria-label]')];
        const labels = [];
        for (const el of els) {
          const href = el.getAttribute('href') || '';
          const label = (el.getAttribute('aria-label') || '').trim();
          const text = (el.innerText || '').trim().slice(0, 60);
          if (/@|Google|账号|帳號|Account|Sign in|登录|登入/i.test(href + ' ' + label + ' ' + text)) {
            labels.push({ href, label, text });
            if (labels.length >= 20) break;
          }
        }
        return { url: location.href, labels };
      })()`;
      const evaluated = await client.call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        userGesture: false,
      });
      const dom = evaluated?.result?.value;
      const parsed = parseGeminiAccountDom(dom);
      return { port, reachable: true, browser, ...parsed };
    } finally {
      client.close();
    }
  } catch {
    return { port, reachable: true, browser, authStatus: 'unknown', email: null, accountName: null };
  }
}

export async function openGeminiBrowserWindow(port) {
  const { socketUrl } = await ensureGeminiBrowser(port);
  let tab = null;
  try {
    const res = await fetch(endpoint(port) + '/json/list', {
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      tab = findGeminiTab(await res.json(), port);
    }
  } catch {
    // Fall back to opening a fresh tab via browser WebSocket
  }

  const client = await connectWs(socketUrl, 4000);
  try {
    if (tab?.id) {
      await client.call('Target.activateTarget', { targetId: tab.id });
    } else {
      await client.call('Target.createTarget', { url: 'https://gemini.google.com/app' });
    }
  } finally {
    client.close();
  }
  await delay(400);
  return inspectGeminiAccount(port);
}

// A dedicated Edge profile may still be running after its last window
// closes. A background tab then has no window to attach to. Retry only
// this explicit refusal, before navigation or filling any prompt.
export async function createGeminiTarget(client) {
  try {
    return await client.call('Target.createTarget',{url:'about:blank',background:true});
  } catch(error) {
    if (!/^(?:Target\.createTarget\s+)?Failed to open a new tab\.?$/i.test(error.message)) throw error;
    return client.call('Target.createTarget',{url:'about:blank',newWindow:true});
  }
}

// Each submission owns a fresh tab. Never type into an existing conversation.
export async function openGeminiPage(port, existingTargetId, conversation) {
  if (conversation && !/^\/app\/[a-f0-9]+$/i.test(conversation)) throw new Error('Gemini 任务地址无效。');
  const client = await connect(port);
  let targetId = existingTargetId;
  try {
    if (!targetId) ({ targetId } = await createGeminiTarget(client));
    const { sessionId } = await client.call('Target.attachToTarget', { targetId, flatten: true });
    const pageCall = (method, params) => client.call(method, params, sessionId);
    await client.call('Target.setDiscoverTargets', { discover: true });
    if (!existingTargetId) {
      const nav = await pageCall('Page.navigate', { url: 'https://gemini.google.com' + (conversation || '/app') });
      if (nav.errorText) throw new Error(nav.errorText);
    }
    return {
      targetId, sessionId, events: client.events, pageCall,
      setDownloads: (behavior, downloadPath) => client.call('Browser.setDownloadBehavior',
        { behavior, downloadPath, eventsEnabled: true }),
      async evaluate(fn, ...args) {
        const expression = 'location.origin === "https://gemini.google.com" ? (' + fn.toString() +
          ')(...' + JSON.stringify(args) + ') : null';
        const { result, exceptionDetails } = await pageCall('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
        if (exceptionDetails) throw new Error('Gemini 页面脚本失败 ' + (exceptionDetails.exception?.description ?? exceptionDetails.text));
        return result.value;
      },
      async close() {
        try { await client.call('Target.closeTarget', { targetId }); } finally { client.close(); }
      },
      disconnect: client.close,
    };
  } catch (error) {
    if (targetId && !existingTargetId) await client.call('Target.closeTarget', { targetId }).catch(() => {});
    client.close();
    throw error;
  }
}

export async function until(read, signal, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const value = await read();
    if (value) return value;
    await delay(150, undefined, { signal });
  } while (Date.now() < end);
  throw new Error('Gemini 网页控件未在时限内就绪。');
}
