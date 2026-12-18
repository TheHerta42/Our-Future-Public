import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HubAdapterError, type HubDataAdapter } from '../api/hubAdapter';
import type { ExecutionPermissionsApi } from '../components/TaskExecutionPermissions';
import type {
  AssistantMemberId, CreateWorkspaceRequest, ProjectConnections, WorkbenchApproval, WorkbenchApprovalDecision, WorkspaceSummary,
} from '../types/hub';

export function useWorkbench(adapter: HubDataAdapter, projectId: string | null, syncTick: number, connected: boolean, watchApprovals = true) {
  const [projectRefresh, setProjectRefresh] = useState(0);
  const [projectSnapshot, setProjectSnapshot] = useState<{
    adapter: HubDataAdapter;
    projectId: string;
    data: ProjectConnections | null;
    error: string | null;
  } | null>(null);
  const [approvalSnapshot, setApprovalSnapshot] = useState<{
    adapter: HubDataAdapter;
    items: WorkbenchApproval[];
    error: string | null;
  } | null>(null);
  const [approvalRefresh, setApprovalRefresh] = useState(0);
  const [permissionRefresh, setPermissionRefresh] = useState(0);
  const [workspaceRefresh, setWorkspaceRefresh] = useState(0);
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState<{
    adapter: HubDataAdapter;
    items: WorkspaceSummary[] | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const currentScope = useRef({ adapter, projectId });
  const projectRevision = useRef(0);
  const approvalRevision = useRef(0);
  const workspaceRevision = useRef(0);
  useEffect(() => { currentScope.current = { adapter, projectId }; }, [adapter, projectId]);

  const executionPermissionsApi = useMemo<ExecutionPermissionsApi | undefined>(() => {
    if (!adapter.listProjectTestCommands || !adapter.getExecutionPermissions ||
      !adapter.addExecutionPermissions || !adapter.revokeExecutionPermission) return undefined;
    return {
      loadTests: adapter.listProjectTestCommands.bind(adapter),
      load: adapter.getExecutionPermissions.bind(adapter),
      add: adapter.addExecutionPermissions.bind(adapter),
      revoke: adapter.revokeExecutionPermission.bind(adapter),
      pickReference: adapter.pickDirectory ? (kind, initialPath) => adapter.pickDirectory!({ kind, initialPath }) : undefined,
    };
  }, [adapter]);

  useEffect(() => {
    if (!connected || !projectId || !adapter.getProjectConnections) return;
    const controller = new AbortController();
    const revision = projectRevision.current;
    const current = () => !controller.signal.aborted && revision === projectRevision.current;
    adapter.getProjectConnections(projectId, { signal: controller.signal }).then((data) => {
      if (current()) setProjectSnapshot({ adapter, projectId, data, error: null });
    }).catch((error: unknown) => {
      if (!current()) return;
      const unsupported = error instanceof HubAdapterError && error.code === 'NOT_FOUND';
      setProjectSnapshot((previous) => ({
        adapter,
        projectId,
        data: !unsupported && previous?.adapter === adapter && previous.projectId === projectId ? previous.data : null,
        error: unsupported ? null : error instanceof Error ? error.message : '读取项目关联失败。',
      }));
    });
    return () => controller.abort();
  }, [adapter, connected, projectId, projectRefresh, syncTick]);

  const refreshProjectConnections = useCallback(() => setProjectRefresh((revision) => revision + 1), []);

  const mutateProjectConnection = useCallback(async (operation: (id: string) => Promise<ProjectConnections>) => {
    if (!projectId) return;
    const revision = ++projectRevision.current;
    const data = await operation(projectId);
    if (currentScope.current.adapter === adapter && currentScope.current.projectId === projectId && revision === projectRevision.current) {
      projectRevision.current += 1;
      setProjectSnapshot({ adapter, projectId, data, error: null });
    }
  }, [adapter, projectId]);

  const updateProjectConnection = useCallback(async (member?: AssistantMemberId, directory?: string) => {
    if (!adapter.associateProject || !adapter.confirmProjectConnection) return;
    return mutateProjectConnection((id) => member
      ? adapter.confirmProjectConnection!(id, member) : adapter.associateProject!(id, directory));
  }, [adapter, mutateProjectConnection]);

  const connectProjectDirectory = useCallback(async (directory: string, expected: string | null) => {
    if (!adapter.connectProjectDirectory) throw new Error('请更新工作台后重试目录连接。');
    try {
      await mutateProjectConnection(id => adapter.connectProjectDirectory!(id, directory, expected));
    } catch (error) {
      refreshProjectConnections();
      throw error;
    }
  }, [adapter, mutateProjectConnection, refreshProjectConnections]);

  const authorizeProjectDirectory = useCallback(async (member: AssistantMemberId, directory: string) => {
    if (!adapter.authorizeProjectDirectory) throw new Error('当前连接未提供项目目录授权。');
    try {
      await mutateProjectConnection((id) => adapter.authorizeProjectDirectory!(id, member, directory));
    } catch (error) {
      if (error instanceof HubAdapterError && error.status === 409) refreshProjectConnections();
      throw error;
    }
  }, [adapter, mutateProjectConnection, refreshProjectConnections]);

  useEffect(() => {
    if (!connected || !adapter.listWorkspaces) return;
    const controller = new AbortController();
    const revision = workspaceRevision.current;
    const isCurrent = () => !controller.signal.aborted && revision === workspaceRevision.current;
    setWorkspaceSnapshot((previous) => ({
      adapter, items: previous?.adapter === adapter ? previous.items : [], loading: true, error: null,
    }));
    adapter.listWorkspaces({ signal: controller.signal }).then((items) => {
      if (isCurrent()) setWorkspaceSnapshot({ adapter, items, loading: false, error: null });
    }).catch((error: unknown) => {
      if (isCurrent()) setWorkspaceSnapshot((previous) => ({
        adapter, items: previous?.adapter === adapter ? previous.items : [], loading: false,
        error: error instanceof Error ? error.message : '读取工作区失败。',
      }));
    });
    return () => controller.abort();
  }, [adapter, connected, syncTick, workspaceRefresh]);

  const refreshWorkspaces = useCallback(() => setWorkspaceRefresh((revision) => revision + 1), []);

  const keepWorkspace = useCallback((workspace: WorkspaceSummary) => {
    if (currentScope.current.adapter !== adapter) return workspace;
    workspaceRevision.current += 1;
    setWorkspaceSnapshot((previous) => {
      const items = previous?.adapter === adapter ? previous.items ?? [] : [];
      const exists = items.some((item) => item.workspaceId === workspace.workspaceId);
      return { adapter, loading: false, error: null, items: exists
        ? items.map((item) => item.workspaceId === workspace.workspaceId ? workspace : item)
        : [...items, workspace] };
    });
    refreshWorkspaces();
    return workspace;
  }, [adapter, refreshWorkspaces]);

  const createWorkspace = useCallback(async (request: CreateWorkspaceRequest) => {
    if (!adapter.createWorkspace) throw new Error('当前连接不支持保存工作区。');
    return keepWorkspace(await adapter.createWorkspace(request));
  }, [adapter, keepWorkspace]);

  const renameWorkspace = useCallback(async (workspaceId: string, name: string) => {
    if (!adapter.renameWorkspace) throw new Error('当前连接不支持重命名工作区。');
    return keepWorkspace(await adapter.renameWorkspace(workspaceId, name));
  }, [adapter, keepWorkspace]);

  useEffect(() => {
    if (!connected || !watchApprovals || !adapter.listWorkbenchApprovals) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1200;
    const poll = async () => {
      const revision = approvalRevision.current;
      try {
        const items = await adapter.listWorkbenchApprovals!({ signal: controller.signal });
        if (!controller.signal.aborted && revision === approvalRevision.current) {
          setApprovalSnapshot((previous) => previous?.adapter === adapter && !previous.error &&
            previous.items.length === items.length && previous.items.every((item, index) =>
              item.id === items[index].id && item.projectTitle === items[index].projectTitle && item.taskTitle === items[index].taskTitle &&
              item.action === items[index].action && item.scope === items[index].scope && item.rememberable === items[index].rememberable)
            ? previous : { adapter, items, error: null });
        }
        delay = 1200;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof HubAdapterError && (error.code === 'NOT_FOUND' || error.status === 405 || error.status === 501)) {
          setApprovalSnapshot(null);
          return;
        }
        if (revision === approvalRevision.current) {
          setApprovalSnapshot((previous) => ({
            adapter, items: previous?.adapter === adapter ? previous.items : [],
            error: error instanceof Error ? error.message : '读取审批失败。',
          }));
        }
        delay = 3000;
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [adapter, approvalRefresh, connected, syncTick, watchApprovals]);

  const refreshApprovals = useCallback(() => setApprovalRefresh((revision) => revision + 1), []);

  const decideWorkbenchApproval = useCallback(async (id: string, decision: WorkbenchApprovalDecision) => {
    if (!adapter.decideWorkbenchApproval) return;
    approvalRevision.current += 1;
    try {
      await adapter.decideWorkbenchApproval(id, decision);
    } finally {
      approvalRevision.current += 1;
    }
    setApprovalSnapshot((previous) => previous?.adapter === adapter
      ? { ...previous, items: previous.items.filter((item) => item.id !== id) } : previous);
    if (decision === 'allow_task') setPermissionRefresh(value => value + 1);
  }, [adapter]);

  const currentProject = projectSnapshot?.adapter === adapter && projectSnapshot.projectId === projectId ? projectSnapshot : null;
  const currentApprovals = connected && approvalSnapshot?.adapter === adapter ? approvalSnapshot : null;
  const currentWorkspaces = workspaceSnapshot?.adapter === adapter ? workspaceSnapshot : null;
  const workspaceSupported = Boolean(adapter.listWorkspaces) && currentWorkspaces?.items !== null;
  return {
    workBuddyPairing: connected ? adapter.workBuddyPairing : undefined,
    workBuddyIntlPairing: connected ? adapter.workBuddyIntlPairing : undefined,
    projectConnections: currentProject?.data ?? null,
    projectConnectionsError: currentProject?.error ?? null,
    refreshProjectConnections,
    connectProjectDirectory: adapter.connectProjectDirectory ? connectProjectDirectory : undefined,
    updateProjectConnection,
    authorizeProjectDirectory,
    workspaces: workspaceSupported ? currentWorkspaces?.items ?? [] : undefined,
    workspacesLoading: workspaceSupported && connected && (!currentWorkspaces || currentWorkspaces.loading),
    workspacesError: currentWorkspaces?.error ?? null,
    refreshWorkspaces,
    createWorkspace: adapter.createWorkspace ? createWorkspace : undefined,
    renameWorkspace: adapter.renameWorkspace ? renameWorkspace : undefined,
    pendingApprovals: currentApprovals?.items ?? null,
    approvalsError: currentApprovals?.error ?? null,
    refreshApprovals,
    decideWorkbenchApproval,
    executionPermissionsApi,
    executionPermissionsRefreshKey: `${syncTick}:${permissionRefresh}`,
  };
}
