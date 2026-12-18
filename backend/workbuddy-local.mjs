import { createReadback } from './workbuddy-readback.mjs';
import { createConnectionPool, laneFor } from '../relay-kit/core.mjs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DESKTOP_MEMBERS, isDesktopModelId } from './desktop-members.mjs';
import { HubError } from './store.mjs';
import { pairingPrefix } from './workbuddy-deliveries.mjs';

const idlePoll = 1800;
const modelCacheMs = 60_000;
const modelProbeNotes = new Map([
  ['window_unavailable', '桌面桥未找到主窗口。请从托盘打开对应版本的 WorkBuddy，等窗口就绪后刷新模型。'],
  ['desktop_busy', '桌面桥正在处理另一项请求，稍后点刷新即可。'],
  ['window_minimized', '窗口已最小化。点刷新可恢复窗口并重新读取。'],
  ['window_multiple', '检测到多个主窗口，请只保留一个可见的对应版本窗口。'],
  ['composer_unavailable', '客户端还没有显示输入区。请等待启动完成，或登录并打开一个空白会话。'],
  ['window_unverified', 'WorkBuddy 主窗口未通过客户端身份校验。'],
  ['idle_composer_required', '请让对应版本的 WorkBuddy 停在没有草稿且未生成回复的页面，再重试读取模型列表。'],
  ['picker_unavailable', '暂时无法识别 WorkBuddy 模型选择控件，请核对客户端窗口后重试。'],
  ['picker_not_opened', '暂时无法打开 WorkBuddy 模型菜单，请关闭客户端中已打开的菜单后重试。'],
  ['options_unavailable', '暂时无法从 WorkBuddy 的模型菜单读取可用选项。'],
]);
const scopeKey = (member, projectId) => `${member}\0${projectId}`;
const unavailable = () => new HubError(503, 'WORKBUDDY_LOCAL_UNAVAILABLE', '本机助手连接暂不可用，请在工作台重试。');

function bridgeProcess(executable, args, lines, { signal, longRunning = false }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|windir|LOCALAPPDATA|USERPROFILE|TEMP|TMP|ProgramFiles(?:\(x86\))?|ProgramW6432|DOTNET_ROOT(?:_X64|_X86)?)$/i.test(key)));
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(unavailable());
    const child = spawn(executable, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    let killTimer;
    const stop = () => {
      child.stdin.end();
      killTimer ??= setTimeout(() => child.kill(), 5000);
    };
    const timer = setTimeout(stop, longRunning ? 12 * 60_000 : 20_000);
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', data => {
      if (longRunning) return;
      output += data;
      if (output.length > (args[0]==='preview-reply'?400_000:32_000)) stop();
    });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', stop);
      if (longRunning) return resolve(code);
      if (code !== 0) return reject(unavailable());
      try { resolve(JSON.parse(output)); } catch { reject(unavailable()); }
    });
    const input = lines.length ? `${lines.join('\n')}\n` : '';
    if (longRunning) child.stdin.write(input);
    else child.stdin.end(input);
  });
}

