import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpHubAdapter, HubAdapterError } from './api/hubAdapter';
import { App } from './App';

interface LiveHubProcess {
  origin: string;
  operatorUrl: string;
  operatorToken: string;
  assistantToken: string;
  close: () => Promise<void>;
}

async function spawnRealHub(dbPath: string): Promise<LiveHubProcess> {
  const serverPath = resolve(process.cwd(), '..', 'backend', 'server.mjs');
  const assistantToken = randomUUID();
  const child: ChildProcess = spawn(process.execPath, [serverPath, '--demo'], {
    env: {
      ...process.env,
      OUR_FUTURE_DB: dbPath,
      OUR_FUTURE_PORT: '0',
      OUR_FUTURE_ANTIGRAVITY_TOKEN: assistantToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuffer = '';
  let stderrBuffer = '';

  const ready = await new Promise<{
    origin: string;
    operatorUrl: string;
    operatorToken: string;
  }>((resolveReady, rejectReady) => {
    const timeout = setTimeout(() => {
      rejectReady(
        new Error(
          `Hub startup timed out. stdout=${stdoutBuffer} stderr=${stderrBuffer}`,
        ),
      );
    }, 10000);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const originMatch = stdoutBuffer.match(
        /Our Future Hub [^\s]+ · (http:\/\/127\.0\.0\.1:\d+)/,
      );
      const urlMatch = stdoutBuffer.match(
        /控制台启动链接 (http:\/\/127\.0\.0\.1:\d+\/open\?token=([A-Za-z0-9_-]+))/,
      );
      if (originMatch && urlMatch) {
        clearTimeout(timeout);
        resolveReady({
          origin: originMatch[1],
          operatorUrl: urlMatch[1],
          operatorToken: urlMatch[2],
        });
      }
    });

    child.once('exit', (code) => {
      clearTimeout(timeout);
      rejectReady(
        new Error(
          `Hub exited prematurely (code=${code}). stdout=${stdoutBuffer} stderr=${stderrBuffer}`,
        ),
      );
    });
  });

  return {
    ...ready,
    assistantToken,
    close: async () => {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise<void>((done) => {
        const timer = setTimeout(() => done(), 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
    },
  };
}

describe('真实本机 Hub 联调回归（独立进程运行 backend/server.mjs --demo）', () => {
  let tempDir: string;
  let hub: LiveHubProcess;

  beforeEach(async () => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    tempDir = await mkdtemp(join(tmpdir(), 'our-future-fe-realhub-'));
    hub = await spawnRealHub(join(tempDir, 'hub.sqlite'));
  });

  afterEach(async () => {
    cleanup();
    delete window.ourFutureDesktop;
    vi.restoreAllMocks();
    await hub?.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('创建响应丢失后用同一编号重试，打开六步设置时仍然没有产生交办', async () => {
    const user = userEvent.setup();
    const adapter = new HttpHubAdapter({ baseUrl: hub.origin, headers: { Authorization: `Bearer ${hub.operatorToken}` } });
    const createTask = adapter.createTask.bind(adapter);
    const create = vi.spyOn(adapter, 'createTask').mockImplementationOnce(async (request) => {
      await createTask(request);
      throw new HubAdapterError('DISCONNECTED', '首次响应丢失。');
    });
    const control = vi.spyOn(adapter, 'controlTask');
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    const drawer = await screen.findByTestId('project-drawer');
    await user.click(await within(drawer).findByRole('button', { name: /ledger-demo/ }));
    await user.click(within(drawer).getByRole('button', { name: '新建事项' }));
    const form = within(await screen.findByTestId('create-task-form'));
    // No assistant has a confirmed connection in this isolated Hub.
    expect(form.getByLabelText('当前负责人')).toHaveValue('user');
    await user.type(form.getByLabelText('新事项名称'), '核对正式交接');
    await user.selectOptions(form.getByLabelText('创建后打开'), 'workflow');
    const submit = form.getByRole('button', { name: '创建事项' });
    await user.click(submit);
    expect(await form.findByRole('alert')).toHaveTextContent('未能确认创建结果，请用同一编号重试。');
    expect(form.getByLabelText('新事项名称')).toBeDisabled();
    const first = (await adapter.listProjectTasks('ledger-demo')).filter(task => task.title === '核对正式交接');
    expect(first).toEqual([expect.objectContaining({ mode: 'daily', currentOwner: 'user' })]);
    expect(create.mock.calls[0][0]).not.toHaveProperty('workflow');
    expect(create.mock.calls[0][0]).not.toHaveProperty('launchMembers');

    await user.click(form.getByRole('button', { name: '重试创建（同编号）' }));
    expect(await screen.findByRole('heading', { name: '核对正式交接' })).toBeInTheDocument();
    expect(await screen.findByTestId('workflow-launch-modal')).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(control).not.toHaveBeenCalled();
    expect(await adapter.getWorkflow('ledger-demo', first[0].taskId)).toBeNull();
    expect((await adapter.listMemberInbox('ledger-demo', 'codex')).filter(item => item.taskId === first[0].taskId)).toHaveLength(0);
  }, 15_000);

  it('可修改项目与事项，添加、删除目标，并从已删除列表恢复原记录', async () => {
    const user = userEvent.setup();
    const adapter = new HttpHubAdapter({
      baseUrl: hub.origin,
      headers: { Authorization: `Bearer ${hub.operatorToken}` },
    });
    const projectId = 'management-ui';
    const taskId = 'same-task';
    await adapter.createProject({ projectId, title: '管理测试项目', members: ['codex'] });
    await adapter.createTask({ projectId, taskId, title: '管理测试事项', goal: '' });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);

    const projectDrawer = await screen.findByTestId('project-drawer');
    const discussion = within(await screen.findByRole('main', {name:'公开群协作空间'}));
    await user.click(await within(projectDrawer).findByRole('button', { name: /management-ui/ }));
    await user.click(within(projectDrawer).getByRole('button', { name: '+ 标签' }));
    await user.type(within(projectDrawer).getByRole('textbox', { name: '添加项目分类标签' }), '协调测试{Enter}');
    expect(await within(screen.getByTestId('project-tag-manager')).findByText('协调测试')).toBeInTheDocument();
    const manageProject = await within(projectDrawer).findByRole('button', { name: '管理项目' });
    await waitFor(() => expect(manageProject).toBeEnabled());
    await user.click(manageProject);
    let modal = screen.getByRole('dialog', { name: '管理项目' });
    await user.clear(within(modal).getByLabelText('项目名称'));
    await user.click(within(modal).getByLabelText('项目名称'));
    await user.paste('改名后的项目');
    await user.click(within(modal).getByLabelText('项目说明'));
    await user.paste('补充项目说明');
    await user.click(within(modal).getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理项目' })).not.toBeInTheDocument());
    expect(await within(projectDrawer).findByRole('button', { name: /改名后的项目.*management-ui/ }, {timeout:5000})).toBeInTheDocument();
    expect((await adapter.listProjects()).find((project) => project.projectId === projectId)?.description).toBe('补充项目说明');

    await user.click(await discussion.findByRole('button', { name: '管理事项' }, {timeout:5000}));
    modal = screen.getByRole('dialog', { name: '管理事项' });
    await user.clear(within(modal).getByLabelText('事项名称'));
    await user.click(within(modal).getByLabelText('事项名称'));
    await user.paste('改名后的事项');
    await user.click(within(modal).getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理事项' })).not.toBeInTheDocument());
    expect(await within(projectDrawer).findByRole('button', { name: /改名后的事项/ }, {timeout:5000})).toBeInTheDocument();

    await user.click(await discussion.findByRole('button', { name: '添加目标' }, {timeout:5000}));
    modal = screen.getByRole('dialog', { name: '添加事项目标' });
    await user.click(within(modal).getByLabelText('事项目标'));
    await user.paste('核对本周收支');
    await user.click(within(modal).getByRole('button', { name: '保存目标' }));
    expect(await discussion.findByText('核对本周收支',{}, {timeout:5000})).toBeVisible();
    await user.click(await discussion.findByRole('button', { name: '编辑目标' }, {timeout:5000}));
    modal = screen.getByRole('dialog', { name: '编辑事项目标' });
    expect(within(modal).getByLabelText('事项目标')).toHaveValue('核对本周收支');
    await user.clear(within(modal).getByLabelText('事项目标'));
    await user.click(within(modal).getByLabelText('事项目标'));
    await user.paste('核对本月收支');
    await user.click(within(modal).getByRole('button', { name: '保存目标' }));
    expect(await within(screen.getByRole('main', { name: '公开群协作空间' })).findByText('核对本月收支')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '编辑目标' }));
    modal = screen.getByRole('dialog', { name: '编辑事项目标' });
    await user.click(within(modal).getByRole('button', { name: '删除目标' }));
    await user.click(within(modal).getByRole('button', { name: '确认删除目标' }));
    expect(await discussion.findByRole('button', { name: '添加目标' }, {timeout:5000})).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '管理事项' }));
    modal = screen.getByRole('dialog', { name: '管理事项' });
    await user.click(within(modal).getByRole('button', { name: '删除事项' }));
    await user.click(within(modal).getByRole('button', { name: '确认删除事项' }));
    await waitFor(() => expect(within(projectDrawer).queryByRole('button', { name: /改名后的事项/ })).not.toBeInTheDocument());
    await user.click(within(projectDrawer).getByRole('button', { name: '已删除' }));
    modal = screen.getByRole('dialog', { name: '已删除' });
    await user.click(await within(modal).findByRole('button', { name: '恢复事项 改名后的事项' }));
    await waitFor(() => expect(within(modal).queryByRole('button', { name: '恢复事项 改名后的事项' })).not.toBeInTheDocument());
    await user.click(within(modal).getByRole('button', { name: '关闭管理窗口' }));
    const restoredTasks = await adapter.listProjectTasks(projectId);
    expect(restoredTasks).toEqual([expect.objectContaining({ taskId, title: '改名后的事项', goal: '' })]);

    await user.click(within(projectDrawer).getByRole('button', { name: '管理项目' }));
    modal = screen.getByRole('dialog', { name: '管理项目' });
    await user.click(within(modal).getByRole('button', { name: '删除项目' }));
    await user.click(within(modal).getByRole('button', { name: '确认删除项目' }));
    await waitFor(() => expect(within(projectDrawer).queryByRole('button', { name: /management-ui/ })).not.toBeInTheDocument());
    await user.click(within(projectDrawer).getByRole('button', { name: '已删除' }));
    modal = screen.getByRole('dialog', { name: '已删除' });
    await user.click(await within(modal).findByRole('button', { name: '恢复项目 改名后的项目' }));
    await waitFor(() => expect(within(modal).queryByRole('button', { name: '恢复项目 改名后的项目' })).not.toBeInTheDocument());
    expect((await adapter.listProjects()).find((record) => record.projectId === projectId)).toMatchObject({
      title: '改名后的项目', description: '补充项目说明', tags: ['协调测试'],
    });
    expect(await adapter.listProjectTasks(projectId)).toEqual([expect.objectContaining({ taskId, title: '改名后的事项' })]);
  }, 60_000);

  it('真实事项无 capturedGoals 不白屏：能选事项、打开同号收件正文与 CSV、切到另一项目核验隔离', async () => {
    const user = userEvent.setup();

    const sendRes1 = await fetch(
      `${hub.origin}/api/v1/projects/ledger-demo/tasks/check-totals/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hub.operatorToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: 'fe-real-assign-01',
          kind: 'assignment',
          sender: 'codex',
          recipient: 'antigravity',
          visibility: 'public',
          summary: 'Antigravity，帮我核一下这两笔金额。',
          body: '请逐笔核对真实 Hub 挂载的 ledger-v1.csv。',
          expectedVersion: 'v1',
          evidenceIds: ['ledger-v1'],
        }),
      },
    );
    expect(sendRes1.status).toBe(200);
    const { handoffId } = (await sendRes1.json()) as { handoffId: string };

    const sendRes2 = await fetch(
      `${hub.origin}/api/v1/projects/ledger-other/tasks/check-totals/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hub.operatorToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: 'fe-real-assign-02',
          kind: 'assignment',
          sender: 'codex',
          recipient: 'antigravity',
          visibility: 'public',
          summary: '另一个隔离项目的核账请求（12 与 19）。',
          body: '请核对 ledger-other 里的 12 和 19。',
          expectedVersion: 'v1',
          evidenceIds: ['ledger-v1'],
        }),
      },
    );
    expect(sendRes2.status).toBe(200);

    const realAdapter = new HttpHubAdapter({
      baseUrl: hub.origin,
      headers: { Authorization: `Bearer ${hub.operatorToken}` },
    });

    render(<App adapterOverride={realAdapter} disableAutoHubProbe />);

    // 1. 缺少目标收录能力时不在聊天区显示不可用的旧入口。
    expect(await screen.findByRole('button',{name:/^真实连接 · 本机 Hub/})).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('发言说明')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox',{name:'同步收录到项目目标'})).not.toBeInTheDocument();

    // 显式选择 ledger-demo（桌面端左侧栏默认停靠展开）
    const projectDrawer = await screen.findByTestId('project-drawer');
    await user.click(
      within(projectDrawer).getByRole('button', { name: /ledger-demo/ }),
    );

    // 2. 在公开时间线找到真实交办并展开同号收件详情与 CSV（amount / 12 / 18）
    const timeline = await screen.findByTestId('public-timeline');
    expect(
      await within(timeline).findByText('Antigravity，帮我核一下这两笔金额。'),
    ).toBeInTheDocument();

    await user.click(
      within(timeline).getByRole('button', { name: /查看Antigravity收件箱详情/ }),
    );
    const detail = await screen.findByTestId(`inbox-detail-${handoffId}`);
    expect(
      within(detail).getByText('请逐笔核对真实 Hub 挂载的 ledger-v1.csv。'),
    ).toBeInTheDocument();
    expect(
      within(detail).getByText(/正文依据：.*ledger-v1\.csv/),
    ).toBeInTheDocument();

    await user.click(
      within(detail).getByRole('button', { name: /打开授权证据/ }),
    );
    const preview1 = await screen.findByTestId('evidence-content-preview');
    expect(preview1.textContent).toContain('amount');
    expect(preview1.textContent).toContain('12');
    expect(preview1.textContent).toContain('18');

    // Esc 关闭弹窗与收件箱，再切换到 ledger-other，验证 CSV 为 12/19 且无串屏
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');

    await user.click(
      within(screen.getByTestId('project-drawer')).getByRole('button', {
        name: /ledger-other/,
      }),
    );

    await waitFor(() => {
      expect(within(screen.getByTestId('public-timeline')).getByText(
        '另一个隔离项目的核账请求（12 与 19）。',
      )).toBeInTheDocument();
    });
    expect(
      screen.queryByText('Antigravity，帮我核一下这两笔金额。'),
    ).not.toBeInTheDocument();

    await user.click(
      within(screen.getByTestId('public-timeline')).getByRole('button', {
        name: /查看Antigravity收件箱详情/,
      }),
    );
    await user.click(
      await screen.findByRole('button', { name: /打开授权证据/ }),
    );
    const preview2 = await screen.findByTestId('evidence-content-preview');
    expect(preview2.textContent).toContain('19');
    expect(preview2.textContent).not.toContain('18');
  });

  it('真实群发言（kind: "group"）响应丢失后同编号重试：刷新仅见一条、作者为操作者、不虚报收录目标', async () => {
    const user = userEvent.setup();
    const realAdapter = new HttpHubAdapter({
      baseUrl: hub.origin,
      headers: { Authorization: `Bearer ${hub.operatorToken}` },
    });

    // 模拟“服务端已真正写入 SQLite，但第一次 HTTP 响应在路上丢失”的故障窗口
    let dropFirstResponse = true;
    const seenRequestIds: string[] = [];
    const flakyRealAdapter: HttpHubAdapter = Object.assign(
      Object.create(Object.getPrototypeOf(realAdapter)),
      realAdapter,
      {
        sendPublicGroupMessage: async (
          req: Parameters<HttpHubAdapter['sendPublicGroupMessage']>[0],
          opts?: Parameters<HttpHubAdapter['sendPublicGroupMessage']>[1],
        ) => {
          seenRequestIds.push(req.requestId);
          const receipt = await realAdapter.sendPublicGroupMessage(req, opts);
          if (dropFirstResponse) {
            dropFirstResponse = false;
            throw new HubAdapterError('DISCONNECTED', '模拟响应丢失');
          }
          return receipt;
        },
      },
    );

    render(<App adapterOverride={flakyRealAdapter} disableAutoHubProbe />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: '核对两笔金额' }),
      ).toBeInTheDocument();
    });

    const input = screen.getByLabelText('在公开群发言');
    await user.type(input, '真实联调：核对完毕后直接在群里确认即可。');
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText(/未能确认后端回执/)).toBeInTheDocument();
    expect(input).toHaveValue('真实联调：核对完毕后直接在群里确认即可。');

    await user.click(screen.getByRole('button', { name: '重试（同编号）' }));

    await waitFor(() => {
      expect(seenRequestIds).toHaveLength(2);
    });
    expect(seenRequestIds[1]).toBe(seenRequestIds[0]);

    const timeline = screen.getByTestId('public-timeline');
    const matches = await within(timeline).findAllByText(
      '真实联调：核对完毕后直接在群里确认即可。',
    );
    expect(matches).toHaveLength(1);
    expect(within(timeline).getByText('你')).toBeInTheDocument();
    expect(
      within(timeline).queryByText('已收录至项目目标'),
    ).not.toBeInTheDocument();

    // 直接向真实 Hub 查数据库时间线再次交叉核验仅有 1 条
    const apiTimeline = await realAdapter.getPublicTimeline(
      'ledger-demo',
      'check-totals',
    );
    const apiOtherTimeline = await realAdapter.getPublicTimeline(
      'ledger-other',
      'check-totals',
    );
    const totalPersisted = [...apiTimeline, ...apiOtherTimeline].filter(
      (e) => e.summary === '真实联调：核对完毕后直接在群里确认即可。',
    );
    expect(totalPersisted).toHaveLength(1);
    expect(totalPersisted[0].sender).toBe('user');
  });

  it('无操作者会话直连真实 Hub（health 200 + projects 401）给出明确的重建会话提示', async () => {
    const unauthAdapter = new HttpHubAdapter({ baseUrl: hub.origin });
    render(<App adapterOverride={unauthAdapter} disableAutoHubProbe />);

    expect(
      await screen.findByTestId('auth-required-banner'),
    ).toBeInTheDocument();
    expect(screen.getByText(/需重建会话 \(401\)/)).toBeInTheDocument();
  });

  it('普通 @ 不派办，显式确认和同号重试只派一次，以事件流同步领取和回执', async () => {
    const user = userEvent.setup();
    const adapter = new HttpHubAdapter({
      baseUrl: hub.origin,
      headers: { Authorization: `Bearer ${hub.operatorToken}` },
    });
    const realSend = adapter.sendQuickDispatch.bind(adapter);
    Object.defineProperty(adapter, 'watchOperatorNotices', { value: undefined });
    const quickSend = vi.spyOn(adapter, 'sendQuickDispatch');
    quickSend.mockImplementationOnce(async (request) => {
      await realSend(request);
      throw new HubAdapterError('DISCONNECTED', '模拟派发回执丢失');
    });

    const notify = vi.fn(async () => ({ shown: true }));
    const bridge: Pick<NonNullable<Window['ourFutureDesktop']>, 'isDesktop' | 'notify'> = {
      isDesktop: true,
      notify,
    };
    Object.defineProperty(window, 'ourFutureDesktop', { configurable: true, value: bridge });
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await user.click(await screen.findByRole('button', { name: /ledger-demo/ }));
    const composer = await screen.findByRole('textbox', { name: '在公开群发言' });
    const timeline = within(screen.getByTestId('public-timeline'));

    await user.type(composer, '@Antigravity 留一条普通群消息{Enter}');
    expect(await timeline.findByText('@Antigravity 留一条普通群消息')).toBeInTheDocument();
    expect(await adapter.listMemberInbox('ledger-demo', 'antigravity')).toHaveLength(0);

    await user.type(composer, '@Antigravity 请核对金额');
    await user.click(screen.getByRole('button', { name: '派给Antigravity…' }));
    expect(quickSend).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '确认派给Antigravity' }));
    expect(await screen.findByText(/未能确认后端回执/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '重试（同编号）' }));
    await waitFor(() => expect(composer).toHaveValue(''));
    expect(quickSend).toHaveBeenCalledTimes(2);
    expect(quickSend.mock.calls[1][0]).toEqual(quickSend.mock.calls[0][0]);
    const inbox = await adapter.listMemberInbox('ledger-demo', 'antigravity');
    expect(inbox).toHaveLength(1);

    async function callAssistantTool(name: string, args: Record<string, unknown>) {
      const response = await fetch(`${hub.origin}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hub.assistantToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
          params: { name, arguments: { projectId: 'ledger-demo', requestId: randomUUID(), ...args } } }),
      });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError).toBeUndefined();
      return result.structuredContent as Record<string, unknown>;
    }

    const claim = await callAssistantTool('claim_next', { handoffId: inbox[0].handoffId });
    expect(claim.handoffId).toBe(inbox[0].handoffId);
    expect(timeline.queryByText('收到')).not.toBeInTheDocument();
    expect(await timeline.findByText('Antigravity已领取任务')).toBeInTheDocument();
    await callAssistantTool('finish', {
      handoffId: claim.handoffId,
      claimId: claim.claimId,
      inputVersion: claim.inputVersion,
      result: { total: 30 },
      publicSummary: '测试回执：金额合计为 30。',
    });
    expect(await timeline.findByText('Antigravity已提交回执')).toBeInTheDocument();
    expect(timeline.getByText('测试回执：金额合计为 30。')).toBeInTheDocument();
    expect(timeline.getAllByText('@Antigravity 请核对金额')).toHaveLength(1);
    await waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Our Future · Antigravity工作完毕', projectId: 'ledger-demo', taskId: 'check-totals',
    })));

    const listTasks = adapter.listProjectTasks.bind(adapter);
    vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (projectId, options) => (
      (await listTasks(projectId, options)).map((task) => task.taskId === 'check-totals' ? {
        ...task,
        dispatch: { state: 'authentication_required', handoffId: inbox[0].handoffId,
          detail: '模拟运行器需要登录', attemptedAt: '2026-11-28T00:00:00.000Z', canRetry: true },
      } : task)
    ));
    for (const text of ['事件流恢复了事项状态', '事件流继续更新消息']) {
      await adapter.sendPublicGroupMessage({ projectId: 'ledger-demo', taskId: 'check-totals',
        kind: 'group', requestId: randomUUID(), text, expectedVersion: 'v1' });
      expect(await timeline.findByText(text)).toBeInTheDocument();
    }
    await waitFor(() => {
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
        title: 'Our Future · 需要登录授权', projectId: 'ledger-demo', taskId: 'check-totals',
      }));
    });
  }, 45_000);

  it('切换了项目仍收到回执，后台审批通知可直接定位到事项和审批面板', async () => {
    const user = userEvent.setup();
    const adapter = new HttpHubAdapter({ baseUrl: hub.origin, headers: { Authorization: `Bearer ${hub.operatorToken}` } });
    const projectId = 'desktop-notice-test';
    const taskId = 'check-totals';
    await adapter.createProject({ projectId, title: '通知来源项目', members: ['antigravity'] });
    const task = await adapter.createTask({ projectId, taskId, title: '通知来源事项', goal: '独立核对金额', currentOwner: 'user' });
    const notify = vi.fn(async () => ({ shown: true }));
    type FocusHandler = Parameters<NonNullable<Window['ourFutureDesktop']>['onFocusTask']>[0];
    const focus: { current?: FocusHandler } = {};
    Object.defineProperty(window, 'ourFutureDesktop', { configurable: true, value: {
      isDesktop: true, notify,
      onFocusTask(handler: FocusHandler) {
        focus.current = handler;
        return () => { focus.current = undefined; };
      },
    } });
    const documentHasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    let markReady!: () => void;
    const noticesConnected = new Promise<void>((resolve) => { markReady = resolve; });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      if (String(input).endsWith('/api/v1/system/notices') && res.ok) markReady();
      return res;
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await user.click(await screen.findByRole('button', { name: /ledger-demo/ }));
    await screen.findByRole('textbox', { name: '在公开群发言' });
    await noticesConnected;

    const sent = await adapter.sendQuickDispatch({ kind: 'quick_dispatch', projectId, taskId,
      requestId: randomUUID(), recipient: 'antigravity', text: '请核对独立事项金额',
      expectedVersion: task.currentVersion, expectedRevision: task.revision! });
    async function callAssistantTool(name: string, args: Record<string, unknown>) {
      const res = await fetch(`${hub.origin}/mcp`, { method: 'POST', headers: {
        Authorization: `Bearer ${hub.assistantToken}`, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: {
        name, arguments: { projectId, requestId: randomUUID(), ...args },
      } }) });
      expect(res.status).toBe(200);
      const { result } = await res.json();
      expect(result.isError).toBeUndefined();
      return result.structuredContent;
    }
    const claim = await callAssistantTool('claim_next', { handoffId: sent.handoffId });
    await callAssistantTool('finish', { handoffId: claim.handoffId, claimId: claim.claimId,
      inputVersion: claim.inputVersion, result: { amount: 30 }, publicSummary: '跨项目回执消息' });
    await waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: 'Our Future · Antigravity工作完毕', projectId, taskId,
    })));
    const timeline = within(screen.getByTestId('public-timeline'));
    expect(timeline.queryByText('跨项目回执消息')).not.toBeInTheDocument();
    expect(focus.current).toBeTypeOf('function');
    await act(async () => focus.current?.({ projectId, taskId }));
    await waitFor(() => expect(within(screen.getByTestId('public-timeline')).getByText('跨项目回执消息')).toBeInTheDocument());
    expect(notify).toHaveBeenCalledTimes(1);

    vi.spyOn(adapter, 'listWorkbenchApprovals').mockResolvedValue([{ id: 'approval-a', projectId, taskId,
      member: 'antigravity', runId: 'verification-run', tool: 'test-tool', title: '待核对权限',
      option: 'allow_once', expiresAt: new Date(Date.now() + 60_000).toISOString() }]);
    // Approval checks are spaced 1.2s apart. A 1s wait can miss the next read entirely.
    await screen.findByRole('button', { name: '权限审批，1 条待处理' }, {timeout:5000});
    expect(notify).toHaveBeenCalledTimes(1);
    documentHasFocus.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Our Future · 有权限审批待处理', projectId, taskId, openApprovals: true,
    }));
    await act(async () => focus.current?.({ projectId, taskId, openApprovals: true }));
    const panel = await screen.findByRole('region', { name: '待处理权限审批' });
    expect(within(panel).getByText(/待核对权限/)).toBeInTheDocument();
  }, 45_000);

  it('浏览器中同项目其他事项的回执会刷新任务状态，正在编辑的草稿仍保留', async () => {
    const user = userEvent.setup();
    const adapter = new HttpHubAdapter({ baseUrl: hub.origin, headers: { Authorization: `Bearer ${hub.operatorToken}` } });
    const projectId = 'offscreen-progress';
    const taskId = 'background-task';
    await adapter.createProject({ projectId, title: '多事项刷新测试', members: ['antigravity'] });
    await adapter.createTask({ projectId, taskId: 'foreground-task', title: '前台事项', goal: '保留草稿' });
    const offscreen = await adapter.createTask({ projectId, taskId, title: '后台事项', goal: '核对状态' });

    let markReady!: () => void;
    const noticesConnected = new Promise<void>((resolve) => { markReady = resolve; });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      if (String(input).endsWith('/api/v1/system/notices') && res.ok) markReady();
      return res;
    });
    render(<App adapterOverride={adapter} disableAutoHubProbe />);
    await user.click(await screen.findByRole('button', { name: /offscreen-progress/ }));
    const drawer = within(screen.getByTestId('project-drawer'));
    await user.click(await drawer.findByRole('button', { name: /前台事项/ }));
    const composer = await screen.findByRole('textbox', { name: '在公开群发言' });
    await user.click(composer);
    await user.paste('保留这条未发送的草稿');
    await noticesConnected;

    const sent = await adapter.sendQuickDispatch({ kind: 'quick_dispatch', projectId, taskId,
      requestId: randomUUID(), recipient: 'antigravity', text: '后台核对',
      expectedVersion: offscreen.currentVersion, expectedRevision: offscreen.revision! });
    async function callAssistantTool(name: string, args: Record<string, unknown>) {
      const response = await fetch(`${hub.origin}/mcp`, { method: 'POST', headers: {
        Authorization: `Bearer ${hub.assistantToken}`, 'Content-Type': 'application/json',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: {
        name, arguments: { projectId, requestId: randomUUID(), ...args },
      } }) });
      const { result } = await response.json();
      expect(result.isError).toBeUndefined();
      return result.structuredContent;
    }
    await act(async () => {
      const claim = await callAssistantTool('claim_next', { handoffId: sent.handoffId });
      await callAssistantTool('finish', { handoffId: claim.handoffId, claimId: claim.claimId,
        inputVersion: claim.inputVersion, result: { checked: true } });
    });
    expect(await adapter.listProjectTasks(projectId)).toContainEqual(expect.objectContaining({taskId, status: 'completed'}));
    const background = (await drawer.findByText('后台事项')).closest('button')!;
    await waitFor(() => {
      expect(background).toBeInTheDocument();
      expect(background).toHaveAccessibleName(/后台事项.*已完成/);
    }, {timeout: 5000});
    expect(screen.getByRole('heading', { name: '前台事项' })).toBeInTheDocument();
    expect(composer).toHaveValue('保留这条未发送的草稿');
  }, 45_000);

  it('后端项目标签覆盖旧浏览器缓存，清空后另一个客户端仍读取到空数组', async () => {
    window.localStorage.setItem('our_future_project_tags_v1', JSON.stringify({ 'ledger-demo': ['旧缓存'] }));
    const options = { baseUrl: hub.origin, headers: { Authorization: `Bearer ${hub.operatorToken}` } };
    const adapter = new HttpHubAdapter(options);
    const tags = async (client: HttpHubAdapter) => (await client.listProjects())
      .find((project) => project.projectId === 'ledger-demo')?.tags;
    expect(await tags(adapter)).toEqual([]);
    expect(await adapter.updateProjectTags('ledger-demo', [' 验收 ', '验收'])).toEqual(['验收']);
    expect(await tags(new HttpHubAdapter(options))).toEqual(['验收']);
    await adapter.updateProjectTags('ledger-demo', []);
    window.localStorage.setItem('our_future_project_tags_v1', JSON.stringify({ 'ledger-demo': ['旧缓存'] }));
    expect(await tags(new HttpHubAdapter(options))).toEqual([]);
    expect((await adapter.createProject({
      projectId: 'tags-created', title: '项目分类验收', members: ['codex'], tags: [' 新建分类 ', '新建分类'],
    })).tags).toEqual(['新建分类']);
  });
});
