import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { ASSISTANT_NAMES, HubError } from './store.mjs';
import { normalizeRoles } from './workflow.mjs';
import { isDesktopMember } from './desktop-members.mjs';
import { directoryStillMatches } from './workspaces.mjs';
import { listReferenceNames, normalizeReferencePath, readReferenceContent, referencePathAllows, resolveReferencePath } from './task-references.mjs';
import { ProjectOperations } from './project-operations.mjs';
import { runApprovedLocalOperation } from './approved-local-operation.mjs';
import { sensitivePaths } from './operator-tools.mjs';
import { isWorkflowAssistanceHandoff } from './workflow-assistance.mjs';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS task_execution_permissions (
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, executor TEXT, initial_request TEXT, managed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project_id,task_id), FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id)
  );
  CREATE TABLE IF NOT EXISTS task_execution_grants (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, member TEXT NOT NULL,
    kind TEXT NOT NULL, scope TEXT NOT NULL, access TEXT NOT NULL, path TEXT NOT NULL, meta TEXT NOT NULL,
    UNIQUE(project_id,task_id,member,kind,scope,access,path,meta),
    FOREIGN KEY(project_id,task_id) REFERENCES tasks(project_id,task_id)
  );`;

const PROJECT_ACTIONS = new Set(['project_write', 'test']);
const DEFAULT_GRANTS = { references: [], projectWrite: false, testIds: [] };
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const within = (base, path) => {
  const location = relative(base, path);
  return !isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`);
};
const denied = (code, message) => new HubError(403, code, message);
const invalid = message => new HubError(400, 'INVALID_EXECUTION_PERMISSIONS', message);

function normalizeInput(value = DEFAULT_GRANTS) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key =>
    !['references', 'projectWrite', 'testIds', 'executor', 'workspaceToolPolicy'].includes(key))) throw invalid('执行权限设置格式无效。');
  const { references = [], projectWrite = false, testIds = [], executor, workspaceToolPolicy } = value;
  if (workspaceToolPolicy !== undefined && !['workspace', 'ask'].includes(workspaceToolPolicy)) throw invalid('工作区操作策略无效。');
  if (!Array.isArray(references) || references.length > 60 || !Array.isArray(testIds) || testIds.length > 60 ||
      testIds.some(id => typeof id !== 'string' || !id || id.length > 1024) || typeof projectWrite !== 'boolean' ||
      (executor !== undefined && !Object.hasOwn(ASSISTANT_NAMES, executor))) throw invalid('请选择有效的执行权限。');
  const entries = references.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key =>
      !['path', 'kind', 'access', 'member'].includes(key)) || !['list', 'read'].includes(item.access) ||
      !['file', 'directory'].includes(item.kind) || (item.kind === 'file' && item.access !== 'read') ||
      !Object.hasOwn(ASSISTANT_NAMES, item.member)) throw invalid('请选择文件或目录、权限及对应助手。');
    return { path: normalizeReferencePath(item.path), kind: item.kind, access: item.access, member: item.member };
  });
  return { references: entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    projectWrite, testIds: [...new Set(testIds)].sort(), ...(executor !== undefined && { executor }),
    ...(workspaceToolPolicy !== undefined && { workspaceToolPolicy }) };
}

function visibleGrant(row) {
  const { id, member, kind, scope, path, access, meta } = row;
  return { id, member, kind, ...(access && { access }), ...(path && { path }),
    ...(kind === 'test' && { testId: scope, label: JSON.parse(meta).label }) };
}

const workBuddyWorkflowPermissionConflict = () => new HubError(409, 'WORKBUDDY_WORKFLOW_MANAGED',
  '请先将 WorkBuddy 岗位改派给支持执行授权的助手，再为事项添加授权或审批策略。');
const workBuddyDailyPermissionConflict = () => new HubError(409, 'WORKBUDDY_DAILY_MANAGED',
  '请选择支持执行授权或逐次审批的助手，再启用本事项的执行权限。');
const needsManagedWorkflow = input => Boolean(input.references.length || input.projectWrite || input.testIds.length ||
  input.workspaceToolPolicy === 'ask');

