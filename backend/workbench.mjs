import { randomUUID } from 'node:crypto';
import { ASSISTANTS, ASSISTANT_NAMES, HubError } from './store.mjs';
import { directoryKey } from './runtime/deepseek-native-plugin/directory-grants.js';
import { canonicalLocalDirectory, directoryStillMatches } from './workspaces.mjs';

const LINK_STATES = new Set(['linked', 'session_ready', 'requested', 'manual', 'unavailable', 'authorization_required']);
const SCOPED_HUB_TOOLS = new Set(['claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'finish', 'checkpoint',
  'list_reference_files', 'read_reference_file', 'read_project_file', 'apply_project_patch', 'edit_project_text', 'run_project_test']);

export class ProjectConnections {
  constructor(store, { adapters = {}, directoryGrants = {}, runnableMembers = [], nativeRequiredMembers = [], workspaceRoutes = {}, workspaces, signal } = {}) {
    this.store = store;
    this.adapters = adapters;
    this.directoryGrants = directoryGrants;
    this.runnable = new Set(runnableMembers);
    this.nativeRequired = new Set(nativeRequiredMembers);
    this.workspaceRoutes = workspaceRoutes;
    this.workspaces = workspaces;
    this.signal = signal;
    this.pending = new Map();
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS project_connections (
        project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
        directory TEXT NOT NULL,
        after_handoff INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_app_connections (
        project_id TEXT NOT NULL REFERENCES project_connections(project_id),
        member TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT,
        native_project_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, member)
      ) STRICT;
    `);
  }

  binding(projectId) {
    return this.store.db.prepare('SELECT directory,after_handoff FROM project_connections WHERE project_id=?').get(projectId);
  }

  memberRunnable(member, link) {
    return this.runnable.has(member) && (!this.nativeRequired.has(member) || link?.state === 'session_ready' ||
      (link?.state === 'linked' && Boolean(link.native_project_id)));
  }

  view(projectId) {
    this.store.requireProject(projectId, 'user');
    const binding = this.binding(projectId);
    const members = new Set(this.store.projectMembers(projectId).filter(m=>!this.store.isExcluded(projectId,m)));
    const rows = this.store.db.prepare('SELECT * FROM project_app_connections WHERE project_id=?').all(projectId);
    return {
      projectId,
      directory: binding?.directory ?? null,
      apps: ASSISTANTS.filter(member => member !== 'gemini' || this.runnable.has(member)).map(member => {
        const row = rows.find(link => link.member === member);
        const state = row?.state ?? 'unbound';
        const nativeProjectId = row?.native_project_id ?? null;
        return { member, state, detail: row?.detail ?? null, nativeProjectId,
          ...(binding && this.adapters[member]?.canConnectDirect?.(binding.directory) && { directAvailable: true }),
          runnable: Boolean(binding && members.has(member) && this.memberRunnable(member, row) &&
            !(member==='antigravity' && state==='session_ready' && this.nativeRequired.has(member) &&
              !this.adapters[member]?.canConnectDirect?.(binding.directory))) };
      }),
    };
  }

  eligible(job) {
    const binding = this.binding(job.project_id);
    if (!binding || !(job.handoff_rowid > binding.after_handoff)) return false;
    const link = this.nativeRequired.has(job.recipient) ? this.store.db.prepare(`
      SELECT state,native_project_id FROM project_app_connections WHERE project_id=? AND member=?`
    ).get(job.project_id, job.recipient) : null;
    return this.memberRunnable(job.recipient, link) &&
      !(job.recipient === 'antigravity' && link?.state === 'session_ready' &&
        !this.adapters.antigravity?.canConnectDirect?.(binding.directory));
  }

  async associate(projectId, path, { force = false, optional = false, connect = false, expectedDirectory } = {}) {
    const project = this.store.requireProject(projectId, 'user', { active: true });
    if (this.pending.has(projectId)) {
      if (optional) return this.pending.get(projectId);
      throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在处理。');
    }
    const workspace = this.store.projectWorkspace(projectId);
    const directory = path ?? workspace?.directory ?? this.binding(projectId)?.directory ?? project.workspace_label;
    if (connect && (expectedDirectory !== (this.binding(projectId)?.directory ?? null) || !path)) {
      throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '项目目录已变化，请核对后再连接。');
    }
    const operation = this.link(project, directory, { force, optional, workspace, connect });
    this.pending.set(projectId, operation);
    try { return await operation; } finally { this.pending.delete(projectId); }
  }

  async drain() {
    await Promise.allSettled([...this.pending.values()]);
  }

  async refreshWorkspaceRoutes(projectId, include = () => true) {
    const project = this.store.requireProject(projectId, 'user');
    const binding = this.binding(projectId);
    if (!binding || project.archived_at || this.signal?.aborted) return;
    const selected = this.view(projectId).apps.filter(({ member }) => !this.store.isExcluded(projectId,member) && include(member) && this.workspaceRoutes[member]?.(binding.directory));
    if (selected.length === 0) return;
    if (this.pending.has(projectId)) {
      await this.pending.get(projectId);
      return;
    }
    const operation = (async () => {
      for (const { member, state, nativeProjectId } of selected) {
        if (state === 'linked' && nativeProjectId &&
            !(await this.adapters[member].shouldRefresh?.({ projectId, nativeProjectId, workspaceDir: binding.directory }))) continue;
        if (!this.signal?.aborted) await this.linkApp(project, member, binding.directory);
      }
    })();
    this.pending.set(projectId, operation);
    try { await operation; } finally { this.pending.delete(projectId); }
  }

  // Called once per batch before creating any handoffs. Association adapters
  // can open clients or register projects, so opt into read-only probes only.
  async preflightTeam(projectId, members, { taskId, roles = [], inspectOnly = false } = {}) {
    const wanted = new Set(members);
    for(const id of wanted) this.store.requireDispatchAllowed(projectId,id);
    const project = this.store.requireProject(projectId, 'user', { active: true });
    const binding = this.binding(projectId);
    if (!binding) throw new HubError(409, 'PROJECT_RUNTIME_UNAVAILABLE', '请先在「助手项目关联」选择本机项目目录。');
    const directory = binding.directory;
    const changed = () => new HubError(409, 'PROJECT_DIRECTORY_CHANGED',
      '项目目录或助手关联已变化，本次未派发。请刷新「助手项目关联」核对后再启动。');
    const available = () => {
      if (this.signal?.aborted) throw new HubError(503, 'HUB_SHUTTING_DOWN', '工作台正在关闭，本次未派发。');
      if (this.pending.has(projectId)) throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在核对，完成后再启动协作。');
      const current = this.binding(projectId);
      if (current?.directory !== directory || current.after_handoff !== binding.after_handoff) throw changed();
    };
    available();
    if (!inspectOnly) await this.refreshWorkspaceRoutes(projectId, member => wanted.has(member) && !this.adapters[member]?.preflightTeam);
    available();
    const selected = () => this.view(projectId).apps.filter(app => wanted.has(app.member));
    const apps = selected();
    const verified = [];
    const operation = (async () => {
      if (!await directoryStillMatches(directory)) throw changed();
      for (const app of apps) {
        const { member } = app;
        const probe = this.adapters[member]?.preflightTeam;
        if (!probe) continue;
        const name = ASSISTANT_NAMES[member];
        const conflict = () => new HubError(409, 'TEAM_PROJECT_MISMATCH',
          name + '的原生项目与已有岗位会话或登记目录不一致。请在「助手项目关联」核对原目录和原项目，或新建事项。本次未切换会话或派发。');
        let expected = app.nativeProjectId ?? (app.state === 'session_ready' ? null : undefined);
        for (const { member: owner, sessionScope } of roles) {
          if (!taskId || owner !== member || !sessionScope) continue;
          const prior = this.store.db.prepare(`SELECT workspace_dir,native_project_id,provider FROM execution_task_sessions
            WHERE project_id=? AND task_id=? AND member=? AND session_scope=?`).get(projectId, taskId, member, sessionScope);
          if (!prior) continue;
          if (typeof prior.workspace_dir !== 'string' || directoryKey(prior.workspace_dir) !== directoryKey(directory) ||
              (member === 'codex' && prior.provider !== 'codex-app-server') ||
              (expected !== undefined && expected !== prior.native_project_id)) throw conflict();
          expected = prior.native_project_id;
        }

        let observed;
        try {
          observed = await probe({ projectId, workspaceDir: directory, title: project.title, signal: this.signal,
            nativeProjectId: expected, standalone: expected === null });
        } catch { /* Adapter exceptions can contain private launch arguments. */ }
        if (this.signal?.aborted) throw new HubError(503, 'HUB_SHUTTING_DOWN', '工作台正在关闭，本次未派发。');
        const linked = observed?.state === 'linked' && typeof observed.nativeProjectId === 'string' && !!observed.nativeProjectId.trim();
        const standalone = observed?.state === 'session_ready' && expected === null;
        if (!linked && !standalone) {
          const detail = observed?.detail || '无法确认客户端、项目目录或授权状态。';
          throw new HubError(409, 'TEAM_PROJECT_UNAVAILABLE',
            name + '未通过派发前核对。' + detail + ' 请在「助手项目关联」重新核对后再启动。本次未派发。');
        }
        if (expected !== undefined && expected !== (observed.nativeProjectId ?? null)) throw conflict();
        if (app.state !== observed.state || app.nativeProjectId !== (observed.nativeProjectId ?? null)) {
          verified.push({ member, observed });
        }
      }
      if (!await directoryStillMatches(directory)) throw changed();
    })();
    this.pending.set(projectId, operation);
    try { await operation; } finally { this.pending.delete(projectId); }
    available();
    if (JSON.stringify(selected()) !== JSON.stringify(apps)) throw changed();
    if (!inspectOnly) for (const { member, observed } of verified) this.saveApp(projectId, member, observed);
    const snapshot = JSON.stringify(selected());
    // Recheck immediately after any asynchronous model probes, before commit.
    return () => {
      available();
      if (JSON.stringify(selected()) !== snapshot) throw changed();
    };
  }

  async link(project, path, { force, optional, workspace, connect }) {
    const projectId = project.project_id;
    const directory = await canonicalLocalDirectory(path);
    if (!directory) {
      if (optional) return this.view(projectId);
      throw new HubError(400, 'PROJECT_DIRECTORY_REQUIRED', '请选择一个已经存在的绝对项目目录。');
    }
    if (connect && directoryKey(path) !== directoryKey(directory)) {
      throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '文件夹实际指向其他位置。请直接选择目标目录后再连接。');
    }
    if (workspace && directoryKey(path) === workspace.directory_key && directoryKey(directory) !== workspace.directory_key) {
      if (optional) return this.view(projectId);
      throw new HubError(409, 'WORKSPACE_DIRECTORY_UNAVAILABLE', '该工作区的原目录已被重定向。');
    }
    const previous = this.binding(projectId);
    if (previous?.directory !== directory) {
      this.store.transaction(() => {
        const running = this.store.db.prepare(`SELECT 1 FROM execution_runs r JOIN handoffs h USING(handoff_id)
          WHERE h.project_id=? AND r.ended_at IS NULL AND r.state IN ('starting','running','closing','waiting_approval') LIMIT 1`).get(projectId);
        if (running) throw new HubError(409, 'PROJECT_RUN_ACTIVE', '当前项目有运行中的事项，结束后再更换目录。');
        const boundary = this.store.db.prepare('SELECT COALESCE(max(rowid), 0) AS n FROM handoffs').get().n;
        this.store.db.prepare(`INSERT INTO project_connections(project_id,directory,after_handoff) VALUES (?,?,?)
          ON CONFLICT(project_id) DO UPDATE SET directory=excluded.directory,after_handoff=excluded.after_handoff`).run(projectId, directory, boundary);
        this.store.db.prepare('DELETE FROM project_app_connections WHERE project_id=?').run(projectId);
        this.workspaces?.rememberProjectDirectory(project, directory);
      });
    } else if (!workspace) {
      this.workspaces?.rememberProjectDirectory(project, directory);
    }

    const members = new Set(this.store.projectMembers(projectId).filter(m=>!this.store.isExcluded(projectId,m)));
    const apps = this.view(projectId).apps.filter(app => members.has(app.member));
    if (connect) {
      // Directory binding and individual authorizations are separate. Failure
      // of one desktop client must not discard the new project or its peers.
      await Promise.all(apps.map(app => this.connectApp(project, directory, app)));
    } else {
      for (const { member, state, nativeProjectId } of apps) {
        if (this.signal?.aborted) break;
        if (state === 'linked' && !(force && (!nativeProjectId ||
          await this.adapters[member]?.shouldRefresh?.({ projectId, nativeProjectId, workspaceDir: directory })))) continue;
        if (state !== 'unbound' && !force) continue;
        await this.linkApp(project, member, directory, { direct: state === 'session_ready' });
      }
    }
    return this.view(projectId);
  }

  async connectApp(project, directory, {member, state, nativeProjectId, directAvailable}) {
    const projectId = project.project_id;
    const params = { projectId, nativeProjectId, workspaceDir:directory, signal:this.signal };
    const grant = this.directoryGrants[member];
    const app = this.adapters[member];
    const stillHere = async () => !this.signal?.aborted && this.binding(projectId)?.directory === directory &&
      await directoryStillMatches(directory) && !this.store.requireProject(projectId, 'user').archived_at;
    try {
      if (!await stillHere()) return;
      if (state === 'linked' && nativeProjectId && !(await app?.shouldRefresh?.(params))) return;
      const direct = Boolean(directAvailable && state !== 'linked' && app?.connectDirect);
      // Codex and Antigravity check the exact directory before opening any native
      // project. DeepSeek first asks its bridge whether it actually needs a grant.
      if (grant && (this.nativeRequired.has(member) || state === 'authorization_required')) {
        const result = await grant(params);
        if (result?.state !== 'granted' || result.directory !== directory) throw new Error('grant');
      }
      if (!await stillHere()) return;
      const observed = await this.linkApp(project,member,directory,{direct});
      if (!this.nativeRequired.has(member) && state !== 'authorization_required' && grant &&
          observed?.state === 'authorization_required' && await stillHere()) {
        const result = await grant(params);
        if (result?.state !== 'granted' || result.directory !== directory) throw new Error('grant');
        if (await stillHere()) await this.linkApp(project,member,directory);
      }
    } catch {
      if (!this.signal?.aborted && this.binding(projectId)?.directory === directory) {
        this.saveApp(projectId,member,{state:'authorization_required', detail:'未能确认此目录的授权。请检查客户端和文件夹后再连接。'});
      }
    }
  }

  async linkApp(project, member, directory, { direct = false } = {}) {
    const adapter = this.adapters[member];
    const open = direct && adapter?.canConnectDirect?.(directory) ? adapter.connectDirect : adapter;
    let result = { state: 'manual', detail: '在原生客户端添加这个目录，再返回此处核对。' };
    if (open) {
      try { result = await open({ projectId: project.project_id, title: project.title, workspaceDir: directory, signal: this.signal }); }
      catch { result = { state: 'unavailable', detail: '客户端入口暂不可用，可以手动关联。' }; }
      if (!LINK_STATES.has(result?.state)) result = { state: 'unavailable', detail: '客户端未返回可确认的关联结果。' };
      if (result.state === 'linked' && (typeof result.nativeProjectId !== 'string' || !result.nativeProjectId.trim())) {
        result = { state: 'manual', detail: '暂未读到客户端的原生项目编号，添加目录后可以再次核对。' };
      }
    }
    if (!this.signal?.aborted) this.saveApp(project.project_id, member, result);
    return result;
  }

  async grantDirectory(projectId, member, expectedDirectory) {
    const project = this.store.requireProject(projectId, 'user', { active: true });
    const grant = ASSISTANTS.includes(member) && this.directoryGrants[member];
    if (!grant) throw new HubError(404, 'DIRECTORY_GRANT_UNSUPPORTED', '这个客户端未开启工作台目录授权。');
    if (this.pending.has(projectId)) throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在处理。');
    const binding = this.binding(projectId);
    if (!binding || expectedDirectory !== binding.directory) {
      throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '请刷新项目关联并确认当前登记目录。');
    }

    const operation = this.grantAndLink(project, member, binding.directory, grant);
    this.pending.set(projectId, operation);
    try { return await operation; } finally { this.pending.delete(projectId); }
  }

  async grantAndLink(project, member, directory, grant) {
    const result = await grant({ projectId: project.project_id, workspaceDir: directory, signal: this.signal });
    if (this.signal?.aborted) throw new HubError(503, 'HUB_SHUTTING_DOWN', '本机 Hub 正在关闭。');
    if (result?.state !== 'granted' || result.directory !== directory) {
      throw new HubError(409, 'DIRECTORY_GRANT_UNCONFIRMED', result?.detail ?? '客户端未确认授权同一个目录。');
    }
    await this.linkApp(project, member, directory);
    return this.view(project.project_id);
  }

  saveApp(projectId, member, { state, detail, nativeProjectId }) {
    this.store.db.prepare(`INSERT INTO project_app_connections(project_id,member,state,detail,native_project_id,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(project_id,member) DO UPDATE SET
      state=excluded.state,detail=excluded.detail,native_project_id=excluded.native_project_id,updated_at=excluded.updated_at`)
      .run(projectId, member, state, typeof detail === 'string' ? detail.slice(0, 240) : null,
        typeof nativeProjectId === 'string' ? nativeProjectId.slice(0, 160) : null, new Date().toISOString());
  }

  async confirm(projectId, member) {
    const project = this.store.requireProject(projectId, 'user', { active: true });
    if (!ASSISTANTS.includes(member)) throw new HubError(404, 'CLIENT_UNKNOWN', '找不到这个客户端。');
    if (this.pending.has(projectId)) throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在处理。');
    const binding = this.binding(projectId);
    if (!binding) throw new HubError(409, 'PROJECT_DIRECTORY_REQUIRED', '先关联本机目录。');
    const direct = this.view(projectId).apps.some(app => app.member===member && app.state==='session_ready');
    const operation = this.linkApp(project, member, binding.directory, {direct}).then(() => this.view(projectId));
    this.pending.set(projectId, operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(projectId);
    }
  }
}

export function createWorkbenchApprovals({ timeoutMs = 120_000 } = {}) {
  const pending = new Map();
  const confirmed = new Map();
  const confirmationLifetime = 600_000;
  const confirmationLimit = 256;

  function request(job, prompt) {
    if (prompt.signal?.aborted) return false;
    if (SCOPED_HUB_TOOLS.has(prompt.verifiedHubTool)) return true;
    return add({
      projectId: job.projectId, taskId: job.taskId, member: job.recipient, runId: job.runId,
      tool: prompt.name || prompt.title, title: prompt.title || prompt.name,
      reason: prompt.reason || null, option: prompt.option,
    }, { ...prompt, timeout: timeoutMs });
  }

  function requestPermission({ action, scope, signal, check, remember, ...job }) {
    if (signal?.aborted) return 'deny';
    if ([...pending.values()].some(({ item }) => item.action === action && item.scope === scope &&
      item.projectId === job.projectId && item.taskId === job.taskId && item.member === job.member)) {
      throw new HubError(409, 'EXECUTION_APPROVAL_PENDING', '这个权限已有请求在等待确认。');
    }
    const title = { list: '列出文件名', read: '读取文件内容', project_write: '修改项目文件', test: '运行测试' }[action];
    return add({ ...job, action, scope, title, tool: action, rememberable: true },
      { signal, check, remember, timeout: Math.min(timeoutMs, 45_000) });
  }

  function requestOperation({ projectId, taskId, member, runId, action, scope, signal, check }) {
    if (signal?.aborted) return false;
    const titles = { terminal_command: '运行终端命令', browser_page: '在浏览器中查看网页', external_write: '写入工作区外的文件' };
    if (!Object.hasOwn(titles, action) || typeof scope !== 'string' || !scope.trim()) {
      throw new HubError(400, 'INVALID_OPERATION_APPROVAL', '请提供有效的操作类型与完整操作内容。');
    }
    return add({ projectId, taskId, member, runId, action, scope, title: titles[action], tool: action, rememberable: false },
      { signal, check, timeout: Math.min(timeoutMs, 90_000) });
  }

  function add(fields, { signal, check, remember, onPromptShown, timeout }) {
    const id = randomUUID();
    const expires = Date.now() + timeout;
    const item = { ...fields, id, expiresAt: new Date(expires).toISOString(), ...(remember && { approvalId: id }) };
    return new Promise((resolve, reject) => {
      function cleanup() {
        if (!pending.delete(id)) return false;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        return true;
      }
      const settle = decision => { if (cleanup()) resolve(remember ? decision : decision === 'allow_once'); };
      const cancel = () => settle('deny');
      const timer = setTimeout(cancel, timeout);
      timer.unref();
      pending.set(id, { item, expires, settle, check, remember });
      signal?.addEventListener('abort', cancel, { once: true });
      try { onPromptShown?.(); } catch (error) { if (cleanup()) reject(error); }
    });
  }

  return {
    request, requestPermission, requestOperation,
    list() {
      const now = Date.now();
      for (const { expires, settle } of pending.values()) {
        if (expires <= now) settle('deny');
      }
      return [...pending.values()].map(({ item }) => item);
    },
    decide(id, value) {
      if (!['allow_once', 'allow_task', 'deny'].includes(value)) throw new HubError(400, 'INVALID_DECISION', '请选择有效的授权决定。');
      const now = Date.now();
      const previous = confirmed.get(id);
      if (previous?.until > now) {
        if (previous.decision !== value) throw new HubError(409, 'APPROVAL_ALREADY_DECIDED', '这条审批已有决定。');
        return { id, decision: previous.decision };
      }
      confirmed.delete(id);
      const entry = pending.get(id);
      if (!entry || entry.expires <= now) {
        entry?.settle('deny');
        throw new HubError(404, 'APPROVAL_EXPIRED', '这条审批已过期或已取消。');
      }
      if (value === 'allow_task' && !entry.remember) throw new HubError(400, 'INVALID_DECISION', '该请求仅支持允许一次或拒绝。');
      if (entry.decision) {
        if (entry.decision.value !== value) throw new HubError(409, 'APPROVAL_ALREADY_DECIDED', '该授权正在确认。');
        return entry.decision.result;
      }
      const complete = () => {
        entry.settle(value);
        confirmed.set(id, { decision: value, until: now + confirmationLifetime });
        if (confirmed.size > confirmationLimit) confirmed.delete(confirmed.keys().next().value);
        return { id, decision: value };
      };
      if (value !== 'deny') {
        try { entry.check?.(); } catch (error) { entry.settle('deny'); throw error; }
        if (value === 'allow_task') {
          const saved = entry.remember(() => {
            if (!pending.has(id) || Date.now() >= entry.expires) {
              throw new HubError(404, 'APPROVAL_EXPIRED', '权限请求已过期或取消。');
            }
          });
          if (saved?.then) {
            const result = saved.then(complete, error => { entry.settle('deny'); throw error; });
            entry.decision = { value, result };
            return result;
          }
        }
      }
      return complete();
    },
  };
}
