import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HubAdapterError,
  HttpHubAdapter,
  MockHubAdapter,
  type AdapterCallOptions,
  type HubDataAdapter,
} from './api/hubAdapter';
import { normalizeExecutionRunList, normalizeWorkbenchApprovals } from './api/normalize';
import { App } from './App';
import { DEFAULT_WORKFLOW_ROLES, WORKFLOW_STAGES } from './constants/members';
import type {
  AssistantMemberId,
  AuthorizedEvidencePayload,
  CreateProjectRequest,
  HubHealthInfo,
  InboxEntrySummary,
  InboxHandoffDetail,
  ProjectConnections,
  ProjectSummary,
  PublicTimelineEvent,
  SendGroupMessageRequest,
  SendGroupMessageResult,
  TaskControlRequest,
  TaskSummary,
  WorkbenchApproval,
  WorkflowInfo,
  WorkspaceSummary,
} from './types/hub';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function openWorkflowFromComposer(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '启动工作流' }));
  return within(await screen.findByRole('dialog'));
}

async function enableWorkflowFromComposer(user: ReturnType<typeof userEvent.setup>) {
  const options = await openWorkflowFromComposer(user);
  await user.click(options.getByRole('button', { name: '启用，等我下一条发言触发' }));
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Our Future · 桌面 IDE 布局、项目标签分类、群聊状态条与长消息弹窗回归', () => {
  it('每个事项独立收起工具记录，群聊仍保留助手消息和回执', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    vi.spyOn(adapter, 'getPublicTimeline').mockImplementation(async (projectId, taskId) => {
      const base: PublicTimelineEvent = { eventId: '1', projectId, taskId, handoffId: 'h1', eventType: 'message',
        status: 'tool_operation', sender: 'deepseek', createdAt: '2026-01-01T00:00:00Z', summary: '项目补丁已记录' };
      if (taskId !== 'check-totals') return [{ ...base, summary: '另一事项的工具输出' }];
      return [base, { ...base, eventId: '2', eventType: 'status', status: 'tool_blocked', summary: '命令执行受到限制' },
        { ...base, eventId: '3', status: 'info', summary: '请复核这条建议。' },
        { ...base, eventId: '4', eventType: 'receipt', status: 'completed', summary: '已提交本次复核结果。' }];
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
    const feed = within(await screen.findByTestId('public-timeline'));
    const toggle = await screen.findByText('工具记录（2）');
    expect(feed.queryByText(/工具记录|项目补丁已记录|命令执行受到限制/)).toBeNull();
    expect(feed.getByText('请复核这条建议。')).toBeVisible();
    expect(feed.getByText('已提交本次复核结果。')).toBeVisible();
    const details = toggle.closest('details')!;
    expect(details.open).toBe(false);
    await user.click(toggle);
    expect(within(details).getByText('项目补丁已记录')).toBeVisible();
    expect(within(details).getByText('命令执行受到限制')).toBeVisible();
    expect(details.querySelector('time')?.textContent).toBe(new Date('2026-01-01T00:00:00Z').toLocaleString('zh-CN', { hour12: false }));
    await user.click(within(screen.getByTestId('project-drawer')).getByRole('button', { name: /复核四月报销清单/ }));
    expect((await screen.findByText('工具记录（1）')).closest('details')?.open).toBe(false);
    expect(screen.queryByText('命令执行受到限制')).toBeNull();
  });

  it('同一交接重派后立即归档旧失败，随后显示新领取和最终回执', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    const projectId = 'ledger-demo';
    const taskId = 'check-totals';
    const handoffId = 'retry-test';
    const failed: PublicTimelineEvent = { eventId: '488', projectId, taskId, handoffId, eventType: 'status',
      sender: 'antigravity', status: 'failed', activityPhase: 'waiting', summary: '派办受阻', activityDetail: '运行结束，尚未收到有效回执', createdAt: '' };
    const events = [failed];
    const list = adapter.listProjectTasks.bind(adapter);
    let requeued = false;
    vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (...args) =>
      (await list(...args)).map(task => task.taskId !== taskId ? task : { ...task, revision: requeued ? 2 : 1,
        allowedActions: ['retry_dispatch'], dispatch: requeued ? undefined : {
          state: 'failed', handoffId, detail: 'dispatch_failed', attemptedAt: '', recipient: 'antigravity', canRetry: true,
        } }));
    vi.spyOn(adapter, 'getPublicTimeline').mockImplementation(async () => [...events]);
    const control = vi.spyOn(adapter, 'controlTask').mockImplementation(async () => { requeued = true; });
    let onEvent: ((event: PublicTimelineEvent) => void) | undefined;
    Object.assign(adapter, { watchPublicTimeline: (_p: string, _t: string, _after: string, cb: typeof onEvent) => {
      onEvent = cb; return () => { onEvent = undefined; };
    } });
    render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
    const feed = within(await screen.findByTestId('public-timeline'));
    await user.click(await feed.findByRole('button', { name: /展开.*状态说明/ }));
    expect(feed.getByText(failed.activityDetail!)).toBeVisible();
    await user.click(await screen.findByRole('button', { name: '重试派发' }));
    expect(control).toHaveBeenCalledOnce();
    expect(await feed.findByText('已重新排队，等待Antigravity领取')).toBeVisible();
    const historical = feed.getByText(/历史派发记录/).closest('details')!;
    expect(historical.open).toBe(false);
    expect(within(historical).getByText(failed.activityDetail!)).not.toBeVisible();

    for (const [eventId, status, activityPhase, label] of [
      ['489', 'claimed', 'reviewing', 'Antigravity正在复核'],
      ['490', 'completed', 'done', 'Antigravity已提交回执'],
    ] as const) {
      const update = { ...failed, eventId, status, activityPhase, activityDetail: undefined, summary: label };
      events.push(update);
      onEvent!(update);
      expect(await feed.findByText(label)).toBeVisible();
      expect(feed.queryByText('已重新排队，等待Antigravity领取')).toBeNull();
      expect(feed.getByText(/历史派发记录/).closest('details')?.open).toBe(false);
    }
    expect(control).toHaveBeenCalledOnce();
  });

  it('旧 Hub 启动原生派发后没有新事件，仍会显示真实的待领取状态', async () => {
    const base = new MockHubAdapter();
    const [run] = normalizeExecutionRunList([{ runId: 'r1', handoffId: 'native-pending',
      recipient: 'antigravity', source: 'automatic', state: 'running', provider: 'antigravity-native',
      startedAt: new Date().toISOString() }]);
    const runs = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([run]);
    const adapter: HubDataAdapter = {
      sourceMode: 'hub', endpointLabel: '本机 Hub', listExecutionRuns: runs,
      checkHealth: opts => base.checkHealth(opts), listProjects: opts => base.listProjects(opts),
      listProjectTasks: (pid, opts) => base.listProjectTasks(pid, opts),
      getPublicTimeline: async () => [],
      listMemberInbox: async (projectId, recipient, opts) => recipient === 'antigravity' ? [{
        projectId, taskId: opts?.taskId ?? '', taskTitle: '', handoffId: run.handoffId, sender: 'user', recipient,
        sequence: 1, kind: 'assignment', status: 'queued', inputVersion: 'v1', createdAt: run.startedAt!,
        evidenceCount: 0, hasAccess: true,
      }] : [],
      getInboxHandoffDetail: (pid, member, hid, opts) => base.getInboxHandoffDetail(pid, member, hid, opts),
      openEvidence: (pid, eid, opts) => base.openEvidence(pid, eid, opts),
      sendPublicGroupMessage: (request, opts) => base.sendPublicGroupMessage(request, opts),
    };
    render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
    const waiting = await screen.findByRole('status', { name: '原生交办领取状态' }, { timeout: 4000 });
    expect(waiting).toHaveTextContent('Hub 已启动派发，等待 Antigravity 领取');
    expect(waiting).toHaveTextContent(run.handoffId);
    expect(within(waiting).queryByRole('button')).toBeNull();
  });

  it.each([
    { status: 'completed', step: null, expectedDone: 6, expectedCurrent: null },
    { status: 'active', step: 'supervise', expectedDone: 4, expectedCurrent: '监督' },
    { status: null, step: null, expectedDone: 0, expectedCurrent: null },
  ] as const)('工作流 $status 按需展示六步进度，完成后保留状态', async ({ status, step, expectedDone, expectedCurrent }) => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    const list = adapter.listProjectTasks.bind(adapter);
    vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (...args) =>
      (await list(...args)).map(task => task.taskId === 'check-totals' ? { ...task, mode: 'workflow' } : task));
    const artifact = { id: 'final-result', name: '验收成果.md', mimeType: 'text/markdown', accessStatus: 'authorized' as const };
    const reply = createDeferred<WorkflowInfo | null>();
    const getWorkflow = vi.spyOn(adapter, 'getWorkflow').mockReturnValue(reply.promise);
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const progress = await screen.findByRole('region', { name: '六步工作流进度' });
    await waitFor(() => expect(getWorkflow).toHaveBeenCalled());
    expect(progress.querySelectorAll('.is-done,[aria-current="step"]')).toHaveLength(0);
    reply.resolve(status ? { workflowId: 'check', step, status, roles: DEFAULT_WORKFLOW_ROLES, finalArtifact: artifact } : null);
    await waitFor(() => expect(progress.querySelectorAll('.is-done')).toHaveLength(expectedDone));
    const current = progress.querySelector('[aria-current="step"]');
    if (expectedCurrent) expect(current).toHaveTextContent(expectedCurrent);
    else expect(current).toBeNull();
    expect(screen.queryByRole('button', { name: /最终成果/ })).toBeNull();
    const progressToggle = progress.querySelector('summary');
    expect(progressToggle).not.toBeNull();
    const disclosure = progressToggle!.closest('details')!;
    expect(disclosure.open).toBe(false);
    await user.click(progressToggle!);
    expect(disclosure.open).toBe(true);
    if (status === 'completed') {
      expect(screen.getByRole('button', { name: '工作流模式（已完成）' })).toBeVisible();
    }
  });

  it('向已就绪的助手发送 @ 消息时直接提交当前事项的交办', async () => {
    const user = userEvent.setup();
    const sendQuickDispatch = vi.fn(async () => ({ requestId: 'followup', eventId: 'followup-event', status: 'queued' as const, created: true }));
    const base = new MockHubAdapter();
    const listProjectTasks = base.listProjectTasks.bind(base);
    const connection: ProjectConnections = { projectId: 'ledger-demo', directory: 'D:\\Projects\\SampleProject', apps: [
      { member: 'antigravity', state: 'linked', detail: null, nativeProjectId: 'project-1', runnable: true },
    ] };
    const adapter = Object.assign(base, { sendQuickDispatch, getProjectConnections: async () => connection,
      listProjectTasks: async (projectId: string) => (await listProjectTasks(projectId)).map(task => ({
        ...task, allowedActions: [...task.allowedActions, 'quick_dispatch' as const],
      })),
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await user.type(await screen.findByRole('textbox', { name: '在公开群发言' }), '@Antigravity 沿用上文继续');
    await user.click(await screen.findByRole('button', { name: '发送给Antigravity' }));
    expect(sendQuickDispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'ledger-demo', taskId: 'check-totals', recipient: 'antigravity', kind: 'quick_dispatch', text: '@Antigravity 沿用上文继续',
    }));
  });

  it('从原始 @ 消息只撤回点中的交办', async () => {
    const adapter = new MockHubAdapter();
    const list = adapter.listProjectTasks.bind(adapter);
    vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (...args) =>
      (await list(...args)).map(task => ({ ...task, allowedActions: [...task.allowedActions, 'quick_dispatch'] })));
    const pending = new Set(['cat', 'fish']);
    vi.spyOn(adapter, 'getPublicTimeline').mockImplementation(async (projectId, taskId) =>
      (['antigravity', 'deepseek'] as const).map((recipient, i) => {
        const handoffId = i ? 'fish' : 'cat';
        const open = pending.has(handoffId);
        return { projectId, taskId, handoffId, eventId: handoffId, eventType: 'message', sender: 'user',
          recipient, canWithdraw: open, status: open ? 'claimed' : 'cancelled',
          summary: `@助手 ${handoffId}`, inputVersion: 'v1', createdAt: '' };
      }));
    const control = vi.spyOn(adapter, 'controlTask').mockImplementation(async request => { pending.delete(request.handoffId!); });
    render(<App adapterOverride={adapter} disableAutoHubProbe disablePersistence />);
    const feed = within(await screen.findByTestId('public-timeline'));
    await userEvent.setup().click(await feed.findByRole('button', { name: '撤回给Antigravity的这条交办' }));
    expect(control).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'ledger-demo', taskId: 'check-totals', action: 'withdraw_handoff', expectedVersion: 'v1', handoffId: 'cat',
    }));
    expect(await screen.findByText('交办已撤回')).toBeVisible();
    expect(feed.getByRole('button', { name: '撤回给DeepSeek的这条交办' })).toBeEnabled();
  });

  it('按当前事项读取原生会话，复制完整编号并区分未确认和旧目录会话', async () => {
    const user = userEvent.setup();
    const sessionId = '00000000-0000-7000-8000-000000000106';
    const getTaskSessions = vi.fn(async () => [
      { member: 'codex' as const, provider: 'codex-app-server', sessionId,
        createdAt: '2026-11-29T00:00:00.000Z', workspaceMatches: true },
      { member: 'antigravity' as const, provider: 'antigravity-native', sessionId: '00000000-0000-4000-8000-000000000107',
        createdAt: '2026-11-29T00:00:00.000Z', workspaceMatches: false },
    ]);
    const adapter = Object.assign(new MockHubAdapter(), { getTaskSessions });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    const button = await screen.findByRole('button', { name: '事项会话' });
    expect(getTaskSessions).not.toHaveBeenCalled();
    await user.click(button);
    const panel = within(screen.getByRole('region', { name: '事项会话' }));
    expect(await panel.findByText(sessionId)).toBeVisible();
    expect(panel.getByText('会话目录与当前项目不一致')).toBeVisible();
    const unconfirmedDeepSeek = panel.getByText('DeepSeek').closest('li')!;
    expect(within(unconfirmedDeepSeek).getByText('暂无已确认会话')).toBeVisible();
    expect(getTaskSessions).toHaveBeenLastCalledWith('ledger-demo', 'check-totals', { signal: expect.any(AbortSignal) });

    await user.click(panel.getByRole('button', { name: '复制Codex的会话编号' }));
    expect(await navigator.clipboard.readText()).toBe(sessionId);
    expect(panel.getByText('Codex的会话编号已复制')).toBeVisible();
    await user.click(panel.getByRole('button', { name: '刷新会话' }));
    await waitFor(() => expect(getTaskSessions).toHaveBeenCalledTimes(2));
  });

  it('保存三助手目录关联后，创建事项只保存目标和负责人，不会自动派发', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();
    const directory = 'D:\\Projects\\SampleProject';
    const connection: ProjectConnections = {
      projectId: 'ledger-demo', directory, apps: [
        { member: 'codex', state: 'linked', detail: null, nativeProjectId: 'codex-native', runnable: true },
        { member: 'antigravity', state: 'linked', detail: null, nativeProjectId: null, runnable: true },
        { member: 'deepseek', state: 'manual', detail: '在 DeepSeek 添加同一目录。', nativeProjectId: null, runnable: true },
      ],
    };
    const confirmProjectConnection = vi.fn(async () => connection);
    const associateProject = vi.fn(async () => connection);
    const createTask = vi.spyOn(base, 'createTask');
    const listProjects = base.listProjects.bind(base);
    const adapter: HubDataAdapter = Object.assign(base, {
      getProjectConnections: async () => connection, confirmProjectConnection, associateProject,
      listProjects: async () => (await listProjects()).map((project) => project.projectId === 'ledger-demo'
        ? { ...project, activeMembers: connection.apps.map((app) => app.member) } : project),
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const projectPanel = await screen.findByTestId('project-connections');
    await user.click(within(projectPanel).getByText('助手项目关联', { exact: false }));
    expect(within(projectPanel).getByLabelText('本机协作目录')).toHaveValue(directory);
    await user.click(within(projectPanel).getByRole('button', { name: '更新目录关联' }));
    expect(associateProject).toHaveBeenCalledExactlyOnceWith('ledger-demo', directory);
    await user.click(within(projectPanel).getByRole('button', { name: '重新核对DeepSeek的项目' }));
    expect(confirmProjectConnection).toHaveBeenCalledExactlyOnceWith('ledger-demo', 'deepseek');
    await user.click(within(projectPanel).getByRole('button', {name:'关闭'}));

    const sidebar = within(screen.getByTestId('project-drawer'));
    await user.click(sidebar.getByRole('button', { name: '新建事项' }));
    let form = within(await screen.findByTestId('create-task-form'));
    await user.click(form.getByLabelText('新事项名称'));
    await user.paste('Ordinary issue');
    await user.click(form.getByLabelText('新事项目标'));
    await user.paste('Record this without a dispatch.');
    await user.click(form.getByRole('button', { name: '创建事项' }));
    expect(createTask.mock.calls[0][0].launchMembers).toBeUndefined();

    await user.click(sidebar.getByRole('button', { name: '新建事项' }));
    form = within(await screen.findByTestId('create-task-form'));
    await user.click(form.getByLabelText('新事项名称'));
    await user.paste('Three assistants');
    await user.click(form.getByLabelText('新事项目标'));
    await user.paste('Run this in the associated project directory.');
    expect(form.queryByText('同时启动的助手')).not.toBeInTheDocument();
    expect(form.queryByRole('button', {name:/启动/})).toBeNull();
    await user.selectOptions(form.getByLabelText('当前负责人'),'deepseek');
    await user.click(form.getByRole('button', { name: '创建事项' }));
    expect(createTask.mock.calls[1][0]).not.toHaveProperty('launchMembers');
    expect(createTask.mock.calls[1][0]).not.toHaveProperty('workflow');
    expect(createTask.mock.calls[1][0].currentOwner).toBe('deepseek');
    await waitFor(()=>expect(screen.getByLabelText('在公开群发言')).toHaveValue('@DeepSeek '));
    await user.click(screen.getByRole('button',{name:'带入目标'}));
    expect(screen.getByLabelText('在公开群发言')).toHaveValue('@DeepSeek Run this in the associated project directory.');
  });

  it('从项目关联面板授权 DeepSeek 使用当前登记目录', async () => {
    const user = userEvent.setup();
    const directory = 'D:\\Projects\\Native Acceptance';
    const connection: ProjectConnections = {
      projectId: 'ledger-demo', directory, apps: [
        { member: 'deepseek', state: 'authorization_required', detail: null, nativeProjectId: null, runnable: true },
      ],
    };
    const authorizeProjectDirectory = vi.fn(async (): Promise<ProjectConnections> => ({
      ...connection, apps: [{ ...connection.apps[0], state: 'linked', nativeProjectId: 'deepseek-native' }],
    }));
    const getProjectConnections = vi.fn(async () => connection)
      .mockResolvedValueOnce(connection)
      .mockRejectedValueOnce(new Error('项目关联服务暂时不可用。'));
    const adapter: HubDataAdapter = Object.assign(new MockHubAdapter(), {
      getProjectConnections, authorizeProjectDirectory,
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const details = await screen.findByTestId('project-connections');
    const panel = within(details);
    expect(panel.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(panel.getByRole('button', { name: /助手项目关联/ }));
    expect(panel.getByRole('dialog', { name: '助手项目关联' })).toBeInTheDocument();
    expect(panel.getByText('会话可用 · 桌面待授权')).toBeVisible();
    expect(panel.getByText('文字会话已可用，桌面目录授权可选。')).toBeVisible();
    await user.click(panel.getByRole('button', { name: '刷新状态' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('项目关联服务暂时不可用。');
    await user.click(panel.getByRole('button', { name: '刷新状态' }));
    await waitFor(() => expect(panel.queryByRole('alert')).not.toBeInTheDocument());
    const authorize = panel.getByRole('button', { name: '授权此目录并关联' });
    expect(panel.getByText(directory)).toBeInTheDocument();
    const input = panel.getByLabelText('本机协作目录');
    await user.clear(input);
    expect(authorize).toBeDisabled();
    await user.paste(directory);
    expect(input).toHaveValue(directory);
    expect(authorize).toBeEnabled();
    expect(authorizeProjectDirectory).not.toHaveBeenCalled();
    await user.click(authorize);
    expect(authorizeProjectDirectory).toHaveBeenCalledExactlyOnceWith('ledger-demo', 'deepseek', directory);
    expect(await panel.findByText('已关联', { exact: true })).toBeInTheDocument();
  });

  it('从全局审批面板仅允许一次或拒绝，不影响其他项目中的审批', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    let approvals: WorkbenchApproval[] = [
      { id: 'permit-a', projectId: 'other-project', taskId: 'build', member: 'codex', runId: 'run-a',
        title: '在限定目录检查文档', tool: 'read', option: '一次', expiresAt },
      { id: 'permit-b', projectId: 'ledger-demo', taskId: 'check-totals', member: 'deepseek', runId: 'run-b',
        title: '检查账目', tool: 'read', option: '一次', expiresAt },
    ];
    const decideWorkbenchApproval = vi.fn(async (id: string) => {
      approvals = approvals.filter((item) => item.id !== id);
    });
    const adapter: HubDataAdapter = Object.assign(base, {
      listWorkbenchApprovals: async () => approvals, decideWorkbenchApproval,
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await user.click(await screen.findByRole('button', { name: '权限审批，2 条待处理' }));
    const panel = within(screen.getByRole('region', { name: '待处理权限审批' }));
    const remote = panel.getByText('other-project / build').closest('li')!;
    await user.click(within(remote).getByRole('button', { name: '仅允许本次' }));
    expect(decideWorkbenchApproval).toHaveBeenNthCalledWith(1, 'permit-a', 'allow_once');
    await user.click(panel.getByRole('button', { name: '拒绝' }));
    expect(decideWorkbenchApproval).toHaveBeenNthCalledWith(2, 'permit-b', 'deny');
    expect(await panel.findByText('暂无待处理审批。')).toBeInTheDocument();
  });

  it('自动打开本事项的终端和网页审批，逐字展示操作、仅允许一次或拒绝', async () => {
    const user = userEvent.setup();
    const common = { projectId: 'ledger-demo', taskId: 'check-totals', member: 'deepseek', runId: 'scope-run',
      expiresAt: new Date(Date.now() + 90_000).toISOString() };
    const command = '工作目录 D:/project\n命令 node --version';
    const page = '工作目录 D:/project\n地址 http://localhost:4000/report?' + 'q'.repeat(420) + '\n视口 1200 × 800';
    const outside = '目标文件 D:/notes/change.md\n原 SHA256 ' + 'a'.repeat(64) + '\n写入内容\n' + '一整行修改\n'.repeat(200) + '保留末行';
    let approvals = normalizeWorkbenchApprovals([
      { ...common, id: 'cmd', action: 'terminal_command', scope: command, rememberable: true },
      { ...common, id: 'page', action: 'browser_page', scope: page },
      { ...common, id: 'outside', action: 'external_write', scope: outside, rememberable: true },
    ])!;
    const decideWorkbenchApproval = vi.fn(async (id: string) => {
      approvals = approvals.filter(item => item.id !== id);
    });
    const adapter = Object.assign(new MockHubAdapter(), {
      listWorkbenchApprovals: async () => approvals, decideWorkbenchApproval,
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const panel = within(await screen.findByRole('region', { name: '待处理权限审批' }));
    const terminalPrompt = within(panel.getByText(/想运行终端命令/).closest('li')!);
    const pagePrompt = within(panel.getByText(/想在浏览器中查看网页/).closest('li')!);
    expect(terminalPrompt.getByText(command, { exact: true, normalizer: text => text })).toBeVisible();
    expect(pagePrompt.getByText(page, { exact: true, normalizer: text => text })).toBeVisible();
    const outsidePrompt = within(panel.getByText(/想写入工作区外的文件/).closest('li')!);
    expect(outsidePrompt.getByRole('region', { name: /完整改动/ }).textContent).toBe(outside);
    expect(panel.queryByRole('button', { name: '本事项内记住' })).not.toBeInTheDocument();
    await user.click(terminalPrompt.getByRole('button', { name: '仅允许一次' }));
    await user.click(pagePrompt.getByRole('button', { name: '拒绝' }));
    await user.click(outsidePrompt.getByRole('button', { name: '拒绝' }));
    expect(decideWorkbenchApproval.mock.calls).toEqual([['cmd', 'allow_once'], ['page', 'deny'], ['outside', 'deny']]);
  });

  it('首次读审批失败有恢复入口，丢失审批响应时只重试原决定', async () => {
    const user = userEvent.setup();
    const approval: WorkbenchApproval = { id: 'permit-retry', projectId: 'ledger-demo', taskId: 'check-totals',
      member: 'codex', runId: 'scope-run', projectTitle: '共享账目', taskTitle: '核对总额',
      title: '读取账目摘要', tool: 'read', option: '本次',
      expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const interrupted = new HubAdapterError('DISCONNECTED', '连接中断');
    const listWorkbenchApprovals = vi.fn(async () => [approval]).mockRejectedValueOnce(interrupted);
    const decideWorkbenchApproval = vi.fn(async (_id: string, _decision: string) => {})
      .mockRejectedValueOnce(interrupted).mockRejectedValueOnce(interrupted);
    const adapter = Object.assign(new MockHubAdapter(), { listWorkbenchApprovals, decideWorkbenchApproval });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await user.click(await screen.findByRole('button', { name: '权限审批，读取失败' }));
    const panel = within(screen.getByRole('region', { name: '待处理权限审批' }));
    expect(panel.getByRole('alert')).toHaveTextContent('连接中断');
    await user.click(panel.getByRole('button', { name: '重新读取审批' }));
    expect(await panel.findByText('共享账目 / 核对总额')).toBeVisible();
    await user.click(await panel.findByRole('button', { name: '仅允许本次' }));
    expect(decideWorkbenchApproval.mock.calls).toEqual([['permit-retry', 'allow_once'], ['permit-retry', 'allow_once']]);
    expect(panel.getByRole('button', { name: '拒绝' })).toBeDisabled();
    expect(panel.getByRole('alert')).toHaveTextContent('暂未确认审批结果');
    await user.click(panel.getByRole('button', { name: '重新确认原决定' }));
    expect(decideWorkbenchApproval.mock.calls[2]).toEqual(['permit-retry', 'allow_once']);
    expect(await panel.findByRole('status')).toHaveTextContent('已仅允许本次');
    expect(await panel.findByText('暂无待处理审批。')).toBeInTheDocument();
  });

  it('审批请求校验返回的编号和决定', async () => {
    const response = (id: string, decision: string) => new Response(JSON.stringify({ id, decision }), {
      headers: { 'Content-Type': 'application/json' },
    });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(response('different-approval', 'allow_once'))
      .mockResolvedValueOnce(response('scope-approval', 'deny'))
      .mockResolvedValueOnce(response('scope-approval', 'allow_once'));
    const adapter = new HttpHubAdapter({ baseUrl: 'http://127.0.0.1:4318' });
    await expect(adapter.decideWorkbenchApproval('scope-approval', 'allow_once')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(adapter.decideWorkbenchApproval('scope-approval', 'allow_once')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(adapter.decideWorkbenchApproval('scope-approval', 'allow_once')).resolves.toBeUndefined();
  });

  it('SSE 可解析拆分的帧，自动从最后一个同事项事件断点重连', async () => {
    const event = { eventId: '41', projectId: 'project', taskId: 'task', eventType: 'status',
      activityPhase: 'working', sender: 'antigravity', status: 'claimed', summary: 'Antigravity正在工作' };
    const frame = `id: 41\r\nevent: timeline\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
    const bytes = new TextEncoder().encode(frame);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const split = bytes.length - 10;
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const received = vi.fn();
    const adapter = new HttpHubAdapter({ baseUrl: 'http://127.0.0.1:4318' });
    const stop = adapter.watchPublicTimeline('project', 'task', '40', received);
    try {
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2), { timeout: 3000 });
      expect(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(event));
      expect(fetchSpy.mock.calls[0][0]).toMatch(/\/events\?after=40$/);
      expect(new Headers(fetchSpy.mock.calls[1][1]?.headers).get('Last-Event-ID')).toBe('41');
    } finally {
      stop();
    }
  });

  it('FE-01 & IDE 左侧停靠栏：默认左侧固定停靠可拖拽/收起，同一交接两次打开均可读正文与 CSV', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    expect(screen.getByText('样例模式 · 本地演示数据')).toBeInTheDocument();
    // 桌面 IDE 模式默认停靠展开左侧项目与事项面板，右侧详情面板默认收起
    expect(screen.getByTestId('project-drawer')).toBeInTheDocument();
    expect(screen.queryByTestId('inbox-drawer')).not.toBeInTheDocument();

    // 拖动边界条支持键盘微调，左上角按钮可收起与展开
    const resizer = screen.getByTestId('sidebar-resizer');
    const initialWidth = Number(resizer.getAttribute('aria-valuenow'));
    resizer.focus();
    await user.keyboard('{ArrowRight}');
    expect(Number(resizer.getAttribute('aria-valuenow'))).toBe(initialWidth + 24);

    const toggleSidebarBtn = screen.getByRole('button', {
      name: /展开或收起合作项目列表/,
    });
    await user.click(toggleSidebarBtn);
    expect(screen.queryByTestId('project-drawer')).not.toBeInTheDocument();
    await user.click(toggleSidebarBtn);
    expect(screen.getByTestId('project-drawer')).toBeInTheDocument();

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const timeline = screen.getByTestId('public-timeline');
    expect(
      await within(timeline).findByText('Antigravity，帮我核一下这两笔金额。'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/请逐笔核对原表，回复笔数和合计/),
    ).not.toBeInTheDocument();

    // 第一次打开 handoff-01 -> 验证正文与 CSV
    const openHandoffBtn = within(timeline).getByRole('button', {
      name: /查看Antigravity收件箱详情/,
    });
    await user.click(openHandoffBtn);

    const firstDetail = await screen.findByTestId('inbox-detail-handoff-01');
    expect(
      within(firstDetail).getByText(/请逐笔核对原表，回复笔数和合计/),
    ).toBeInTheDocument();
    await user.click(
      within(firstDetail).getByRole('button', { name: /打开授权证据/ }),
    );
    expect(
      (await screen.findByTestId('evidence-content-preview')).textContent,
    ).toContain('12');

    // Esc 关证据弹窗 -> Esc 关收件箱（停靠左侧栏保持常驻不被误关）
    await user.keyboard('{Escape}');
    expect(
      screen.queryByTestId('evidence-content-preview'),
    ).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('inbox-drawer')).not.toBeInTheDocument();
    expect(screen.getByTestId('project-drawer')).toBeInTheDocument();

    // FE-01 回归：第二次点击同一条时间线的 handoff-01，正文与证据按钮不能消失，且可再次打开 CSV
    await user.click(openHandoffBtn);
    const secondDetail = await screen.findByTestId('inbox-detail-handoff-01');
    expect(
      within(secondDetail).getByText(/请逐笔核对原表，回复笔数和合计/),
    ).toBeInTheDocument();
    await user.click(
      within(secondDetail).getByRole('button', { name: /打开授权证据/ }),
    );
    const secondPreview = await screen.findByTestId('evidence-content-preview');
    expect(secondPreview.textContent).toContain('amount');
    expect(secondPreview.textContent).toContain('18');

    // 关闭弹窗与收件箱，切到已完成验证回执、工作完毕状态条与折叠依据
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    await user.click(
      screen.getByRole('button', { name: /2\. 已完成（Antigravity已回执）/ }),
    );
    await waitFor(() => {
      expect(
        within(screen.getByTestId('public-timeline')).getByText(
          '我逐笔看过了，12 和 18，一共两笔，合计 30。',
        ),
      ).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId('public-timeline')).getByText('Antigravity已提交回执'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开复核依据' }));
    expect(screen.getByText(/SHA-256 前缀 4d043f58/)).toBeInTheDocument();
  });

  it('FE-02：证据弹窗内 Tab/Shift+Tab 焦点循环，Esc 归还焦点到原按钮；切换成员后旧证据立即收起', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const timeline = screen.getByTestId('public-timeline');
    await user.click(
      await within(timeline).findByRole('button', { name: /查看Antigravity收件箱详情/ }),
    );
    const detail = await screen.findByTestId('inbox-detail-handoff-01');
    const triggerEvidenceBtn = within(detail).getByRole('button', {
      name: /打开授权证据/,
    });
    await user.click(triggerEvidenceBtn);

    const dialog = await screen.findByRole('dialog');
    await screen.findByTestId('evidence-content-preview');

    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 6; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 6; i += 1) {
      await user.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(triggerEvidenceBtn);

    await user.click(triggerEvidenceBtn);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    const drawer = screen.getByTestId('inbox-drawer');
    await user.click(within(drawer).getByRole('tab', { name: /Codex/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('真实项目分类标签：支持按标签筛选、按标签分组以及给项目实时添加分类标签', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    const drawer = await screen.findByTestId('project-drawer');
    const projectCol = within(drawer).getByRole('region', { name: '合作项目' });
    await waitFor(() => {
      expect(within(projectCol).getByText('核账示例')).toBeInTheDocument();
      expect(within(projectCol).getByText('周报汇总示例')).toBeInTheDocument();
    });

    // 1. 点击「财务核账」标签筛选：只显示核账示例，隐藏周报汇总示例
    const filterBar = within(projectCol).getByTestId('project-tag-filter-bar');
    await user.click(within(filterBar).getByRole('button', { name: /财务核账/ }));
    expect(within(projectCol).getByText('核账示例')).toBeInTheDocument();
    expect(within(projectCol).queryByText('周报汇总示例')).not.toBeInTheDocument();

    // 2. 切回「全部」并开启「按标签分组」
    await user.click(within(filterBar).getByRole('button', { name: /全部/ }));
    expect(within(projectCol).getByText('周报汇总示例')).toBeInTheDocument();
    await user.click(within(projectCol).getByTestId('toggle-group-by-tag'));
    const groupTree = await within(projectCol).findByTestId('project-tag-groups');
    const financeGroupBtn = within(groupTree).getByRole('button', {
      name: /^财务核账/,
    });
    expect(financeGroupBtn).toBeInTheDocument();
    expect(
      within(groupTree).getByRole('button', { name: /^文档整理/ }),
    ).toBeInTheDocument();
    // 折叠「财务核账」分组后再展开
    await user.click(financeGroupBtn);
    expect(within(groupTree).queryByText('核账示例')).not.toBeInTheDocument();
    await user.click(financeGroupBtn);
    expect(within(groupTree).getByText('核账示例')).toBeInTheDocument();

    // 3. 在当前项目标签管理条新增自定义标签「重点攻坚」，立即出现在顶部筛选栏
    const tagMgr = within(drawer).getByTestId('project-tag-manager');
    await user.click(within(tagMgr).getByRole('button', { name: '+ 标签' }));
    await user.type(within(drawer).getByLabelText('添加项目分类标签'), '重点攻坚');
    await user.click(within(drawer).getByRole('button', { name: '添加' }));
    await waitFor(() => {
      expect(
        within(filterBar).getByRole('button', { name: /重点攻坚/ }),
      ).toBeInTheDocument();
    });
  });

  it('群聊 @Antigravity 不再出现独立「收到」气泡，直接显示真实领取状态并在回执后原位替换', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    // 点快捷 @Antigravity 按钮并补充内容发送
    await user.click(screen.getByRole('button', { name: '@Antigravity' }));
    const input = screen.getByLabelText('在公开群发言');
    expect(input).toHaveValue('@Antigravity ');
    await user.type(input, '帮我检验一下');
    await user.click(screen.getByRole('button', { name: '发送' }));

    const timeline = screen.getByTestId('public-timeline');
    expect(
      await within(timeline).findByText('Antigravity已领取任务'),
    ).toBeInTheDocument();
    // 独立的「收到」气泡已被合并，不再占用聊天记录
    expect(
      within(timeline).queryByText('收到，我来马上处理这项核验。'),
    ).not.toBeInTheDocument();
    // @ 内容保留，且不出现「你 操作者 -> 成员」路由前缀
    expect(
      within(timeline).getByText(/@Antigravity 帮我检验一下/),
    ).toBeInTheDocument();
    expect(screen.queryByText('请你核对什么')).not.toBeInTheDocument();
    expect(screen.queryByText('已经核对出什么')).not.toBeInTheDocument();

    // 等待自动流转：原「已领取」状态在原位替换为「已提交回执」
    await waitFor(
      () => {
        expect(within(timeline).getByText('Antigravity已提交回执')).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
    // 新触发的状态条已就地替换；种子里的旧工作状态不受影响
    expect(
      within(timeline).getAllByText('Antigravity已领取任务').length,
    ).toBeLessThanOrEqual(1);
    const statusDetail = within(timeline).getByText('已完成检验并回传结论');
    const statusRow = within(statusDetail.closest('li')!);
    const disclosure = statusRow.getByRole('button', { name: '展开Antigravity的状态说明' });
    expect(statusDetail).not.toBeVisible();
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(statusDetail).toBeVisible();
    await user.click(statusRow.getByRole('button', { name: '收起Antigravity的状态说明' }));
    expect(statusDetail).not.toBeVisible();
    expect(statusRow.getByText('Antigravity已提交回执')).toBeVisible();
  });

  it('指定 80 字折叠，点击「独立窗口查看全文」弹出阅读器查看完整内容并支持 Esc 关闭与阈值切换', async () => {
    sessionStorage.setItem('our_future_msg_fold_limit_v1','80');
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    const drawer = await screen.findByTestId('project-drawer');
    await waitFor(() => {
      expect(
        within(drawer).getByRole('button', { name: /复核四月报销清单/ }),
      ).toBeInTheDocument();
    });
    await user.click(
      within(drawer).getByRole('button', { name: /复核四月报销清单/ }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '复核四月报销清单' }),
      ).toBeInTheDocument();
    });

    const timeline = screen.getByTestId('public-timeline');
    const openFullBtn = await within(timeline).findByTestId(
      'open-message-modal-event-r1',
    );
    const messageHeader = openFullBtn.closest('.row-head');
    expect(messageHeader).not.toBeNull();
    expect(messageHeader!.querySelector('.row-sender-name')).toBeVisible();
    expect(within(messageHeader as HTMLElement).getByRole('button', { name: /查看Antigravity收件箱详情/ })).toBeVisible();
    expect(within(messageHeader as HTMLElement).getByTestId('toggle-message-body-event-r1')).toBeVisible();
    const foldedBody = within(timeline).getByTestId('message-body-event-r1');
    expect(foldedBody).toHaveClass('is-folded');
    expect(foldedBody).toHaveAttribute('data-folded', 'single-line');
    expect(foldedBody.style.whiteSpace).toBe('nowrap');
    expect(foldedBody.style.overflow).toBe('hidden');
    expect(foldedBody.style.textOverflow).toBe('ellipsis');
    expect(foldedBody.textContent).not.toContain('\n');
    expect(foldedBody.textContent).toContain('报销表已换成 v2');

    // 点击弹出独立阅读小窗，展示完整长文本
    await user.click(openFullBtn);
    const modal = await screen.findByTestId('message-detail-modal');
    expect(
      within(modal).getByTestId('message-detail-content').textContent,
    ).toContain('如发现纸质票据扫描件暂不可用请先标注待补传');

    // Esc 关闭弹窗并归还焦点
    await user.keyboard('{Escape}');
    expect(
      screen.queryByTestId('message-detail-modal'),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(openFullBtn);

    // 关闭自动折叠后仍可手动收起单条消息，再通过同一入口展开。
    await user.click(screen.getByLabelText('阅读设置'));
    await user.click(screen.getByRole('button', { name: '不折叠' }));
    expect(openFullBtn).toBeInTheDocument();
    expect(
      within(timeline).getByText(/如发现纸质票据扫描件暂不可用请先标注待补传/),
    ).toBeInTheDocument();
    expect(
      within(timeline).getByTestId('message-body-event-r1'),
    ).not.toHaveClass('is-folded');
    expect(
      within(timeline).getByTestId('message-body-event-r1'),
    ).not.toHaveAttribute('data-folded');
    expect(
      within(timeline).getByTestId('message-body-event-r1').style.whiteSpace,
    ).toBe('');
    const toggle = within(timeline).getByTestId('toggle-message-body-event-r1');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(foldedBody).toHaveAttribute('data-folded', 'single-line');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('操作者指定 80 字预览时单段长消息只占一行，可从署名旁展开和收起', async () => {
    sessionStorage.setItem('our_future_msg_fold_limit_v1','80');
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);
    const text = '这次整理请先看项目里的记录。'.repeat(12) + '最后请给我完整结论。';
    const composer = await screen.findByRole('textbox', { name: '在公开群发言' });
    await user.click(composer);
    await user.paste(text);
    await user.click(screen.getByRole('button', { name: '发送' }));
    const timeline = screen.getByTestId('public-timeline');
    const preview = await within(timeline).findByText(/^这次整理请先看项目里的记录/);
    expect(preview).toHaveAttribute('data-folded', 'single-line');
    expect(preview.textContent).not.toContain('最后请给我完整结论');
    const row = preview.closest('li')!;
    const toggle = within(row).getByRole('button', { name: /展开全文/ });
    const header = toggle.closest('.row-head')!;
    expect(header.querySelector('.row-sender-name')).toHaveTextContent(/你|我/);
    await user.click(toggle);
    expect(preview.textContent).toBe(text);
    await user.click(toggle);
    expect(preview).toHaveAttribute('data-folded', 'single-line');
  });

  it('先修 · 草稿/收录选项/待重试请求按「数据源+项目+事项」严格隔离，失败同内容重试沿用编号、改字换新编号', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();
    const capturedRequestIds: string[] = [];
    let shouldFailNext = false;

    const spyAdapter: HubDataAdapter = {
      sourceMode: 'demo',
      endpointLabel: base.endpointLabel,
      checkHealth: (opts) => base.checkHealth(opts),
      listProjects: (opts) => base.listProjects(opts),
      listProjectTasks: (pid, opts) => base.listProjectTasks(pid, opts),
      getPublicTimeline: (pid, tid, opts) =>
        base.getPublicTimeline(pid, tid, opts),
      listMemberInbox: (pid, r, opts) => base.listMemberInbox(pid, r, opts),
      getInboxHandoffDetail: (pid, r, hid, opts) =>
        base.getInboxHandoffDetail(pid, r, hid, opts),
      openEvidence: (pid, eid, opts) => base.openEvidence(pid, eid, opts),
      sendPublicGroupMessage: async (req, opts) => {
        capturedRequestIds.push(req.requestId);
        if (shouldFailNext) {
          shouldFailNext = false;
          throw new HubAdapterError('DISCONNECTED', '模拟网络响应丢失');
        }
        return base.sendPublicGroupMessage(req, opts);
      },
    };

    render(<App adapterOverride={spyAdapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const inputA = screen.getByLabelText('在公开群发言');
    await user.type(inputA, '项目 A 的未发送草稿');
    expect(inputA).toHaveValue('项目 A 的未发送草稿');

    const drawer = screen.getByTestId('project-drawer');
    await user.click(within(drawer).getByRole('button', { name: /周报汇总示例/ }));
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '整理本周实验摘要' }),
      ).toBeInTheDocument();
    });
    expect(screen.getByLabelText('在公开群发言')).toHaveValue('');

    await user.click(within(drawer).getByRole('button', { name: /核账示例/ }));
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    expect(screen.getByLabelText('在公开群发言')).toHaveValue(
      '项目 A 的未发送草稿',
    );

    shouldFailNext = true;
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText(/未能确认后端回执/)).toBeInTheDocument();
    expect(screen.getByLabelText('在公开群发言')).toHaveValue(
      '项目 A 的未发送草稿',
    );

    shouldFailNext = true;
    await user.click(screen.getByRole('button', { name: '重试（同编号）' }));
    await waitFor(() => {
      expect(capturedRequestIds).toHaveLength(2);
    });
    expect(capturedRequestIds[1]).toBe(capturedRequestIds[0]);

    await user.type(screen.getByLabelText('在公开群发言'), '（已补充币种）');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => {
      expect(capturedRequestIds).toHaveLength(3);
    });
    expect(capturedRequestIds[2]).not.toBe(capturedRequestIds[0]);

    expect(
      await within(screen.getByTestId('public-timeline')).findByText(
        '项目 A 的未发送草稿（已补充币种）',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('已收录 +1 条发言')).toBeInTheDocument();
  });

  it('跨项目切换时严防前一项目的迟到响应污染当前页面（即使底层忽略 AbortSignal）', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();
    const delayedLedgerTimeline = createDeferred<PublicTimelineEvent[]>();
    const delayedLedgerInbox = createDeferred<InboxEntrySummary[]>();

    const racyAdapter: HubDataAdapter = {
      sourceMode: 'demo',
      endpointLabel: base.endpointLabel,
      checkHealth: (opts?: AdapterCallOptions): Promise<HubHealthInfo> =>
        base.checkHealth(opts),
      listProjects: (opts?: AdapterCallOptions): Promise<ProjectSummary[]> =>
        base.listProjects(opts),
      listProjectTasks: (
        projectId: string,
        opts?: AdapterCallOptions,
      ): Promise<TaskSummary[]> => base.listProjectTasks(projectId, opts),
      getPublicTimeline: (
        projectId: string,
        taskId: string,
        opts?: AdapterCallOptions,
      ): Promise<PublicTimelineEvent[]> => {
        if (projectId === 'ledger-demo' && taskId === 'check-totals') {
          return delayedLedgerTimeline.promise;
        }
        return base.getPublicTimeline(projectId, taskId, opts);
      },
      listMemberInbox: (
        projectId: string,
        recipient: AssistantMemberId,
        opts?: AdapterCallOptions,
      ): Promise<InboxEntrySummary[]> => {
        if (projectId === 'ledger-demo') {
          return delayedLedgerInbox.promise;
        }
        return base.listMemberInbox(projectId, recipient, opts);
      },
      getInboxHandoffDetail: (
        projectId: string,
        recipient: AssistantMemberId,
        handoffId: string,
        opts?: AdapterCallOptions,
      ): Promise<InboxHandoffDetail> =>
        base.getInboxHandoffDetail(projectId, recipient, handoffId, opts),
      openEvidence: (
        projectId: string,
        evidenceId: string,
        opts?: AdapterCallOptions,
      ): Promise<AuthorizedEvidencePayload> =>
        base.openEvidence(projectId, evidenceId, opts),
      sendPublicGroupMessage: (
        req: SendGroupMessageRequest,
        opts?: AdapterCallOptions,
      ): Promise<SendGroupMessageResult> =>
        base.sendPublicGroupMessage(req, opts),
    };

    render(<App adapterOverride={racyAdapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    expect(screen.getByText('正在载入公开时间线…')).toBeInTheDocument();

    const drawer = screen.getByTestId('project-drawer');
    await user.click(within(drawer).getByRole('button', { name: /周报汇总示例/ }));

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '整理本周实验摘要' }),
      ).toBeInTheDocument();
    });

    const staleLedgerEvents = await base.getPublicTimeline(
      'ledger-demo',
      'check-totals',
    );
    const staleLedgerInbox = await base.listMemberInbox(
      'ledger-demo',
      'antigravity',
    );
    delayedLedgerTimeline.resolve(staleLedgerEvents);
    delayedLedgerInbox.resolve(staleLedgerInbox);

    await new Promise((r) => setTimeout(r, 30));
    expect(
      screen.queryByText('Antigravity，帮我核一下这两笔金额。'),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Codex，本周三条试点记录我整理好了，麻烦帮我看下措辞有没有遗漏。',
      ),
    ).toBeInTheDocument();
  });

  it('健康 200 但项目 401 时明确提示重建操作者会话；刷新后自动恢复当前项目、事项与数据源（FE-03）', async () => {
    const user = userEvent.setup();

    const authRequiredAdapter: HubDataAdapter = {
      sourceMode: 'hub',
      endpointLabel: 'http://127.0.0.1:4318',
      checkHealth: async () => ({
        sourceMode: 'hub',
        connectionStatus: 'connected',
        endpointLabel: 'http://127.0.0.1:4318',
        hubVersion: '1.0.0',
      }),
      listProjects: async () => {
        throw new HubAdapterError(
          'AUTH_REQUIRED',
          '请先从 Hub 启动链接打开控制台。',
          { status: 401 },
        );
      },
      listProjectTasks: async () => [],
      getPublicTimeline: async () => [],
      listMemberInbox: async () => [],
      getInboxHandoffDetail: async () => {
        throw new HubAdapterError('AUTH_REQUIRED', '需要登录', { status: 401 });
      },
      openEvidence: async () => {
        throw new HubAdapterError('AUTH_REQUIRED', '需要登录', { status: 401 });
      },
      sendPublicGroupMessage: async () => {
        throw new HubAdapterError('AUTH_REQUIRED', '需要登录', { status: 401 });
      },
    };

    const { unmount } = render(
      <App adapterOverride={authRequiredAdapter} disableAutoHubProbe />,
    );
    const authBanner = await screen.findByTestId('auth-required-banner');
    expect(authBanner).toBeInTheDocument();
    expect(screen.getByText(/需重建会话 \(401\)/)).toBeInTheDocument();
    expect(
      within(authBanner).getByText(/请先从 Hub 启动链接打开控制台/),
    ).toBeInTheDocument();
    unmount();

    const firstMount = render(<App disableAutoHubProbe />);
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    await user.click(
      within(screen.getByTestId('project-drawer')).getByRole('button', {
        name: /复核四月报销清单/,
      }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '复核四月报销清单' }),
      ).toBeInTheDocument();
    });
    firstMount.unmount();

    render(<App disableAutoHubProbe />);
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '复核四月报销清单' }),
      ).toBeInTheDocument();
    });
  });

  it('空项目、不可用证据反馈、键盘切换与模拟 Hub 断线重连均正常工作', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const drawer = screen.getByTestId('project-drawer');
    await user.click(
      within(drawer).getByRole('button', { name: /复核四月报销清单/ }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '复核四月报销清单' }),
      ).toBeInTheDocument();
    });
    await user.click(
      screen.getByRole('button', { name: /查看Antigravity收件箱详情/ }),
    );
    const detail = await screen.findByTestId('inbox-detail-handoff-02');
    await user.click(
      within(detail).getByRole('button', { name: /查看不可用原因/ }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/该附件尚未由后端 Hub 授予只读访问路径/),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');

    within(drawer).getByRole('button', { name: /核账示例/ }).focus();
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(await screen.findByTestId('empty-project-state')).toBeInTheDocument();
    await user.click(await screen.findByRole('button',{name:'新建第一条事项'}));
    const firstForm=await screen.findByTestId('create-task-form');
    expect(within(firstForm).getByRole('textbox',{name:'新事项名称'})).toHaveFocus();
    await user.click(within(firstForm.closest('dialog')!).getByRole('button',{name:'取消'}));

    await user.click(
      screen.getByRole('button', { name: /样例模式 · 本地演示数据/ }),
    );
    const disconnectCheckbox = screen.getByRole('checkbox', {
      name: /模拟 Hub 断线/,
    });
    await user.click(disconnectCheckbox);
    expect(await screen.findByText('当前与 Hub 失去连接')).toBeInTheDocument();
    await user.click(disconnectCheckbox);
    await waitFor(() => {
      expect(screen.queryByText('当前与 Hub 失去连接')).not.toBeInTheDocument();
    });
  });

  it('两级层级目录支持带标签新建项目与新建事项，并可将当前事项由日常模式启动为六步工作流', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: '启动工作流' }));
    const wfModal = await screen.findByTestId('workflow-launch-modal');
    await user.selectOptions(
      within(wfModal).getByLabelText('执行负责人'),
      'antigravity',
    );
    await user.click(
      within(wfModal).getByRole('button', { name: /启用，等我下一条发言触发/ }),
    );

    expect(
      screen.getByText(/已启用：下一条成功发言会触发一轮工作流/),
    ).toBeInTheDocument();
    const wfInput = screen.getByLabelText('在公开群发言');
    await user.type(wfInput, '按这份需求开始第一轮工作流');
    await user.click(screen.getByRole('button', { name: '发送' }));

    const stepper = await screen.findByTestId('workflow-stepper');
    const stageRoute = await screen.findByRole('group', { name: '初拟阶段负责人：Codex' });
    const stageRow = stageRoute.closest('li')!;
    expect(stageRow.querySelector('.row-actors')).toHaveTextContent('你操作者初拟Codex');
    expect(stageRow.querySelector('.row-body-text')).not.toBeInTheDocument();
    await user.click(stepper.querySelector('summary')!);
    expect(stepper.querySelector('[aria-current="step"]')).toHaveTextContent('初拟');
    expect(within(stepper).getByText('终审')).toBeVisible();
    expect(
      screen.getByRole('button', { name: /工作流模式（六步进行中）/ }),
    ).toBeInTheDocument();

    const drawer = screen.getByTestId('project-drawer');
    const secondTaskBtn = within(drawer).getByRole('button', {
      name: /复核四月报销清单/,
    });
    expect(within(secondTaskBtn).getByText('日常模式')).toBeInTheDocument();

    await user.click(within(drawer).getByRole('button', { name: '新建项目' }));
    const projectForm = await screen.findByTestId('create-project-form');
    await user.type(within(projectForm).getByLabelText('新项目名称'), '季度结算核对');
    expect(within(projectForm).queryByText('参与助手')).toBeNull();
    await user.click(within(projectForm).getByText('标签、说明与项目编号'));
    await user.type(within(projectForm).getByLabelText('新项目编号'), 'q4-ledger');
    await user.type(
      within(projectForm).getByLabelText('新项目分类标签'),
      '季度决算',
    );
    await user.click(
      within(projectForm).getByRole('button', { name: '创建项目' }),
    );

    await waitFor(() => {
      expect(within(drawer).getByText('q4-ledger')).toBeInTheDocument();
      expect(
        within(within(drawer).getByTestId('project-tag-filter-bar')).getByRole(
          'button',
          { name: /季度决算/ },
        ),
      ).toBeInTheDocument();
    });

    await user.click(within(drawer).getByRole('button', { name: '新建事项' }));
    const taskForm = await screen.findByTestId('create-task-form');
    await user.type(within(taskForm).getByLabelText('新事项名称'), '核对第四季度发票');
    await user.type(
      within(taskForm).getByLabelText('新事项目标'),
      '核对发票笔数与总额并回传Codex。',
    );
    await user.click(
      within(taskForm).getByRole('button', { name: '创建事项' }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对第四季度发票' }),
      ).toBeInTheDocument();
    });
    expect(
      within(screen.getByRole('main')).getByText(
        '核对发票笔数与总额并回传Codex。',
      ),
    ).toBeInTheDocument();
  });

  it('已有目录可以只改工作区名称，新建项目时选择工作区编号', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();
    const directory = 'D:\\Projects\\Review';
    let saved: WorkspaceSummary[] = [
      { workspaceId: 'ws-review', name: 'Review', directory, available: true },
      { workspaceId: 'ws-removed', name: '旧目录', directory: 'D:\\Projects\\Removed', available: false },
    ];
    const renameWorkspace = vi.fn(async (workspaceId: string, name: string) => {
      saved = saved.map((workspace) => workspace.workspaceId === workspaceId ? { ...workspace, name } : workspace);
      return saved.find((workspace) => workspace.workspaceId === workspaceId)!;
    });
    const createProject = vi.fn(async (request: CreateProjectRequest) => {
      return base.createProject({ ...request, workspaceLabel: directory });
    });
    const adapter: HubDataAdapter = Object.create(base);
    Object.assign(adapter, {
      listWorkspaces: vi.fn(async () => saved),
      renameWorkspace,
      createProject,
    });

    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const drawer = await screen.findByTestId('project-drawer');
    await user.click(await within(drawer).findByRole('button', { name: '管理工作区' }));
    const manager = within(screen.getByRole('region', { name: '工作区管理' }));
    await user.click(await manager.findByRole('button', { name: '修改工作区名称 Review' }));
    expect(manager.queryByRole('textbox', { name: '工作区目录' })).not.toBeInTheDocument();
    const name = manager.getByRole('textbox', { name: '工作区名称' });
    await user.clear(name);
    await user.type(name, '复验空间');
    await user.click(manager.getByRole('button', { name: '保存名称' }));
    await manager.findByRole('button', { name: '修改工作区名称 复验空间' });
    expect(renameWorkspace).toHaveBeenCalledWith('ws-review', '复验空间');
    expect(manager.getByText(directory)).toBeInTheDocument();

    await user.click(within(screen.getByRole('dialog', {name:'工作区管理'})).getByRole('button', { name: '关闭' }));
    await user.click(within(drawer).getByRole('button', { name: '新建项目' }));
    const form = within(await screen.findByTestId('create-project-form'));
    expect(form.getByRole('textbox', { name: '新项目目录' })).toBeVisible();
    expect(form.getByRole('option', { name: /旧目录.*失效/ })).toBeDisabled();
    await user.type(form.getByRole('textbox', { name: '新项目名称' }), '工作区选择回归');
    await user.selectOptions(form.getByRole('combobox', { name: '选择工作区' }), 'ws-review');
    expect(form.getByLabelText('新项目目录')).toHaveValue(directory);
    const connect = form.getByRole('checkbox', { name: /同时连接本机助手/ });
    expect(connect).not.toBeChecked();
    await user.click(connect);
    await user.click(form.getByRole('button', { name: '创建并连接' }));
    expect(createProject).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws-review', connectDirectory: directory }));
    expect(createProject.mock.calls[0][0]).not.toHaveProperty('workspaceLabel');
  });

  it('新建项目支持点击「选目录」：优先调后端本机目录选择器回填完整路径，缺失时优雅降级到浏览器目录选择器', async () => {
    const user = userEvent.setup();
    const base = new MockHubAdapter();

    // 1. 模拟本机 Hub 已实现 POST /api/v1/system/pick-directory 返回完整 Windows 绝对路径
    const nativePickerAdapter: HubDataAdapter = {
      sourceMode: 'hub',
      endpointLabel: 'http://127.0.0.1:4318',
      checkHealth: (opts) => base.checkHealth(opts),
      listProjects: (opts) => base.listProjects(opts),
      createProject: (req, opts) => base.createProject(req, opts),
      listProjectTasks: (pid, opts) => base.listProjectTasks(pid, opts),
      getPublicTimeline: (pid, tid, opts) =>
        base.getPublicTimeline(pid, tid, opts),
      listMemberInbox: (pid, r, opts) => base.listMemberInbox(pid, r, opts),
      getInboxHandoffDetail: (pid, r, hid, opts) =>
        base.getInboxHandoffDetail(pid, r, hid, opts),
      openEvidence: (pid, eid, opts) => base.openEvidence(pid, eid, opts),
      sendPublicGroupMessage: (req, opts) =>
        base.sendPublicGroupMessage(req, opts),
      pickDirectory: async () => ({
        cancelled: false,
        path: 'E:\\Projects\\Q4-Audit',
        source: 'native_hub',
      }),
    };

    const first = render(
      <App adapterOverride={nativePickerAdapter} disableAutoHubProbe />,
    );
    const drawer1 = await screen.findByTestId('project-drawer');
    await user.click(within(drawer1).getByRole('button', { name: '新建项目' }));
    const form1 = await screen.findByTestId('create-project-form');
    expect(within(form1).getByLabelText('新项目目录')).toHaveValue('');
    await user.click(
      within(form1).getByRole('button', { name: '打开文件管理器选择目录' }),
    );
    expect(within(form1).getByLabelText('新项目目录')).toHaveValue(
      'E:\\Projects\\Q4-Audit',
    );
    expect(within(form1).getByLabelText('新项目名称')).toHaveValue('Q4-Audit');
    first.unmount();

    // 2. 样例模式 / 后端暂未实现时，自动降级调用浏览器 showDirectoryPicker 并提示核对盘符
    const mockShowDirectoryPicker = vi.fn(async () => ({ name: 'ClientLedger' }));
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      writable: true,
      value: mockShowDirectoryPicker,
    });
    try {
      render(<App disableAutoHubProbe />);
      const drawer2 = await screen.findByTestId('project-drawer');
      await user.click(within(drawer2).getByRole('button', { name: '新建项目' }));
      const form2 = await screen.findByTestId('create-project-form');
      await user.click(
        within(form2).getByRole('button', { name: '打开文件管理器选择目录' }),
      );
      expect(mockShowDirectoryPicker).toHaveBeenCalledTimes(1);
      expect(within(form2).getByLabelText('新项目目录')).toHaveValue(
        'ClientLedger',
      );
      expect(within(form2).getByTestId('workspace-pick-hint')).toHaveTextContent(
        '浏览器安全限制无法直接读取盘符',
      );
    } finally {
      delete (window as unknown as Record<string, unknown>).showDirectoryPicker;
    }

    // 3. 桌面客户端模式（Electron preload window.ourFutureDesktop）：优先调用原生目录选择器 + 支持一键打开项目目录
    const openPathSpy = vi.fn(async () => ({ ok: true }));
    window.ourFutureDesktop = {
      isDesktop: true,
      platform: 'win32',
      getAppStatus: async () => ({
        appVersion: '0.1.0',
        hubOrigin: 'http://127.0.0.1:4318',
        hubStatus: 'running',
        hubMode: 'hub',
        dbPath: 'C:\\Example\\backend\\data\\hub.sqlite',
        logDir: 'C:\\Example\\desktop\\logs',
        lastError: null,
      }),
      pickDirectory: async () => ({
        cancelled: false,
        path: 'D:\\Workspaces\\DesktopPicked',
      }),
      openPathInExplorer: openPathSpy,
      notify: async () => ({ shown: true }),
      restartHub: async () => ({ ok: true }),
      openLogsFolder: async () => ({ ok: true }),
      quitApp: async () => {},
      onFocusTask: () => () => {},
    };
    try {
      cleanup();
      render(<App disableAutoHubProbe />);
      const drawer3 = await screen.findByTestId('project-drawer');
      await user.click(within(drawer3).getByRole('button', { name: '新建项目' }));
      const form3 = await screen.findByTestId('create-project-form');
      await user.click(
        within(form3).getByRole('button', { name: '打开文件管理器选择目录' }),
      );
      expect(within(form3).getByLabelText('新项目目录')).toHaveValue(
        'D:\\Workspaces\\DesktopPicked',
      );
      expect(within(form3).getByLabelText('新项目名称')).toHaveValue('DesktopPicked');

      // 桌面模式下在 L2 栏可直接点击「打开目录」唤起本地资源管理器
      await user.click(
        within(drawer3).getByRole('button', { name: '在文件管理器中打开项目目录' }),
      );
      expect(openPathSpy).toHaveBeenCalledWith(
        'C:\\Example\\Ledger',
      );
    } finally {
      delete window.ourFutureDesktop;
    }
  });

  it('顶栏收件箱按成员分类，助手连接统一显示已注册的助手', async () => {
    const user = userEvent.setup();
    render(<App disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    // 1. 顶栏显示我的回执数，成员收件箱位于抽屉内。
    const header = screen.getByRole('banner');
    const inboxTrigger = within(header).getByRole('button', { name: /^收件箱/ });
    expect(inboxTrigger).toBeInTheDocument();
    expect(within(header).queryByText(/Antigravity收件箱/)).not.toBeInTheDocument();

    // 点击收件箱后，抽屉内完整展示Codex、Antigravity、DeepSeek三个分类收件箱标签页
    await user.click(inboxTrigger);
    const inboxDrawer = await screen.findByTestId('inbox-drawer');
    expect(within(inboxDrawer).getByRole('tab', { name: /Codex/ })).toBeInTheDocument();
    expect(within(inboxDrawer).getByRole('tab', { name: /^Antigravity收件箱/ })).toBeInTheDocument();
    expect(within(inboxDrawer).getByRole('tab', { name: /DeepSeek/ })).toBeInTheDocument();
    expect(within(inboxDrawer).getByRole('tab', { name: /WorkBuddy（国内版）/ })).toBeInTheDocument();
    expect(within(inboxDrawer).getByRole('tab', { name: /WorkBuddy AI（国际版）/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    // The ordinary connection panel shows the native assistants and both WorkBuddy editions.
    const connTrigger = screen.getByTestId('member-connections-trigger');
    await user.click(connTrigger);
    const connPopover = await screen.findByTestId('member-connections-popover');
    expect(within(connPopover).getByText('助手连接')).toBeInTheDocument();
    expect(within(connPopover).getByText('Codex')).toBeInTheDocument();
    expect(within(connPopover).getByText('Antigravity')).toBeInTheDocument();
    expect(within(connPopover).getByText('DeepSeek')).toBeInTheDocument();
    expect(within(connPopover).getByText('WorkBuddy（国内版）')).toBeInTheDocument();
    expect(within(connPopover).getByText('WorkBuddy AI（国际版）')).toBeInTheDocument();
    expect(within(connPopover).getByText('工作中')).toBeInTheDocument();

    // 3. 验证真实 Hub 返回自定义三助手连接态（如Antigravity需登录、DeepSeek离线）时精确呈现
    cleanup();
    const base = new MockHubAdapter();
    const customConnAdapter: HubDataAdapter = {
      sourceMode: 'hub',
      endpointLabel: 'http://127.0.0.1:4318',
      checkHealth: async () => ({
        sourceMode: 'hub',
        connectionStatus: 'connected',
        endpointLabel: 'http://127.0.0.1:4318',
        hubVersion: '1.1.0',
      }),
      listMemberConnections: async () => [
        {
          memberId: 'codex',
          state: 'connected',
          channelLabel: 'MCP 持久通道',
          detail: 'Codex已连上本机 MCP 服务',
        },
        {
          memberId: 'antigravity',
          state: 'auth_required',
          channelLabel: 'ACP 自动执行器',
          detail: 'Antigravity需要在本机完成 Antigravity 登录',
        },
        {
          memberId: 'deepseek',
          state: 'disconnected',
          channelLabel: 'MCP 持久通道',
          detail: 'DeepSeek尚未连接',
        },
      ],
      listProjects: (opts) => base.listProjects(opts),
      listProjectTasks: (pid, opts) => base.listProjectTasks(pid, opts),
      getPublicTimeline: (pid, tid, opts) =>
        base.getPublicTimeline(pid, tid, opts),
      listMemberInbox: (pid, r, opts) => base.listMemberInbox(pid, r, opts),
      getInboxHandoffDetail: (pid, r, hid, opts) =>
        base.getInboxHandoffDetail(pid, r, hid, opts),
      openEvidence: (pid, eid, opts) => base.openEvidence(pid, eid, opts),
      sendPublicGroupMessage: (req, opts) =>
        base.sendPublicGroupMessage(req, opts),
    };
    render(<App adapterOverride={customConnAdapter} disableAutoHubProbe />);
    await user.click(await screen.findByTestId('member-connections-trigger'));
    const realPopover = await screen.findByTestId('member-connections-popover');
    expect(
      await within(realPopover).findByText('Codex已连上本机 MCP 服务'),
    ).toBeInTheDocument();
    expect(within(realPopover).getByText('需本机登录')).toBeInTheDocument();
    expect(within(realPopover).getByText('未连接')).toBeInTheDocument();
  });

  it('启用前配置六个岗位与快通，修改可以取消或保存，首条普通消息使用最终配置', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    const control = vi.spyOn(adapter, 'controlTask');
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await screen.findByRole('heading', { name: '核对两笔金额' });

    const roles = { draft: 'antigravity', review: 'codex', finalize: 'antigravity',
      execute: 'antigravity', supervise: 'codex', approve: 'antigravity' } as const;
    const options = await openWorkflowFromComposer(user);
    for (const { id, label } of WORKFLOW_STAGES) {
      const field = options.getByRole('combobox', { name: label + '负责人' });
      expect(field).toHaveValue(DEFAULT_WORKFLOW_ROLES[id] === 'deepseek' ? 'codex' : DEFAULT_WORKFLOW_ROLES[id]);
      await user.selectOptions(field, roles[id]);
    }
    await user.click(options.getByRole('button', { name: '自定义分组' }));
    await user.selectOptions(options.getByLabelText('定稿会话'), 'draft');
    const fast = options.getByRole('checkbox', { name: /启用快通/ });
    expect(fast).toBeChecked();
    await user.click(fast);
    await user.click(options.getByRole('button', { name: '启用，等我下一条发言触发' }));
    expect(control).not.toHaveBeenCalled();

    async function editRoles() {
      await user.click(screen.getByRole('button', { name: '修改岗位' }));
      return within(await screen.findByRole('dialog'));
    }
    const editing = await editRoles();
    for (const { id, label } of WORKFLOW_STAGES) {
      expect(editing.getByRole('combobox', { name: label + '负责人' })).toHaveValue(roles[id]);
    }
    expect(editing.getByRole('checkbox', { name: /启用快通/ })).not.toBeChecked();
    expect(editing.getByLabelText('定稿会话')).toHaveValue('draft');
    await user.click(editing.getByRole('button', { name: '共享会话' }));
    await user.selectOptions(editing.getByLabelText('初拟负责人'), 'codex');
    await user.click(editing.getByRole('checkbox', { name: /启用快通/ }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();

    const reopened = await editRoles();
    expect(reopened.getByLabelText('初拟负责人')).toHaveValue(roles.draft);
    expect(reopened.getByRole('checkbox', { name: /启用快通/ })).not.toBeChecked();
    await user.selectOptions(reopened.getByLabelText('执行负责人'), 'codex');
    await user.click(reopened.getByRole('button', { name: '保存岗位设置' }));
    expect(control).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('在公开群发言'), '按确认的岗位分工开始本轮。');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: 'start_workflow', projectId: 'ledger-demo', taskId: 'check-totals',
      roles: { ...roles, execute: 'codex' }, autoFinalize: false,
      sessionPolicy: 'custom', sessionGroups: { finalize: 'draft' },
    })));
    expect(control.mock.calls.filter(([request]) => request.action === 'start_workflow')).toHaveLength(1);
  });

  it('「启动工作流」按事项待触发：首条成功发言只触发一轮，可中断并切回日常、再次继续', async () => {
    const user = userEvent.setup();
    const controlCalls: TaskControlRequest[] = [];
    class CountingAdapter extends MockHubAdapter {
      override async controlTask(request: TaskControlRequest): Promise<void> {
        controlCalls.push(request);
        await super.controlTask(request);
      }
    }
    const adapter = new CountingAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    await enableWorkflowFromComposer(user);
    expect(
      screen.getByText(/已启用：下一条成功发言会触发一轮工作流/),
    ).toBeInTheDocument();

    const input = screen.getByLabelText('在公开群发言');
    await user.type(input, '第一条补充');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(
      () =>
        expect(
          controlCalls.filter((call) => call.action === 'start_workflow'),
        ).toHaveLength(1),
      { timeout: 3000 },
    );

    await user.click(await screen.findByRole('button', { name: '切回日常' }));
    expect(screen.queryByRole('button', { name: '启动工作流' })).toBeNull();
    expect(screen.queryByRole('button', { name: /启动六步工作流/ })).toBeNull();
    // 活动轮次只切换视图，下一条普通发言仍属于当前事项。
    await user.type(input, '第二条补充');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(await within(screen.getByTestId('public-timeline')).findByText('第二条补充')).toBeVisible();
    expect(
      controlCalls.filter((call) => call.action === 'start_workflow'),
    ).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: '回到工作流视图' }));
    await user.click(await screen.findByRole('button', { name: '中断工作流' }));
    await waitFor(() =>
      expect(screen.getByTestId('workflow-interrupted-banner')).toBeInTheDocument(),
    );
    expect(controlCalls.some((call) => call.action === 'interrupt')).toBe(true);

    // 中断后切回日常：工作流进度轨收起，但仍可自由发言
    const dailyButtons = screen.getAllByRole('button', { name: '切回日常' });
    await user.click(dailyButtons[0]);
    expect(screen.queryByTestId('workflow-stepper')).not.toBeInTheDocument();
    expect(screen.getByLabelText('在公开群发言')).toBeInTheDocument();
    // 切回日常后确实可以继续走 Hub 的普通群发言
    await user.type(screen.getByLabelText('在公开群发言'), '日常补充一句');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(
      await within(screen.getByTestId('public-timeline')).findByText(
        '日常补充一句',
      ),
    ).toBeInTheDocument();

    // 回到工作流视图并基于补充内容继续这一轮
    await user.click(screen.getByRole('button', { name: '回到工作流视图' }));
    await user.click(
      await screen.findByRole('button', { name: '基于补充内容继续这一轮' }),
    );
    await waitFor(() =>
      expect(controlCalls.some((call) => call.action === 'resume')).toBe(true),
    );
  });

  it('工作流启动未确认时用同一请求编号重试，成功后才计为一轮', async () => {
    const user = userEvent.setup();
    class FlakyAdapter extends MockHubAdapter {
      calls: TaskControlRequest[] = [];
      failNext = true;
      override async controlTask(request: TaskControlRequest): Promise<void> {
        this.calls.push(request);
        if (request.action === 'start_workflow' && this.failNext) {
          this.failNext = false;
          throw new Error('模拟响应丢失');
        }
        await super.controlTask(request);
      }
    }
    const adapter = new FlakyAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    await enableWorkflowFromComposer(user);
    const input = screen.getByLabelText('在公开群发言');
    await user.type(input, '按这个要求开始');
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(
      await screen.findByText(/工作流启动未确认/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试启动（同一轮）' }));

    const stepper = await screen.findByTestId('workflow-stepper');
    expect(stepper.querySelector('summary')).toHaveTextContent('初拟');
    const starts = adapter.calls.filter((call) => call.action === 'start_workflow');
    expect(starts).toHaveLength(2);
    expect(starts[0].requestId).toBe(starts[1].requestId);
  });

  it('中断时保留补充要求，刷新后仍可见，并用它重跑新一轮', async () => {
    const user = userEvent.setup();
    const calls: TaskControlRequest[] = [];
    class CaptureAdapter extends MockHubAdapter {
      override async controlTask(request: TaskControlRequest): Promise<void> {
        calls.push(request);
        await super.controlTask(request);
      }
    }
    const adapter = new CaptureAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    const first = await openWorkflowFromComposer(user);
    await user.selectOptions(first.getByLabelText('执行负责人'), 'antigravity');
    await user.click(first.getByRole('checkbox', { name: /启用快通/ }));
    await user.click(first.getByRole('button', { name: '启用，等我下一条发言触发' }));
    const input = screen.getByLabelText('在公开群发言');
    await user.click(input);
    await user.paste('先跑第一轮');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByTestId('workflow-stepper');

    const supplement = '补充：按 31 的新口径核对，并保留票据说明。';
    // 输入框为空时先中断，进入「待操作者指示」
    expect(input).toHaveValue('');
    await user.click(screen.getByRole('button', { name: '中断工作流' }));
    const banner = await screen.findByTestId('workflow-interrupted-banner');
    expect(
      calls.filter((call) => call.action === 'interrupt').every(
        (call) => call.operatorInput === undefined,
      ),
    ).toBe(true);

    // 中断态下再补充要求并保存，刷新后仍保留
    await user.click(input);
    await user.paste(supplement);
    await user.click(screen.getByRole('button', { name: '保存补充要求' }));
    await waitFor(() => expect(banner).toHaveTextContent(supplement));
    expect(
      calls.some(
        (call) => call.action === 'interrupt' && call.operatorInput === supplement,
      ),
    ).toBe(true);

    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    await user.click(screen.getByRole('button', { name: /刷新状态/ }));
    expect(
      await screen.findByTestId('workflow-interrupted-banner'),
    ).toHaveTextContent(supplement);

    await user.click(
      screen.getByRole('button', { name: '用补充内容重跑新一轮' }),
    );
    const rerun = within(await screen.findByRole('dialog'));
    const previousRoles = { ...DEFAULT_WORKFLOW_ROLES, execute: 'antigravity' };
    for (const { id, label } of WORKFLOW_STAGES) {
      expect(rerun.getByLabelText(label + '负责人')).toHaveValue(previousRoles[id]);
    }
    expect(rerun.getByRole('checkbox', { name: /启用快通/ })).not.toBeChecked();
    expect(calls.filter(call => call.action === 'start_workflow')).toHaveLength(1);
    expect(rerun.getByRole('button', { name: '岗位独立' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(rerun.getByRole('button', { name: '共享会话' }));
    await user.selectOptions(rerun.getByLabelText('监督负责人'), 'codex');
    await user.click(rerun.getByRole('checkbox', { name: /启用快通/ }));
    await user.click(rerun.getByRole('button', { name: '按此分工重跑' }));
    await waitFor(() => {
      const restarted = calls.filter(
        (call) => call.action === 'start_workflow' && call.operatorInput,
      );
      expect(restarted).toHaveLength(1);
      expect(restarted[0]).toMatchObject({ operatorInput: supplement, autoFinalize: true, sessionPolicy: 'shared',
        roles: { ...previousRoles, supervise: 'codex' } });
    });
  });

  it('公开时间线显示回执，成员专收正文在对应收件箱内查看', async () => {
    const user = userEvent.setup();
    render(
      <App
        adapterOverride={new MockHubAdapter({ ledgerStage: 'completed' })}
        disableAutoHubProbe
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const timeline = screen.getByTestId('public-timeline');
    expect(await within(timeline).findByText(/我逐笔看过了，12 和 18/)).toBeInTheDocument();
    expect(screen.queryByTestId('collab-summary')).not.toBeInTheDocument();
    expect(screen.queryByText(/Antigravity已完成 handoff-01 的独立核账回执/)).not.toBeInTheDocument();

    await user.click(
      within(screen.getByRole('banner')).getByRole('button', { name: /^收件箱/ }),
    );
    const drawer = await screen.findByTestId('inbox-drawer');
    await user.click(within(drawer).getByRole('tab', { name: /Codex/ }));
    await user.click(
      await within(drawer).findByText('核对两笔金额'),
    );
    const detail = await screen.findByTestId('inbox-detail-handoff-01-reply');
    expect(
      within(detail).getByText(/Antigravity已完成 handoff-01 的独立核账回执/),
    ).toBeInTheDocument();
  });

  it('同项目切事项后旧收件箱响应晚到，不覆盖当前事项的列表、详情与缓存', async () => {
    const user = userEvent.setup();
    const pendingA = createDeferred<InboxEntrySummary[]>();
    class LateInboxAdapter extends MockHubAdapter {
      override async listMemberInbox(
        ...args: Parameters<MockHubAdapter['listMemberInbox']>
      ): ReturnType<MockHubAdapter['listMemberInbox']> {
        if (args[1] === 'antigravity' && args[2]?.taskId === 'check-totals') {
          return pendingA.promise;
        }
        return super.listMemberInbox(...args);
      }
    }
    render(<App adapterOverride={new LateInboxAdapter()} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    const drawer = screen.getByTestId('project-drawer');
    await user.click(
      within(drawer).getByRole('button', { name: /复核四月报销清单/ }),
    );
    const timeline = screen.getByTestId('public-timeline');
    await user.click(
      await within(timeline).findByRole('button', {
        name: /查看Antigravity收件箱详情/,
      }),
    );
    const inboxDrawer = await screen.findByTestId('inbox-drawer');
    expect(
      await within(inboxDrawer).findByText('复核四月报销清单'),
    ).toBeInTheDocument();
    expect(await screen.findByTestId('inbox-detail-handoff-02')).toBeInTheDocument();

    pendingA.resolve([
      {
        projectId: 'ledger-demo',
        taskId: 'check-totals',
        taskTitle: '核对两笔金额',
        handoffId: 'late-a',
        sender: 'codex',
        recipient: 'antigravity',
        sequence: 1,
        kind: 'assignment',
        status: 'queued',
        inputVersion: 'v1',
        createdAt: '迟到的旧响应',
        evidenceCount: 0,
        hasAccess: true,
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(within(inboxDrawer).queryByText('核对两笔金额')).not.toBeInTheDocument();
    expect(within(inboxDrawer).queryByText('late-a')).not.toBeInTheDocument();
    expect(within(inboxDrawer).getByTestId('inbox-detail-handoff-02')).toBeInTheDocument();
  });

  it('同成员两笔交接：第一笔旧状态晚到、刷新后两笔各自保持正确状态', async () => {
    const user = userEvent.setup();
    const events: PublicTimelineEvent[] = [
      { eventId: 'm1', projectId: 'ledger-demo', taskId: 'check-totals',
        eventType: 'message', sender: 'user', summary: '@Antigravity 请核对', status: 'info', createdAt: '10:00' },
      { eventId: 'h1-working', projectId: 'ledger-demo', taskId: 'check-totals',
        eventType: 'status', handoffId: 'h1', sender: 'antigravity', activityPhase: 'working',
        summary: 'Antigravity正在工作', status: 'claimed', createdAt: '10:01' },
      { eventId: 'h1-done', projectId: 'ledger-demo', taskId: 'check-totals',
        eventType: 'status', handoffId: 'h1', sender: 'antigravity', activityPhase: 'done',
        summary: 'Antigravity工作完毕', status: 'completed', createdAt: '10:02' },
      { eventId: 'h1-late', projectId: 'ledger-demo', taskId: 'check-totals',
        eventType: 'status', handoffId: 'h1', sender: 'antigravity', activityPhase: 'working',
        summary: 'Antigravity正在工作', status: 'claimed', createdAt: '10:03' },
      { eventId: 'h2-working', projectId: 'ledger-demo', taskId: 'check-totals',
        eventType: 'status', handoffId: 'h2', sender: 'antigravity', activityPhase: 'working',
        summary: 'Antigravity正在工作', status: 'claimed', createdAt: '10:04' },
    ];
    class TwoHandoffsAdapter extends MockHubAdapter {
      override async getPublicTimeline(
        ...args: Parameters<MockHubAdapter['getPublicTimeline']>
      ): ReturnType<MockHubAdapter['getPublicTimeline']> {
        if (args[1] === 'check-totals') return events;
        return super.getPublicTimeline(...args);
      }
    }
    render(<App adapterOverride={new TwoHandoffsAdapter()} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    const timeline = screen.getByTestId('public-timeline');
    expect(await within(timeline).findByText('Antigravity已提交回执')).toBeInTheDocument();
    expect(within(timeline).getAllByText('Antigravity已提交回执')).toHaveLength(1);
    expect(within(timeline).getAllByText('Antigravity已领取任务')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    await user.click(screen.getByRole('button', { name: /刷新状态/ }));
    await waitFor(() => {
      expect(within(timeline).getAllByText('Antigravity已提交回执')).toHaveLength(1);
      expect(within(timeline).getAllByText('Antigravity已领取任务')).toHaveLength(1);
    });
  });

  it('完成一轮后切回日常发言，再启用时 Hub 创建第二轮', async () => {
    const user = userEvent.setup();
    const starts: TaskControlRequest[] = [];
    class RoundAdapter extends MockHubAdapter {
      override async controlTask(request: TaskControlRequest): Promise<void> {
        if (request.action === 'start_workflow') starts.push(request);
        await super.controlTask(request);
      }
    }
    const adapter = new RoundAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    await enableWorkflowFromComposer(user);
    const input = screen.getByLabelText('在公开群发言');
    await user.type(input, '第一轮开始');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByTestId('workflow-stepper');

    adapter.completeDemoWorkflow('ledger-demo', 'check-totals');
    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    await user.click(screen.getByRole('button', { name: /刷新状态/ }));
    await user.click(
      screen.getAllByRole('button', { name: '切回日常' })[0],
    );
    await user.type(screen.getByLabelText('在公开群发言'), '两轮之间的日常发言');
    await user.click(screen.getByRole('button', { name: '发送' }));
    expect(
      await within(screen.getByTestId('public-timeline')).findByText(
        '两轮之间的日常发言',
      ),
    ).toBeInTheDocument();

    const next = await openWorkflowFromComposer(user);
    await user.selectOptions(next.getByLabelText('初拟负责人'), 'antigravity');
    await user.click(next.getByRole('button', { name: '启用，等我下一条发言触发' }));
    await user.type(screen.getByLabelText('在公开群发言'), '第二轮开始');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(starts).toHaveLength(2));
    expect(starts[0].requestId).not.toBe(starts[1].requestId);
    expect(starts[1]).toMatchObject({ action: 'start_workflow', roles: { draft: 'antigravity' } });
  });

  it('顶栏显示我的实际回执数，切换事项时四个收件箱分别计数', async () => {
    const user = userEvent.setup();
    render(<App adapterOverride={new MockHubAdapter({ ledgerStage: 'completed' })} disableAutoHubProbe />);
    await screen.findByRole('heading', { name: '核对两笔金额' });
    const topInbox = within(screen.getByRole('banner')).getByRole('button', { name: /^收件箱/ });
    await user.click(topInbox);

    async function expectCounts(operator: number, codex: number, cat: number, fish: number) {
      const drawer = await screen.findByTestId('inbox-drawer');
      await waitFor(() => {
        expect(within(topInbox).getByText(String(operator))).toBeVisible();
        expect(within(drawer).getByRole('tab', { name: /我的收件箱/ })).toHaveAttribute('aria-selected','true');
        for (const [label, count] of [
          ['我的收件箱', operator], ['Codex', codex], ['Antigravity', cat], ['DeepSeek', fish],
        ] as const) {
          const tab = within(drawer).getByRole('tab', { name: new RegExp(`^${label}`) });
          expect(within(tab).getByText(String(count))).toBeVisible();
        }
      });
    }

    await expectCounts(1, 1, 1, 0);
    await user.keyboard('{Escape}');
    const sidebar = screen.getByTestId('project-drawer');
    await user.click(within(sidebar).getByRole('button', { name: /复核四月报销清单/ }));
    await screen.findByRole('heading', { name: '复核四月报销清单' });
    await user.click(topInbox);
    await expectCounts(0, 0, 1, 0);
  });

  it('「我的收件箱」独立于成员收件箱：从回执直接进入我的待核对条目，技术编号默认收起', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter({ ledgerStage: 'completed' });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const timeline = screen.getByTestId('public-timeline');
    await user.click(
      await within(timeline).findByRole('button', { name: /查看我的收件箱/ }),
    );

    const drawer = await screen.findByTestId('inbox-drawer');
    const operatorTab = within(drawer).getByRole('tab', { name: /我的收件箱/ });
    expect(operatorTab).toHaveAttribute('aria-selected', 'true');

    const detail = await screen.findByTestId('inbox-detail-handoff-01');
    expect(within(detail).queryByText(/交接编号/)).not.toBeInTheDocument();
    expect(within(detail).queryByText(/发送人编号/)).not.toBeInTheDocument();
    expect(within(detail).getByText(/授权对象：你（操作者）/)).toBeInTheDocument();

    await user.click(within(detail).getByRole('button', { name: '技术详情' }));
    expect(within(detail).getByText(/交接编号/)).toBeInTheDocument();
    expect(within(detail).getByText(/发送人编号：/)).toBeInTheDocument();
    expect(within(detail).getByText(/收件人编号：/)).toBeInTheDocument();
    expect(within(detail).getByText(/证据编号：ledger-v1/)).toBeInTheDocument();
  });

  it('时间线先收到新回执时，点击可刷新旧的空收件箱并定位正文', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter({ ledgerStage: 'completed' });
    const read = adapter.listOperatorInbox.bind(adapter);
    let arrived = false;
    const list = vi.spyOn(adapter, 'listOperatorInbox').mockImplementation((...args) =>
      arrived ? read(...args) : Promise.resolve([]));
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const timeline = await screen.findByTestId('public-timeline');
    const jump = await within(timeline).findByRole('button', { name: /查看我的收件箱/ });
    await waitFor(() => expect(list).toHaveBeenCalled());
    arrived = true;
    await user.click(jump);
    const detail = await screen.findByTestId('inbox-detail-handoff-01');
    expect(within(detail).getByTestId('receipt-delivery')).toHaveAttribute('open');
  });

  it('成员间回执的箭头定位到实际签收方，保留原派单人和执行人', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter({ ledgerStage: 'completed' });
    const readTimeline = adapter.getPublicTimeline.bind(adapter);
    const list = adapter.listMemberInbox.bind(adapter);
    const detail = adapter.getInboxHandoffDetail.bind(adapter);
    vi.spyOn(adapter, 'listMemberInbox').mockImplementation(async (project, member, options) => {
      const rows = await list(project, member, options);
      if (member !== 'codex' || options?.taskId !== 'check-totals') return rows;
      const [original] = await list(project, 'antigravity', options);
      return [...rows, { ...original, recipient: 'codex', deliverTo: 'codex', assignedTo: 'antigravity' }];
    });
    vi.spyOn(adapter, 'getInboxHandoffDetail').mockImplementation(async (project, member, handoff, options) => {
      if (member !== 'codex' || handoff !== 'handoff-01') return detail(project, member, handoff, options);
      const original = await detail(project, 'antigravity', handoff, options);
      return { ...original, recipient: member, assignedTo: 'antigravity', receipt: { ...original.receipt!, deliverTo: member } };
    });
    vi.spyOn(adapter, 'getPublicTimeline').mockImplementation(async (...args) =>
      (await readTimeline(...args)).map(event => event.eventId === 'event-02'
        ? { ...event, deliverTo: 'codex' }
        : event));
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    const receipt = await screen.findByText('我逐笔看过了，12 和 18，一共两笔，合计 30。');
    const row = receipt.closest('li')!;
    const arrow = within(row).getByRole('button', { name: /查看Codex收件箱详情/ });
    await user.click(arrow);
    const drawer = await screen.findByTestId('inbox-drawer');
    expect(within(drawer).getByRole('tab', { name: /Codex/ })).toHaveAttribute('aria-selected', 'true');
    expect(await within(drawer).findByTestId('inbox-detail-handoff-01')).toBeVisible();
    expect(within(drawer).getByText('Antigravity交回给Codex')).toBeVisible();
  });

  it('「整理我的需求」直接编辑并确认后写回事项目标', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    const panel = await screen.findByTestId('captured-goals-panel');
    const editor = within(panel).getByLabelText('整理我的需求草稿');
    await user.clear(editor);
    await user.type(editor, '确认后的目标：核对两笔金额并回给发起人。');
    await user.click(
      within(panel).getByRole('button', { name: '确认这是我的目标' }),
    );

    expect(await within(panel).findByText(/已确认目标/)).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getAllByText('确认后的目标：核对两笔金额并回给发起人。').length,
      ).toBeGreaterThan(0),
    );
  });

  it('证据链按材料说明具体结论，缺说明的旧记录明确标注「说明待补」', async () => {
    const user = userEvent.setup();
    class StrippingAdapter extends MockHubAdapter {
      override async getInboxHandoffDetail(
        ...args: Parameters<MockHubAdapter['getInboxHandoffDetail']>
      ): ReturnType<MockHubAdapter['getInboxHandoffDetail']> {
        const detail = await super.getInboxHandoffDetail(...args);
        return {
          ...detail,
          evidence: detail.evidence.map((evidence, index) =>
            index === 1
              ? { ...evidence, summary: undefined, authorization: undefined }
              : evidence,
          ),
        };
      }
    }
    render(
      <App adapterOverride={new StrippingAdapter()} disableAutoHubProbe />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    const drawer = screen.getByTestId('project-drawer');
    await user.click(
      within(drawer).getByRole('button', { name: /复核四月报销清单/ }),
    );
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '复核四月报销清单' }),
      ).toBeInTheDocument();
    });

    await user.click(
      await within(screen.getByTestId('public-timeline')).findByRole('button', {
        name: /查看Antigravity收件箱详情/,
      }),
    );
    const detail = await screen.findByTestId('inbox-detail-handoff-02');
    expect(
      within(detail).getByText(/授权对象：/),
    ).toBeInTheDocument();
    expect(
      within(detail).getByText(/实际生效：只读打开（已授权）/),
    ).toBeInTheDocument();
    expect(
      within(detail).getByText(/另有旧证据缺少授权范围记录/),
    ).toBeInTheDocument();
    expect(
      within(detail).getByText(/按 v2 金额 12 与 19 核对/),
    ).toBeInTheDocument();
    expect(
      within(detail).getByText(/说明待补：这条旧证据只有文件名\/编号/),
    ).toBeInTheDocument();
  });

  it('数据面板按需展开运行记录，切换事项后恢复收起', async () => {
    const user = userEvent.setup();
    const adapter = new MockHubAdapter();
    const [sample] = await adapter.listExecutionRuns();
    const diagnostics = ['private runner detail', 'deepseek_desktop_bridge', 'acp_write_handle'];
    const history = normalizeExecutionRunList(Array.from({ length: 8 }, (_, index) => ({
      ...sample, runId: `test-history-${index}`, effectiveModel: `核对模型-${index}`,
      ...(index >= 5 && { recipient: 'deepseek', state: 'failed', errorCode: 'provider_session_busy',
        metadata: { sessionBusyOrigin: diagnostics[index - 5] } }),
    })));
    vi.spyOn(adapter, 'listExecutionRuns').mockResolvedValue(history);
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await screen.findByRole('heading', { name: '核对两笔金额' });
    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    const panel = await screen.findByTestId('execution-runs-panel');
    const toggle = within(panel).getByRole('button', { name: /逐次运行/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(panel).queryByRole('list')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const acpRun = await within(panel).findByTestId('run-test-history-7');
    expect(acpRun).toBeVisible();
    expect(within(acpRun).getByText('DeepSeek ACP 报告写入句柄已被占用')).toBeVisible();
    const bridgeRun = within(panel).getByTestId('run-test-history-6');
    expect(within(bridgeRun).getByText('DeepSeek 桌面桥接报告会话忙碌')).toBeVisible();
    const unknownRun = within(panel).getByTestId('run-test-history-5');
    expect(within(unknownRun).getByText('provider_session_busy')).toBeVisible();
    expect(within(unknownRun).queryByText('占用报告')).not.toBeInTheDocument();
    expect(within(panel).queryByText('private runner detail')).not.toBeInTheDocument();
    expect(within(panel).getAllByRole('listitem')).toHaveLength(5);
    expect(within(panel).queryByTestId('run-test-history-0')).not.toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: /显示更早的运行/ }));
    expect(within(panel).getAllByRole('listitem')).toHaveLength(8);
    expect(within(panel).getByTestId('run-test-history-0')).toBeVisible();
    const sidebar = screen.getByTestId('project-drawer');
    await user.click(within(sidebar).getByRole('button', { name: /复核四月报销清单/ }));
    await within(screen.getByRole('banner')).findByRole('heading', { name: '复核四月报销清单' });
    const nextPanel = await screen.findByTestId('execution-runs-panel');
    expect(within(nextPanel).getByRole('button', { name: /逐次运行/ })).toHaveAttribute('aria-expanded', 'false');
    expect(within(nextPanel).queryByRole('list')).not.toBeInTheDocument();
  });

  it('数据面板可从「事项会话」找回并切换当前事项', async () => {
    const user = userEvent.setup();
    render(
      <App
        adapterOverride={new MockHubAdapter({ ledgerStage: 'completed' })}
        disableAutoHubProbe
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    const receipt = await screen.findByRole('button', { name: /最近回执/ });
    expect(receipt).toHaveAttribute('aria-expanded', 'false');
    await user.click(receipt);
    expect(screen.getByText(/共 2 笔，合计 30/)).toBeVisible();
    const panel = await screen.findByTestId('task-sessions-panel');
    const showTasks = within(panel).getByRole('button', { name: /事项会话/ });
    expect(showTasks).toHaveAttribute('aria-expanded', 'false');
    await user.click(showTasks);
    await user.click(
      within(panel).getByRole('button', { name: /复核四月报销清单/ }),
    );
    await waitFor(() => {
      expect(
        screen.getAllByRole('heading', { name: '复核四月报销清单' }).length,
      ).toBeGreaterThan(0);
    });
  });

  it('@负责人 返回整理稿后确认写回，晚到旧稿只进入备查', async () => {
    const user = userEvent.setup();
    class TidyAdapter extends MockHubAdapter {
      override async sendPublicGroupMessage(
        ...args: Parameters<MockHubAdapter['sendPublicGroupMessage']>
      ): ReturnType<MockHubAdapter['sendPublicGroupMessage']> {
        const result = await super.sendPublicGroupMessage(...args);
        const [request] = args;
        if (request.text.includes('需求草稿')) {
          this.appendDemoMemberMessage(
            request.projectId,
            request.taskId,
            'antigravity',
            '整理稿：先核对 12 与 18，再给出笔数与合计，最后回给发起人。',
          );
        }
        return result;
      }
    }
    const adapter = new TidyAdapter();
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /整理我的需求/ }));
    const panel = await screen.findByTestId('captured-goals-panel');
    const editor = within(panel).getByLabelText('整理我的需求草稿');

    await user.click(within(panel).getByRole('button', { name: /帮我整理/ }));
    await waitFor(() =>
      expect((editor as HTMLTextAreaElement).value).toContain(
        '整理稿：先核对 12 与 18',
      ),
    );

    await user.clear(editor);
    await user.type(editor, '操作者确认版：按 12 与 18 核对，合计 30。');
    await user.click(
      within(panel).getByRole('button', { name: '确认这是我的目标' }),
    );
    expect(await within(panel).findByText(/已确认目标/)).toBeInTheDocument();

    adapter.appendDemoMemberMessage(
      'ledger-demo',
      'check-totals',
      'antigravity',
      '晚到的旧整理稿：沿用旧版合计 30 即可。',
    );
    await user.click(screen.getByRole('button', { name: /刷新状态/ }));
    expect(
      await within(panel).findByText(/收到一份晚到的整理稿/),
    ).toBeInTheDocument();
    expect(
      within(panel).getAllByText(/操作者确认版：按 12 与 18 核对，合计 30。/)
        .length,
    ).toBeGreaterThan(0);
    expect(
      within(panel).queryByText(/晚到的旧整理稿：沿用旧版合计 30 即可。/),
    ).toBeInTheDocument();
  });

  it('刷新页面后仍回到我的收件箱同一条待核对回执', async () => {
    const user = userEvent.setup();
    const first = render(
      <App
        adapterOverride={new MockHubAdapter({ ledgerStage: 'completed' })}
        disablePersistence={false}
        disableAutoHubProbe
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    await user.click(
      await within(screen.getByTestId('public-timeline')).findByRole('button', {
        name: /查看我的收件箱/,
      }),
    );
    expect(await screen.findByTestId('inbox-detail-handoff-01')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem('our_future_inbox_focus_v1'),
      ).toContain('handoff-01'),
    );

    first.unmount();
    render(
      <App
        adapterOverride={new MockHubAdapter({ ledgerStage: 'completed' })}
        disablePersistence={false}
        disableAutoHubProbe
      />,
    );

    const drawer = await screen.findByTestId('inbox-drawer');
    expect(
      within(drawer).getByRole('tab', { name: /我的收件箱/ }),
    ).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByTestId('inbox-detail-handoff-01')).toBeInTheDocument();
  });
});