export class TaskPermissions {
  constructor({ store, execution, connections, approvals, protectedPaths, testLauncher, localRuntime }) {
    Object.assign(this, { store, execution, connections, approvals, localRuntime });
    this.db = store.db;
    this.db.exec(SCHEMA);
    if (!this.db.prepare('PRAGMA table_info(task_execution_permissions)').all().some(column => column.name === 'managed')) {
      this.db.exec(`ALTER TABLE task_execution_permissions ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
        UPDATE task_execution_permissions SET managed=1 WHERE EXISTS (SELECT 1 FROM task_execution_grants g
          WHERE g.project_id=task_execution_permissions.project_id AND g.task_id=task_execution_permissions.task_id);`);
    }
    this.protectedPaths = sensitivePaths(protectedPaths, localRuntime?.sandboxHome);
    this.projectOperations = new ProjectOperations({ protectedPaths: this.protectedPaths, launchTest: testLauncher });
    if (!this.db.prepare('PRAGMA table_info(task_execution_permissions)').all().some(column => column.name === 'workspace_policy')) {
      this.db.exec("ALTER TABLE task_execution_permissions ADD COLUMN workspace_policy TEXT NOT NULL DEFAULT 'workspace'");
    }
    if (!this.db.prepare('PRAGMA table_info(task_execution_permissions)').all().some(column => column.name === 'executor_restricted')) {
      // Older rows tracked all grants together. Preserve restrictions when grants were removed and no scope history remains.
      this.store.transaction(() => this.db.exec(`ALTER TABLE task_execution_permissions ADD COLUMN executor_restricted INTEGER NOT NULL DEFAULT 0;
        UPDATE task_execution_permissions AS p SET executor_restricted=1 WHERE
          json_extract(p.initial_request,'$.projectWrite')=1 OR json_array_length(p.initial_request,'$.testIds')>0 OR
          EXISTS (SELECT 1 FROM task_execution_grants g WHERE g.project_id=p.project_id AND g.task_id=p.task_id AND g.kind IN ('project_write','test')) OR
          (p.managed=1 AND COALESCE(json_array_length(p.initial_request,'$.references'),0)=0 AND
           NOT EXISTS (SELECT 1 FROM task_execution_grants g WHERE g.project_id=p.project_id AND g.task_id=p.task_id));`));
    }
    this.operations = new Map();
  }

  directory(projectId) {
    return this.connections.binding(projectId)?.directory ?? this.store.projectWorkspace(projectId)?.directory ?? null;
  }

  async requireDirectory(projectId) {
    const directory = this.directory(projectId);
    if (!directory || !(await directoryStillMatches(directory))) {
      throw new HubError(409, 'PROJECT_DIRECTORY_REQUIRED', '请先为项目关联可用的本地工作目录。');
    }
    return directory;
  }

  async catalog(projectId) {
    this.store.requireProject(projectId, 'user');
    const directory = this.directory(projectId);
    if (!directory || !(await directoryStillMatches(directory))) return [];
    return (await this.projectOperations.catalog(directory)).map(({ id, label }) => ({ id, label }));
  }

  config(projectId, taskId) {
    return this.db.prepare('SELECT * FROM task_execution_permissions WHERE project_id=? AND task_id=?').get(projectId, taskId);
  }

  requiresManagedRuntime(projectId, taskId) {
    return this.config(projectId, taskId)?.managed === 1;
  }

  executor(projectId, taskId) {
    const workflow = this.execution.workflow(projectId, taskId);
    return workflow ? this.execution.workflowContext(workflow).roles.execute :
      this.config(projectId, taskId)?.executor ?? null;
  }

  rows(projectId, taskId, member = null) {
    return this.db.prepare(`SELECT * FROM task_execution_grants WHERE project_id=? AND task_id=?
      AND (? IS NULL OR member=?) ORDER BY rowid`).all(projectId, taskId, member, member);
  }

  snapshot(projectId, taskId) {
    this.store.requireTask(projectId, taskId, 'user');
    return { grants: this.rows(projectId, taskId).map(visibleGrant), executor: this.executor(projectId, taskId),
      workspaceToolPolicy: this.workspacePolicy(projectId, taskId) };
  }

  workspacePolicy(projectId, taskId) {
    return this.config(projectId, taskId)?.workspace_policy ?? 'workspace';
  }

  verifyReference(path, list = false) {
    const target = pathKey(path);
    if (this.protectedPaths.some(protectedPath => within(protectedPath, target) || (list && within(target, protectedPath)))) {
      throw denied('REFERENCE_SCOPE_FORBIDDEN', '该位置包含 Hub 的运行数据，请选择具体的其他参考目录或文件。');
    }
  }

