import { DESKTOP_MEMBERS } from './desktop-members.mjs';
import { pairingPrefix } from './workbuddy-deliveries.mjs';
import { inspectGeminiAccount, resolveGeminiBrowserSpec } from './runtime/gemini-cdp.mjs';

const CORE_MEMBERS = ['codex', 'antigravity', 'deepseek'];

export function createMemberStatusReporter({
  store,
  integrations = null,
  runner = null,
  activeRuns = new Map(),
  gemini = null,
  geminiMember = false,
  workBuddyBridge = null,
  workBuddyClientLauncher = null,
  autoLaunchGemini = process.platform === 'win32' && process.env.OUR_FUTURE_GEMINI_AUTO_LAUNCH !== '0',
  autoLaunchWorkBuddy = false,
  inspectGemini,
  probeGemini,
  resolveGeminiBrowser = resolveGeminiBrowserSpec,
  cacheMs = 18_000,
} = {}) {
  let cached = null;
  let inFlight = null;

  const inspectSlot = typeof inspectGemini === 'function'
    ? inspectGemini
    : typeof probeGemini === 'function'
      ? async (port, opts) => {
          try {
            const probed = await probeGemini(port, opts);
            return { port, reachable: true, browser: probed?.browser ?? null, authStatus: 'unknown', email: null, accountName: null };
          } catch {
            return { port, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null };
          }
        }
      : inspectGeminiAccount;

  function activeWorkingSet() {
    const working = new Set();
    for (const run of activeRuns.values()) {
      if (run?.member) working.add(run.member);
    }
    if (gemini?.slot?.().busy) working.add('gemini');
    try {
      const table = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workbuddy_deliveries'").get();
      if (table) {
        const rows = store.db.prepare(
          "SELECT DISTINCT h.recipient AS member FROM workbuddy_deliveries d JOIN handoffs h USING(handoff_id) WHERE d.state IN ('sending','awaiting_reply')",
        ).all();
        for (const row of rows) {
          if (row?.member) working.add(row.member);
        }
      }
    } catch {
      // Ignore transient DB state when reporting member status
    }
    return working;
  }

  function countPairedProjects(member) {
    try {
      const table = `${pairingPrefix(member)}_pairings`;
      const exists = store.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table);
      if (!exists) return 0;
      const now = Date.now();
      return store.db.prepare(
        `SELECT COUNT(*) AS count FROM ${table} b JOIN projects p USING(project_id) WHERE p.archived_at IS NULL AND b.code_hash IS NULL AND b.valid_until > ?`,
      ).get(now)?.count ?? 0;
    } catch {
      return 0;
    }
  }

  async function probeCoreMember(member) {
    const probe = integrations?.statusProbes?.[member];
    if (typeof probe === 'function') {
      try {
        const res = await probe();
        return { memberId: member, ...res };
      } catch {
        return { memberId: member, state: 'disconnected', channelLabel: '本机运行器', detail: '暂时无法读取该助手连接状态。' };
      }
    }
    const runnerMembers = runner ? (runner.members ?? ['antigravity']) : [];
    if (runnerMembers.includes(member)) {
      return { memberId: member, state: 'connected', channelLabel: '本机运行器', detail: '当前 Hub 已接入该助手运行器。' };
    }
    return { memberId: member, state: 'unconfigured', channelLabel: '未配置', detail: '当前 Hub 未配置该助手运行器。' };
  }

  async function probeGeminiStatus() {
    if (!geminiMember) {
      return { memberId: 'gemini', state: 'unconfigured', channelLabel: '未启用', detail: '当前运行模式未启用Gemini通道。' };
    }
    const [edge, chrome] = await Promise.all([
      inspectSlot(9222, { timeoutMs: 1500 }).catch(() => ({
        port: 9222, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null,
      })),
      inspectSlot(9223, { timeoutMs: 1500 }).catch(() => ({
        port: 9223, reachable: false, browser: null, authStatus: 'offline', email: null, accountName: null,
      })),
    ]);
    const activeSlot = gemini?.slot?.().activeSlot === 'chrome' ? 'chrome' : 'edge';
    const active = activeSlot === 'chrome' ? chrome : edge;
    const other = activeSlot === 'chrome' ? edge : chrome;
    const slotLabel = info => (info.port === 9223 ? '账号二 · Chrome' : '账号一 · Edge');
    const describeSlot = info => {
      if (!info?.reachable) return null;
      if (info.authStatus === 'authenticated') return `${slotLabel(info)}（${info.email || '已登录'}）`;
      if (info.authStatus === 'login_required') return `${slotLabel(info)}（未登录）`;
      return `${slotLabel(info)}（已启动）`;
    };

    if (active.reachable && active.authStatus === 'authenticated') {
      return {
        memberId: 'gemini',
        state: 'connected',
        channelLabel: 'Gemini Tasks · 已登录',
        detail: `当前默认 ${describeSlot(active)}${other.reachable ? `；另一槽位 ${describeSlot(other)}` : ''}。`,
      };
    }
    if (active.reachable && active.authStatus === 'login_required') {
      return {
        memberId: 'gemini',
        state: 'auth_required',
        channelLabel: 'Gemini Tasks · 需登录 Google',
        detail: `当前默认 ${slotLabel(active)} 尚未登录 Google${other.reachable && other.authStatus === 'authenticated' ? `（${describeSlot(other)} 已登录）` : ''}，请在对应浏览器窗口登录。`,
      };
    }
    if (edge.reachable || chrome.reachable) {
      const live = [describeSlot(chrome), describeSlot(edge)].filter(Boolean);
      return {
        memberId: 'gemini',
        state: 'connected',
        channelLabel: 'Gemini Tasks · 浏览器在线',
        detail: `已检测到专用调试浏览器在线（${live.join('；')}）。`,
      };
    }
    if (autoLaunchGemini && (resolveGeminiBrowser(9223) || resolveGeminiBrowser(9222))) {
      return {
        memberId: 'gemini',
        state: 'connected',
        channelLabel: 'Gemini Tasks · 自动待命',
        detail: '已配置专用浏览器自动拉起，读取模型或派单时会自动启动并连接。',
      };
    }
    return {
      memberId: 'gemini',
      state: 'disconnected',
      channelLabel: 'Gemini Tasks · 未连接',
      detail: '未检测到 9222/9223 调试浏览器，且未找到可用的 Chrome/Edge 可执行文件。',
    };
  }

  async function probeWorkBuddyStatus(member) {
    if (!workBuddyBridge) {
      return {
        memberId: member,
        state: 'disconnected',
        channelLabel: 'WorkBuddy 桌面桥',
        detail: '本机 WorkBuddy 桥接服务未启动。',
      };
    }
    const pairedCount = countPairedProjects(member);
    if (pairedCount <= 0) {
      return {
        memberId: member,
        state: 'disconnected',
        channelLabel: 'WorkBuddy 桌面桥',
        detail: '当前尚无已配对项目，请在项目「助手项目关联」中连接本机。',
      };
    }
    const running = workBuddyClientLauncher ? await workBuddyClientLauncher.isRunning(member).catch(() => false) : false;
    if (running) {
      return {
        memberId: member,
        state: 'connected',
        channelLabel: 'WorkBuddy 本机桥 · 在线',
        detail: `已配对 ${pairedCount} 个项目，客户端进程运行中。可在中转站核对当前项目和模型。`,
      };
    }
    const hasClient = autoLaunchWorkBuddy && workBuddyClientLauncher
      ? await workBuddyClientLauncher.hasClient(member).catch(() => false)
      : false;
    if (hasClient) {
      return {
        memberId: member,
        state: 'connected',
        channelLabel: 'WorkBuddy 本机桥 · 自动待命',
        detail: `已配对 ${pairedCount} 个项目，派单或读模型时会自动启动客户端。`,
      };
    }
    return {
      memberId: member,
      state: 'disconnected',
      channelLabel: 'WorkBuddy 本机桥',
      detail: `已配对 ${pairedCount} 个项目，但未检测到运行中的客户端窗口。`,
    };
  }

  async function computeBase() {
    const entries = await Promise.all([
      ...CORE_MEMBERS.map(probeCoreMember),
      probeGeminiStatus(),
      ...DESKTOP_MEMBERS.map(probeWorkBuddyStatus),
    ]);
    return entries;
  }

  async function baseMembers() {
    if (cached && Date.now() - cached.at < cacheMs) {
      return cached.members;
    }
    if (!inFlight) {
      inFlight = computeBase()
        .then(members => {
          cached = { at: Date.now(), members };
          return members;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  async function snapshot() {
    const [members, working] = await Promise.all([baseMembers(), Promise.resolve(activeWorkingSet())]);
    return members.map(item => (working.has(item.memberId) ? { ...item, state: 'working' } : item));
  }

  function invalidate() {
    cached = null;
  }

  return { snapshot, invalidate };
}
