import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronRight, FolderSearch, Link2 } from 'lucide-react';
import { WorkbenchDialog } from './WorkbenchDialog';
import { WorkBuddyPairingPanel } from './WorkBuddyPairingPanel';
import type { WorkBuddyPairingApi } from '../api/workBuddyPairing';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile } from '../constants/members';
import type { AssistantMemberId, DirectoryPickResult, ProjectAppState, ProjectConnections } from '../types/hub';

const connectionLabels: Record<ProjectAppState, string> = {
  unbound: '未关联', linked: '已关联', requested: '已请求打开', manual: '需手动关联', unavailable: '入口暂不可用',
  authorization_required: '待目录授权', session_ready: '会话可用',
};
const absoluteDirectory = /^[A-Za-z]:[\\/]|^\//;

interface ProjectConnectionPanelProps {
  task?:import('../types/hub').TaskSummary;
  excluded?:AssistantMemberId[];
  connections: ProjectConnections;
  projectName: string;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  workBuddyPairing?: WorkBuddyPairingApi;
  workBuddyIntlPairing?: WorkBuddyPairingApi;
  workspaceLabel: string;
  refreshError: string | null;
  onRefresh: () => void;
  onPickDirectory: (initialPath?: string) => Promise<DirectoryPickResult>;
  onConnect?: (directory: string, expectedDirectory: string | null) => Promise<void>;
  onUpdate: (member?: AssistantMemberId, directory?: string) => Promise<void>;
  onAuthorizeDirectory: (member: AssistantMemberId, directory: string) => Promise<void>;
}

