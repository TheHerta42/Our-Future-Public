import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GEMINI_TASK_TOOLS, HUB_RECEIPT_TOOLS, HUB_PERMISSION_TOOLS } from './deepseek-native-plugin/hub-tool-names.js';

export const antigravityProjectsDir = join(homedir(), '.gemini', 'config', 'projects');
export const antigravityProjectId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const antigravityHubTools = Object.freeze(['request_collaboration', ...HUB_RECEIPT_TOOLS, ...HUB_PERMISSION_TOOLS, ...GEMINI_TASK_TOOLS]);
const defaultMcpServerName = 'our-future-hub';
const mcpServerIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const directoryKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const invalidDesktopFolderUri = uri => process.platform === 'win32' &&
  typeof uri === 'string' && /^file:\/\/[a-z]:(?:\/|$)/i.test(uri);

export async function canonicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  try {
    const canonical = await realpath(path);
    return (await stat(canonical)).isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

async function resourceDirectory(uri) {
  try {
    return await canonicalDirectory(fileURLToPath(uri));
  } catch {
    return null;
  }
}

async function readProject(projectsDir, nativeProjectId) {
  if (!antigravityProjectId.test(nativeProjectId)) return null;
  const filename = join(projectsDir, `${nativeProjectId}.json`);
  try {
    if (!(await lstat(filename)).isFile()) return null;
    const project = JSON.parse((await readFile(filename, 'utf8')).replace(/^\uFEFF/, ''));
    const resources = project?.projectResources?.resources;
    if (project?.id?.toLowerCase() !== nativeProjectId.toLowerCase() || project.isWorkspaceOnly === true ||
        !Array.isArray(resources) || !resources.length) return null;
    const uris = resources.map(resource => resource?.folderUri);
    const allowed = project.permissionGrants?.permissionGrants?.allow;
    return {
      id: project.id,
      name: project.name,
      invalidDesktopFolderUri: uris.some(invalidDesktopFolderUri),
      directories: await Promise.all(uris.map(resourceDirectory)),
      allowed: Array.isArray(allowed) ? allowed : [],
    };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}

function matchesExactly(project, key) {
  return project?.directories.every(directory => directory && directoryKey(directory) === key) === true;
}

export async function verifyAntigravityProject({ projectsDir = antigravityProjectsDir, nativeProjectId, workspaceDir,
  requireProjectMcpGrants = false, mcpServerName = defaultMcpServerName }) {
  const workspace = await canonicalDirectory(workspaceDir);
  if (!workspace || typeof nativeProjectId !== 'string') return false;
  const project = await readProject(projectsDir, nativeProjectId);
  return !project?.invalidDesktopFolderUri && matchesExactly(project, directoryKey(workspace)) &&
    (!requireProjectMcpGrants || (typeof mcpServerName === 'string' && mcpServerIdentifier.test(mcpServerName) &&
      HUB_RECEIPT_TOOLS.every(tool => project.allowed.includes(`mcp(${mcpServerName}/${tool})`))));
}

export async function resolveAntigravityProject({ projectsDir = antigravityProjectsDir, title, workspaceDir, preferredNativeProjectId }) {
  const workspace = await canonicalDirectory(workspaceDir);
  if (!workspace) return { state: 'invalid' };
  const key = directoryKey(workspace);
  if (preferredNativeProjectId !== undefined) {
    const project = await readProject(projectsDir, preferredNativeProjectId);
    if (!matchesExactly(project, key)) return { state: 'configured_project_mismatch' };
    if (project.invalidDesktopFolderUri) return { state: 'invalid_desktop_folder', nativeProjectId: project.id };
    return { state: 'found', nativeProjectId: project.id };
  }
  const files = await readdir(projectsDir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const projects = await Promise.all(files.filter(name => name.endsWith('.json'))
    .map(name => readProject(projectsDir, name.slice(0, -5))));
  const exact = projects.filter(project => !project?.invalidDesktopFolderUri && matchesExactly(project, key));
  if (exact.length === 1) return { state: 'found', nativeProjectId: exact[0].id };
  const titled = exact.filter(project => project.name === title);
  if (titled.length === 1) return { state: 'found', nativeProjectId: titled[0].id };
  const invalid = projects.filter(project => project?.invalidDesktopFolderUri && matchesExactly(project, key));
  if (exact.length === 0 && invalid.length) {
    return { state: 'invalid_desktop_folder', ...(invalid.length === 1 && { nativeProjectId: invalid[0].id }) };
  }
  const conflict = exact.length || projects.some(project =>
    project?.directories.some(directory => directory && directoryKey(directory) === key));
  return { state: conflict ? 'conflict' : 'missing' };
}

async function registerProject(executable, cwd, signal) {
  if (typeof executable !== 'string' || !isAbsolute(executable) ||
      !(await stat(executable).catch(() => null))?.isFile()) return;
  const deadline = AbortSignal.timeout(30_000);
  const child = spawn(executable, ['--new-project', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--print-timeout', '10s', '--print='], {
    cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  await once(child, 'close').catch(() => {});
}

export function createAntigravityProjectLink({
  executable = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe') : null,
  cliExecutable, projectsDir = antigravityProjectsDir, hasDirectoryGrant, checkSidecar, nativeProjectForDirectory,
  requireProjectMcpGrants = false, mcpServerName = defaultMcpServerName, mcpServerForDirectory,
} = {}) {
  const registrations = new Map();
  const serverForDirectory = workspace => mcpServerForDirectory?.(workspace) ?? mcpServerName;

  const link = async ({ title, projectId, workspaceDir, signal }) => {
    if (hasDirectoryGrant) {
      const workspace = await canonicalDirectory(workspaceDir);
      if (!workspace) return { state: 'unavailable', detail: '无法读取当前项目目录。' };
      if (!(await hasDirectoryGrant({ projectId, workspaceDir }))) {
        return { state: 'authorization_required', detail: '请授权当前目录，以便 Antigravity 登记并启动此项目。' };
      }
      const preferredNativeProjectId = nativeProjectForDirectory?.(workspace);
      let observed = await resolveAntigravityProject({ projectsDir, title, workspaceDir: workspace, preferredNativeProjectId });
      if (observed.state === 'missing' && cliExecutable && !signal?.aborted) {
        const key = directoryKey(workspace);
        if (!registrations.has(key)) {
          const create = resolveAntigravityProject({ projectsDir, title, workspaceDir: workspace })
            .then(current => current.state === 'missing' && registerProject(cliExecutable, workspace, signal))
            .finally(() => registrations.delete(key));
          registrations.set(key, create);
        }
        await registrations.get(key);
        observed = await resolveAntigravityProject({ projectsDir, title, workspaceDir: workspace });
      }
      if (observed.state === 'found') {
        const nativeProjectId = observed.nativeProjectId;
        if (requireProjectMcpGrants && !(await verifyAntigravityProject({
          projectsDir, nativeProjectId, workspaceDir: workspace, requireProjectMcpGrants,
          mcpServerName: serverForDirectory(workspace),
        }))) {
          return { state: 'manual', nativeProjectId,
            detail: '已找到原生项目。请在 Antigravity 为此项目单独允许 Our Future 的六个交接工具，再重新核对。工作区终端另有工具授权。' };
        }
        const readiness = await checkSidecar?.({ projectId, nativeProjectId, workspaceDir: workspace });
        if (readiness?.state === 'ready') {
          return { state: 'linked', nativeProjectId, detail: '已核对 Antigravity 的原生项目、目录和 Sidecar。' +
            (requireProjectMcpGrants ? '已核对六个交接工具。工作区终端和受阻上报分别使用 Antigravity 项目中的工具授权。' : '') };
        }
        const detail = readiness?.reason === 'native_sidecar_route_missing'
          ? '已找到原生项目。此工作区还需配置自己的 Antigravity Sidecar。'
          : readiness?.reason === 'native_sidecar_project_mismatch'
            ? '已找到原生项目。请在 Antigravity 中将此工作区的 Our Future Sidecar 绑定到该项目，再重新核对。'
            : '已找到原生项目。请启用此工作区的 Our Future Sidecar，心跳恢复后重新核对。';
        return { state: 'manual', nativeProjectId, detail };
      }
      if (observed.state === 'configured_project_mismatch') {
        return { state: 'manual', detail: '此工作区配置的 Antigravity 原生项目未指向该目录。请核对绑定。' };
      }
      if (observed.state === 'conflict') {
        return { state: 'manual', detail: 'Antigravity 中同目录的项目或目录范围有冲突，请核对项目名与目录。' };
      }
      if (observed.state === 'invalid_desktop_folder') {
        return { state: 'manual', nativeProjectId: observed.nativeProjectId,
          detail: 'Antigravity 已显示项目，但文件夹带警告。请在其 Settings 的 Projects 中为该项目重新添加当前本地文件夹，移除带警告的目录项，再重新核对。' };
      }
      if (signal?.aborted) return { state: 'unavailable', detail: '项目登记已取消。' };
    }
    const app = typeof executable === 'string' && isAbsolute(executable)
      ? await stat(executable).catch(() => null) : null;
    if (!app?.isFile()) {
      return { state: 'unavailable', detail: '找不到 Antigravity 桌面应用。' };
    }
    try {
      const child = spawn(executable, [], {
        cwd: dirname(executable), detached: true, stdio: 'ignore',
      });
      await once(child, 'spawn');
      child.unref();
      return {
        state: 'manual',
        detail: `已请求打开 Antigravity。请在 Projects 中为「${title}」添加本地目录 ${workspaceDir}，再确认关联。`,
      };
    } catch {
      return { state: 'unavailable', detail: '无法打开 Antigravity 桌面应用。' };
    }
  };
  if (hasDirectoryGrant) {
    link.shouldRefresh = async ({ projectId, nativeProjectId, workspaceDir }) => {
      const workspace = await canonicalDirectory(workspaceDir);
      return !workspace || !(await hasDirectoryGrant({ projectId, workspaceDir })) ||
        !(await verifyAntigravityProject({ projectsDir, nativeProjectId, workspaceDir: workspace, requireProjectMcpGrants,
          mcpServerName: serverForDirectory(workspace) })) ||
        (await checkSidecar?.({ projectId, nativeProjectId, workspaceDir }))?.state !== 'ready';
    };
  }
  return link;
}
