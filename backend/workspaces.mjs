import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { HubError } from './store.mjs';
import { directoryKey } from './runtime/deepseek-native-plugin/directory-grants.js';

const NAME_LIMIT = 120;

export async function canonicalLocalDirectory(path) {
  if (typeof path !== 'string' || path.length > 32767 || /[\u0000-\u001f]/.test(path) || !isAbsolute(path)) return null;
  try {
    const resolved = await realpath(path);
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export async function directoryStillMatches(path) {
  const resolved = await canonicalLocalDirectory(path);
  return resolved !== null && directoryKey(path) === directoryKey(resolved);
}

function workspaceName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > NAME_LIMIT || /[\u0000-\u001f]/.test(value)) {
    throw new HubError(400, 'INVALID_WORKSPACE_NAME', '请输入 1 至 120 个字符的工作区名称。');
  }
  return value.trim();
}

export class WorkspaceCatalog {
  constructor(store) {
    this.store = store;
  }

  row(workspaceId) {
    if (typeof workspaceId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(workspaceId)) {
      throw new HubError(400, 'INVALID_WORKSPACE_ID', '请选择已有工作区。');
    }
    const item = this.store.db.prepare('SELECT * FROM saved_workspaces WHERE workspace_id=?').get(workspaceId);
    if (!item) throw new HubError(404, 'WORKSPACE_NOT_FOUND', '找不到这个工作区。');
    return item;
  }

  async present(item) {
    return { workspaceId: item.workspace_id, name: item.name, directory: item.directory,
      available: await directoryStillMatches(item.directory) };
  }

  list() {
    const all = this.store.db.prepare('SELECT * FROM saved_workspaces ORDER BY name, directory').all();
    return Promise.all(all.map(item => this.present(item)));
  }

  registerDirectory(directory, name) {
    const key = directoryKey(directory);
    this.store.db.prepare(`INSERT INTO saved_workspaces(workspace_id,name,directory,directory_key)
      VALUES (?,?,?,?) ON CONFLICT(directory_key) DO NOTHING`).run(randomUUID(), name, directory, key);
    return this.store.db.prepare('SELECT * FROM saved_workspaces WHERE directory_key=?').get(key);
  }

  rememberProjectDirectory(project, directory) {
    const name = project.title.trim().replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, NAME_LIMIT) || directory.slice(0, NAME_LIMIT);
    const item = this.registerDirectory(directory, name);
    this.store.setProjectWorkspace(project.project_id, item.workspace_id);
  }

  async importProjects() {
    const existing = this.store.db.prepare(`SELECT projects.*, c.directory
      FROM projects LEFT JOIN project_connections c USING(project_id)
      LEFT JOIN project_workspaces w USING(project_id)
      WHERE w.workspace_id IS NULL ORDER BY projects.created_at, projects.project_id`).all();
    const directories = await Promise.all(existing.map(project => canonicalLocalDirectory(project.directory ?? project.workspace_label)));
    this.store.transaction(() => {
      for (const [index, directory] of directories.entries()) {
        const project = existing[index];
        if (directory && (!project.directory || directoryKey(project.directory) === directoryKey(directory))) {
          this.rememberProjectDirectory(project, directory);
        }
      }
    });
  }

  async create(body) {
    const name = workspaceName(body?.name);
    const directory = await canonicalLocalDirectory(body?.directory);
    if (!directory) throw new HubError(400, 'WORKSPACE_DIRECTORY_REQUIRED', '请选择一个已经存在的本机目录。');
    return this.present(this.registerDirectory(directory, name));
  }

  async rename(workspaceId, body) {
    if (!body || typeof body !== 'object' || Object.keys(body).some(key => key !== 'name')) {
      throw new HubError(400, 'INVALID_WORKSPACE_UPDATE', '工作区修改仅接受名称。');
    }
    const name = workspaceName(body.name);
    const item = this.row(workspaceId);
    this.store.db.prepare('UPDATE saved_workspaces SET name=? WHERE workspace_id=?').run(name, item.workspace_id);
    return this.present({ ...item, name });
  }

  async projectInput(body) {
    if (body?.workspaceId === undefined) return body;
    const item = this.row(body.workspaceId);
    if (body.workspaceLabel !== undefined && (typeof body.workspaceLabel !== 'string' ||
        directoryKey(body.workspaceLabel) !== item.directory_key)) {
      throw new HubError(409, 'WORKSPACE_DIRECTORY_MISMATCH', '项目目录与选中的工作区不一致。');
    }
    if (!(await directoryStillMatches(item.directory))) {
      throw new HubError(409, 'WORKSPACE_DIRECTORY_UNAVAILABLE', '该工作区的原目录已失效，请选择其他工作区。');
    }
    return { ...body, workspaceLabel: item.directory };
  }
}
