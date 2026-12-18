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
  WORKBUDDY_MEMBERS,
  isWorkBuddyMember,
  MEMBER_PROFILES,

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
  MemberId,
  WorkspaceSummary,
} from '../types/hub';
import {
  isDesktopApp,
  openDirectoryInExplorer,
} from '../utils/desktopBridge';
import { WorkbenchDialog } from './WorkbenchDialog';
import { ProjectExclusions,ownerNotice } from './ProjectExclusions';
import { ProjectConnectionPanel } from './ProjectConnectionPanel';
import type { WorkBuddyPairingApi, WorkBuddyState } from '../api/workBuddyPairing';
import {
  createExecutionPermissions, emptyPermissionDraft, supportsManagedTaskPermissions,
  TaskPermissionFields, type ExecutionPermissionsApi, type PermissionDraft,
} from './TaskExecutionPermissions';
import { readTaskModels, readTaskEfforts, CreationModelFields, type LoadModelCapabilities } from './TaskModelFields';
import { WorkspaceManager } from './WorkspaceManager';
import './ProjectFlow.css';

interface ProjectSidebarProps {
  isOpen: boolean;
  sidebarWidth: number;
  onResizeSidebar: (width: number) => void;
  isModalBlockingEscape?: boolean;
  onClose: () => void;
  projects: ProjectSummary[];
  memberConnections?:import('../types/hub').MemberConnectionInfo[];
  supportsExclusions?:boolean;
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
  onCreateAddressedTask?: (request: CreateTaskRequest) => Promise<TaskSummary>;
  onCreatedForTeam?: (task: TaskSummary) => void;
  onCreatedForWorkflow?: (task: TaskSummary) => void;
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
  workBuddyPairing?: WorkBuddyPairingApi;
  workBuddyIntlPairing?: WorkBuddyPairingApi;
  projectConnectionsError: string | null;
  connectionJump?: number;
  createJump?: { kind:'task'|'project' };
  onRefreshProjectConnections: () => void;
  onUpdateProjectConnection: (member?: AssistantMemberId, directory?: string) => Promise<void>;
  onConnectProjectDirectory?: (directory: string, expected: string | null) => Promise<void>;
  onAuthorizeProjectDirectory: (member: AssistantMemberId, directory: string) => Promise<void>;
}