// This flag records the operator's choice to have this workstation run a paired device.
// All data and actions still travel through the pinned, project-bound mTLS endpoint.
export function startLocalWorkBuddy({
  store, bridge, executable, stateDir, invoke = bridgeProcess, interval = idlePoll,
  reportError = console.error, autoLaunchClients = false, clientLauncher = null,
}) {
  if (!isAbsolute(executable)) throw unavailable();
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS workbuddy_local_projects (
    member TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(project_id), device TEXT NOT NULL,
    PRIMARY KEY (member, project_id)
  ) STRICT`);
  for (const member of DESKTOP_MEMBERS) {
    const table = `${pairingPrefix(member)}_pairings`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_unmanage_local AFTER DELETE ON ${table} BEGIN
      DELETE FROM workbuddy_local_projects WHERE member='${member}' AND project_id=OLD.project_id;
    END`);
  }
  const managed = db.prepare(`SELECT device FROM workbuddy_local_projects WHERE member=? AND project_id=?`);
  const remember = db.prepare(`INSERT INTO workbuddy_local_projects VALUES (?,?,?)
    ON CONFLICT(member,project_id) DO UPDATE SET device=excluded.device`);
  const candidates = db.prepare(`SELECT local.member, local.project_id AS projectId, h.task_id AS taskId, h.handoff_id AS handoffId, d.state
    FROM workbuddy_local_projects local JOIN handoffs h ON local.member=h.recipient AND local.project_id=h.project_id
    JOIN workbuddy_deliveries d USING(handoff_id) JOIN tasks t USING(project_id,task_id) JOIN projects p USING(project_id)
    WHERE d.device=local.device AND p.archived_at IS NULL AND t.archived_at IS NULL
    AND ((d.state='queued' AND h.status='queued') OR (d.state IN ('leased','sending','awaiting_reply','needs_review')
      AND h.status IN ('claimed','pause_requested','reconciling')))
    ORDER BY d.state='queued', d.updated_at, h.seq`);
  const stoppedHandoff = db.prepare(`SELECT 1 FROM handoffs h JOIN tasks t USING(project_id,task_id) JOIN projects p USING(project_id)
    WHERE h.handoff_id=? AND (p.archived_at IS NOT NULL OR t.archived_at IS NOT NULL
      OR h.status IN ('paused','pause_requested','cancelled','superseded','waiting_rebind'))`);
  const stop = new AbortController();
  const connections = new Map();
  const modelPool = createConnectionPool({ ttl: modelCacheMs });
  // A failed local handshake blocks new assignments, not the paired device's history.
  // Keep the result scoped by project and edition. Coalesce UI refreshes even on failure.
  const statusPool = createConnectionPool({ ttl: 45_000 });
  const failedChecks = new Map();
  function invalidateStatus(projectId, member) {
    const key = scopeKey(member, projectId);
    statusPool.invalidate(key);
    failedChecks.delete(key);
  }
  function blocked(projectId, member) {
    const failure = failedChecks.get(scopeKey(member, projectId));
    return Boolean(failure && failure === managed.get(member, projectId)?.device && view(projectId,member).managedHere);
  }
  const latest = new Map();
  const activeProbes = new Set();
  const readBackOriginal=createReadback({bridge,view,run});
  let readbackPending=null;
  async function readback(...args) {
    if (stop.signal.aborted || readbackPending || running) throw new HubError(409,'DESKTOP_BUSY','桌面桥正在处理交办，请稍后再核对。');
    try {
      readbackPending=readBackOriginal(...args);
      return await readbackPending;
    } finally {
      readbackPending=null;
    }
  }
  const retryAfter = new Map();
  const lastWaits = new Map();
  let pairingQueue = Promise.resolve();
  let running;
  let startupLaunch = Promise.resolve();

  if (autoLaunchClients && clientLauncher) {
    startupLaunch = Promise.resolve().then(async () => {
      for (const member of DESKTOP_MEMBERS) {
        if (stop.signal.aborted) break;
        const hasPaired = Boolean(db.prepare('SELECT 1 FROM workbuddy_local_projects WHERE member=? LIMIT 1').get(member));
        if (hasPaired) {
          await clientLauncher.ensureRunning(member).catch(() => {});
        }
      }
    });
  }

  function run(member, command, lines = [], controller) {
    const args = [command, ...(member === 'workbuddy-intl' ? ['--edition', 'intl'] : []), ...(stateDir ? ['--state-dir', stateDir] : [])];
    const signal = controller ? AbortSignal.any([stop.signal, controller.signal]) : stop.signal;
    return invoke(executable, args, lines, { signal, longRunning: Boolean(controller) });
  }

  function view(projectId, member) {
    const paired = bridge.view(projectId, member);
    return { localDeviceAvailable: paired.available === true,
      managedHere: paired.state === 'paired' && paired.deviceFingerprint === managed.get(member, projectId)?.device };
  }

  function checkLocal(projectId, member, { refresh = false } = {}) {
    if (!view(projectId,member).managedHere) return Promise.resolve(false);
    const fingerprint = managed.get(member, projectId).device;
    const key = scopeKey(member,projectId);
    return statusPool.read(key, async () => {
      const result = await run(member, 'local-status', [projectId]).catch(() => null);
      if (stop.signal.aborted || !view(projectId,member).managedHere ||
          managed.get(member,projectId)?.device !== fingerprint) return false;
      const verified = Boolean(result?.paired === true && result.projectId === projectId &&
        (result.member ?? 'workbuddy') === member && result.deviceFingerprint?.toLowerCase() === fingerprint &&
        [bridge.origin, bridge.origin + '/'].includes(result.origin) && bridge.hubFingerprint === result.hubFingerprint?.toLowerCase());
      if (verified) failedChecks.delete(key);
      else failedChecks.set(key, fingerprint);
      return verified;
    }, { refresh, lane:'local-status' });
  }

  function lastProbe(projectId, member) {
    const record = latest.get(member);
    if (record && view(projectId,member).managedHere && record.device === managed.get(member, projectId)?.device) {
      const { device, projectId:originProject, menu, ...status } = record;
      return status;
    }
    return null;
  }

  // A short in-memory preview can survive closing and reopening the panel.
  // This is not used by dispatch; modelPool retains its stricter lifetime.
  function cachedModels(projectId,member) {
    const probe=lastProbe(projectId,member);
    const age=probe && Date.now()-Date.parse(probe.at);
    return probe?.count && age>=0 && age<300_000 ? latest.get(member)?.menu??null : null;
  }

  async function modelCapabilities(projectId, member, { refresh = false } = {}) {
    const base = { probed: false, authStatus: 'unknown', defaultModel: null,
      candidates: null, switchSupported: false, managed: true };
    const localDevice = () => view(projectId, member).managedHere ? managed.get(member, projectId)?.device : null;
    const device = localDevice();
    if (!device || stop.signal.aborted) return { ...base, note: '请先为本项目连接对应版本的本机 WorkBuddy。' };
    const key = scopeKey(member, device);
    const probe = modelPool.read(key, async () => {
        if (stop.signal.aborted || localDevice() !== device) return null;
        if (refresh) latest.delete(member);
        const command = refresh ? 'prepare-models' : 'model-capabilities';
        let visible = await run(member, command).catch(() => null);
        // Older external bridges only support the passive probe.
        if (!visible && refresh && !stop.signal.aborted) visible = await run(member, 'model-capabilities').catch(() => null);
        if (visible?.member === member && visible.reason === 'window_unavailable' &&
            autoLaunchClients && clientLauncher && !stop.signal.aborted) {
          if (localDevice() !== device) return null;
          const started = await clientLauncher.ensureRunning(member, { reopen: refresh }).catch(() => null);
          if (started?.launched || started?.coolingDown && !started.running) {
            for (const ms of [1400, 2600, 3500]) {
              await delay(ms, undefined, { signal: stop.signal }).catch(() => {});
              if (stop.signal.aborted || localDevice() !== device) return null;
              visible = await run(member, command).catch(() => null);
              if (visible?.member !== member ||
                !['window_unavailable','picker_unavailable','composer_unavailable'].includes(visible.reason)) break;
            }
          }
        }
        if (visible?.member !== member) return null;
        if (modelProbeNotes.has(visible.reason)) {
          latest.set(member, {device, at: new Date().toISOString(), count:0, reason:visible.reason, note:modelProbeNotes.get(visible.reason)});
          return { ...base, note: modelProbeNotes.get(visible.reason) };
        }
        if (!Array.isArray(visible.models) || visible.models.length > 200 ||
            visible.switchSupported !== true || typeof visible.defaultLabel !== 'string') return null;
        const candidates = [...new Set(visible.models.map(label => JSON.stringify([member, label])))];
        const defaultModel = JSON.stringify([member, visible.defaultLabel]);
        if (!candidates.length || !candidates.includes(defaultModel) ||
            candidates.some(model => !isDesktopModelId(member, model))) return null;
        const result = { probed: true, authStatus: 'ready', defaultModel, candidates, switchSupported: true, managed: true };
        latest.set(member, {device, projectId, at:new Date().toISOString(), count:candidates.length, current:visible.defaultLabel,menu:result});
        return result;
    }, { refresh, lane:laneFor(member), cache:value => value?.probed === true });
    activeProbes.add(probe);
    let result;
    try { result = await probe; } finally { activeProbes.delete(probe); }
    if (localDevice() !== device || stop.signal.aborted) return { ...base, note: '本项目的 WorkBuddy 连接已变化，请重试读取模型列表。' };
    return result ?? { ...base, note: '请打开对应版本的 WorkBuddy，等会话空闲后重试读取模型列表。' };
  }

  async function connectDevice(projectId, member, replaceDevice) {
    if (stop.signal.aborted) throw unavailable();
    store.requireProject(projectId, 'user', { active: true });
    const device = await run(member, 'device');
    if (!/^[a-f0-9]{64}$/i.test(device?.deviceFingerprint) || typeof device.deviceCertificate !== 'string' ||
        (device.member ?? 'workbuddy') !== member) throw unavailable();
    const fingerprint = device.deviceFingerprint.toLowerCase();
    const prior = bridge.view(projectId, member);
    let invitation;
    if (replaceDevice !== undefined) {
      if (prior.deviceFingerprint !== replaceDevice || !view(projectId,member).managedHere ||
          !blocked(projectId,member)) throw new HubError(409,'BRIDGE_PAIRING_CHANGED','设备或核对结果已变化，请先刷新中转站。');
      if (fingerprint === replaceDevice) throw new HubError(409,'BRIDGE_SAME_DEVICE','当前已是这台设备，请先检查工作台入口，无需更换配对。');
      invitation = bridge.invite(projectId, device, member, replaceDevice);
    } else if (prior.state === 'paired') {
      if (prior.deviceFingerprint !== fingerprint) throw new HubError(409, 'BRIDGE_ALREADY_PAIRED', '项目记住的设备与本机不符。若确认改用本机，请先断开旧设备，再连接本项目。');
    } else {
      invitation = bridge.invite(projectId, device, member);
    }
    let confirmation;
    try {
      if (invitation) await run(member, 'pair', [bridge.origin, bridge.hubFingerprint, projectId, invitation.pairingCode]);
      confirmation = await run(member, 'local-status', [projectId]);
    } catch {
      // Pair can commit at the Hub before the child receives its acknowledgement.
      if (invitation && bridge.view(projectId, member).state === 'paired' && !stop.signal.aborted) {
        try { confirmation = await run(member, 'local-status', [projectId]); } catch { /* report below */ }
      }
    }
    if (confirmation?.paired !== true || confirmation.projectId !== projectId || confirmation.deviceFingerprint?.toLowerCase() !== fingerprint ||
        (confirmation.member ?? 'workbuddy') !== member || ![bridge.origin, `${bridge.origin}/`].includes(confirmation.origin) ||
        bridge.hubFingerprint !== confirmation.hubFingerprint?.toLowerCase() || !view(projectId, member).localDeviceAvailable ||
        bridge.view(projectId, member).deviceFingerprint !== fingerprint || stop.signal.aborted) {
      if (invitation?.restorePending) invitation.restorePending();
      else if (invitation) bridge.cancelInvite(projectId, member, invitation.pairingCode);
      throw unavailable();
    }
    remember.run(member, projectId, fingerprint);
    invalidateStatus(projectId,member);
  }

  function connect(projectId, member, replaceDevice) {
    const key = scopeKey(member, projectId);
    const current = connections.get(key);
    if (current && replaceDevice !== undefined) throw new HubError(409,'PAIRING_BUSY','正在处理这个连接，请稍后再试。');
    if (current) return current;
    const pending = pairingQueue.then(() => connectDevice(projectId, member, replaceDevice)).finally(() => connections.delete(key));
    // Finish installing one TLS device authorization before starting the next Windows client.
    pairingQueue = pending.catch(() => {});
    connections.set(key, pending);
    return pending;
  }

  function poll() {
    if (stop.signal.aborted || readbackPending) return;
    if (running) {
      const { member, projectId, handoffId, controller } = running;
      if (!view(projectId, member).managedHere || stoppedHandoff.get(handoffId)) controller.abort();
      return;
    }
    const now = Date.now();
    for (const [key, expires] of retryAfter) if (expires <= now) retryAfter.delete(key);
    const queue=candidates.all();
    for (const id of lastWaits.keys()) if (!queue.some(job=>job.handoffId===id)) lastWaits.delete(id);
    const available = queue.find(candidate => {
      const key = `${scopeKey(candidate.member, candidate.projectId)}\0${candidate.taskId}`;
      return !retryAfter.has(key) && view(candidate.projectId, candidate.member).managedHere;
    });
    if (!available) return;
    const { member, projectId, taskId, handoffId, state } = available;
    const key = `${scopeKey(member, projectId)}\0${taskId}`;
    const controller = new AbortController();
    const finished = (async () => {
      if (autoLaunchClients && clientLauncher) {
        const launched = await clientLauncher.ensureRunning(member).catch(() => null);
        if (launched?.launched) {
          await delay(3000, undefined, { signal: AbortSignal.any([stop.signal, controller.signal]) }).catch(() => {});
        }
      }
      const result=await run(member, 'auto-once', [projectId, taskId], controller);
      if (result===4) lastWaits.set(handoffId,Math.min(4,(lastWaits.get(handoffId)??0)+1));
      else lastWaits.delete(handoffId);
    })().catch(() => {}).finally(() => {
      const interval=[4500,4500,9000,15000,30000][lastWaits.get(handoffId)??0];
      retryAfter.set(key, Date.now() + (state === 'needs_review' ? 60_000 : interval));
      running = undefined;
    });
    running = { member, projectId, handoffId, controller, finished };
  }

  const timer = setInterval(() => {
    try { poll(); } catch {
      clearInterval(timer);
      stop.abort();
      reportError(new Error('WorkBuddy 本机托管已停止。'));
    }
  }, interval);
  timer.unref();
  async function close() {
    clearInterval(timer);
    stop.abort();
    await Promise.allSettled([startupLaunch, readbackPending, running?.finished, ...connections.values(), ...activeProbes]);
  }
  async function showWaitingWindow(project, member, handoff) {
    const eligible = () => view(project,member).managedHere && !stoppedHandoff.get(handoff) &&
      candidates.all().some(row=>row.handoffId===handoff && row.member===member &&
        row.projectId===project && row.state==='leased');
    if (!eligible()) throw new HubError(409,'DESKTOP_MOVED','该交办已转入下一阶段，或不由本机处理。');
    if (readbackPending || running && running.handoffId!==handoff) throw new HubError(409,'DESKTOP_BUSY','另一个桌面交办正在使用窗口，完成后再切换。');
    const visible=async()=>eligible() && (await run(member,'show-window').catch(()=>null));
    let result=await visible();
    if (!result && clientLauncher && autoLaunchClients && eligible()) {
      const opened=await clientLauncher.ensureRunning(member,{reopen:true}).catch(()=>null);
      if (opened?.launched) {
        await delay(1800,undefined,{signal:stop.signal}).catch(()=>{});
        result=await visible();
      }
    }
    if (!eligible()) return {shown:false,progressed:true};
    if (result?.member!==member || !result.shown) throw new HubError(409,'DESKTOP_FOREGROUND','请从任务栏打开对应版本的 WorkBuddy，保留一个主窗口并切换到专用会话。');
    const current=candidates.all().find(row=>row.handoffId===handoff);
    lastWaits.delete(handoff);
    if(current) retryAfter.delete(scopeKey(member,project)+'\0'+current.taskId);
    return {shown:true};
  }
  function observedModels(member) {
    const project=latest.get(member)?.projectId;
    if (!project || !db.prepare('SELECT 1 FROM projects WHERE project_id=? AND archived_at IS NULL').get(project)) return null;
    const probe=lastProbe(project,member);
    return probe?.count ? {count:probe.count,current:probe.current,at:probe.at} : null;
  }
  return { connect, view, readback, showWaitingWindow, checkLocal, blocked, invalidateStatus, lastProbe, cachedModels, observedModels, modelCapabilities, close };
}
