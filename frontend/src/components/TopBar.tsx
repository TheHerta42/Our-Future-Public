import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronRight,
  FolderKanban,
  FolderOpen,
  Inbox,
  KeyRound,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Radio,
  Network,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UsersRound,
  Search,
  WifiOff,
} from 'lucide-react';
import {
  getMemberConnectionLabel,
  getMemberProfile,
  getTaskModeLabel,
  getTaskOwnerLabel,
  getTaskStatusLabel,
  isWorkBuddyMember,
} from '../constants/members';
import type { WorkBuddyPairingApi } from '../api/workBuddyPairing';
import type { GeminiAccountsApi } from '../api/geminiAccounts';
import type { RightDrawerTab } from '../hooks/useConsoleState';
import type {
  DataSourceMode,
  HubHealthInfo,
  MemberConnectionInfo,
  ProjectSummary,
  TaskSummary,
  WorkbenchApproval,
  WorkbenchApprovalDecision,
  WorkBuddyMap,
  WorkBuddyMember,
} from '../types/hub';
import { getDesktopBridge } from '../utils/desktopBridge';
import { MemberEmblem } from './MemberBadge';
import { WorkbenchApprovalsPanel } from './WorkbenchApprovalsPanel';
import { WorkBuddyPairingPanel } from './WorkBuddyPairingPanel';
import { GeminiAccountsPanel } from './GeminiAccountsPanel';

interface TopBarProps {
  onStation?: () => void;
  onSwitchLocation?: () => void;
  sourceMode: DataSourceMode;
  hubUrl: string;
  health: HubHealthInfo;
  memberConnections: MemberConnectionInfo[];
  connectionRequest?: { member: WorkBuddyMember };
  bridgePairingApis?: WorkBuddyMap<WorkBuddyPairingApi>;
  geminiAccountsApi?: GeminiAccountsApi;
  project: ProjectSummary | null;
  task: TaskSummary | null;
  projectDrawerOpen: boolean;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  operatorInboxCount: number | null;
  operatorInboxOpen: boolean;
  demoDelayMs: number;
  demoDisconnected: boolean;
  pendingApprovals: WorkbenchApproval[] | null;
  approvalAttention: number;
  approvalsError: string | null;
  onRefreshApprovals: () => void;
  onDecideWorkbenchApproval: (id: string, decision: WorkbenchApprovalDecision) => Promise<void>;
  onToggleProjectDrawer: () => void;
  onToggleOverviewDrawer: () => void;
  onToggleInboxDrawer: () => void;
  onRefresh: () => void;
  onSwitchSource: (mode: DataSourceMode, customHubUrl?: string) => void;
  onChangeDelayMs: (delayMs: number) => void;
  onChangeDisconnected: (disconnected: boolean) => void;
}

