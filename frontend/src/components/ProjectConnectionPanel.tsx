import { useId, useLayoutEffect, useRef, useState } from 'react';
import { FolderSearch } from 'lucide-react';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile } from '../constants/members';
import type { AssistantMemberId, DirectoryPickResult, ProjectAppState, ProjectConnections } from '../types/hub';

const connectionLabels: Record<ProjectAppState, string> = {
  unbound: '未关联', linked: '已关联', requested: '已请求打开', manual: '需手动关联', unavailable: '入口暂不可用',
  authorization_required: '待目录授权', session_ready: '会话可用',
};
const absoluteDirectory = /^[A-Za-z]:[\\/]|^\//;

interface ProjectConnectionPanelProps {
  connections: ProjectConnections;
  workspaceLabel: string;
  refreshError: string | null;
  onRefresh: () => void;
  onPickDirectory: (initialPath?: string) => Promise<DirectoryPickResult>;
  onUpdate: (member?: AssistantMemberId, directory?: string) => Promise<void>;
  onAuthorizeDirectory: (member: AssistantMemberId, directory: string) => Promise<void>;
}

export function ProjectConnectionPanel({ connections, workspaceLabel, refreshError, onRefresh, onPickDirectory, onUpdate, onAuthorizeDirectory }: ProjectConnectionPanelProps) {
  const [directoryDraft, setDirectoryDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<{ submitted: string[]; failures: string[]; stopped: boolean } | null>(null);
  const operating = useRef(false);
  const authorizationDirectoryId = useId();
  const proposedPath = absoluteDirectory.test(workspaceLabel) ? workspaceLabel : '';
  const directory = directoryDraft ?? connections.directory ?? proposedPath;
  const linkedCount = connections.apps.filter((app) => app.state === 'linked').length;
  const pendingMembers = connections.apps.filter((app) => app.state === 'authorization_required').map((app) => app.member);
  const pendingCount = connections.apps.filter((app) => !['linked', 'session_ready', 'unbound'].includes(app.state)).length;
  const registeredDirectory = connections.directory;
  const scope = useRef<{ connections: ProjectConnections; directory: string; authorize: typeof onAuthorizeDirectory; refreshError: string | null } | null>(null);

  useLayoutEffect(() => {
    scope.current = { connections, directory: directory.trim(), authorize: onAuthorizeDirectory, refreshError };
    return () => { scope.current = null; };
  }, [connections, directory, onAuthorizeDirectory, refreshError]);

  function pick() {
    return save(async () => {
      const picked = await onPickDirectory(directory);
      if (picked.cancelled) return;
      if (picked.path && !picked.isPartialBrowserPath) setDirectoryDraft(picked.path);
      else if (picked.folderName) {
        setDirectoryDraft(picked.folderName);
        setError(`浏览器只返回了文件夹名称「${picked.folderName}」，请填完整本机路径。`);
      }
    }, '暂时无法选择目录。');
  }

  async function save(change: () => Promise<void>, fallback = '暂时无法更新关联。') {
    if (operating.current) return;
    operating.current = true;
    setBusy(true);
    setError(null);
    setBatchResult(null);
    try {
      await change();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      operating.current = false;
      setBusy(false);
    }
  }

  function update(member?: AssistantMemberId) {
    return save(async () => {
      await onUpdate(member, member ? undefined : directory.trim());
      if (!member) setDirectoryDraft(null);
    });
  }

  function authorizePending() {
    if (!registeredDirectory || directory.trim() !== registeredDirectory || pendingMembers.length < 2 || refreshError) return;
    return save(async () => {
      const submitted: string[] = [];
      const failures: string[] = [];
      let stopped = false;
      for (const member of pendingMembers) {
        const current = scope.current;
        if (!current) return;
        if (current.connections.projectId !== connections.projectId || current.connections.directory !== registeredDirectory ||
            current.directory !== registeredDirectory || current.authorize !== onAuthorizeDirectory || current.refreshError) {
          stopped = true;
          break;
        }
        if (!current.connections.apps.some(app => app.member === member && app.state === 'authorization_required')) continue;
        const name = getMemberProfile(member).name;
        try {
          await current.authorize(member, registeredDirectory);
          submitted.push(name);
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : '暂时无法提交授权。';
          failures.push(`${name}未确认授权。${message}`);
          if (cause instanceof HubAdapterError && (cause.status === 409 || cause.code === 'AUTH_REQUIRED')) {
            stopped = true;
            break;
          }
        }
      }
      if (!scope.current) return;
      setBatchResult({ submitted, failures, stopped });
      if (failures.length > 0 && scope.current.connections.projectId === connections.projectId) onRefresh();
    });
  }

  return (
    <details className="project-connections" data-testid="project-connections" open={pendingMembers.length > 0 || busy || !!batchResult || undefined}>
      <summary>
        三助手项目关联 <span>{connections.directory ? `${linkedCount}/${connections.apps.length} 已关联` : '未绑定目录'}</span>
        {pendingCount > 0 && <span>{pendingCount} 项待处理</span>}
      </summary>
      <div className="project-connections-body">
        <label htmlFor="project-connection-directory">本机协作目录</label>
        <div className="workspace-picker-row">
          <input id="project-connection-directory" value={directory} disabled={busy}
            onChange={(event) => setDirectoryDraft(event.target.value)} placeholder="选择一个已经存在的目录" />
          <button type="button" className="workspace-browse-btn" disabled={busy} onClick={() => void pick()}>
            <FolderSearch size={12} aria-hidden="true" />选择目录
          </button>
        </div>
        <div className="project-app-actions">
          <button type="button" className="ink-button" disabled={busy || !absoluteDirectory.test(directory.trim())} onClick={() => void update()}>
            {busy ? '处理中…' : connections.directory ? '更新项目关联' : '关联三助手'}
          </button>
          <button type="button" className="ghost-mini-btn" disabled={busy} onClick={onRefresh}>刷新状态</button>
        </div>
        {refreshError && <div className="inline-alert inline-alert-error" role="alert">{refreshError}</div>}
        {error && <div className="inline-alert inline-alert-error" role="alert">{error}</div>}
        {registeredDirectory && pendingMembers.length > 1 && (
          <div className="project-app-actions">
            <p id={authorizationDirectoryId}><code>{registeredDirectory}</code></p>
            <button type="button" className="ink-button" aria-describedby={authorizationDirectoryId}
              disabled={busy || !!refreshError || directory.trim() !== registeredDirectory}
              onClick={() => void authorizePending()}>
              授权{pendingMembers.map(member => getMemberProfile(member).name).join('、')}使用此目录
            </button>
          </div>
        )}
        {batchResult && (
          <div className="inline-alert" role={batchResult.failures.length || batchResult.stopped ? 'alert' : 'status'}>
            {batchResult.submitted.length > 0 && <p>已提交{batchResult.submitted.join('、')}的目录授权。</p>}
            {batchResult.failures.map(failure => <p key={failure}>{failure}</p>)}
            {batchResult.stopped && <p>后续授权已停止，请核对当前目录和关联状态。</p>}
          </div>
        )}
        <ul className="project-app-list">
          {connections.apps.map((app) => {
            const profile = getMemberProfile(app.member);
            const authorizedPath = app.state === 'authorization_required' ? connections.directory : null;
            return (
              <li key={app.member}>
                <div className="project-app-heading">
                  <strong>{profile.name}</strong>
                  <span>{connectionLabels[app.state]}</span>
                </div>
                {app.detail && <p>{app.detail}</p>}
                {authorizedPath && <p><code>{authorizedPath}</code></p>}
                <div className="project-app-actions">
                  {app.runnable && <span>可启动事项</span>}
                  {authorizedPath && (
                    <button type="button" className="ghost-mini-btn" disabled={busy || directory.trim() !== authorizedPath}
                      onClick={() => void save(() => onAuthorizeDirectory(app.member, authorizedPath))}>
                      授权此目录并关联
                    </button>
                  )}
                  {connections.directory && !authorizedPath && app.state !== 'linked' && app.state !== 'unbound' && (
                    <button type="button" className="ghost-mini-btn" disabled={busy}
                      onClick={() => void update(app.member)} aria-label={`重新核对${profile.name}的项目`}>
                      重新核对客户端项目
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </details>
  );
}
