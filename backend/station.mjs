import { DAILY_ROOM, HubError } from './store.mjs';
import { DESKTOP_MEMBERS, isDesktopMember } from './desktop-members.mjs';
import { pairingPrefix } from './workbuddy-deliveries.mjs';
import { createJobView } from './station-jobs.mjs';
import { connectStationService } from './station-service.mjs';
import { createConnectionPool, edition, laneFor } from '../relay-kit/core.mjs';
import { createLocalAppLauncher } from '../relay-kit/desktop.mjs';
import { findSignedDesktop } from '../relay-kit/codex.mjs';
import { createTokenStore } from '../relay-kit/measure-store.mjs';

const bad = () => new HubError(400,'INVALID_STATION_ACTION','请选择有效的中转站操作。');
const exact = (body,keys) => !!body && !Array.isArray(body) && typeof body==='object' &&
  Object.keys(body).length===keys.length && keys.every(k=>Object.hasOwn(body,k));
export function createStation({store, connections, memberStatus, gemini, chatEpoch, bridge, local, launcher,
  autoConnect = false, requireInstalled = false, autoLaunch = false, native = false, serviceConfig, signal,
  initFailure, meterRoots={}, appLauncher = native ? createLocalAppLauncher() : null, reportError = console.error}) {
  const db=store.db;
  // Eligibility is recorded once, at creation. Never scan unrelated projects for
  // pairing, overwrite a pending invitation or recreate a revoked connection.
  db.exec(`CREATE TABLE IF NOT EXISTS station_preferences (
    member TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN(0,1))) STRICT;
    CREATE TABLE IF NOT EXISTS station_enrollment (
      project_id TEXT NOT NULL REFERENCES projects(project_id), member TEXT NOT NULL,
      state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id,member)) STRICT;`);
  const pref=db.prepare('SELECT enabled FROM station_preferences WHERE member=?');
  const enrollment=db.prepare('SELECT state FROM station_enrollment WHERE project_id=? AND member=?');
  const mark=db.prepare(`INSERT INTO station_enrollment(project_id,member,state,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(project_id,member) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`);
  const save=(project,member,state)=>mark.run(project,member,state,new Date().toISOString());
  const pending=new Map(), starts=createConnectionPool({ttl:0});
  // Report presence only. Discovering an installation never registers a runner.
  const inventory=createConnectionPool({ttl:120000});
  const codexPresent=()=>inventory.read('codex',async()=>!!(await findSignedDesktop().catch(()=>null)));
  const enabled=member=>Boolean(pref.get(member)?.enabled ?? autoConnect);
  const meter=createTokenStore(db,{roots:meterRoots,enabled:native});
  const projectJobs=createJobView(db,chatEpoch);
  const revision=db.prepare('SELECT total_changes() AS n');
  const views=new Map();
  function jobs(projectId=null) {
    const key=projectId??'';
    const v=revision.get().n,prev=views.get(key),now=Date.now();
    if (prev && prev.v===v && now-prev.at<15000) return prev.rows;
    meter.schedule();
    const rows=projectJobs(projectId);
    if (views.size>=12) views.delete(views.keys().next().value);
    views.set(key,{rows,at:now,v});
    return rows;
  }
  const key=(project,member)=>member+'@'+project;
  const state=(project,member)=>enrollment.get(project,member)?.state;
  const allPaired=member=>{
    if (!bridge) return 0;
    return db.prepare(`SELECT count(*) AS n FROM ${pairingPrefix(member)}_pairings b
      JOIN projects p USING(project_id) WHERE p.archived_at IS NULL AND b.code_hash IS NULL AND b.valid_until>?`).get(Date.now()).n;
  };
  const service=connectStationService(serviceConfig,()=>({providers:jobs().map(row=>({
    id:row.id,counts:row.counts,lastAt:row.lastAt,model:row.model,usage:row.usage,
    paired:isDesktopMember(row.id)?allPaired(row.id):0,
    probe:isDesktopMember(row.id)?local?.observedModels?.(row.id):null,
  }))}),{signal});
  const installed=async member=>{
    if (!launcher) return false;
    try { return Boolean(await launcher.hasClient(member)); } catch { return false; }
  };
  let closed=false;
  async function enroll(project,member) {
    if (closed || signal?.aborted || store.isExcluded(project,member) || !enabled(member) || !['pending','failed','bridge','absent','signature'].includes(state(project,member))) return;
    if (!bridge || !local) {save(project,member,'bridge');return;}
    const prior=bridge.view(project,member);
    if (prior.state!=='disabled') {save(project,member,prior.state==='paired'?'paired':'manual');return;}
    if (requireInstalled) {
      if (!await installed(member)) {save(project,member,'absent');return;}
      if (!await launcher.trusted(member).catch(()=>false)) {save(project,member,'signature');return;}
    }
    if (closed || signal?.aborted || store.isExcluded(project,member) || !enabled(member) || state(project,member)==='revoked') return;
    store.requireProject(project,'user',{active:true});
    if (bridge.view(project,member).state!=='disabled') {save(project,member,'manual');return;}
    await local.connect(project,member);
    save(project,member,'paired');
    memberStatus.invalidate();
    if (autoLaunch && launcher) await launcher.ensureRunning(member).catch(()=>{});
  }
  function attempt(project,member) {
    const id=key(project,member);
    if (!pending.has(id)) pending.set(id,enroll(project,member).catch(()=>{
      if (!closed && state(project,member)!=='revoked') save(project,member,'failed');
      reportError(new Error('新项目自动连接暂未完成，可在中转站查看并重试。'));
    }).finally(()=>pending.delete(id)));
    return pending.get(id);
  }
  function onNewProject(project) {
    if (project===DAILY_ROOM) return;
    const wanted=DESKTOP_MEMBERS.filter(m=>enabled(m) && !store.isExcluded(project,m));
    for (const member of wanted) save(project,member,'pending');
    return Promise.all(wanted.map(member=>attempt(project,member)));
  }
  function begin() {
    meter.schedule(30);
    service.begin?.();
    const retries = db.prepare(`SELECT e.project_id AS project,e.member FROM station_enrollment e JOIN projects p USING(project_id)
      WHERE p.archived_at IS NULL AND e.state IN ('pending','bridge','absent','failed','signature')`).all();
    for (const {project,member} of retries) if (isDesktopMember(member) && project!==DAILY_ROOM) void attempt(project,member);
  }
  function record(project,member,value) {
    save(project,member,value);
    memberStatus.invalidate();
  }
  function assertIdle(project,member) {
    if (pending.has(key(project,member))) throw new HubError(409,'PAIRING_BUSY','该版本正在核对本机连接，请稍后再试。');
  }
  async function desktop(project,member,refresh) {
    const pairing=project && bridge ? bridge.view(project,member) : null;
    const managed=!!(project && local?.view(project,member)?.managedHere);
    const [present,running,verified] = await Promise.all([
      installed(member), launcher?.isRunning(member).catch(()=>false),
      managed && local?.checkLocal ? local.checkLocal(project,member,{refresh}).catch(()=>false) : null,
    ]);
    const enrolled=project && state(project,member);
    const probe=managed ? local.lastProbe?.(project,member) : null;
    const info={ bridge:!!local && !!bridge && pairing?.available!==false, installed:present, running:!!running,
      autoConnect:enabled(member),autoLaunch,managed,verified,paired:allPaired(member),
      pairing:pairing?.state??null,enrollment:enrolled??null,probe:probe??null,
      cachedModels:managed && verified && running && pairing?.available!==false ? local.cachedModels?.(project,member)??null : null };
    const hint=()=>{
      if (!info.bridge) return initFailure || '桌面桥未启动，请核对内置文件、.NET 和桥接端口后重启工作台。';
      if (enrolled==='signature') return '自动连接已停止，客户端签名未通过校验。请检查官方安装。';
      if (!present && !running) return '没有找到客户端，请安装对应版本后刷新。';
      if (!project) return '选择项目后即可核对该项目的本机配对。';
      if (pairing?.state==='pending') return '该项目有一个未完成的配对邀请。';
      if (enrolled==='revoked' && !managed) return '已按你的选择断开。自动连接不会重新配对这个项目。';
      if (pairing?.state!=='paired') return enrolled==='failed' ? '自动连接未完成，请点击连接本机重试。' : '这个项目还没有连接该版本。';
      if (!managed) return '已与其他设备配对。当前工作台不会接管它的连接。';
      if (verified===false) return '已保存配对，但本机未通过验证，暂时不能接单。可重新核对。若已换设备，选择「换绑本机」即可。';
      if (!running) return autoLaunch ? '项目已配对。读取模型或接单时会自动启动客户端。' : '项目已配对，客户端尚未启动。';
      return '当前项目已连接本机客户端。';
    };
    return {...info,detail:hint()};
  }
  async function snapshot({projectId=null,scope='project',refresh=false}={}) {
    if (projectId) store.requireProject(projectId,'user',{active:true});
    if (!['all','project'].includes(scope)) throw bad();
    if (refresh) {
      memberStatus.invalidate();
      for (const member of DESKTOP_MEMBERS) launcher?.refresh?.(member);
    }
    const [statuses,desktops,relay,hasCodex] = await Promise.all([memberStatus.snapshot(),
      Promise.all(DESKTOP_MEMBERS.map(id=>desktop(projectId,id,refresh))), service.read(refresh),
      native ? codexPresent() : false]);
    const links=projectId ? connections.view(projectId).apps : [];
    const selected=projectId ? db.prepare('SELECT member_id FROM project_members WHERE project_id=?').all(projectId).map(r=>r.member_id) : [];
    const providers=jobs(scope==='all'?null:projectId).map(row=>{
      const status=statuses.find(s=>s.memberId===row.id);
      const item=desktops[DESKTOP_MEMBERS.indexOf(row.id)];
      const link=links.find(s=>s.member===row.id);
      let state=status?.state ?? 'unconfigured';
      const direct = row.id === 'antigravity' && link?.state === 'session_ready' && link.directAvailable && link.runnable;
      const needsProject = row.id === 'antigravity' && selected.includes(row.id) && link && !link.runnable;
      if (direct && state !== 'working') state = 'standby';
      else if (needsProject && state !== 'unconfigured' && state !== 'auth_required') state = 'disconnected';
      if (item && projectId) state=item.managed && item.verified!==false && item.bridge && (item.running || item.installed && item.autoLaunch)
        ? (item.running?'connected':'standby') : 'disconnected';
      const selectedHere=isDesktopMember(row.id) ? Boolean(item.managed) : selected.includes(row.id);
      const present=row.id==='codex'?hasCodex:!!appLauncher?.installed(row.id);
      const note=present && state==='unconfigured' ?
        '本机已安装此助手，当前工作台尚未配置它的运行器。应用启动后仍需单独关联项目。' : status?.detail;
      return {...row, state, channel:direct ? '本机 ACP · 自动待命' : status?.channelLabel ?? '',
        detail:direct ? link.detail : needsProject && link.directAvailable && link.state !== 'unavailable' ?
          '当前目录尚未连接。打开助手项目关联，点「一键连接」即可使用本机会话。' : item?.detail ?? note ?? '',
        selectedHere, link:link?.state??null,runnable:link?.runnable??null, desktop:item,
        canOpen:item ? item.installed : Boolean(appLauncher?.installed(row.id))};
    });
    const geminiSlot=gemini?.slot?.().activeSlot;
    return {edition,profile:serviceConfig?.profile ?? '本地工作台', at:new Date().toISOString(),projectId,
      ...(['chrome','edge'].includes(geminiSlot) && {geminiSlot}),
      scope:!projectId?'all':scope, providers,relay,meter:meter.status()};
  }

  async function action(body) {
    if (body?.action==='auto' && exact(body,['action','member','enabled']) &&
        isDesktopMember(body.member) && typeof body.enabled==='boolean') {
      db.prepare('INSERT OR REPLACE INTO station_preferences VALUES(?,?)').run(body.member,Number(body.enabled));
      if (!body.enabled) db.prepare(`UPDATE station_enrollment SET state='skipped' WHERE member=?
        AND state IN ('pending','failed','bridge','signature','absent')`).run(body.member);
      return {enabled:enabled(body.member)};
    }
    if (['relay_start','relay_open'].includes(body?.action) && exact(body,['action'])) {
      if (!service.start) throw new HubError(409,'RELAY_UNLINKED','尚未关联本机 外部中转站。');
      if (body.action==='relay_open') {
        if (!await service.open().catch(()=>false)) throw new HubError(503,'RELAY_OPEN','无法打开控制台，请从 外部中转站 目录手动启动并核对版本。');
      } else await service.start();
      return service.read(true);
    }
    if (body?.action!=='launch' || !exact(body,['action','member']) ||
        ![...DESKTOP_MEMBERS,'antigravity','deepseek'].includes(body.member)) throw bad();
    const id=body.member;
    if (!(isDesktopMember(id) ? launcher : appLauncher)) throw new HubError(409,'APP_UNAVAILABLE','当前运行方式不支持打开该应用。');
    return starts.read(id,async()=>{
      try {
        const result=await (isDesktopMember(id)?launcher.ensureRunning(id):appLauncher.open(id));
        if (!result?.running && !result?.launched && !result?.coolingDown) throw Error('missing');
        memberStatus.invalidate();
        return {opened:!!result.launched,running:!!result.running,starting:!!result.coolingDown};
      } catch { throw new HubError(503,'APP_UNAVAILABLE','未能安全打开该客户端，请检查安装路径和签名，或手动打开后刷新。'); }
    },{lane:laneFor(id)});
  }
  async function close(){closed=true;meter.close();service.close();await Promise.allSettled(pending.values());}
  return {onNewProject,snapshot,action,record,assertIdle,begin,close,recordTokens:meter.record};
}
