import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  FolderTree,
  Layers,
  List,
  PanelLeftClose,
  Pencil,
  Plus,
  Search,
  Tag,
  X,
} from 'lucide-react';
import {
  ALL_ASSISTANTS,
  MEMBER_PROFILES,
  WORKFLOW_STAGES,
  getMemberProfile,
  getTaskModeLabel,
  getTaskOwnerLabel,
  getTaskStatusLabel,
} from '../constants/members';
import { HubAdapterError } from '../api/hubAdapter';
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
} from '../hooks/useConsoleState';
import type {
  AssistantMemberId,
  CreateProjectRequest,
  CreateTaskRequest,
  DirectoryPickResult,
  ProjectConnections,
  ProjectSummary,
  TaskMode,
  TaskSummary,
  WorkflowRoles,
  WorkspaceSummary,
} from '../types/hub';
import {
  isDesktopApp,
  openDirectoryInExplorer,
} from '../utils/desktopBridge';
import { ProjectConnectionPanel } from './ProjectConnectionPanel';
import {
  createExecutionPermissions, emptyPermissionDraft, supportsManagedTaskPermissions,
  TaskPermissionFields, type ExecutionPermissionsApi, type PermissionDraft,
} from './TaskExecutionPermissions';
import { readTaskModels, TaskModelFields, type LoadModelCapabilities } from './TaskModelFields';
import { WorkspaceManager } from './WorkspaceManager';

interface ProjectSidebarProps {
  isOpen: boolean;
  sidebarWidth: number;
  onResizeSidebar: (width: number) => void;
  isModalBlockingEscape?: boolean;
  onClose: () => void;
  projects: ProjectSummary[];
  projectsLoading: boolean;
  projectsError: string | null;
  selectedProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  tasks: TaskSummary[];
  tasksLoading: boolean;
  tasksError: string | null;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  canCreateProject: boolean;
  canCreateTask: boolean;
  canEditProjectTags: boolean;
  onCreateProject: (request: CreateProjectRequest) => Promise<ProjectSummary>;
  onCreateTask: (request: CreateTaskRequest) => Promise<TaskSummary>;
  getProjectModelCapabilities?: LoadModelCapabilities;
  executionPermissionsApi?: ExecutionPermissionsApi;
  onUpdateProjectTags: (projectId: string, tags: string[]) => Promise<string[]>;
  onManageProject?: (project: ProjectSummary) => void;
  onOpenArchive?: () => void;
  onPickDirectory: (initialPath?: string) => Promise<DirectoryPickResult>;
  workspaces?: WorkspaceSummary[];
  workspacesLoading?: boolean;
  workspacesError?: string | null;
  onRefreshWorkspaces?: () => void;
  onCreateWorkspace?: (request: { name: string; directory: string }) => Promise<WorkspaceSummary>;
  onRenameWorkspace?: (workspaceId: string, name: string) => Promise<WorkspaceSummary>;
  projectConnections: ProjectConnections | null;
  projectConnectionsError: string | null;
  onRefreshProjectConnections: () => void;
  onUpdateProjectConnection: (member?: AssistantMemberId, directory?: string) => Promise<void>;
  onAuthorizeProjectDirectory: (member: AssistantMemberId, directory: string) => Promise<void>;
}

function slugifyId(input: string, prefix: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  if (ascii.length >= 2) return ascii;
  return `${prefix}-${Date.now().toString(36).slice(-5)}`;
}

function parseTagsInput(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[,，、;\s]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function handleListKeyDown(
  event: KeyboardEvent<HTMLElement>,
  ids: string[],
  currentId: string | null,
  onSelect: (id: string) => void,
) {
  if (ids.length === 0) return;
  const currentIndex = currentId ? ids.indexOf(currentId) : -1;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    const nextIndex = (currentIndex + 1 + ids.length) % ids.length;
    onSelect(ids[nextIndex]);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    const prevIndex =
      currentIndex <= 0 ? ids.length - 1 : (currentIndex - 1) % ids.length;
    onSelect(ids[prevIndex]);
  }
}