export function TopBar({
  onStation,
  onSwitchLocation,
  sourceMode,
  hubUrl,
  health,
  memberConnections,
  connectionRequest,
  bridgePairingApis = {},
  geminiAccountsApi,
  project,
  task,
  projectDrawerOpen,
  rightDrawerOpen,
  rightDrawerTab,
  operatorInboxCount,
  operatorInboxOpen,
  demoDelayMs,
  demoDisconnected,
  pendingApprovals,
  approvalAttention,
  approvalsError,
  onRefreshApprovals,
  onDecideWorkbenchApproval,
  onToggleProjectDrawer,
  onToggleOverviewDrawer,
  onToggleInboxDrawer,
  onRefresh,
  onSwitchSource,
  onChangeDelayMs,
  onChangeDisconnected,
}: TopBarProps) {
  const [activePopover, setActivePopover] = useState<'none' | 'source' | 'members' | 'approvals'>(
    'none',
  );
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [restartingHub, setRestartingHub] = useState(false);
  const desktopBridge = getDesktopBridge();
  const seenApprovalIds = useRef(new Set<string>());

  useEffect(() => {
    if (!connectionRequest) return;
    setActivePopover('members');
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-member-connection="${connectionRequest.member}"]`)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [connectionRequest]);

  useEffect(() => {
    if (approvalAttention) setActivePopover('approvals');
  }, [approvalAttention]);

  useEffect(() => {
    if (!task) return;
    const current = (pendingApprovals ?? []).filter(approval => approval.action &&
      approval.projectId === task.projectId && approval.taskId === task.taskId);
    if (current.some(approval => !seenApprovalIds.current.has(approval.id))) setActivePopover('approvals');
    seenApprovalIds.current = new Set(current.map(approval => approval.id));
  }, [pendingApprovals, task?.projectId, task?.taskId]);

  useEffect(() => {
    if (activePopover === 'none') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActivePopover('none');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activePopover]);

  const isDisconnected = health.connectionStatus === 'disconnected';
  const isAuthRequired = health.connectionStatus === 'auth_required';
  const isReconnecting = health.connectionStatus === 'reconnecting';
  const capturedGoals = Array.isArray(task?.capturedGoals)
    ? task.capturedGoals
    : [];
  const capturedCount = capturedGoals.length;

  const connLabel = isDisconnected
    ? '连接已断开'
    : isAuthRequired
      ? '需重建会话 (401)'
      : isReconnecting
        ? '重连中…'
        : '已连接';

  const onlineCount = memberConnections.filter(
    (m) => m.state === 'connected' || m.state === 'working',
  ).length;
  const hasAuthWarning = memberConnections.some(
    (m) => m.state === 'auth_required',
  );

  return (
    <header className="cmd-topbar">
      <div className="cmd-topbar-left">
        <button
          type="button"
          className={`cmd-nav-trigger ${projectDrawerOpen ? 'is-open' : ''}`}
          onClick={onToggleProjectDrawer}
          aria-expanded={projectDrawerOpen}
          aria-label="展开或收起合作项目列表"
          title={
            projectDrawerOpen
              ? '收起左侧项目与事项栏'
              : '展开左侧项目与事项栏'
          }
        >
          {projectDrawerOpen ? (
            <PanelLeftClose size={15} aria-hidden="true" />
          ) : (
            <PanelLeftOpen size={15} aria-hidden="true" />
          )}
          <span>工作台</span>
        </button>

        <nav className="room-switch" aria-label="切换空间">
          <a href="/" aria-current="page" aria-label="协作控制台">
            <span className="room-full">协作控制台</span><span className="room-short">控制台</span>
          </a>
          <a href="/chat.html?project=our-future-daily" aria-label="日常聊天">
            <span className="room-full">日常聊天</span><span className="room-short">聊天</span>
          </a>
        </nav>

        <div className="cmd-breadcrumb">
          {project && (
            <>
              <span className="crumb-project">{project.title}</span>
              <ChevronRight size={13} className="crumb-sep" aria-hidden="true" />
            </>
          )}
          {task ? (
            <button
              type="button"
              className="crumb-task-btn"
              onClick={onToggleOverviewDrawer}
              title="点击展开事项概览、目标与成员状态"
              aria-expanded={rightDrawerOpen && rightDrawerTab === 'overview'}
            >
              <h1 className="crumb-task-title">{task.title}</h1>
              <span className={`cmd-tag cmd-tag-${task.mode}`}>
                {getTaskModeLabel(task.mode)}
              </span>
              <span className="cmd-owner-text">
                {getTaskOwnerLabel(task)}：{getMemberProfile(task.currentOwner).name}
              </span>
              <span className={`status-pill status-${task.status}`}>
                {getTaskStatusLabel(task)}
              </span>
            </button>
          ) : (
            <div className="crumb-task-btn is-static">
              <FolderKanban size={14} aria-hidden="true" />
              <h1 className="crumb-task-title">
                {project ? project.title : '合作项目'}
              </h1>
            </div>
          )}
        </div>
      </div>

      <div className="cmd-topbar-right">
        {onStation && <button type="button" className="cmd-seg-btn station-trigger" onClick={() => {
          setActivePopover('none'); onStation();
        }} title="中转站 · 连接、模型和调度 (Ctrl+Alt+J)" aria-label="打开中转站" aria-haspopup="dialog">
          <Network size={16} aria-hidden="true"/><span>中转站</span>
        </button>}
        {onSwitchLocation && <button type="button" className="cmd-seg-btn switch-trigger"
          onClick={onSwitchLocation} title="搜索项目和事项 (Ctrl+K)" aria-label="快速切换项目和事项">
          <Search size={15}/><kbd>Ctrl K</kbd>
        </button>}
        {pendingApprovals && (
          <button type="button"
            className={`cmd-seg-btn workbench-approval-trigger ${pendingApprovals.length > 0 ? 'has-pending' : ''}`}
            aria-label={approvalsError ? '权限审批，读取失败' : `权限审批，${pendingApprovals.length} 条待处理`}
            aria-controls="workbench-approvals"
            aria-expanded={activePopover === 'approvals'}
            onClick={() => setActivePopover((previous) => previous === 'approvals' ? 'none' : 'approvals')}>
            <ShieldCheck size={14} aria-hidden="true" />
            <span className="segment-word">权限审批</span>
            <span className="count-pill">{approvalsError ? '!' : pendingApprovals.length}</span>
          </button>
        )}
        <button
          type="button"
          className={`members-conn-btn ${
            activePopover === 'members' ? 'is-open' : ''
          } ${hasAuthWarning ? 'has-warn' : ''}`}
          data-testid="member-connections-trigger"
          aria-expanded={activePopover === 'members'}
          aria-label="查看助手连接"
          title="本机助手在线状态。项目配对和可用模型请查看中转站。"
          onClick={() =>
            setActivePopover((prev) => (prev === 'members' ? 'none' : 'members'))
          }
        >
          <UsersRound size={16} aria-hidden="true" /><span className="member-online-count">{onlineCount} 在线</span>
          <span className="members-conn-dots">
            {memberConnections.map((item) => {
              const profile = getMemberProfile(item.memberId);
              return (
                <span
                  key={item.memberId}
                  className="member-dot-chip"
                  title={`${profile.name}：${item.inferred && item.state === 'unconfigured' ? '状态未知' : getMemberConnectionLabel(item.state)}`}
                >
                  <i
                    className={`conn-dot is-${item.state}`}
                    aria-hidden="true"
                  />
                  <span>{profile.shortTag}</span>
                </span>
              );
            })}
          </span>
        </button>

        <button
          type="button"
          className={`source-pill-btn ${
            sourceMode === 'demo' ? 'is-demo' : 'is-hub'
          } ${isDisconnected ? 'is-offline' : ''} ${
            isAuthRequired ? 'is-auth-warn' : ''
          }`}
          aria-label={`${sourceMode === 'demo' ? '样例模式 · 本地演示数据' : '真实连接 · 本机 Hub'} ${connLabel}`}
          onClick={() => {
            setUrlDraft(hubUrl);
            setActivePopover((prev) => (prev === 'source' ? 'none' : 'source'));
          }}
          aria-expanded={activePopover === 'source'}
          title={sourceMode==='hub'?'本页与主控制台的连接 · 最近同步 '+(health.lastSyncedAt || '未确认')+'。助手的网页状态请看各自交办。':'切换数据源、故障演练或配置本机 Hub 地址'}
        >
          {isDisconnected ? (
            <WifiOff size={13} aria-hidden="true" />
          ) : isAuthRequired ? (
            <KeyRound size={13} aria-hidden="true" />
          ) : sourceMode === 'demo' ? (
            <Sparkles size={13} aria-hidden="true" />
          ) : (
            <Radio size={13} aria-hidden="true" />
          )}
          <span>
            {sourceMode === 'demo'
              ? '样例模式 · 本地演示数据'
              : '主控制台'}
          </span>
          <span className="pill-divider" aria-hidden="true">
            /
          </span>
          <span className="pill-conn">{connLabel}</span>
          <SlidersHorizontal size={12} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`cmd-seg-btn ${
            rightDrawerOpen && rightDrawerTab === 'overview' ? 'is-active' : ''
          }`}
          onClick={onToggleOverviewDrawer}
          aria-pressed={rightDrawerOpen && rightDrawerTab === 'overview'}
          aria-label="事项面板" title="展开或收起事项详情与项目目标面板"
        >
          <PanelRight size={14} aria-hidden="true" />
          <span className="segment-word">事项面板</span>
          {capturedCount > 0 && (
            <span className="captured-badge">+{capturedCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`cmd-seg-btn cmd-seg-inbox ${
            operatorInboxOpen ? 'is-active' : ''
          }`}
          onClick={onToggleInboxDrawer}
          aria-pressed={operatorInboxOpen}
          aria-label={`收件箱 ${operatorInboxCount ?? '—'}`} title="我的收件箱 · 调度通知和当前事项回执"
        >
          <Inbox size={14} aria-hidden="true" />
          <span className="segment-word">收件箱</span>
          <span className="count-pill">{operatorInboxCount ?? '—'}</span>
        </button>
      </div>

      {activePopover === 'approvals' && pendingApprovals && (
        <WorkbenchApprovalsPanel approvals={pendingApprovals} error={approvalsError}
          onRefresh={onRefreshApprovals} onDecide={onDecideWorkbenchApproval} />
      )}

      {activePopover === 'members' && (
        <div
          className="arch-popover members-popover"
          role="region"
          aria-label="助手连接"
          data-testid="member-connections-popover"
        >
          <div className="popover-heading-row">
            <div>
              <span className="popover-title">助手连接</span>
              <p className="popover-hint">
                本机在线/工作中 {onlineCount} / {memberConnections.length}
                {sourceMode === 'demo' ? ' · 当前为本地样例模式' : ''}
              </p>
            </div>
            <button
              type="button"
              className="ghost-mini-btn"
              onClick={() => onRefresh()}
            >
              <RefreshCw
                size={12}
                className={isReconnecting ? 'spin' : undefined}
                aria-hidden="true"
              />
              <span>刷新检测</span>
            </button>
          </div>

          {onStation && <button type="button" className="ghost-mini-btn" onClick={()=>{
            setActivePopover('none');onStation();
          }}><Network size={14}/>核对项目配对、模型与调度</button>}
          <div className="conn-topology-bar">
            <span className="conn-node is-self">你（操作者）</span>
            <ArrowRight size={12} aria-hidden="true" />
            <span
              className={`conn-node ${
                isDisconnected
                  ? 'is-danger'
                  : isAuthRequired
                    ? 'is-warn'
                    : 'is-ok'
              }`}
            >
              本机 Hub · {connLabel}
            </span>
            <ArrowRight size={12} aria-hidden="true" />
            <span className="conn-node is-muted">助手</span>
          </div>

          <ul className="member-conn-list" role="list">
            {memberConnections.map((item) => {
              const profile = getMemberProfile(item.memberId);
              const pairing = isWorkBuddyMember(item.memberId) ? { member: item.memberId, api: bridgePairingApis[item.memberId] } : null;
              return (
                <li
                  key={item.memberId}
                  className={`member-conn-row state-${item.state}`}
                  tabIndex={pairing ? -1 : undefined}
                  data-member-connection={item.memberId}
                  data-connection-state={item.state}
                >
                  <div className="member-conn-head">
                    <span className={`row-seal ${profile.accentClass}`}>
                      <MemberEmblem memberId={item.memberId} />
                    </span>
                    <div className="member-conn-identity">
                      <strong>{profile.name}</strong>
                      <span>{profile.engineLabel}</span>
                    </div>
                    <span className={`conn-state-badge is-${item.state}`}>
                      <i
                        className={`conn-dot is-${item.state}`}
                        aria-hidden="true"
                      />
                      <span>{item.inferred && item.state === 'unconfigured' ? '状态未知' : getMemberConnectionLabel(item.state)}</span>
                    </span>
                  </div>
                  <div className="member-conn-meta">
                    <span className="conn-channel-tag">{item.channelLabel}</span>
                    {item.lastSeenAt && (
                      <span className="conn-last-seen">
                        最近活跃：{item.lastSeenAt}
                      </span>
                    )}
                  </div>
                  {item.detail && <p className="member-conn-detail">{item.detail}</p>}
                  {item.memberId === 'gemini' && geminiAccountsApi && (
                    <GeminiAccountsPanel api={geminiAccountsApi} onChanged={onRefresh} />
                  )}
                  {project && pairing?.api && <WorkBuddyPairingPanel key={project.projectId} projectId={project.projectId}
                    member={pairing.member} api={pairing.api} compact />}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* 弹层 2：数据源与 Hub 配置 */}
      {activePopover === 'source' && (
        <div
          className="arch-popover"
          role="region"
          aria-label="数据源与演练设置"
        >
          <div className="popover-section">
            <div className="popover-heading-row">
              <span className="popover-title">连接模式</span>
              <button
                type="button"
                className="ghost-mini-btn"
                onClick={() => onRefresh()}
              >
                <RefreshCw
                  size={13}
                  className={isReconnecting ? 'spin' : undefined}
                  aria-hidden="true"
                />
                <span>刷新</span>
              </button>
            </div>
            <div className="segmented-control">
              <button
                type="button"
                className={sourceMode === 'demo' ? 'is-selected' : ''}
                onClick={() => {
                  onSwitchSource('demo');
                  setActivePopover('none');
                }}
              >
                样例模式（本地演示）
              </button>
              <button
                type="button"
                className={sourceMode === 'hub' ? 'is-selected' : ''}
                onClick={() => {
                  onSwitchSource('hub', urlDraft);
                  setActivePopover('none');
                }}
              >
                真实本机 Hub
              </button>
            </div>
          </div>

          {sourceMode === 'demo' && (
            <div className="popover-section popover-demo-tools">
              <span className="popover-title">故障与载入演练</span>
              <label className="demo-toggle">
                <input
                  type="checkbox"
                  checked={demoDelayMs > 0}
                  onChange={(e) => onChangeDelayMs(e.target.checked ? 600 : 0)}
                />
                <span>模拟慢速载入 (600ms)</span>
              </label>
              <label className="demo-toggle demo-toggle-warn">
                <input
                  type="checkbox"
                  checked={demoDisconnected}
                  onChange={(e) => onChangeDisconnected(e.target.checked)}
                />
                <WifiOff size={13} aria-hidden="true" />
                <span>模拟 Hub 断线</span>
              </label>
            </div>
          )}

          <div className="popover-section">
            <label htmlFor="hub-url-input" className="popover-title">
              本机 Hub 地址（留空默认同源地址与当前会话）
            </label>
            <div className="url-input-row">
              <input
                id="hub-url-input"
                type="url"
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                placeholder="留空即使用当前同源 /api/v1"
              />
              <button
                type="button"
                className="ink-button"
                onClick={() => {
                  onSwitchSource('hub', urlDraft);
                  setActivePopover('none');
                }}
              >
                连接 Hub
              </button>
            </div>
            <p className="popover-hint">
              当前终端：{health.endpointLabel}
              {health.hubVersion ? ` · Hub ${health.hubVersion}` : ''}
              {health.lastSyncedAt ? ` · 同步 ${health.lastSyncedAt}` : ''}
            </p>
            {!desktopBridge && sourceMode === 'hub' && window.location.hostname === '127.0.0.1' &&
              <a className="service-link" href="/service.html" target="_blank" rel="noopener noreferrer">查看服务版本与在办任务 ↗</a>}
          </div>

          {desktopBridge && (
            <div className="popover-section popover-desktop-tools">
              <div className="popover-heading-row">
                <span className="popover-title desktop-tools-title">
                  <Monitor size={12} aria-hidden="true" />
                  <span>桌面客户端托管（托盘后台常驻）</span>
                </span>
              </div>
              <div className="desktop-tools-actions">
                <button
                  type="button"
                  className="subtle-button"
                  disabled={restartingHub}
                  onClick={async () => {
                    setRestartingHub(true);
                    try {
                      await desktopBridge.restartHub();
                    } finally {
                      setRestartingHub(false);
                      setActivePopover('none');
                    }
                  }}
                >
                  <RefreshCw
                    size={12}
                    className={restartingHub ? 'spin' : undefined}
                    aria-hidden="true"
                  />
                  <span>{restartingHub ? '重启中…' : '重启本机 Hub'}</span>
                </button>
                <button
                  type="button"
                  className="subtle-button"
                  onClick={() => void desktopBridge.openLogsFolder()}
                >
                  <FolderOpen size={12} aria-hidden="true" />
                  <span>打开日志目录</span>
                </button>
              </div>
              <p className="popover-hint">
                点击右上角关闭会收至右下角托盘继续运行；彻底退出请在托盘图标右键选择「退出 Our Future」。
              </p>
            </div>
          )}
        </div>
      )}
    </header>
  );
}