  async prepare(projectId, input, executor) {
    if ((isDesktopMember(executor) && (input.projectWrite || input.testIds.length)) ||
        input.references.some(reference => isDesktopMember(reference.member))) {
      throw invalid('桌面助手仅接收工作台交办的文本，文件和测试权限需授予支持执行权限的助手。');
    }
    if (executor && (input.executor || input.projectWrite || input.testIds.length)) {
      this.store.requireProject(projectId, executor, { active: true });
    }
    const grants = await Promise.all(input.references.map(async ({ path, kind, access, member }) => {
      this.store.requireProject(projectId, member, { active: true });
      this.verifyReference(path, kind === 'directory');
      const selected = await resolveReferencePath(path, { kind });
      this.verifyReference(selected.path, kind === 'directory');
      return { ...selected, access, member };
    }));
    let directory;
    if (input.projectWrite || input.testIds.length) {
      if (!executor) throw invalid('请先选择负责修改项目文件或运行测试的执行者。');
      directory = await this.requireDirectory(projectId);
      if (input.projectWrite) grants.push({ member: executor, kind: 'project_write', path: directory });
      if (input.testIds.length) {
        const available = await this.projectOperations.catalog(directory);
        for (const id of input.testIds) {
          const test = available.find(item => item.id === id);
          if (!test) throw invalid('选中的测试已不在当前项目的可运行列表中，请刷新后重新选择。');
          grants.push({ member: executor, kind: 'test', path: directory, scope: id, meta: test });
        }
      }
    }
    return { grants, directory };
  }