export function ProjectSidebar({
  isOpen,
  sidebarWidth,
  onResizeSidebar,
  isModalBlockingEscape = false,
  onClose,
  projects,
  projectsLoading,
  projectsError,
  selectedProjectId,
  onSelectProject,
  tasks,
  tasksLoading,
  tasksError,
  selectedTaskId,
  onSelectTask,
  canCreateProject,
  canCreateTask,
  canEditProjectTags,
  onCreateProject,
  onCreateTask,
  getProjectModelCapabilities,
  executionPermissionsApi,
  onUpdateProjectTags,
  onManageProject,
  onOpenArchive,
  onPickDirectory,
  workspaces,
  workspacesLoading,
  workspacesError,
  onRefreshWorkspaces,
  onCreateWorkspace,
  onRenameWorkspace,
  projectConnections,
  projectConnectionsError,
  onRefreshProjectConnections,
  onUpdateProjectConnection,
  onAuthorizeProjectDirectory,
}: ProjectSidebarProps) {
  // 宽屏下常驻停靠并支持拖拽调宽；窄屏（<= 960px）自动退化为悬浮抽屉
  const [isOverlayMode, setIsOverlayMode] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width: 960px)').matches;
  });

  // 窄宽度（拖到 < 410px 或窄屏）自动切换两步钻取（项目 <-> 事项）
  const [compactLevel, setCompactLevel] = useState<'projects' | 'tasks'>('projects');
  const [isResizing, setIsResizing] = useState(false);

  const [projectQuery, setProjectQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [groupByTag, setGroupByTag] = useState<boolean>(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const [taskQuery, setTaskQuery] = useState('');
  const [taskModeFilter, setTaskModeFilter] = useState<'all' | TaskMode>('all');

  // 新建项目表单
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjectTitle, setNewProjectTitle] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [newProjectWorkspace, setNewProjectWorkspace] = useState('');
  const [newProjectWorkspaceId, setNewProjectWorkspaceId] = useState('');
  const [showWorkspaceManager, setShowWorkspaceManager] = useState(false);
  const [workspacePickHint, setWorkspacePickHint] = useState<string | null>(null);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [newProjectTags, setNewProjectTags] = useState('');
  const [newProjectDesc, setNewProjectDesc] = useState('');
  const [newProjectMembers, setNewProjectMembers] = useState<AssistantMemberId[]>([
    'codex',
    'antigravity',
    'deepseek',
  ]);
  const [projectFormBusy, setProjectFormBusy] = useState(false);
  const [projectFormError, setProjectFormError] = useState<string | null>(null);

  // 当前项目标签快捷编辑
  const [showTagAdder, setShowTagAdder] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [tagSaving, setTagSaving] = useState(false);
  const [explorerFeedback, setExplorerFeedback] = useState<string | null>(null);

  // 新建事项表单
  const [showNewTask, setShowNewTask] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskGoal, setNewTaskGoal] = useState('');
  const [newTaskOwner, setNewTaskOwner] = useState<AssistantMemberId>('antigravity');
  const [newTaskMode, setNewTaskMode] = useState<TaskMode>('daily');
  const [additionalLaunchMembers, setAdditionalLaunchMembers] = useState<AssistantMemberId[]>(ALL_ASSISTANTS);
  const [taskFormBusy, setTaskFormBusy] = useState(false);
  const [taskFormError, setTaskFormError] = useState<string | null>(null);
  const [submittedTasks, setSubmittedTasks] = useState(new Map<string, CreateTaskRequest>());
  const [permissionDraft, setPermissionDraft] = useState<PermissionDraft>(emptyPermissionDraft);
  const [workflowRoleChoices, setWorkflowRoleChoices] = useState<Partial<WorkflowRoles>>({});

  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(max-width: 960px)');
    const handleChange = () => setIsOverlayMode(mq.matches);
    handleChange();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
      return () => mq.removeEventListener('change', handleChange);
    }
    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, []);

  // 仅在窄屏悬浮抽屉模式下响应 Esc 收起，避免桌面 IDE 停靠栏被误关
  useEffect(() => {
    if (!isOpen || !isOverlayMode || isModalBlockingEscape) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isOverlayMode, isModalBlockingEscape, onClose]);

  useEffect(() => {
    setShowTagAdder(false);
    setTagDraft('');
    setExplorerFeedback(null);
    setAdditionalLaunchMembers(ALL_ASSISTANTS);
    setPermissionDraft(emptyPermissionDraft());
    setWorkflowRoleChoices({});
  }, [selectedProjectId]);

  // 汇总全部项目分类标签与计数
  const allTagStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const project of projects) {
      const tags = Array.isArray(project.tags) ? project.tags : [];
      if (tags.length === 0) {
        counts.set('未分类', (counts.get('未分类') ?? 0) + 1);
      } else {
        for (const tag of tags) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
    }
    return Array.from(counts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => {
        if (a.tag === '未分类') return 1;
        if (b.tag === '未分类') return -1;
        return b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN');
      });
  }, [projects]);

  // 若选中的标签已不存在则自动回到“全部”
  useEffect(() => {
    if (selectedTag && !allTagStats.some((item) => item.tag === selectedTag)) {
      setSelectedTag(null);
    }
  }, [allTagStats, selectedTag]);

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    return projects.filter((p) => {
      const tags = Array.isArray(p.tags) && p.tags.length > 0 ? p.tags : ['未分类'];
      if (selectedTag && !tags.includes(selectedTag)) {
        return false;
      }
      if (!q) return true;
      return (
        p.title.toLowerCase().includes(q) ||
        p.projectId.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [projectQuery, projects, selectedTag]);

  // 按主分类标签分组（保证每个项目在 DOM 中唯一展示，不重复）
  const groupedProjects = useMemo(() => {
    const map = new Map<string, ProjectSummary[]>();
    for (const project of filteredProjects) {
      const tags =
        Array.isArray(project.tags) && project.tags.length > 0
          ? project.tags
          : ['未分类'];
      const bucket = selectedTag && tags.includes(selectedTag) ? selectedTag : tags[0];
      const existing = map.get(bucket) ?? [];
      existing.push(project);
      map.set(bucket, existing);
    }
    return Array.from(map.entries()).map(([tag, items]) => ({ tag, items }));
  }, [filteredProjects, selectedTag]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    return tasks.filter((t) => {
      if (taskModeFilter !== 'all' && t.mode !== taskModeFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.taskId.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q)
      );
    });
  }, [taskModeFilter, taskQuery, tasks]);

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragStartRef.current = {
      startX: event.clientX,
      startWidth: sidebarWidth,
    };
    setIsResizing(true);

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const handleMove = (moveEvent: PointerEvent) => {
      if (!dragStartRef.current) return;
      const delta = moveEvent.clientX - dragStartRef.current.startX;
      onResizeSidebar(dragStartRef.current.startWidth + delta);
    };

    const handleUp = () => {
      dragStartRef.current = null;
      setIsResizing(false);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
  };

  const handleResizerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onResizeSidebar(sidebarWidth - 24);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onResizeSidebar(sidebarWidth + 24);
    } else if (event.key === 'Home') {
      event.preventDefault();
      onResizeSidebar(280);
    } else if (event.key === 'End') {
      event.preventDefault();
      onResizeSidebar(560);
    }
  };

  if (!isOpen) {
    return null;
  }

  const selectedProject =
    projects.find((p) => p.projectId === selectedProjectId) ?? null;
  const retryTask = selectedProjectId ? submittedTasks.get(selectedProjectId) : undefined;
  const projectMembers = selectedProject?.activeMembers.length ? selectedProject.activeMembers : ALL_ASSISTANTS;
  const taskOwner = projectMembers.includes(newTaskOwner) ? newTaskOwner : projectMembers[0];
  const runnableMembers = projectConnections?.apps.filter((app) => app.runnable && projectMembers.includes(app.member))
    .map((app) => app.member) ?? [];
  const launchMembers = runnableMembers.filter((member) => member === taskOwner || additionalLaunchMembers.includes(member));
  const visibleTaskMode = retryTask ? (retryTask.workflow ? 'workflow' : 'daily') : newTaskMode;
  const workflowRoles = Object.fromEntries(WORKFLOW_STAGES.map(({ id, defaultRole }) => {
    const submittedRole = retryTask?.workflow?.roles?.[id];
    if (submittedRole) return [id, submittedRole];
    const choice = id === 'execute' ? permissionDraft.executor : workflowRoleChoices[id];
    const role = choice && projectMembers.includes(choice) ? choice :
      projectMembers.includes(defaultRole) ? defaultRole : runnableMembers[0] ?? projectMembers[0];
    return [id, role];
  })) as WorkflowRoles;
  const workflowMembers = [...new Set(Object.values(workflowRoles))];
  const workflowUnready = projectConnections
    ? workflowMembers.filter((member) => !runnableMembers.includes(member)) : [];
  const projectDirectory = projectConnections?.directory ?? selectedProject?.workspaceLabel ?? '';
  const projectWorkspace = workspaces?.find((workspace) =>
    selectedProject?.workspaceId ? workspace.workspaceId === selectedProject.workspaceId : workspace.directory === projectDirectory,
  );
  const selectedWorkspace = workspaces?.find((workspace) => workspace.workspaceId === newProjectWorkspaceId);
  const isCompactSidebar = isOverlayMode || sidebarWidth < 410;

  const toggleMemberSelection = (memberId: AssistantMemberId) => {
    setNewProjectMembers((prev) => {
      if (prev.includes(memberId)) {
        return prev.length > 1 ? prev.filter((m) => m !== memberId) : prev;
      }
      return [...prev, memberId];
    });
  };

  const handleSubmitProject = async (event: FormEvent) => {
    event.preventDefault();
    if (projectFormBusy) return;
    const title = newProjectTitle.trim();
    if (!title) {
      setProjectFormError('请填写项目名称。');
      return;
    }
    if (workspaces !== undefined && !selectedWorkspace?.available) {
      setProjectFormError('请选择一个可用的工作区。');
      return;
    }
    const projectId = newProjectId.trim() || slugifyId(title, 'proj');
    const parsedTags = parseTagsInput(newProjectTags);
    setProjectFormBusy(true);
    setProjectFormError(null);
    try {
      await onCreateProject({
        projectId,
        title,
        description: newProjectDesc.trim() || `围绕「${title}」开展三助手协作。`,
        ...(selectedWorkspace
          ? { workspaceId: selectedWorkspace.workspaceId }
          : { workspaceLabel: newProjectWorkspace.trim() }),
        tags: parsedTags.length > 0 ? parsedTags : undefined,
        members: newProjectMembers,
      });
      setNewProjectTitle('');
      setNewProjectId('');
      setNewProjectWorkspace('');
      setNewProjectWorkspaceId('');
      setWorkspacePickHint(null);
      setNewProjectTags('');
      setNewProjectDesc('');
      setShowNewProject(false);
      setCompactLevel('tasks');
    } catch (error) {
      setProjectFormError(
        error instanceof Error ? error.message : '新建项目失败。',
      );
    } finally {
      setProjectFormBusy(false);
    }
  };

  const handleBrowseWorkspaceDirectory = async () => {
    if (pickingDirectory) return;
    setPickingDirectory(true);
    setProjectFormError(null);
    try {
      const picked = await onPickDirectory(newProjectWorkspace);
      if (picked.cancelled) {
        return;
      }
      if (
        (picked.source === 'desktop_app' || picked.source === 'native_hub') &&
        picked.path
      ) {
        setNewProjectWorkspace(picked.path);
        setWorkspacePickHint(
          picked.source === 'desktop_app'
            ? '已通过桌面端文件管理器填入完整本地路径。'
            : '已通过本机文件管理器填入完整本地路径。',
        );
        return;
      }
      if (picked.folderName) {
        setNewProjectWorkspace(picked.folderName);
        setWorkspacePickHint(
          `已选中文件夹「${picked.folderName}」。浏览器安全限制无法直接读取盘符，请手动补全实际路径。`,
        );
      }
    } catch (error) {
      setProjectFormError(
        error instanceof Error ? error.message : '打开目录选择器失败，请手动输入路径。',
      );
    } finally {
      setPickingDirectory(false);
    }
  };

  const handleAddTagsToSelectedProject = async (rawTags: string) => {
    if (!selectedProject || tagSaving) return;
    const toAdd = parseTagsInput(rawTags);
    if (toAdd.length === 0) return;
    const current = Array.isArray(selectedProject.tags) ? selectedProject.tags : [];
    const merged = [...new Set([...current.filter((t) => t !== '未分类'), ...toAdd])];
    setTagSaving(true);
    try {
      await onUpdateProjectTags(selectedProject.projectId, merged);
      setTagDraft('');
      setShowTagAdder(false);
    } finally {
      setTagSaving(false);
    }
  };

  const handleRemoveTagFromSelectedProject = async (tagToRemove: string) => {
    if (!selectedProject || tagSaving) return;
    const current = Array.isArray(selectedProject.tags) ? selectedProject.tags : [];
    const next = current.filter((t) => t !== tagToRemove);
    setTagSaving(true);
    try {
      await onUpdateProjectTags(selectedProject.projectId, next);
    } finally {
      setTagSaving(false);
    }
  };

  const handleSubmitTask = async (form: HTMLFormElement, launch = false) => {
    if (!selectedProject || taskFormBusy) return;
    if (!retryTask && launch && (newTaskMode !== 'daily' || launchMembers.length === 0)) return;
    const title = retryTask?.title ?? newTaskTitle.trim();
    const goal = retryTask?.goal ?? newTaskGoal.trim();
    if (!title) {
      setTaskFormError('请填写事项名称。');
      return;
    }
    let request = retryTask;
    if (!request) {
      const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(16).slice(2, 10);
      const memberModels = readTaskModels(form, projectMembers);
      let executionPermissions: CreateTaskRequest['executionPermissions'];
      if (executionPermissionsApi) {
        try {
          const workflowMode = newTaskMode === 'workflow';
          const executor = workflowMode ? workflowRoles.execute : launchMembers.length === 1 ? launchMembers[0] : null;
          executionPermissions = createExecutionPermissions(permissionDraft, projectMembers, executor, !workflowMode);
          if (executionPermissions?.projectWrite || executionPermissions?.testIds?.length || executionPermissions?.references?.length) {
            if (workflowMode) {
              const incompatibleRoles = WORKFLOW_STAGES.filter(({ id }) => !supportsManagedTaskPermissions(workflowRoles[id]));
              if (incompatibleRoles.length) {
                throw new Error(`Antigravity当前通道无法运行带执行权限的事项。请在「六步岗位负责人」中调整${incompatibleRoles.map(role => role.label).join('、')}岗位。`);
              }
            } else {
              if (executionPermissions.executor && !supportsManagedTaskPermissions(executionPermissions.executor)) {
                throw new Error('Antigravity当前通道无法运行带执行权限的事项。请在「执行权限」里选择Codex或DeepSeek作为执行者。');
              }
              if (launch && launchMembers.some(member => !supportsManagedTaskPermissions(member))) {
                throw new Error('Antigravity当前通道无法运行带执行权限的事项。请调整当前负责人或同时启动的助手，也可以选择「仅创建事项」。');
              }
            }
          }
        } catch (error) {
          setTaskFormError(error instanceof Error ? error.message : '请检查所选事项权限。');
          return;
        }
      }
      request = {
        projectId: selectedProject.projectId,
        taskId: `${slugifyId(title, 'task')}-${suffix}`,
        title,
        goal,
        initiator: 'user',
        currentOwner: newTaskMode === 'workflow' ? workflowRoles.draft : taskOwner,
        ...(Object.keys(memberModels).length > 0 && { memberModels }),
        ...(executionPermissions && { executionPermissions }),
        launchMembers: launch ? launchMembers : undefined,
        workflow: newTaskMode === 'workflow' ? { roles: workflowRoles, autoFinalize: true } : undefined,
      };
    }
    setTaskFormBusy(true);
    setTaskFormError(null);
    let needsRetry = false;
    try {
      await onCreateTask(request);
      setNewTaskTitle('');
      setNewTaskGoal('');
      setNewTaskMode('daily');
      setAdditionalLaunchMembers(ALL_ASSISTANTS);
      setPermissionDraft(emptyPermissionDraft());
      setWorkflowRoleChoices({});
      setShowNewTask(false);
      if (isOverlayMode) {
        onClose();
      }
    } catch (error) {
      needsRetry = error instanceof HubAdapterError &&
        (['DISCONNECTED', 'INVALID_RESPONSE'].includes(error.code) || (error.status ?? 0) >= 500);
      setTaskFormError(needsRetry ? '未能确认创建结果，请用同一编号重试。'
        : error instanceof Error ? error.message : '新建事项失败。');
    } finally {
      const attempted = request;
      setSubmittedTasks((current) => {
        const next = new Map(current);
        if (needsRetry) next.set(attempted.projectId, attempted);
        else next.delete(attempted.projectId);
        return next;
      });
      setTaskFormBusy(false);
    }
  };

  const renderProjectRow = (project: ProjectSummary) => {
    const isActive = project.projectId === selectedProjectId;
    const tags = Array.isArray(project.tags) ? project.tags : [];
    return (
      <li key={project.projectId}>
        <button
          type="button"
          className={`project-item ${isActive ? 'is-active' : ''}`}
          aria-current={isActive ? 'true' : undefined}
          onClick={() => {
            onSelectProject(project.projectId);
            setCompactLevel('tasks');
          }}
        >
          <div className="project-item-top">
            <span className="project-item-title">{project.title}</span>
            <span
              className={`project-task-badge ${
                project.taskCount === 0 ? 'is-empty' : ''
              }`}
            >
              {project.taskCount === 0 ? '空' : `${project.taskCount}`}
            </span>
            <ChevronRight
              size={13}
              className="hierarchy-arrow"
              aria-hidden="true"
            />
          </div>
          <div className="project-item-meta">
            <span className="project-id-code">{project.projectId}</span>
            <span>
              {Array.isArray(project.activeMembers) &&
              project.activeMembers.length > 0
                ? project.activeMembers
                    .map((m) => getMemberProfile(m).name)
                    .join('·')
                : '无成员'}
            </span>
          </div>
          {tags.length > 0 && (
            <div className="project-tags-inline">
              {tags.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className={`proj-tag-chip ${
                    selectedTag === tag ? 'is-selected' : ''
                  }`}
                >
                  #{tag}
                </span>
              ))}
              {tags.length > 3 && (
                <span className="proj-tag-chip is-more">
                  +{tags.length - 3}
                </span>
              )}
            </div>
          )}
        </button>
      </li>
    );
  };

  const existingTagSuggestions = allTagStats
    .map((item) => item.tag)
    .filter((tag) => tag !== '未分类');

  return (
    <>
      {isOverlayMode && (
        <div
          className="drawer-backdrop"
          onClick={onClose}
          aria-hidden="true"
        />
      )}

      <aside
        className={`ide-sidebar arch-drawer-hierarchy ${
          isOverlayMode ? 'is-overlay' : 'is-docked'
        } ${isCompactSidebar ? 'is-compact-sidebar' : ''} mobile-level-${compactLevel}`}
        style={isOverlayMode ? undefined : { width: `${sidebarWidth}px` }}
        aria-label="合作项目与事项导航"
        data-testid="project-drawer"
      >
        <div className="ide-sidebar-header">
          <div className="ide-sidebar-title">
            <FolderKanban size={14} aria-hidden="true" />
            <h2>项目 › 事项</h2>
            <span className="ide-width-hint">
              {isCompactSidebar ? '单列钻取' : '双列层级'}
            </span>
          </div>

          <button
            type="button"
            className="ide-collapse-btn"
            onClick={onClose}
            aria-label="收起合作项目面板"
            title="收起左侧面板"
          >
            <PanelLeftClose size={14} aria-hidden="true" />
            <span>收起</span>
          </button>
        </div>

        <div className="hierarchy-columns">
          {/* 第 1 级：合作项目独立列（含真实标签分类筛选与按标签分组） */}
          <section
            className="hierarchy-col hierarchy-col-projects"
            aria-label="合作项目"
          >
            <div className="col-toolbar">
              <div className="col-title-row">
                <span className="col-level-tag">L1</span>
                <h3>项目</h3>
                <span className="sidebar-count">{filteredProjects.length}</span>
                <button
                  type="button"
                  className={`col-icon-toggle ${groupByTag ? 'is-active' : ''}`}
                  aria-pressed={groupByTag}
                  data-testid="toggle-group-by-tag"
                  title={groupByTag ? '切换为平铺列表' : '按分类标签分组查看'}
                  onClick={() => setGroupByTag((prev) => !prev)}
                >
                  {groupByTag ? (
                    <FolderTree size={12} aria-hidden="true" />
                  ) : (
                    <List size={12} aria-hidden="true" />
                  )}
                  <span>{groupByTag ? '已分组' : '分组'}</span>
                </button>
                {canCreateProject && (
                  <button
                    type="button"
                    className={`col-action-btn ${showNewProject ? 'is-active' : ''}`}
                    onClick={() => {
                      setShowNewProject((prev) => showWorkspaceManager || !prev);
                      setShowWorkspaceManager(false);
                      setProjectFormError(null);
                    }}
                  >
                    <FolderPlus size={12} aria-hidden="true" />
                    <span>新建项目</span>
                  </button>
                )}
              </div>

              <div className="project-search-row">
                <div className="col-search-box">
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="search"
                    value={projectQuery}
                    onChange={(e) => setProjectQuery(e.target.value)}
                    placeholder="搜项目名、编号或标签…"
                    aria-label="筛选项目"
                  />
                </div>
                {workspaces !== undefined && (
                  <button
                    type="button"
                    className={`col-action-btn ${showWorkspaceManager ? 'is-active' : ''}`}
                    aria-label="管理工作区"
                    aria-expanded={showWorkspaceManager}
                    onClick={() => setShowWorkspaceManager((prev) => !prev)}
                  >
                    <FolderOpen size={12} aria-hidden="true" />
                    <span>工作区</span>
                  </button>
                )}
                {onOpenArchive && (
                  <button type="button" className="col-action-btn" aria-label="已删除" title="已删除项目与事项"
                    onClick={onOpenArchive}>
                    <Archive size={12} aria-hidden="true" />
                    <span>已删除</span>
                  </button>
                )}
              </div>

              {/* 真实分类标签筛选栏 */}
              {allTagStats.length > 0 && (
                <div
                  className="tag-filter-strip"
                  role="group"
                  aria-label="按分类标签筛选项目"
                  data-testid="project-tag-filter-bar"
                >
                  <button
                    type="button"
                    className={`tag-filter-chip ${selectedTag === null ? 'is-active' : ''}`}
                    aria-pressed={selectedTag === null}
                    onClick={() => setSelectedTag(null)}
                  >
                    <span>全部</span>
                    <span className="tag-filter-num">{projects.length}</span>
                  </button>
                  {allTagStats.map(({ tag, count }) => (
                    <button
                      key={tag}
                      type="button"
                      className={`tag-filter-chip ${selectedTag === tag ? 'is-active' : ''}`}
                      aria-pressed={selectedTag === tag}
                      onClick={() =>
                        setSelectedTag((prev) => (prev === tag ? null : tag))
                      }
                    >
                      <span>{tag}</span>
                      <span className="tag-filter-num">{count}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {showWorkspaceManager && workspaces !== undefined && (
              <WorkspaceManager
                workspaces={workspaces}
                loading={workspacesLoading}
                loadError={workspacesError}
                onClose={() => setShowWorkspaceManager(false)}
                onRefresh={onRefreshWorkspaces}
                onPickDirectory={onPickDirectory}
                onCreate={onCreateWorkspace}
                onRename={onRenameWorkspace}
                onCreated={(workspace) => {
                  if (showNewProject) setNewProjectWorkspaceId(workspace.workspaceId);
                }}
              />
            )}

            {showNewProject && !(showWorkspaceManager && workspaces !== undefined) && (
              <form
                className="inline-create-form"
                onSubmit={(e) => void handleSubmitProject(e)}
                data-testid="create-project-form"
              >
                <div className="form-header-mini">
                  <strong>新建合作项目</strong>
                  <button
                    type="button"
                    className="ghost-link-btn"
                    onClick={() => setShowNewProject(false)}
                  >
                    取消
                  </button>
                </div>
                {projectFormError && (
                  <div className="inline-alert inline-alert-error" role="alert">
                    {projectFormError}
                  </div>
                )}
                <input
                  type="text"
                  value={newProjectTitle}
                  onChange={(e) => setNewProjectTitle(e.target.value)}
                  placeholder="项目名称"
                  aria-label="新项目名称"
                  required
                />
                <input
                  type="text"
                  value={newProjectId}
                  onChange={(e) => setNewProjectId(e.target.value)}
                  placeholder="项目编号（选填，英文/数字，留空自动生成）"
                  aria-label="新项目编号"
                />
                {workspaces !== undefined ? (
                  <div className="project-workspace-field">
                    <label>
                      <span>工作区</span>
                      <select
                        aria-label="选择工作区"
                        value={newProjectWorkspaceId}
                        onChange={(event) => {
                          setNewProjectWorkspaceId(event.target.value);
                          setProjectFormError(null);
                        }}
                        disabled={workspacesLoading && workspaces.length === 0}
                        required
                      >
                        <option value="">{workspacesLoading ? '正在读取工作区…' : '选择已有工作区'}</option>
                        {workspaces.map((workspace) => (
                          <option key={workspace.workspaceId} value={workspace.workspaceId} disabled={!workspace.available}>
                            {workspace.name}{workspace.available ? '' : '（目录不可用）'}
                          </option>
                        ))}
                      </select>
                    </label>
                    {selectedWorkspace && <span className="workspace-directory">{selectedWorkspace.directory}</span>}
                    {workspacesError && (
                      <div className="inline-alert inline-alert-error" role="alert">
                        {workspacesError}{' '}
                        {onRefreshWorkspaces && <button type="button" className="ghost-mini-btn" onClick={onRefreshWorkspaces}>重试</button>}
                      </div>
                    )}
                    {!workspacesLoading && !workspacesError && workspaces.length === 0 && (
                      <p className="workspace-note">从「工作区」添加一个已有目录后即可选择。</p>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="workspace-picker-row">
                      <input
                        type="text"
                        value={newProjectWorkspace}
                        onChange={(e) => {
                          setNewProjectWorkspace(e.target.value);
                          setWorkspacePickHint(null);
                        }}
                        placeholder="本地目录路径（选填，可点右侧打开管理器）"
                        aria-label="新项目目录"
                      />
                      <button
                        type="button"
                        className="workspace-browse-btn"
                        onClick={() => void handleBrowseWorkspaceDirectory()}
                        disabled={pickingDirectory}
                        aria-label="打开文件管理器选择目录"
                        title="打开系统文件管理器选择项目文件夹"
                      >
                        <FolderSearch size={12} aria-hidden="true" />
                        <span>{pickingDirectory ? '选择中…' : '选目录'}</span>
                      </button>
                    </div>
                    {workspacePickHint && (
                      <p className="workspace-pick-hint" role="status" data-testid="workspace-pick-hint">
                        {workspacePickHint}
                      </p>
                    )}
                  </>
                )}
                <input
                  type="text"
                  value={newProjectTags}
                  onChange={(e) => setNewProjectTags(e.target.value)}
                  placeholder="分类标签（用逗号或空格分隔）"
                  aria-label="新项目分类标签"
                />
                {existingTagSuggestions.length > 0 && (
                  <div className="tag-quick-pick-row">
                    <span>已有标签：</span>
                    {existingTagSuggestions.slice(0, 5).map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="tag-suggest-btn"
                        onClick={() => {
                          const current = parseTagsInput(newProjectTags);
                          if (!current.includes(tag)) {
                            setNewProjectTags([...current, tag].join(', '));
                          }
                        }}
                      >
                        + {tag}
                      </button>
                    ))}
                  </div>
                )}
                <input
                  type="text"
                  value={newProjectDesc}
                  onChange={(e) => setNewProjectDesc(e.target.value)}
                  placeholder="一句话说明（选填）"
                  aria-label="新项目说明"
                />
                <div className="member-pick-row">
                  <span>参与：</span>
                  {ALL_ASSISTANTS.map((m) => (
                    <label key={m} className="member-pick-chip">
                      <input
                        type="checkbox"
                        checked={newProjectMembers.includes(m)}
                        onChange={() => toggleMemberSelection(m)}
                      />
                      <span>{MEMBER_PROFILES[m].name}</span>
                    </label>
                  ))}
                </div>
                <button
                  type="submit"
                  className="ink-button full-width-btn"
                  disabled={projectFormBusy || (workspaces !== undefined && !selectedWorkspace?.available)}
                >
                  {projectFormBusy ? '正在创建…' : '创建并进入该项目'}
                </button>
              </form>
            )}

            <div className="col-scroll-area">
              {projectsLoading ? (
                <div className="loading-stack" role="status" aria-live="polite">
                  <div className="skeleton-line" />
                  <div className="skeleton-line short" />
                  <span className="loading-caption">正在载入合作项目…</span>
                </div>
              ) : projectsError ? (
                <div className="inline-alert inline-alert-error" role="alert">
                  {projectsError}
                </div>
              ) : filteredProjects.length === 0 ? (
                <div className="empty-mini">
                  {projects.length === 0
                    ? '暂无合作项目，点击上方「新建项目」开始。'
                    : '没有匹配当前标签或搜索词的项目。'}
                </div>
              ) : groupByTag ? (
                <div
                  className="tag-group-list"
                  data-testid="project-tag-groups"
                >
                  {groupedProjects.map(({ tag, items }) => {
                    const isCollapsed = Boolean(collapsedGroups[tag]);
                    return (
                      <div key={tag} className="tag-group-section">
                        <button
                          type="button"
                          className="tag-group-header"
                          aria-expanded={!isCollapsed}
                          onClick={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [tag]: !prev[tag],
                            }))
                          }
                        >
                          {isCollapsed ? (
                            <ChevronRight size={12} aria-hidden="true" />
                          ) : (
                            <ChevronDown size={12} aria-hidden="true" />
                          )}
                          <Tag size={11} aria-hidden="true" />
                          <span className="tag-group-name">{tag}</span>
                          <span className="tag-group-count">{items.length}</span>
                        </button>
                        {!isCollapsed && (
                          <ul className="project-list" role="list">
                            {items.map(renderProjectRow)}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <ul
                  className="project-list"
                  role="list"
                  onKeyDown={(e) =>
                    handleListKeyDown(
                      e,
                      filteredProjects.map((p) => p.projectId),
                      selectedProjectId,
                      onSelectProject,
                    )
                  }
                >
                  {filteredProjects.map(renderProjectRow)}
                </ul>
              )}
            </div>
          </section>

          {/* 第 2 级：当前选中项目下的事项独立列（附本项目标签快捷管理） */}
          <section
            className="hierarchy-col hierarchy-col-tasks"
            aria-label="当前项目事项"
          >
            <div className="col-toolbar">
              <div className="col-title-row">
                <button
                  type="button"
                  className="mobile-back-btn"
                  onClick={() => setCompactLevel('projects')}
                >
                  <ArrowLeft size={12} aria-hidden="true" />
                  <span>项目</span>
                </button>
                <span className="col-level-tag is-l2">L2</span>
                <Layers size={12} aria-hidden="true" />
                <h3 className="truncate-heading">
                  {selectedProject ? selectedProject.title : '未选项目'}
                </h3>
                <span className="sidebar-count">{tasks.length}</span>
                {canCreateTask && selectedProject && (
                  <button
                    type="button"
                    className={`col-action-btn ${showNewTask ? 'is-active' : ''}`}
                    onClick={() => {
                      setShowNewTask((prev) => !prev);
                      setTaskFormError(null);
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>新建事项</span>
                  </button>
                )}
              </div>

              {/* 当前项目分类标签编辑条 */}
              {selectedProject && (
                <div
                  className="selected-project-tags-bar"
                  data-testid="project-tag-manager"
                >
                  {projectWorkspace && (
                    <span className="project-workspace-badge" title={projectWorkspace.directory}>
                      <FolderOpen size={11} aria-hidden="true" />
                      {projectWorkspace.name}
                    </span>
                  )}
                  <Tag size={11} className="tag-bar-icon" aria-hidden="true" />
                  {(selectedProject.tags ?? []).map((tag) => (
                    <span key={tag} className="editable-tag-pill">
                      <span>{tag}</span>
                      {canEditProjectTags && (
                        <button
                          type="button"
                          className="tag-remove-btn"
                          aria-label={`移除标签 ${tag}`}
                          disabled={tagSaving}
                          onClick={() =>
                            void handleRemoveTagFromSelectedProject(tag)
                          }
                        >
                          <X size={10} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  ))}
                  {canEditProjectTags && (
                    <button
                      type="button"
                      className="tag-add-trigger"
                      onClick={() => setShowTagAdder((prev) => !prev)}
                      aria-expanded={showTagAdder}
                    >
                      + 标签
                    </button>
                  )}
                  {onManageProject && selectedProject.revision !== undefined && (
                    <button type="button" className="tag-explorer-btn" disabled={tagSaving} onClick={() => onManageProject(selectedProject)}>
                      <Pencil size={11} aria-hidden="true" />
                      <span>管理项目</span>
                    </button>
                  )}
                  {isDesktopApp() &&
                    /^[A-Za-z]:[\\/]/.test(
                      projectDirectory,
                    ) && (
                      <button
                        type="button"
                        className="tag-explorer-btn"
                        aria-label="在文件管理器中打开项目目录"
                        title={`在资源管理器中打开 ${projectDirectory}`}
                        onClick={async () => {
                          setExplorerFeedback(null);
                          const res = await openDirectoryInExplorer(projectDirectory);
                          if (!res.ok && res.error) {
                            setExplorerFeedback(res.error);
                          }
                        }}
                      >
                        <FolderOpen size={11} aria-hidden="true" />
                        <span>打开目录</span>
                      </button>
                    )}
                </div>
              )}

              {selectedProject && projectConnections && (
                <ProjectConnectionPanel key={selectedProject.projectId} connections={projectConnections}
                  workspaceLabel={selectedProject.workspaceLabel} onPickDirectory={onPickDirectory}
                  refreshError={projectConnectionsError} onRefresh={onRefreshProjectConnections}
                  onUpdate={onUpdateProjectConnection} onAuthorizeDirectory={onAuthorizeProjectDirectory} />
              )}
              {!projectConnections && projectConnectionsError && (
                <div className="inline-alert inline-alert-error" role="alert">
                  {projectConnectionsError}{' '}
                  <button type="button" className="ghost-mini-btn" onClick={onRefreshProjectConnections}>重试读取关联状态</button>
                </div>
              )}

              {explorerFeedback && (
                <p className="workspace-pick-hint" role="alert">
                  {explorerFeedback}
                </p>
              )}

              {showTagAdder && selectedProject && (
                <form
                  className="tag-adder-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAddTagsToSelectedProject(tagDraft);
                  }}
                >
                  <input
                    type="text"
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    placeholder="输入新分类标签…"
                    aria-label="添加项目分类标签"
                    autoFocus
                  />
                  <button
                    type="submit"
                    className="ink-button tag-adder-submit"
                    disabled={tagSaving || !tagDraft.trim()}
                  >
                    添加
                  </button>
                </form>
              )}

              <div className="task-filter-row">
                <div className="col-search-box">
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="search"
                    value={taskQuery}
                    onChange={(e) => setTaskQuery(e.target.value)}
                    placeholder="筛选本项目事项…"
                    aria-label="筛选事项"
                  />
                </div>
                <div
                  className="mini-mode-filter"
                  role="group"
                  aria-label="按模式筛选事项"
                >
                  {(['all', 'daily', 'workflow'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={taskModeFilter === mode ? 'is-active' : ''}
                      onClick={() => setTaskModeFilter(mode)}
                    >
                      {mode === 'all'
                        ? '全部'
                        : mode === 'daily'
                          ? '日常'
                          : '工作流'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {showNewTask && selectedProject && (
              <form
                className="inline-create-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSubmitTask(event.currentTarget, newTaskMode === 'daily' && launchMembers.length > 0);
                }}
                data-testid="create-task-form"
              >
                <div className="form-header-mini">
                  <strong>在「{selectedProject.title}」新建事项</strong>
                  <button
                    type="button"
                    className="ghost-link-btn"
                    onClick={() => setShowNewTask(false)}
                  >
                    取消
                  </button>
                </div>
                {(taskFormError || retryTask) && (
                  <div className="inline-alert inline-alert-error" role="alert">
                    {taskFormError ?? '未能确认创建结果，请用同一编号重试。'}
                  </div>
                )}
                <input
                  type="text"
                  value={retryTask?.title ?? newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="事项名称"
                  aria-label="新事项名称"
                  disabled={taskFormBusy || Boolean(retryTask)}
                  required
                />
                <textarea
                  rows={2}
                  value={retryTask?.goal ?? newTaskGoal}
                  onChange={(e) => setNewTaskGoal(e.target.value)}
                  placeholder="事项目标与验收要求（选填）"
                  aria-label="新事项目标"
                  disabled={taskFormBusy || Boolean(retryTask)}
                />
                <div className={visibleTaskMode === 'daily' ? 'form-two-col' : undefined}>
                  <label className="compact-select-field">
                    <span>起始模式</span>
                    <select
                      value={visibleTaskMode}
                      disabled={taskFormBusy || Boolean(retryTask)}
                      onChange={(e) =>
                        setNewTaskMode(e.target.value as TaskMode)
                      }
                    >
                      <option value="daily">日常模式（默认）</option>
                      <option value="workflow">六步工作流模式</option>
                    </select>
                  </label>
                  {visibleTaskMode === 'daily' && <label className="compact-select-field">
                    <span>当前负责人</span>
                    <select
                      value={retryTask?.currentOwner ?? taskOwner}
                      disabled={taskFormBusy || Boolean(retryTask)}
                      onChange={(e) =>
                        setNewTaskOwner(e.target.value as AssistantMemberId)
                      }
                    >
                      {projectMembers.map((m) => (
                        <option key={m} value={m}>
                          {MEMBER_PROFILES[m].name}
                        </option>
                      ))}
                    </select>
                  </label>}
                </div>
                {visibleTaskMode === 'workflow' && <>
                  <fieldset className="create-workflow-roles" disabled={taskFormBusy || Boolean(retryTask)}>
                    <legend>六步岗位负责人</legend>
                    {WORKFLOW_STAGES.map(({ id, label }) => (
                      <label key={id}>{label}
                        <select aria-label={`${label}负责人`} value={workflowRoles[id]} onChange={event => {
                          const member = event.target.value as AssistantMemberId;
                          if (id === 'execute') setPermissionDraft(current => ({ ...current, executor: member }));
                          else setWorkflowRoleChoices(current => ({ ...current, [id]: member }));
                        }}>
                          {retryTask ? <option value={workflowRoles[id]}>{MEMBER_PROFILES[workflowRoles[id]].name}</option>
                            : projectMembers.map(member => <option key={member} value={member}>{MEMBER_PROFILES[member].name}</option>)}
                        </select>
                      </label>
                    ))}
                  </fieldset>
                  {workflowUnready.length > 0 && <p className="popover-hint" role="status">
                    {workflowUnready.map(member => MEMBER_PROFILES[member].name).join('、')}尚未就绪，轮到时将等待。可在「三助手项目关联」查看。
                  </p>}
                </>}
                {visibleTaskMode === 'daily' && runnableMembers.length > 0 && (
                  <fieldset className="task-launch-members">
                    <legend>同时启动的助手</legend>
                    {runnableMembers.map((member) => (
                      <label key={member}>
                        <input type="checkbox" checked={(retryTask ? retryTask.launchMembers ?? [] : launchMembers).includes(member)}
                          disabled={taskFormBusy || Boolean(retryTask) || member === taskOwner}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setAdditionalLaunchMembers((current) => checked
                              ? [...current, member] : current.filter((item) => item !== member));
                          }} />
                        {MEMBER_PROFILES[member].name}
                      </label>
                    ))}
                  </fieldset>
                )}
                <TaskModelFields key={`models-${selectedProject.projectId}`} members={projectMembers}
                  load={getProjectModelCapabilities} busy={taskFormBusy}
                  submittedModels={retryTask ? retryTask.memberModels ?? {} : undefined} />
                {executionPermissionsApi && <TaskPermissionFields key={`permissions-${selectedProject.projectId}`}
                  directory={projectConnections?.directory}
                  api={executionPermissionsApi} projectId={selectedProject.projectId} members={projectMembers}
                  executor={visibleTaskMode === 'workflow' ? workflowRoles.execute : launchMembers.length === 1 ? launchMembers[0] : null}
                  chooseExecutor={visibleTaskMode === 'daily'} draft={permissionDraft} onChange={setPermissionDraft}
                  disabled={taskFormBusy} submitted={retryTask ? retryTask.executionPermissions ?? {} : undefined} />}
                <button
                  type="submit"
                  className="ink-button full-width-btn"
                  disabled={taskFormBusy}
                >
                  {taskFormBusy ? '正在创建…' : retryTask ? '重试创建（同编号）' : newTaskMode === 'workflow' ? '创建并启动六步工作流' : launchMembers.length > 0
                    ? '创建并启动' : '创建事项并打开公开群'}
                </button>
                {!retryTask && newTaskMode === 'daily' && launchMembers.length > 0 && (
                  <button type="button" className="subtle-button full-width-btn" disabled={taskFormBusy}
                    onClick={(event) => {
                      if (event.currentTarget.form) void handleSubmitTask(event.currentTarget.form);
                    }}>仅创建事项</button>
                )}
              </form>
            )}

            <div className="col-scroll-area">
              {tasksLoading ? (
                <div className="loading-stack" role="status" aria-live="polite">
                  <div className="skeleton-card" />
                  <div className="skeleton-card" />
                  <span className="loading-caption">正在载入本项目事项…</span>
                </div>
              ) : tasksError ? (
                <div className="inline-alert inline-alert-error" role="alert">
                  {tasksError}
                </div>
              ) : !selectedProject ? (
                <div className="empty-mini">请先在左侧选择合作项目。</div>
              ) : filteredTasks.length === 0 ? (
                <div className="empty-mini empty-mini-box">
                  <FolderOpen size={16} aria-hidden="true" />
                  <div>
                    <strong>
                      {tasks.length === 0
                        ? '本项目暂无协作事项'
                        : '没有符合条件的事项'}
                    </strong>
                    <p>
                      {tasks.length === 0
                        ? '可点击上方「新建事项」选择起始模式。日常事项进入后即可发言，也可从输入框下方启动工作流。'
                        : '清空筛选词或切换模式过滤查看全部事项。'}
                    </p>
                  </div>
                </div>
              ) : (
                <ul
                  className="task-list"
                  role="list"
                  onKeyDown={(e) =>
                    handleListKeyDown(
                      e,
                      filteredTasks.map((t) => t.taskId),
                      selectedTaskId,
                      onSelectTask,
                    )
                  }
                >
                  {filteredTasks.map((task) => {
                    const isActive = task.taskId === selectedTaskId;
                    return (
                      <li key={task.taskId}>
                        <button
                          type="button"
                          className={`task-item ${isActive ? 'is-active' : ''}`}
                          aria-current={isActive ? 'true' : undefined}
                          onClick={() => {
                            onSelectTask(task.taskId);
                            if (isOverlayMode) {
                              onClose();
                            }
                          }}
                        >
                          <div className="task-item-top">
                            <span className="task-item-title">{task.title}</span>
                            <span className={`status-pill status-${task.status}`}>
                              {getTaskStatusLabel(task.status)}
                            </span>
                          </div>
                          {task.goal && <p className="task-item-goal-preview">{task.goal}</p>}
                          <div className="task-item-sub">
                            <span
                              className={`mode-chip mode-chip-${task.mode}`}
                            >
                              {getTaskModeLabel(task.mode)}
                            </span>
                            <span className="version-chip">
                              {task.currentVersion}
                            </span>
                            <span className="owner-inline" title={getTaskOwnerLabel(task)}>
                              {getMemberProfile(task.currentOwner).name}
                            </span>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>
        </div>
      </aside>

      {/* 桌面端可拖拽垂直分隔边界条 */}
      {!isOverlayMode && (
        <div
          className={`sidebar-resizer ${isResizing ? 'is-dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整左侧项目与事项面板宽度"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          title="左右拖动调整宽度 · 双击还原默认宽度 · 方向键微调"
          data-testid="sidebar-resizer"
          onPointerDown={startResize}
          onDoubleClick={() => onResizeSidebar(DEFAULT_SIDEBAR_WIDTH)}
          onKeyDown={handleResizerKeyDown}
        />
      )}
    </>
  );
}
