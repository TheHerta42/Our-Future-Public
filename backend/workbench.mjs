import { randomUUID } from 'node:crypto';
import { ASSISTANTS, HubError } from './store.mjs';
import { directoryKey } from './runtime/deepseek-native-plugin/directory-grants.js';
import { canonicalLocalDirectory } from './workspaces.mjs';

const LINK_STATES = new Set(['linked', 'session_ready', 'requested', 'manual', 'unavailable', 'authorization_required']);
const SCOPED_HUB_TOOLS = new Set(['claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'finish', 'checkpoint',
  'list_reference_files', 'read_reference_file', 'read_project_file', 'apply_project_patch', 'run_project_test']);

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
    const rows = this.store.db.prepare('SELECT * FROM project_app_connections WHERE project_id=?').all(projectId);
    return {
      projectId,
      directory: binding?.directory ?? null,
      apps: ASSISTANTS.map(member => {
        const row = rows.find(link => link.member === member);
        const state = row?.state ?? 'unbound';
        const nativeProjectId = row?.native_project_id ?? null;
        return { member, state, detail: row?.detail ?? null, nativeProjectId,
          runnable: Boolean(binding && this.memberRunnable(member, row)) };
      }),
    };
  }

  eligible(job) {
    const binding = this.binding(job.project_id);
    if (!binding || !(job.handoff_rowid > binding.after_handoff)) return false;
    const link = this.nativeRequired.has(job.recipient) ? this.store.db.prepare(`
      SELECT state,native_project_id FROM project_app_connections WHERE project_id=? AND member=?`
    ).get(job.project_id, job.recipient) : null;
    return this.memberRunnable(job.recipient, link);
  }

  async associate(projectId, path, { force = false, optional = false } = {}) {
    const project = this.store.requireProject(projectId, 'user', { active: true });
    if (this.pending.has(projectId)) {
      if (optional) return this.pending.get(projectId);
      throw new HubError(409, 'PROJECT_LINK_BUSY', '项目关联正在处理。');
    }
    const workspace = this.store.projectWorkspace(projectId);
    const directory = path ?? workspace?.directory ?? this.binding(projectId)?.directory ?? project.workspace_label;
    const operation = this.link(project, directory, { force, optional, workspace });
    this.pending.set(projectId, operation);
    try { return await operation; } finally { this.pending.delete(projectId); }
  }

  async drain() {
    await Promise.allSettled([...this.pending.values()]);
  }

  async refreshWorkspaceRoutes(projectId) {
    const project = this.store.requireProject(projectId, 'user');
    const binding = this.binding(projectId);
    if (!binding || project.archived_at || this.signal?.aborted) return;
    const selected = this.view(projectId).apps.filter(({ member }) => this.workspaceRoutes[member]?.(binding.directory));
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

  async link(project, path, { force, optional, workspace }) {
    const projectId = project.project_id;
    const directory = await canonicalLocalDirectory(path);
    if (!directory) {
      if (optional) return this.view(projectId);
      throw new HubError(400, 'PROJECT_DIRECTORY_REQUIRED', '请选择一个已经存在的绝对项目目录。');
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

    for (const { member, state, nativeProjectId } of this.view(projectId).apps) {
      if (this.signal?.aborted) break;
      if (state === 'linked' && !(force && (!nativeProjectId ||
        await this.adapters[member]?.shouldRefresh?.({ projectId, nativeProjectId, workspaceDir: directory })))) continue;
      if (state !== 'unbound' && !force) continue;
      await this.linkApp(project, member, directory);
    }
    return this.view(projectId);
  }

  async linkApp(project, member, directory) {
    const open = this.adapters[member];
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
    const operation = this.linkApp(project, member, binding.directory).then(() => this.view(projectId));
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