export function ProjectConnectionPanel({ task, excluded=[], projectName, open, onOpenChange, connections, workBuddyPairing, workBuddyIntlPairing, workspaceLabel, refreshError, onRefresh, onPickDirectory, onUpdate, onConnect, onAuthorizeDirectory }: ProjectConnectionPanelProps) {
  const [directoryDraft, setDirectoryDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<{ submitted: string[]; failures: string[]; stopped: boolean } | null>(null);
  const operating = useRef(false);
  const authorizationDirectoryId = useId();
  const proposedPath = absoluteDirectory.test(workspaceLabel) ? workspaceLabel : '';
  const directory = directoryDraft ?? connections.directory ?? proposedPath;
  const apps=connections.apps.filter(app=>!excluded.includes(app.member));
  const canReceive=(app:typeof apps[number])=>app.runnable && !(app.member==='gemini' && task?.cloudRoute?.pendingCheck);
  const readyCount = apps.filter(canReceive).length;
  const owner = task?.mode==='daily' && task.currentOwner!=='user'?task.currentOwner:null;
  const current=apps.find(app=>app.member===owner);
  const webHold=owner==='gemini' && task?.cloudRoute?.pendingCheck;
  const unavailable=owner && (webHold || excluded.includes(owner) || current && !current.runnable);
  const currentLabel=owner && (excluded.includes(owner)?'本项目已排除':webHold?'网页待核对':current?
    !current.runnable?connectionLabels[current.state]:owner==='gemini'?'网页交办':current.state==='authorization_required'?'会话可用':'可接单':null);
  const [connectedPath, setConnectedPath] = useState<string | null>(null);
  const localApps = apps.filter(app => ['codex','deepseek','antigravity'].includes(app.member));
  const needsDirect = localApps.some(app => app.member === 'antigravity' && app.directAvailable && !app.runnable);
  const pendingMembers = apps.filter((app) => app.state === 'authorization_required').map((app) => app.member);
  const pendingCount = apps.filter(app => !app.runnable && !['linked','session_ready','unbound'].includes(app.state)).length;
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
    setConnectedPath(null);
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
    <div className="wb-project-connections" data-testid="project-connections">
      <button type="button" className="wb-connections-trigger" aria-haspopup="dialog" aria-expanded={open}
        onClick={() => onOpenChange(true)} title={refreshError || connections.directory || '选择本机协作目录'}>
        <Link2 size={15} aria-hidden="true" /><strong>助手项目关联</strong>
        {owner && currentLabel && !refreshError ? <span className="wb-task-link" data-blocked={!!unavailable}>
          {getMemberProfile(owner).name} · {currentLabel}</span>:
          <span>{connections.directory ? `${readyCount}/${apps.length} 可用` : '未绑定目录'}</span>}
        {refreshError && <em>读取失败</em>}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      {open && <WorkbenchDialog title="助手项目关联" icon={Link2} subtitle={projectName} wide busy={busy}
        onClose={() => { setDirectoryDraft(null); setConnectedPath(null); setError(null); setBatchResult(null); onOpenChange(false); }}>
      <div className="project-connections-body">
        <label htmlFor="project-connection-directory">本机协作目录</label>
        <div className="workspace-picker-row">
          <input id="project-connection-directory" value={directory} disabled={busy}
            onChange={(event) => setDirectoryDraft(event.target.value)} placeholder="选择一个已经存在的目录" />
          <button type="button" className="workspace-browse-btn" disabled={busy} onClick={() => void pick()}>
            <FolderSearch size={12} aria-hidden="true" />选择目录
          </button>
        </div>
        {onConnect && <p className="wb-link-note" id={authorizationDirectoryId}>
          一键连接会授权{localApps.map(app => getMemberProfile(app.member).name).join('、')}使用上面的文件夹，不发送任务。
          {needsDirect && 'Antigravity可直接使用本机会话，桌面侧栏不会新增项目。'}
        </p>}
        <div className="project-app-actions">
          {onConnect && <button type="button" className="ink-button" aria-describedby={authorizationDirectoryId}
            disabled={busy || Boolean(refreshError) || !absoluteDirectory.test(directory.trim())}
            onClick={() => void save(async () => {
              await onConnect(directory.trim(), registeredDirectory);
              setDirectoryDraft(null);
              setConnectedPath(directory.trim());
            })}>{busy ? '正在处理…' : '一键连接'}</button>}
          {(!onConnect || directory.trim() !== registeredDirectory) &&
            <button type="button" className={onConnect ? 'ghost-mini-btn' : 'ink-button'}
              disabled={busy || !absoluteDirectory.test(directory.trim())} onClick={() => void update()}>
              {onConnect ? '仅保存目录' : busy ? '处理中…' : connections.directory ? '更新目录关联' : '关联协作目录'}
            </button>}
          <button type="button" className="ghost-mini-btn" disabled={busy} onClick={onRefresh}>刷新状态</button>
        </div>
        {connectedPath && directory.trim() === connectedPath && <p className="wb-link-result" role="status">
          已核对目录，{readyCount}/{apps.length} 个助手可用。{pendingCount > 0 && '下方可查看待处理项。'}
        </p>}
        {refreshError && <div className="inline-alert inline-alert-error" role="alert">{refreshError}</div>}
        {error && <div className="inline-alert inline-alert-error" role="alert">{error}</div>}
        {!onConnect && registeredDirectory && pendingMembers.length > 1 && (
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
        {owner && currentLabel && <p className="project-filter-note">当前负责人 · {getMemberProfile(owner).name} · {currentLabel}
          {owner==='gemini' && '。文字交办不需要为其他本机助手授权目录。'}</p>}
        {excluded.length>0 && <p className="project-filter-note">已在项目中排除 {excluded.map(id=>getMemberProfile(id).name).join('、')}，可到「管理项目」调整。</p>}
        <ul className="project-app-list">
          {apps.slice().sort((a,b)=>Number(b.member===owner)-Number(a.member===owner)).map((app) => {
            const profile = getMemberProfile(app.member);
            const authorizedPath = app.state === 'authorization_required' ? connections.directory : null;
            const suggestLocal = app.directAvailable && !app.runnable && app.state === 'manual' &&
              !/登录|授权失败|暂时没有回应/.test(app.detail ?? '');
            return (
              <li key={app.member} data-ready={canReceive(app)}>
                <div className="project-app-heading">
                  <strong>{profile.name} · {profile.engineLabel}</strong>
                  <span>{app.member==='gemini' && task?.cloudRoute?.pendingCheck?'本账号待核对':
                    app.runnable && app.state === 'authorization_required' ? '会话可用 · 桌面待授权'
                    : suggestLocal ? '可连接本机会话' : connectionLabels[app.state]}</span>
                </div>
                <p className="connection-scope">{app.member==='gemini'
                  ?'文字回复可直接交办，读写文件仍按事项授权。'
                  :app.runnable && app.state==='authorization_required'?'文字会话已可用，桌面目录授权可选。'
                  :app.runnable?'本机项目会话可用。':!connections.directory?'本机项目协作需先选目录。':'本机项目关联尚未就绪。'}</p>
                {suggestLocal
                  ? <p>当前目录没有启用桌面桥。用「一键连接」即可通过本机 Antigravity 协作。</p>
                  : app.detail && <p>{app.detail}</p>}
                {authorizedPath && <p><code>{authorizedPath}</code></p>}
                <div className="project-app-actions">
                  {canReceive(app) && <span>可接单</span>}
                  {authorizedPath && (
                    <button type="button" className="ghost-mini-btn" disabled={busy || directory.trim() !== authorizedPath}
                      onClick={() => void save(() => onAuthorizeDirectory(app.member, authorizedPath))}>
                      授权此目录并关联
                    </button>
                  )}
                  {connections.directory && !authorizedPath && app.state !== 'session_ready' && app.state !== 'linked' && app.state !== 'unbound' && (
                    <button type="button" className="ghost-mini-btn" disabled={busy}
                      onClick={() => void update(app.member)} aria-label={`重新核对${profile.name}的项目`}>
                      重新核对客户端项目
                    </button>
                  )}
                </div>
              </li>
            );
          })}
          {workBuddyPairing && !excluded.includes('workbuddy') && <li><WorkBuddyPairingPanel key={connections.projectId} api={workBuddyPairing} projectId={connections.projectId} /></li>}
          {workBuddyIntlPairing && !excluded.includes('workbuddy-intl') && <li><WorkBuddyPairingPanel key={connections.projectId + ':intl'} member="workbuddy-intl"
            api={workBuddyIntlPairing} projectId={connections.projectId} /></li>}
        </ul>
      </div>
      </WorkbenchDialog>}
    </div>
  );
}