  saveGrant(projectId, taskId, { member, kind, scope = '', access = '', path, meta = {} }) {
    if (isDesktopMember(member)) throw invalid('桌面助手不能接受文件或测试权限。');
    if (this.hasWorkBuddyWorkflow(projectId, taskId)) throw workBuddyWorkflowPermissionConflict();
    this.db.prepare(`INSERT INTO task_execution_permissions(project_id,task_id,managed,executor_restricted) VALUES (?,?,1,?)
      ON CONFLICT(project_id,task_id) DO UPDATE SET managed=1,
      executor_restricted=MAX(executor_restricted,excluded.executor_restricted)`).run(projectId, taskId, Number(PROJECT_ACTIONS.has(kind)));
    if (kind === 'test') this.db.prepare(`DELETE FROM task_execution_grants WHERE project_id=? AND task_id=?
      AND member=? AND kind='test' AND scope=? AND path=? AND meta<>?`)
      .run(projectId, taskId, member, scope, path, JSON.stringify(meta));
    this.db.prepare(`INSERT OR IGNORE INTO task_execution_grants(id,project_id,task_id,member,kind,scope,access,path,meta)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(randomUUID(), projectId, taskId, member, kind, scope, access, path, JSON.stringify(meta));
  }

  checkDirectory(projectId, directory) {
    if (directory && directory !== this.directory(projectId)) {
      throw new HubError(409, 'PROJECT_DIRECTORY_CHANGED', '项目工作目录已更换，请重新选择执行权限。');
    }
  }

  async prepareCreation(projectId, task) {
    const input = normalizeInput(task.executionPermissions);
    const workflow = task.workflow;
    if (workflow !== undefined && input.executor) throw invalid('工作流执行者由执行岗位决定。');
    const request = JSON.stringify(input);
    const existing = typeof task.taskId === 'string' &&
      this.store.db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND task_id=?').get(projectId, task.taskId);
    const verifyExisting = () => {
      if ((this.config(projectId, task.taskId)?.initial_request ?? JSON.stringify(DEFAULT_GRANTS)) !== request) {
        throw new HubError(409, 'TASK_CONFLICT', '该事项 ID 已用其他权限设置创建。');
      }
    };
    if (existing) return verifyExisting;
    // Only resolve the permission form here. The actual workflow launch checks the live pairing.
    const roles = workflow === undefined ? null : normalizeRoles(workflow?.roles, { allowWorkBuddy: true });
    if (roles && Object.values(roles).some(isDesktopMember) && needsManagedWorkflow(input)) {
      throw workBuddyWorkflowPermissionConflict();
    }
    if (!roles && needsManagedWorkflow(input) && (isDesktopMember(task.currentOwner) || isDesktopMember(input.executor) ||
        (Array.isArray(task.launchMembers) && task.launchMembers.some(isDesktopMember)))) {
      throw workBuddyDailyPermissionConflict();
    }
    if (!roles && isDesktopMember(input.executor)) this.store.requireDesktopPairing(projectId, input.executor);
    const executor = roles ? roles.execute :
      input.executor ?? (Array.isArray(task.launchMembers) && task.launchMembers.length === 1 ? task.launchMembers[0] : null);
    const { grants, directory } = await this.prepare(projectId, input, executor);
    return ({ existing: alreadyCreated }) => {
      if (alreadyCreated) return verifyExisting();
      this.checkDirectory(projectId, directory);
      this.db.prepare('INSERT INTO task_execution_permissions(project_id,task_id,executor,initial_request,workspace_policy) VALUES (?,?,?,?,?)')
        .run(projectId, task.taskId, workflow === undefined ? executor : null, request, input.workspaceToolPolicy ?? 'workspace');
      for (const grant of grants) this.saveGrant(projectId, task.taskId, grant);
    };
  }

  async append(projectId, taskId, body) {
    const { executionPermissionHandoff, executionPermissionConfirmation, ...fields } = body;
    this.store.requireTask(projectId, taskId, 'user', { active: true });
    const input = normalizeInput(fields);
    this.requireCompatibleWorkflow(projectId, taskId, input);
    const previous = this.executor(projectId, taskId);
    if (input.executor && (input.references.length || input.testIds.length || input.projectWrite || this.execution.workflow(projectId, taskId))) {
      throw invalid('请单独变更日常事项的执行者。');
    }
    if (!input.executor && (executionPermissionHandoff !== undefined || executionPermissionConfirmation !== undefined)) {
      throw invalid('请先选择新执行者。');
    }
    const { grants, directory } = await this.prepare(projectId, input, input.executor ?? previous);
    return this.store.transaction(() => {
      this.store.requireTask(projectId, taskId, 'user', { active: true });
      this.requireCompatibleWorkflow(projectId, taskId, input);
      if (this.executor(projectId, taskId) !== previous || (input.executor && this.execution.workflow(projectId, taskId))) {
        throw new HubError(409, 'EXECUTOR_CHANGED', '执行者已变化，请刷新后重新授权。');
      }
      this.checkDirectory(projectId, directory);
      if (input.executor && input.executor !== previous) {
        this.transfer(projectId, taskId, previous, input.executor, executionPermissionHandoff, executionPermissionConfirmation);
        this.setDailyExecutor(projectId, taskId, input.executor);
      }
      for (const grant of grants) this.saveGrant(projectId, taskId, grant);
      if (input.workspaceToolPolicy) {
        this.db.prepare(`INSERT INTO task_execution_permissions(project_id,task_id,workspace_policy) VALUES (?,?,?)
          ON CONFLICT(project_id,task_id) DO UPDATE SET workspace_policy=excluded.workspace_policy`).run(projectId, taskId, input.workspaceToolPolicy);
      }
      return this.snapshot(projectId, taskId);
    });
  }

  hasWorkBuddyWorkflow(projectId, taskId) {
    const workflow = this.execution.workflow(projectId, taskId);
    return Boolean(workflow && !['completed', 'cancelled'].includes(workflow.status) &&
      Object.values(JSON.parse(workflow.roles)).some(isDesktopMember));
  }

  requireCompatibleWorkflow(projectId, taskId, input) {
    if (needsManagedWorkflow(input) && this.hasWorkBuddyWorkflow(projectId, taskId)) {
      throw workBuddyWorkflowPermissionConflict();
    }
  }

  revoke(projectId, taskId, id) {
    this.store.requireTask(projectId, taskId, 'user', { active: true });
    this.db.prepare('DELETE FROM task_execution_grants WHERE project_id=? AND task_id=? AND id=?').run(projectId, taskId, id);
    return this.snapshot(projectId, taskId);
  }

  setDailyExecutor(projectId, taskId, member) {
    this.db.prepare(`INSERT INTO task_execution_permissions(project_id,task_id,executor) VALUES (?,?,?)
      ON CONFLICT(project_id,task_id) DO UPDATE SET executor=excluded.executor`).run(projectId, taskId, member);
  }

  transfer(projectId, taskId, from, member, decision, confirmation) {
    this.store.requireProject(projectId, member, { active: true });
    if (decision !== undefined && !['grant', 'without'].includes(decision)) throw invalid('请选择是否移交执行权限。');
    if (!from || from === member) return;
    const currentDirectory = this.directory(projectId);
    const previous = this.rows(projectId, taskId, from).filter(row => PROJECT_ACTIONS.has(row.kind));
    const missing = previous.filter(row => row.path === currentDirectory);
    const preview = createHash('sha256').update(JSON.stringify([projectId, taskId, from, member, missing.map(row => row.id)]))
      .digest('hex');
    if (missing.length && (decision === undefined || confirmation !== preview)) {
      throw new HubError(409, 'EXECUTOR_PERMISSION_HANDOFF', '请确认新执行者能否使用原执行者的修改与测试权限。', {
        member, confirmation: preview, projectWrite: missing.some(row => row.kind === 'project_write'),
        testIds: [...new Set(missing.filter(row => row.kind === 'test').map(row => row.scope))],
        tests: missing.filter(row => row.kind === 'test').map(row => ({ id: row.scope, label: JSON.parse(row.meta).label })),
      });
    }
    this.db.prepare(`DELETE FROM task_execution_grants WHERE project_id=? AND task_id=? AND member=?
      AND kind IN ('project_write','test')`).run(projectId, taskId, from);
    if (decision === 'grant') for (const row of missing) this.saveGrant(projectId, taskId, { ...row, member, meta: JSON.parse(row.meta) });
  }

  beforeRoleChange(task, member, body, { daily = false, previousRecipient } = {}) {
    const { project_id: projectId, task_id: taskId } = task;
    const previous = this.executor(projectId, taskId);
    if (daily && previousRecipient !== previous) return;
    this.transfer(projectId, taskId, previous, member, body.executionPermissionHandoff, body.executionPermissionConfirmation);
    if (daily) this.setDailyExecutor(projectId, taskId, member);
  }

  claim(projectId, member, body, action) {
    const item = this.execution.getHandoff(projectId, body.handoffId);
    this.execution.ensureRecipient(projectId, member, item);
    const claimed = this.execution.validClaim(item, member, body);
    const task = this.store.requireTask(projectId, item.task_id, member, { active: true });
    if (item.kind !== 'assignment' || claimed.state !== 'active' || item.status !== 'claimed' ||
        task.input_version !== item.input_version || ['paused', 'pause_requested', 'cancelled', 'completed'].includes(task.status)) {
      throw denied('EXECUTION_CLAIM_CLOSED', '当前接棒已暂停、结束或换版。');
    }
    this.store.delegation?.guardAction(item.handoff_id, action);
    const workflow = this.execution.workflow(projectId, item.task_id);
    // Grants are normally keyed by member. In a team, the same member can
    // simultaneously hold a read-only specialty and a separate editor seat.
    // Resolve the seat from the authenticated handoff, never from tool input.
    const inTeam = item.session_scope?.startsWith('team:') === true;
    const coordinator = inTeam && item.purpose === 'daily' &&
      this.db.prepare('SELECT coordinator FROM team_assignments JOIN team_batches USING(batch_id) WHERE handoff_id=? AND member=? AND read_only=0')
        .get(item.handoff_id, member)?.coordinator === 1;
    const delegated=this.store.delegation?.access(item.handoff_id);
    const teamReadOnly = inTeam && !coordinator || ['text','read'].includes(delegated);
    if (teamReadOnly && action && action !== 'project_read') {
      throw denied('TEAM_READ_ONLY', '此岗位只允许读取已授权资料、提交成果和回执。');
    }
    if (action && action !== 'project_read' && workflow && isWorkflowAssistanceHandoff(this.store, item)) {
      throw denied('EXECUTOR_REQUIRED', '这是一条只分析问题的咨询交办。请通过正式交办执行项目变更。');
    }
    const executor = this.executor(projectId, item.task_id);
    // The original execute role still owns any surviving grants after a
    // workflow ends. A different coordinator never inherits those grants.
    const afterWorkflow = coordinator && ['completed', 'cancelled'].includes(workflow?.status);
    const isExecutor = !teamReadOnly && executor === member && (afterWorkflow || (workflow ?
      item.purpose === 'workflow' && item.step === 'execute' && workflow.step === 'execute' && workflow.status === 'active' :
      item.purpose === 'daily' && task.mode === 'daily'));
    const restricted = this.config(projectId, item.task_id)?.executor_restricted === 1;
    if (restricted && (PROJECT_ACTIONS.has(action) || action === 'run_terminal_command' || action === 'write_external_file')) {
      if (!isExecutor) throw denied('EXECUTOR_REQUIRED', '此事项设置了专门的修改与测试授权，仅限当前执行者。');
      if (action === 'run_terminal_command' && !this.rows(projectId, item.task_id, member).some(grant =>
        grant.kind === 'project_write' && grant.path === this.directory(projectId))) {
        throw denied('PROJECT_WRITE_GRANT_REQUIRED', '通用终端可以修改文件。请先在事项执行权限中授予当前执行者项目写入权限。');
      }
    }
    return { item, executor, isExecutor, taskId: item.task_id, ...(teamReadOnly && { teamReadOnly }) };
  }

  context(projectId, member, body, supportsExternal = true) {
    if (!body.claimId) return undefined;
    let scope;
    try { scope = this.claim(projectId, member, body); } catch (error) {
      if (error instanceof HubError) return undefined;
      throw error;
    }
    const { taskId, executor, isExecutor } = scope;
    const grants = this.rows(projectId, taskId, member).filter(row => !PROJECT_ACTIONS.has(row.kind) ||
      (isExecutor && row.path === this.directory(projectId)));
    return { executor, isExecutor, ...(scope.teamReadOnly && { teamReadOnly: true }), grants: supportsExternal ? grants.map(visibleGrant) : [],
      workspaceToolPolicy: this.workspacePolicy(projectId, taskId), directory: this.directory(projectId) };
  }

  async reference(projectId, member, body, operation, signal, supportsExternal = true) {
    const active = () => this.claim(projectId, member, body, 'project_read');
    const { taskId } = active();
    const path = normalizeReferencePath(body.path);
    const directory = this.directory(projectId);
    if (directory && within(pathKey(directory), pathKey(path))) {
      this.verifyReference(path);
      await this.requireDirectory(projectId);
      const grant = { path: directory, kind: 'directory', operation: 'read' };
      const result = await (operation === 'list' ? listReferenceNames : readReferenceContent)(grant, path, {
        blockedPaths: operation === 'list' ? this.protectedPaths.filter(root => !within(pathKey(path), root)) : this.protectedPaths,
      });
      active();
      this.checkDirectory(projectId, directory);
      if (signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '本次执行已结束。');
      if (operation === 'list') result.names = result.names.filter(name => !this.protectedPaths.some(root => within(root, pathKey(resolve(path, name)))));
      return result;
    }
    if (!supportsExternal) throw denied('REFERENCE_SCOPE_FORBIDDEN', '这个客户端只能通过工作台读取已绑定工作区内的资料。');
    this.verifyReference(path, operation === 'list');
    const findGrant = () => this.rows(projectId, taskId, member).find(row =>
      row.access && referencePathAllows({ ...row, operation: row.access }, operation, path));
    if (active().teamReadOnly && !findGrant()) {
      throw denied('TEAM_READ_ONLY', '该资料尚未授权给本岗。请在事项授权中添加可读资料后再交办。');
    }
    const requested = { member, path, kind: operation === 'list' ? 'directory' : 'file', access: operation };
    const canonicalGrant = async () => {
      const reference = await resolveReferencePath(path, { kind: requested.kind });
      this.verifyReference(reference.path, requested.kind === 'directory');
      return { ...requested, ...reference };
    };
    const once = await this.requireGrant({ projectId, taskId, member, body, operation, signal,
      requested, active, findGrant, canonicalGrant });
    active();
    const grant = findGrant() ?? once;
    if (!grant || signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '该授权已撤回或本次执行已结束。');
    const resolvedGrant = { ...grant, operation: grant.access };
    const result = await (operation === 'list' ? listReferenceNames : readReferenceContent)(resolvedGrant, path,
      { blockedPaths: this.protectedPaths });
    active();
    if ((!once && !findGrant()) || signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '该授权已撤回或本次执行已结束。');
    return result;
  }

  async requireGrant({ projectId, taskId, member, body, operation, signal, requested, active, findGrant, canonicalGrant }) {
    if (signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '本次执行已结束。');
    if (findGrant()) return null;
    const answer = await this.approvals.requestPermission({ projectId, taskId, member, runId: body.runId,
      action: operation, scope: requested.kind === 'test' ? requested.meta.label : requested.path, signal,
      check: active, remember: canonicalGrant ? async ensurePending => {
        const grant = await canonicalGrant();
        ensurePending();
        active();
        if (signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '本次执行已结束。');
        this.store.transaction(() => this.saveGrant(projectId, taskId, grant));
      } : () => this.store.transaction(() => this.saveGrant(projectId, taskId, requested)),
    });
    if (answer === 'allow_once') return canonicalGrant ? canonicalGrant() : requested;
    if (answer === 'allow_task') return null;
    throw denied('EXECUTION_PERMISSION_DENIED', '操作者拒绝了此权限，或确认已超时。');
  }

  async project(projectId, member, body, operation, signal) {
    const startedAt = Date.now();
    const action = { test: 'test', patch: 'project_write', edit: 'project_write', read: 'project_read' }[operation];
    const { taskId, item } = this.claim(projectId, member, body, action);
    const directory = await this.requireDirectory(projectId);
    if (operation === 'patch' && body.changes?.length === 1) {
      const change = body.changes[0];
      const lexical = resolve(directory, change.path);
      // Use the actual target for the decision, including an alias that leads outside.
      const canonical = await realpath(lexical).catch(async error => {
        if (error.code !== 'ENOENT') throw error;
        const parent = await realpath(dirname(lexical)).catch(() => null);
        return parent ? join(parent, basename(lexical)) : lexical;
      });
      if (!within(pathKey(directory), pathKey(canonical))) {
        return this.localOperation(projectId, member, { ...body, ...change, path: canonical }, 'write_external_file', signal);
      }
      body = { ...body, changes: [{ ...change, path: relative(directory, canonical) }] };
    }
    const active = () => this.claim(projectId, member, body, action);
    active();
    const findGrant = () => this.rows(projectId, taskId, member).find(row => row.kind === action && row.path === directory &&
      (action !== 'test' || row.scope === body.testId)) || (!this.config(projectId, taskId)?.executor_restricted && { workspace: true });
    const context = () => {
      active();
      this.checkDirectory(projectId, directory);
      if (signal?.aborted) throw denied('EXECUTION_PERMISSION_REVOKED', '本次执行已结束。');
    };
    const guarded = once => {
      context();
      if (!findGrant() && !once) throw denied('EXECUTION_PERMISSION_REVOKED', '该授权已撤回或本次执行已结束。');
    };
    if (operation === 'read') {
      context();
      const result = await this.projectOperations.readProjectFile(directory, { path: body.path });
      context();
      return result;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(body.requestId)) throw invalid('请提供有效的操作请求 ID。');
    const kind = `project:${operation}`;
    const id = JSON.stringify([projectId, member, body.requestId]);
    const payload = { taskId, ...body };
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const running = this.operations.get(id);
    if (running) {
      if (running.digest !== digest || running.kind !== kind) throw new HubError(409, 'REQUEST_ID_CONFLICT', '该请求 ID 已用于另一项操作。');
      return running.promise;
    }
    try {
      this.store.operationReceipt(projectId, member, body.requestId);
      const receipt = this.store.operation(projectId, member, body.requestId, kind, payload, () => {
        throw new HubError(409, 'REQUEST_ID_CONFLICT', '该请求 ID 已用于另一项操作。');
      });
      if (operation !== 'edit' || !receipt.prepared) return receipt;
    } catch (error) {
      if (error.code !== 'OPERATION_NOT_FOUND') throw error;
    }
    const promise = this.performProject({ projectId, taskId, item, member, body, operation, action, kind,
      payload, signal, directory, findGrant, context, guarded, startedAt });
    this.operations.set(id, { digest, kind, promise });
    try { return await promise; } finally { this.operations.delete(id); }
  }

  localOperation(projectId, member, body, tool, signal) {
    return runApprovedLocalOperation(this, projectId, member, body, tool, signal);
  }

  recordToolBlock(item, member, tool, reason) {
    const name = String(tool ?? '工具').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 100);
    const explanation = String(reason || '当前通道未提供此操作。').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
    const summary = name + ' 受阻 · ' + explanation;
    const previous = this.db.prepare(`SELECT event_id FROM timeline_events
      WHERE handoff_id=? AND sender=? AND status='tool_blocked' AND summary=?
        AND event_id > COALESCE((SELECT MAX(event_id) FROM timeline_events WHERE handoff_id=? AND status='dispatch_requeued'),0)
      LIMIT 1`).get(item.handoff_id, member, summary, item.handoff_id);
    if (previous) return { eventId: String(previous.event_id), reported: true };
    const eventId = this.store.addTimeline({ projectId: item.project_id, taskId: item.task_id, handoffId: item.handoff_id,
      sender: member, inputVersion: item.input_version, kind: 'status', status: 'tool_blocked', activityPhase: 'waiting', summary });
    return { eventId, reported: eventId !== null };
  }

  editProjectText({ projectId, taskId, item, member, body, kind, payload, directory, authorize }) {
    const { requestId, oldText, newText, baseSha256 } = body;
    if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string' || oldText === newText ||
        ![oldText, newText].every(text => text.isWellFormed() && !text.includes('\0')) ||
        (baseSha256 !== undefined && !/^[a-f0-9]{64}$/.test(baseSha256))) {
      throw new HubError(400, 'INVALID_PROJECT_EDIT', '请提供非空的原文和不同的替换文本。可选的原版 SHA-256 须为 64 位小写十六进制。');
    }
    const file = this.projectOperations.readProjectFile(directory, { path: body.path });
    let change;
    const prepare = () => {
      if (baseSha256 !== undefined && baseSha256 !== file.sha256) {
        throw new HubError(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。');
      }
      const start = file.text.indexOf(oldText);
      if (start < 0 || file.text.indexOf(oldText, start + 1) >= 0) {
        throw new HubError(409, 'PROJECT_EDIT_MATCH', '原文须在文件中恰好出现一次。请核对原文，或提供更长的上下文。');
      }
      const content = file.text.slice(0, start) + newText + file.text.slice(start + oldText.length);
      change = { path: file.path, baseSha256: file.sha256, content };
      return { prepared: true, before: file.sha256, after: createHash('sha256').update(content).digest('hex') };
    };
    // Recording the two digests before the filesystem write also protects a retry after a Hub restart.
    const intent = this.store.operation(projectId, member, requestId, kind, payload, prepare);
    if (!intent.prepared) return intent;
    authorize();
    if (file.sha256 === intent.before) {
      if (!change) prepare();
      this.projectOperations.applyPatch(directory, { changes: [change], authorize });
    } else if (file.sha256 !== intent.after) {
      throw new HubError(409, 'PROJECT_FILE_CHANGED', '项目文件已发生变化，请重新读取后再试。');
    }
    const result = { files: [{ path: file.path, sha256: intent.after }] };
    this.store.transaction(() => {
      this.db.prepare('UPDATE operations SET response=? WHERE project_id=? AND actor=? AND request_id=? AND kind=?')
        .run(JSON.stringify(result), projectId, member, requestId, kind);
      this.store.addTimeline({ projectId, taskId, handoffId: item.handoff_id, sender: member,
        summary: '已局部修改项目文件 ' + file.path, kind: 'message', status: 'tool_operation', inputVersion: item.input_version });
    });
    return result;
  }

  async performProject({ projectId, taskId, item, member, body, operation, action, kind, payload, signal,
    directory, findGrant, context, guarded, startedAt }) {
    let test;
    if (action === 'test') {
      const grant = findGrant();
      test = grant?.meta ? JSON.parse(grant.meta) : (await this.projectOperations.catalog(directory)).find(entry => entry.id === body.testId);
      if (!test) throw invalid('此测试不在项目可运行列表中。');
    }
    const requested = { member, kind: action, path: directory, ...(test && { scope: test.id, meta: test }) };
    const once = await this.requireGrant({ projectId, taskId, member, body, operation: action, signal,
      requested, active: context, findGrant });
    const authorize = () => guarded(once);
    authorize();
    if (operation === 'edit') {
      return this.editProjectText({ projectId, taskId, item, member, body, kind, payload, directory, authorize });
    }
    // The DeepSeek ACP client times out after 60 seconds, including any approval wait.
    const timeoutMs = member === 'deepseek' ? Math.max(1_000, 55_000 - (Date.now() - startedAt)) : undefined;
    const result = operation === 'patch' ? await this.projectOperations.applyPatch(directory, { changes: body.changes, authorize }) :
      await this.projectOperations.runTest(directory, { testId: test.id, fingerprint: test.fingerprint, authorize, signal,
        timeoutMs });
    return this.store.operation(projectId, member, body.requestId, kind, payload, () => {
      const summary = operation === 'patch' ? `应用项目补丁，修改 ${result.files.length} 个文件：${result.files.map(file => file.path).join('、')}` :
        `运行测试 ${test.label}，${result.passed ? '通过' : '未通过'}`;
      this.store.addTimeline({ projectId, taskId, handoffId: item.handoff_id, sender: member, summary,
        kind: 'message', status: 'tool_operation', inputVersion: item.input_version });
      return result;
    });
  }
}
