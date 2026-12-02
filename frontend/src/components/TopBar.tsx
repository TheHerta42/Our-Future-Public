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
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  WifiOff,
} from 'lucide-react';
import {
  getMemberConnectionLabel,
  getMemberProfile,
  getTaskModeLabel,
  getTaskOwnerLabel,
  getTaskStatusLabel,
} from '../constants/members';
import type { RightDrawerTab } from '../hooks/useConsoleState';
import type {
  HubHealthInfo,
  MemberConnectionInfo,
  ProjectSummary,
  TaskSummary,
  WorkbenchApproval,
  WorkbenchApprovalDecision,
} from '../types/hub';
import { getDesktopBridge } from '../utils/desktopBridge';
import { MemberEmblem } from './MemberBadge';
import { WorkbenchApprovalsPanel } from './WorkbenchApprovalsPanel';

interface TopBarProps {
  hubUrl: string;
  health: HubHealthInfo;
  memberConnections: MemberConnectionInfo[];
  project: ProjectSummary | null;
  task: TaskSummary | null;
  projectDrawerOpen: boolean;
  rightDrawerOpen: boolean;
  rightDrawerTab: RightDrawerTab;
  totalInboxCount: number | null;
  pendingApprovals: WorkbenchApproval[] | null;
  approvalAttention: number;
  approvalsError: string | null;
  onRefreshApprovals: () => void;
  onDecideWorkbenchApproval: (id: string, decision: WorkbenchApprovalDecision) => Promise<void>;
  onToggleProjectDrawer: () => void;
  onToggleOverviewDrawer: () => void;
  onToggleInboxDrawer: () => void;
  onRefresh: () => void;
  onSwitchSource: (customHubUrl?: string) => void;
}

export function TopBar({
  hubUrl,
  health,
  memberConnections,
  project,
  task,
  projectDrawerOpen,
  rightDrawerOpen,
  rightDrawerTab,
  totalInboxCount,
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
}: TopBarProps) {
  const [activePopover, setActivePopover] = useState<'none' | 'source' | 'members' | 'approvals'>(
    'none',
  );
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [restartingHub, setRestartingHub] = useState(false);
  const desktopBridge = getDesktopBridge();
  const seenApprovalIds = useRef(new Set<string>());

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
          <span>项目与事项</span>
        </button>

        <nav className="room-switch" aria-label="切换空间">
          <a href="/" aria-current="page" aria-label="协作控制台">
            <span className="room-full">协作控制台</span><span className="room-short">控制台</span>
          </a>
          <a href="/chat.html" aria-label="日常聊天">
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
                {getTaskStatusLabel(task.status)}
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
        {pendingApprovals && (
          <button type="button"
            className={`cmd-seg-btn workbench-approval-trigger ${pendingApprovals.length > 0 ? 'has-pending' : ''}`}
            aria-label={approvalsError ? '权限审批，读取失败' : `权限审批，${pendingApprovals.length} 条待处理`}
            aria-controls="workbench-approvals"
            aria-expanded={activePopover === 'approvals'}
            onClick={() => setActivePopover((previous) => previous === 'approvals' ? 'none' : 'approvals')}>
            <ShieldCheck size={14} aria-hidden="true" />
            <span>权限审批</span>
            <span className="count-pill">{approvalsError ? '!' : pendingApprovals.length}</span>
          </button>
        )}
        {/* 我与Codex / Antigravity / DeepSeek的连接状态一览 */}
        <button
          type="button"
          className={`members-conn-btn ${
            activePopover === 'members' ? 'is-open' : ''
          } ${hasAuthWarning ? 'has-warn' : ''}`}
          data-testid="member-connections-trigger"
          aria-expanded={activePopover === 'members'}
          aria-label="查看我与三助手的连接情况"
          title="查看我与Codex、Antigravity、DeepSeek的实时连接状态"
          onClick={() =>
            setActivePopover((prev) => (prev === 'members' ? 'none' : 'members'))
          }
        >
          <span className="members-conn-dots">
            {memberConnections.map((item) => {
              const profile = getMemberProfile(item.memberId);
              return (
                <span
                  key={item.memberId}
                  className="member-dot-chip"
                  title={`${profile.name}：${getMemberConnectionLabel(item.state)}`}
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
          className={`source-pill-btn is-hub ${isDisconnected ? 'is-offline' : ''} ${
            isAuthRequired ? 'is-auth-warn' : ''
          }`}
          onClick={() => {
            setUrlDraft(hubUrl);
            setActivePopover((prev) => (prev === 'source' ? 'none' : 'source'));
          }}
          aria-expanded={activePopover === 'source'}
          data-connection-state={health.connectionStatus}
          title="配置本机 Hub 地址"
        >
          {isDisconnected ? (
            <WifiOff size={13} aria-hidden="true" />
          ) : isAuthRequired ? (
            <KeyRound size={13} aria-hidden="true" />
          ) : (
            <Radio size={13} aria-hidden="true" />
          )}
          <span>
            本机 Hub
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
          title="展开或收起事项详情与项目目标面板"
        >
          <PanelRight size={14} aria-hidden="true" />
          <span>事项面板</span>
          {capturedCount > 0 && (
            <span className="captured-badge">+{capturedCount}</span>
          )}
        </button>

        <button
          type="button"
          className={`cmd-seg-btn cmd-seg-inbox ${
            rightDrawerOpen && rightDrawerTab === 'inbox' ? 'is-active' : ''
          }`}
          onClick={onToggleInboxDrawer}
          aria-pressed={rightDrawerOpen && rightDrawerTab === 'inbox'}
          title="当前事项的收件箱（我和三位助手）"
        >
          <Inbox size={14} aria-hidden="true" />
          <span>收件箱</span>
          <span className="count-pill">{totalInboxCount ?? '—'}</span>
        </button>
      </div>

      {activePopover === 'approvals' && pendingApprovals && (
        <WorkbenchApprovalsPanel approvals={pendingApprovals} error={approvalsError}
          onRefresh={onRefreshApprovals} onDecide={onDecideWorkbenchApproval} />
      )}

      {/* 弹层 1：我与三位助手的连接情况 */}
      {activePopover === 'members' && (
        <div
          className="arch-popover members-popover"
          role="region"
          aria-label="我与三助手的连接情况"
          data-testid="member-connections-popover"
        >
          <div className="popover-heading-row">
            <div>
              <span className="popover-title">我与三助手的连接情况</span>
              <p className="popover-hint">
                在线/工作中 {onlineCount} / {memberConnections.length}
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
            <span className="conn-node is-muted">Codex / Antigravity / DeepSeek</span>
          </div>

          <ul className="member-conn-list" role="list">
            {memberConnections.map((item) => {
              const profile = getMemberProfile(item.memberId);
              return (
                <li
                  key={item.memberId}
                  className={`member-conn-row state-${item.state}`}
                  data-member-connection={item.memberId}
                  data-connection-state={item.state}
                >
                  <div className="member-conn-head">
                    <span className={`row-seal ${profile.accentClass}`}>
                      <MemberEmblem memberId={item.memberId} />
                    </span>
                    <div className="member-conn-identity">
                      <strong>{profile.name}</strong>
                    </div>
                    <span className={`conn-state-badge is-${item.state}`}>
                      <i
                        className={`conn-dot is-${item.state}`}
                        aria-hidden="true"
                      />
                      <span>{getMemberConnectionLabel(item.state)}</span>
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
                  <p className="member-conn-detail">{item.detail}</p>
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
          aria-label="Hub 连接设置"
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
          </div>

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
                  onSwitchSource(urlDraft);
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