function useProjectPairing(api: WorkBuddyPairingApi | undefined, projectId: string | null) {
  const [snapshot, setSnapshot] = useState<{ api: WorkBuddyPairingApi; projectId: string; state: WorkBuddyState } | null>(null);
  useEffect(() => {
    if (!api || !projectId) { setSnapshot(null); return; }
    let current: AbortController;
    const refresh = () => {
      current?.abort();
      const request = new AbortController();
      current = request;
      api.status(projectId, request.signal).then(state => {
        if (!request.signal.aborted) setSnapshot({ projectId, api, state });
      }).catch(() => { if (!request.signal.aborted) setSnapshot(null); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('workbuddy-pairing-changed', refresh);
    return () => {
      current.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('workbuddy-pairing-changed', refresh);
    };
  }, [api, projectId]);
  return snapshot && snapshot.projectId === projectId && snapshot.api === api ? snapshot.state : null;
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
  projects, memberConnections=[], supportsExclusions,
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
  onCreatedForTeam,
  onCreateAddressedTask,
  onCreatedForWorkflow,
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
  workBuddyPairing,
  workBuddyIntlPairing,
  projectConnectionsError,
  connectionJump,
  createJump,
  onRefreshProjectConnections,
  onUpdateProjectConnection,
  onConnectProjectDirectory,
  onAuthorizeProjectDirectory,
}: ProjectSidebarProps) {
  // 宽屏下常驻停靠并支持拖拽调宽；窄屏（<= 960px）自动退化为悬浮抽屉
  const [isOverlayMode, setIsOverlayMode] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width: 960px)').matches;
  });

  const [chosenLevel, setCompactLevel] = useState<'projects' | 'tasks'>();
  const compactLevel = chosenLevel ?? (selectedProjectId ? 'tasks' : 'projects');
  const [showConnections, setShowConnections] = useState(false);
  useEffect(() => {
    if (!connectionJump) return;
    setCompactLevel('tasks');
    setShowConnections(true);
  }, [connectionJump]);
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
  const [excludedDraft,setExcludedDraft]=useState<AssistantMemberId[]>([]);
  const [connectOnCreate, setConnectOnCreate] = useState(false);
  const [projectFormBusy, setProjectFormBusy] = useState(false);
  const [projectFormError, setProjectFormError] = useState<string | null>(null);

  // 当前项目标签快捷编辑
  const [showTagAdder, setShowTagAdder] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [tagSaving, setTagSaving] = useState(false);
  const [explorerFeedback, setExplorerFeedback] = useState<string | null>(null);

  // 新建事项表单
  const [showNewTask, setShowNewTask] = useState(false);
  useEffect(()=>{
    if (!createJump) return;
    const task=createJump.kind==='task';
    setCompactLevel(task?'tasks':'projects');
    setShowWorkspaceManager(false);
    setShowNewTask(task);
    setShowNewProject(!task);
  },[createJump]);
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskGoal, setNewTaskGoal] = useState('');
  const [newTaskGeminiSlot, setNewTaskGeminiSlot] = useState<'' | 'edge' | 'chrome'>('');
  const [newTaskOwner, setNewTaskOwner] = useState<MemberId | null>(null);
  const [newTaskMode, setNewTaskMode] = useState<TaskMode | 'team'>('daily');
  const [taskFormBusy, setTaskFormBusy] = useState(false);
  const [taskFormError, setTaskFormError] = useState<string | null>(null);
  const [submittedTasks, setSubmittedTasks] = useState(new Map<string, {request:CreateTaskRequest; mode:TaskMode | 'team'}>());
  const [permissionDraft, setPermissionDraft] = useState<PermissionDraft>(emptyPermissionDraft);
  const pairingScope = showNewTask ? selectedProjectId : null;
  const domesticPairing = useProjectPairing(workBuddyPairing, pairingScope);
  const internationalPairing = useProjectPairing(workBuddyIntlPairing, pairingScope);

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
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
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
    setNewTaskGeminiSlot('');
    setNewTaskOwner(null);
    setNewTaskMode('daily');
    setPermissionDraft(emptyPermissionDraft());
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

  const selectedProject =
    projects.find((p) => p.projectId === selectedProjectId) ?? null;
  const retryEntry = selectedProjectId ? submittedTasks.get(selectedProjectId) : undefined;
  const retryTask = retryEntry?.request;
  const projectMembers: AssistantMemberId[] = (selectedProject?.activeMembers ?? ALL_ASSISTANTS)
    .filter(member => !isWorkBuddyMember(member));
  const visibleTaskMode = retryEntry?.mode ?? newTaskMode;
  const teamMode=visibleTaskMode==='team';
  const pairings = { workbuddy: domesticPairing, 'workbuddy-intl': internationalPairing };
  const managedPermissions = permissionDraft.workspaceToolPolicy === 'ask' || permissionDraft.projectWrite ||
    permissionDraft.testIds.length > 0 || permissionDraft.references.length > 0;
  const connectionKnown = projectConnections?.projectId === selectedProjectId && !projectConnectionsError;
  const nativeRunnable = connectionKnown && projectConnections?.manualDispatch ? projectMembers : connectionKnown && projectConnections
    ? projectConnections.apps.filter(app => app.runnable && projectMembers.includes(app.member)).map(app => app.member)
    : workspaces === undefined && !projectConnections && !projectConnectionsError ? projectMembers : [];
  const pairedDesktop = WORKBUDDY_MEMBERS.filter(member => {
    const pairing = pairings[member];
    return !selectedProject?.excludedMembers?.includes(member) && pairing?.available && pairing.state === 'paired' && pairing.localVerified !== false;
  });
  const ownerOptions = [...nativeRunnable, ...pairedDesktop]
    .filter(member => !managedPermissions || supportsManagedTaskPermissions(member));
  const leadOptions = ownerOptions.filter(supportsManagedTaskPermissions);
  const ownerChoices = teamMode ? leadOptions : ownerOptions;
  const cloudSlots=selectedProject?.cloudSlots;
  const currentCloudSlot=retryTask?.geminiSlot || newTaskGeminiSlot || cloudSlots?.active;
  const heldCloud=currentCloudSlot && cloudSlots?.held.includes(currentCloudSlot);
  const ownerHint=(id:AssistantMemberId)=>id==='gemini' && heldCloud ? '该账号待核对' :
    ownerNotice(id,memberConnections,tasks,currentCloudSlot);
  const preferred=ownerChoices.find(member=>member==='codex' && !ownerHint(member));
  const taskOwner = newTaskOwner === null ? preferred ?? 'user'
    : newTaskOwner !== 'user' && ownerChoices.includes(newTaskOwner) ? newTaskOwner : 'user';
  const ownerLost = newTaskOwner && newTaskOwner !== 'user' && taskOwner === 'user';
  const creationBlocked = !retryTask && teamMode && taskOwner === 'user';
  const workflowSlot = retryTask ? retryTask.geminiSlot : newTaskGeminiSlot || undefined;
  const chooseCloud=ownerOptions.includes('gemini') && <label className="wb-cloud-account"><span>Gemini账号</span>
    <select name="geminiSlot" value={retryTask ? retryTask.geminiSlot ?? '' : newTaskGeminiSlot}
      onChange={event => setNewTaskGeminiSlot(event.target.value as '' | 'edge' | 'chrome')}
      disabled={taskFormBusy || Boolean(retryTask)}>
      <option value="">跟随工作台{cloudSlots?' · '+(cloudSlots.active==='edge'?'Edge':'Chrome')+(cloudSlots.held.includes(cloudSlots.active)?' 待核对':''):''}</option>
      <option value="edge">账号一 · Edge{cloudSlots?.held.includes('edge')?' · 待核对':''}</option>
      <option value="chrome">账号二 · Chrome{cloudSlots?.held.includes('chrome')?' · 待核对':''}</option>
    </select>
  </label>;
  if (!isOpen) return null;

  const projectDirectory = projectConnections?.directory ?? selectedProject?.workspaceLabel ?? '';
  const projectWorkspace = workspaces?.find((workspace) =>
    selectedProject?.workspaceId ? workspace.workspaceId === selectedProject.workspaceId : workspace.directory === projectDirectory,
  );
  const selectedWorkspace = workspaces?.find((workspace) => workspace.workspaceId === newProjectWorkspaceId);
  const isCompactSidebar = isOverlayMode || sidebarWidth < 550;

  const chosenDirectory = (selectedWorkspace?.directory ?? newProjectWorkspace).trim();
  const folderName = (path: string) => path.trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
  const useDirectory = (path: string, workspaceId = '') => {
    setNewProjectTitle(title => !title.trim() || title === folderName(chosenDirectory) ? folderName(path) : title);
    setNewProjectWorkspaceId(workspaceId);
    setNewProjectWorkspace(path);
    setWorkspacePickHint(null);
    setProjectFormError(null);
  };
  const connectNow = workspaces !== undefined && connectOnCreate;
  const invalidFolder = workspaces !== undefined && (!chosenDirectory || selectedWorkspace?.available === false);

  const handleSubmitProject = async (event: FormEvent) => {
    event.preventDefault();
    if (projectFormBusy || pickingDirectory) return;
    const title = newProjectTitle.trim() || folderName(chosenDirectory);
    if (!title) {
      setProjectFormError('请填写项目名称。');
      return;
    }
    if (invalidFolder) {
      setProjectFormError('请选择一个本机项目目录。');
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
        description: newProjectDesc.trim() || `围绕「${title}」开展项目协作。`,
        ...(selectedWorkspace ? {workspaceId: selectedWorkspace.workspaceId}
          : workspaces !== undefined ? {projectDirectory: chosenDirectory} : {workspaceLabel: chosenDirectory}),
        ...(connectNow && {connectDirectory: chosenDirectory}),
        ...(supportsExclusions && excludedDraft.length?{excludedMembers:excludedDraft}:{}),
        tags: parsedTags.length > 0 ? parsedTags : undefined,
        members: [...ALL_ASSISTANTS],
      });
      setExcludedDraft([]);
      setNewProjectTitle('');
      setNewProjectId('');
      setNewProjectWorkspace('');
      setNewProjectWorkspaceId('');
      setWorkspacePickHint(null);
      setNewProjectTags('');
      setNewProjectDesc('');
      onRefreshWorkspaces?.();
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
      const picked = await onPickDirectory(chosenDirectory);
      if (picked.cancelled) {
        return;
      }
      if (
        (picked.source === 'desktop_app' || picked.source === 'native_hub') &&
        picked.path
      ) {
        useDirectory(picked.path);
        return;
      }
      if (picked.folderName) {
        useDirectory(picked.folderName);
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

  const handleSubmitTask = async (form: HTMLFormElement) => {
    if (!selectedProject || taskFormBusy || creationBlocked) return;
    const title = retryTask?.title ?? newTaskTitle.trim();
    const goal = retryTask?.goal ?? newTaskGoal.trim();
    if (!title) {
      setTaskFormError('请填写事项名称。');
      return;
    }
    let request = retryTask;
    if (!request) {
      const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(16).slice(2, 10);
      const memberModels = readTaskModels(form, ownerOptions);
      const memberEfforts = readTaskEfforts(form, ownerOptions);
      const geminiSlot = new FormData(form).get('geminiSlot');
      let executionPermissions: CreateTaskRequest['executionPermissions'];
      if (executionPermissionsApi) {
        try {
          executionPermissions = createExecutionPermissions(permissionDraft, nativeRunnable, null, true);
          if (executionPermissions?.executor && !ownerOptions.includes(executionPermissions.executor)) {
            throw new Error('执行者已不可用，请在执行权限里调整。');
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
        currentOwner: taskOwner,
        ...(Object.keys(memberEfforts).length > 0 && {memberEfforts}),
        ...(Object.keys(memberModels).length > 0 && { memberModels }),
        ...(geminiSlot === 'edge' || geminiSlot === 'chrome' ? { geminiSlot } : {}),
        ...(executionPermissions && { executionPermissions }),
      };
    }
    setTaskFormBusy(true);
    setTaskFormError(null);
    let needsRetry = false;
    try {
      const create = visibleTaskMode === 'daily' && onCreateAddressedTask ? onCreateAddressedTask : onCreateTask;
      const created = await create(request);
      if (teamMode) onCreatedForTeam?.(created);
      if (visibleTaskMode === 'workflow') onCreatedForWorkflow?.(created);
      setNewTaskTitle('');
      setNewTaskGoal('');
      setNewTaskGeminiSlot('');
      setNewTaskMode('daily');
      setNewTaskOwner(null);
      setPermissionDraft(emptyPermissionDraft());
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
        if (needsRetry) next.set(attempted.projectId, {request:attempted,mode:visibleTaskMode});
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
          title={[project.title + ' · ' + project.projectId, '根目录  '+(project.rootDirectory || project.workspaceLabel || '未绑定'),
            '最近事项  '+(project.recentTaskTitle || (project.taskCount?'尚未读取':'暂无事项'))].join('\n')}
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
          <div className="project-item-meta" data-disambiguate={projects.some(other => other.projectId !== project.projectId && other.title === project.title)}>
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
            <h2>工作台</h2>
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

        {isCompactSidebar && (
          <nav className="wb-level-switch" aria-label="切换项目和事项">
            <button type="button" aria-label="项目列表" aria-pressed={compactLevel === 'projects'} onClick={() => setCompactLevel('projects')}>
              <FolderKanban size={16} aria-hidden="true" />项目<span>{projects.length}</span>
            </button>
            <button type="button" aria-label="事项列表" aria-pressed={compactLevel === 'tasks'} disabled={!selectedProject}
              title={selectedProject?.title ?? '先选择项目'} onClick={() => setCompactLevel('tasks')}>
              <Layers size={16} aria-hidden="true" />事项<span>{tasks.length}</span>
            </button>
          </nav>
        )}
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
                    aria-haspopup="dialog"
                    onClick={() => {
                      setShowNewProject(true);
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
                    title="管理工作区"
                    aria-haspopup="dialog"
                    aria-expanded={showWorkspaceManager}
                    onClick={() => setShowWorkspaceManager((prev) => !prev)}
                  >
                    <FolderOpen size={12} aria-hidden="true" />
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
                  if (showNewProject) useDirectory(workspace.directory, workspace.workspaceId);
                }}
              />
            )}

            {showNewProject && !(showWorkspaceManager && workspaces !== undefined) && (
              <WorkbenchDialog title="新建合作项目" icon={FolderPlus} onClose={() => setShowNewProject(false)}
                busy={projectFormBusy || pickingDirectory} closeLabel="取消">
              <form
                className="inline-create-form wb-project-form"
                onSubmit={(e) => void handleSubmitProject(e)}
                data-testid="create-project-form"
              >
                {projectFormError && (
                  <div className="inline-alert inline-alert-error" role="alert">
                    {projectFormError}
                  </div>
                )}
                <div className="wb-folder-first">
                  <label htmlFor="new-project-path">项目目录</label>
                  <div className="workspace-picker-row">
                    <input id="new-project-path" data-dialog-focus type="text" value={selectedWorkspace?.directory ?? newProjectWorkspace}
                      aria-label="新项目目录" placeholder="选择文件夹，或粘贴完整路径" required={workspaces !== undefined}
                      disabled={pickingDirectory || projectFormBusy}
                      onChange={e => useDirectory(e.target.value)} />
                    <button type="button" className="workspace-browse-btn" onClick={() => void handleBrowseWorkspaceDirectory()}
                      disabled={pickingDirectory || projectFormBusy} aria-label="打开文件管理器选择目录">
                      <FolderSearch size={16} aria-hidden="true" />{pickingDirectory ? '选择中…' : '选择目录'}
                    </button>
                  </div>
                  {workspaces !== undefined && (workspaces.length > 0 || workspacesError) &&
                    <div className="wb-recent-folders">
                      <select aria-label="选择工作区" value={newProjectWorkspaceId} disabled={pickingDirectory || projectFormBusy}
                        onChange={e => {
                          const item = workspaces.find(w => w.workspaceId === e.target.value);
                          if (item) useDirectory(item.directory, item.workspaceId);
                        }}>
                        <option value="" disabled>用已保存的目录</option>
                        {workspaces.map(w => <option key={w.workspaceId} value={w.workspaceId} disabled={!w.available}>
                          {w.name} · {w.directory}{!w.available && '（已失效）'}
                        </option>)}
                      </select>
                      <button type="button" className="ghost-mini-btn" disabled={pickingDirectory || projectFormBusy}
                        onClick={() => setShowWorkspaceManager(true)}>管理目录</button>
                    </div>}
                  {workspacePickHint && <p role="status" className="workspace-pick-hint" data-testid="workspace-pick-hint">{workspacePickHint}</p>}
                  {workspacesError && <p role="status" className="workspace-pick-hint">暂时读不到已保存目录，仍可直接选择文件夹。</p>}
                </div>
                <label className="compact-select-field">
                  <span>项目名称</span>
                  <input type="text" value={newProjectTitle} onChange={e => setNewProjectTitle(e.target.value)}
                    placeholder={folderName(chosenDirectory) || '默认使用文件夹名称'} aria-label="新项目名称" disabled={projectFormBusy}/>
                </label>
                {workspaces !== undefined && <label className="wb-connect-choice">
                  <input type="checkbox" checked={connectOnCreate} disabled={projectFormBusy}
                    onChange={e => setConnectOnCreate(e.target.checked)}/>
                  <span><strong>同时连接本机助手</strong>
                    <small>{excludedDraft.length?'跳过下方排除的助手，只连接其余本机助手。':'授权Codex、Antigravity和DeepSeek使用此目录。'}只建立连接，不发消息。</small>
                  </span>
                </label>}
                {supportsExclusions && <ProjectExclusions value={excludedDraft} change={setExcludedDraft} creating disabled={pickingDirectory || projectFormBusy}/>}
                <details className="wb-fold-options">
                  <summary>标签、说明与项目编号</summary>
                  <div className="wb-fold-content">
                <label className="compact-select-field">
                  <span>分类标签（选填）</span>
                  <input
                    type="text"
                    value={newProjectTags}
                    onChange={(e) => setNewProjectTags(e.target.value)}
                    placeholder="用逗号或空格分隔"
                    aria-label="新项目分类标签"
                  />
                </label>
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
                <label className="compact-select-field">
                  <span>项目说明（选填）</span>
                  <input
                    type="text"
                    value={newProjectDesc}
                    onChange={(e) => setNewProjectDesc(e.target.value)}
                    placeholder="一句话说明项目用途"
                    aria-label="新项目说明"
                  />
                </label>
                <label className="compact-select-field">
                  <span>项目编号（选填）</span>
                  <input
                    type="text"
                    value={newProjectId}
                    onChange={(e) => setNewProjectId(e.target.value)}
                    placeholder="留空自动生成"
                    aria-label="新项目编号"
                  />
                </label>
                  </div>
                </details>
                <div className="creation-actions">
                  <button type="submit" className="ink-button full-width-btn"
                    disabled={projectFormBusy || pickingDirectory || invalidFolder}>
                    {projectFormBusy ? (connectNow ? '正在连接本机助手…' : '正在创建…') : connectNow ? '创建并连接' : '创建项目'}
                  </button>
                </div>
              </form>
              </WorkbenchDialog>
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
                    aria-haspopup="dialog"
                    onClick={() => {
                      setShowNewTask(true);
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
                      <span>{projectWorkspace.name}</span>
                    </span>
                  )}
                  {(canEditProjectTags || Boolean(selectedProject.tags?.length)) && (
                    <button type="button" className="tag-add-trigger" aria-haspopup="dialog"
                      aria-label={canEditProjectTags ? '+ 标签' : '查看标签'}
                      title={selectedProject.tags?.join('、') || '添加标签'}
                      onClick={() => setShowTagAdder(true)}>
                      <Tag size={13} aria-hidden="true" />
                      {selectedProject.tags?.length ? <><span className="compact-tag-name">{selectedProject.tags[0]}</span>
                        {selectedProject.tags.length>1 && <span>+{selectedProject.tags.length-1}</span>}</>:'标签'}
                    </button>
                  )}
                  {onManageProject && selectedProject.revision !== undefined && (
                    <button type="button" className="tag-explorer-btn" title="管理项目" aria-label="管理项目" disabled={tagSaving} onClick={() => onManageProject(selectedProject)}>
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
                  excluded={selectedProject.excludedMembers} task={tasks.find(t=>t.taskId===selectedTaskId)}
                  projectName={selectedProject.title} open={showConnections} onOpenChange={setShowConnections}
                  workBuddyPairing={workBuddyPairing}
                  workBuddyIntlPairing={workBuddyIntlPairing}
                  workspaceLabel={selectedProject.workspaceLabel} onPickDirectory={onPickDirectory}
                  refreshError={projectConnectionsError} onRefresh={onRefreshProjectConnections}
                  onConnect={onConnectProjectDirectory}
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
                <WorkbenchDialog title="项目标签" subtitle={selectedProject.title} icon={Tag}
                  busy={tagSaving} onClose={() => setShowTagAdder(false)}>
                  <div className="wb-project-tags">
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
                  </div>
                {canEditProjectTags && <form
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
                    data-dialog-focus
                  />
                  <button
                    type="submit"
                    className="ink-button tag-adder-submit"
                    disabled={tagSaving || !tagDraft.trim()}
                  >
                    添加
                  </button>
                </form>}
                </WorkbenchDialog>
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
                          ? '对话'
                          : '工作流'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {showNewTask && selectedProject && (
              <WorkbenchDialog title="新建事项" icon={Layers} subtitle={selectedProject.title}
                onClose={() => setShowNewTask(false)} busy={taskFormBusy} closeLabel="取消" wide>
              <form
                className="inline-create-form task-create-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSubmitTask(event.currentTarget);
                }}
                data-testid="create-task-form"
              >
                {(taskFormError || retryTask) && (
                  <div className="inline-alert inline-alert-error" role="alert">
                    {taskFormError ?? '未能确认创建结果，请用同一编号重试。'}
                  </div>
                )}
                <label className="compact-select-field">
                  <span>事项名称</span>
                  <input
                    type="text"
                    data-dialog-focus
                    value={retryTask?.title ?? newTaskTitle}
                    onChange={(e) => setNewTaskTitle(e.target.value)}
                    placeholder="例如：复核五月出货单"
                    aria-label="新事项名称"
                    disabled={taskFormBusy || Boolean(retryTask)}
                    required
                  />
                </label>
                <label className="compact-select-field">
                  <span>事项目标与验收要求（选填）</span>
                  <textarea
                    rows={2}
                    value={retryTask?.goal ?? newTaskGoal}
                    onChange={(e) => setNewTaskGoal(e.target.value)}
                    aria-label="新事项目标"
                    disabled={taskFormBusy || Boolean(retryTask)}
                  />
                </label>
                <div className="form-two-col">
                  <label className="compact-select-field">
                    <span>创建后打开</span>
                    <select value={visibleTaskMode} disabled={taskFormBusy || Boolean(retryTask)}
                      onChange={e => {
                        setNewTaskMode(e.target.value as TaskMode | 'team');
                        if (e.target.value === 'team' && (taskOwner === 'user' || !leadOptions.some(member => member === taskOwner))) setNewTaskOwner(null);
                      }}>
                      <option value="daily">{onCreatedForTeam?'项目对话 · 自由模式':'项目对话'}</option>
                      {onCreatedForTeam && <option value="team" disabled={!leadOptions.length}>专业协作</option>}
                      {onCreatedForWorkflow && <option value="workflow">六步工作流设置</option>}
                    </select>
                  </label>
                  <label className="compact-select-field">
                    <span>{teamMode ? '总策划' : '当前负责人'}</span>
                    <select value={retryTask?.currentOwner ?? taskOwner} disabled={taskFormBusy || Boolean(retryTask)}
                      onChange={e => setNewTaskOwner(e.target.value as MemberId)}>
                      {(!teamMode || taskOwner === 'user') && <option value="user">{teamMode ? '请选择可用的总策划' : '稍后指定'}</option>}
                      {ownerChoices.map(member => <option key={member} value={member}>{MEMBER_PROFILES[member].name}{ownerHint(member)?' · '+ownerHint(member):''}</option>)}
                      {retryTask?.currentOwner && retryTask.currentOwner !== 'user' && !ownerChoices.includes(retryTask.currentOwner) &&
                        <option value={retryTask.currentOwner}>{MEMBER_PROFILES[retryTask.currentOwner].name}（待核对）</option>}
                    </select>
                  </label>
                </div>
                {taskOwner==='gemini' && chooseCloud}
                {supportsExclusions && <div className="owner-summary">
                  {taskOwner!=='user' && <><strong>{MEMBER_PROFILES[taskOwner].name}</strong>
                    {ownerHint(taskOwner) && <em>{ownerHint(taskOwner)}</em>}<small>剩余额度未上报</small></>}
                  {!!selectedProject.excludedMembers?.length && <span>本项目已排除 {selectedProject.excludedMembers.map(m=>MEMBER_PROFILES[m].name).join('、')}</span>}
                </div>}
                <p className="wb-create-note">{teamMode ? '先与总策划确认需求。可套用岗位方案，也可交给总策划安排。'
                  : visibleTaskMode === 'workflow' ? '创建后可以设置六步分工，确认启动后才会派发。'
                  : '创建只保存事项。发出第一条消息后，助手才会开始工作。'}</p>
                {(ownerLost || !ownerChoices.length || projectConnectionsError) && !retryTask &&
                  <div className="wb-ready-notice" role="status">
                    {ownerLost ? '原负责人当前不可用，请重新选择或稍后指定。' : '当前没有可用的助手，可以先保存事项。'}
                    <button type="button" className="ghost-mini-btn" onClick={() => {
                      if (projectConnections) {setShowNewTask(false);setShowConnections(true);}
                      else onRefreshProjectConnections();
                    }}>{projectConnections ? '查看连接' : '刷新连接'}</button>
                  </div>}
                <details className="wb-fold-options">
                  <summary>模型与执行权限{managedPermissions && ' · 已自定义权限'}</summary>
                  <div className="wb-fold-content">
                {taskOwner!=='gemini' && chooseCloud}
                <CreationModelFields key={`models-${selectedProject.projectId}`} members={ownerOptions}
                  geminiSlot={workflowSlot}
                  load={getProjectModelCapabilities} busy={taskFormBusy}
                  submittedModels={retryTask ? retryTask.memberModels ?? {} : undefined}
                  submittedEfforts={retryTask?.memberEfforts} />
                {executionPermissionsApi && <TaskPermissionFields key={`permissions-${selectedProject.projectId}`}
                  directory={projectConnections?.directory}
                  api={executionPermissionsApi} projectId={selectedProject.projectId} members={nativeRunnable}
                  executorChoices={ownerOptions.map(member => ({member}))}
                  executor={null} chooseExecutor draft={permissionDraft} onChange={setPermissionDraft}
                  disabled={taskFormBusy} submitted={retryTask ? retryTask.executionPermissions ?? {} : undefined} />}
                  </div>
                </details>
                <div className="creation-actions">
                  <button type="submit" className="ink-button full-width-btn" disabled={taskFormBusy || creationBlocked}>
                    {taskFormBusy ? '正在创建…' : retryTask ? '重试创建（同编号）' : '创建事项'}
                  </button>
                </div>
              </form>
              </WorkbenchDialog>
            )}

            {/* A receipt refreshes this list in place. Keep the focused row and scroll position. */}
            <div className="col-scroll-area" aria-busy={tasksLoading}>
              {tasksLoading && (!tasks.length || tasks.some(task => task.projectId !== selectedProjectId)) ? (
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
                        ? '新建事项后，可直接对话或请总策划统筹。'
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
                          title={task.title + ' · ' + getTaskModeLabel(task.mode) + ' · ' + task.currentVersion + ' · ' + getMemberProfile(task.currentOwner).name}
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
                              {getTaskStatusLabel(task)}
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
