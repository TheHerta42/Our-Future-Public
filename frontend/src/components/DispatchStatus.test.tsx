import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { normalizeTask, normalizeTimelineList } from '../api/normalize';
import type { TaskControlRequest, TaskDispatchIssue } from '../types/hub';
import { DispatchIssues, DispatchStatus } from './DispatchStatus';

const handoffId = 'handoff-1';
const dispatch = { handoffId, state: 'needs_check', attemptedAt: '', canRetry: false } as const;

describe('派发状态', () => {
  it('有完整云端回复时先预览，确认只提交原回复的凭据，不再派发',async()=>{
    const user=userEvent.setup();
    const task=normalizeTask({projectId:'p',taskId:'t',revision:11,currentVersion:'v1',allowedActions:['recover'],
      dispatch:{...dispatch,recipient:'gemini',canRecover:true,detail:'gemini_saved_reply'}})!;
    const onControl=vi.fn(),onRefresh=vi.fn(),expires=Date.now()+300000;
    const api=vi.fn().mockResolvedValueOnce({body:'评审原文 M_a=M_v∪M_inv',summary:'先修订后制图',receivedAt:'2026-12-15T15:54:30.612Z',
      earlierAttempt:true,layoutRepaired:true,slot:'edge',expires,proof:'saved-hash'}).mockResolvedValueOnce({recovered:true});
    render(<DispatchIssues task={task} onControl={onControl} onRefresh={onRefresh} geminiReadback={api}/>);
    expect(screen.queryByText(/确认上次已停止并重派/)).toBeNull();
    await user.click(screen.getByText('核对已保存的回复'));
    expect(api).toHaveBeenCalledWith('p','t',handoffId,{action:'preview'});
    expect(screen.getByText('同一交办的上次尝试')).toBeVisible();
    await user.click(screen.getByText(/查看完整正文/));
    expect(screen.getByText(/评审原文 M_a/)).toBeVisible();
    await user.click(screen.getByText('确认取回并继续'));
    expect(api).toHaveBeenLastCalledWith('p','t',handoffId,{action:'confirm',requestId:expect.any(String),proof:'saved-hash',expires});
    expect(onControl).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(screen.getByText('已取回原回执')).toBeVisible();
  });
  it('只读请求之后发送失败可在同一交办续发，不把读文件标为完整回执',async()=>{
    const task=normalizeTask({projectId:'p',taskId:'t',revision:11,currentVersion:'v1',allowedActions:['recover'],
      dispatch:{...dispatch,recipient:'gemini',canRecover:true,detail:'gemini_resume_reads'}})!;
    const onControl=vi.fn().mockResolvedValue(undefined),onRefresh=vi.fn();
    render(<DispatchIssues task={task} onControl={onControl} onRefresh={onRefresh}/>);
    expect(screen.getByText('已收到读文件请求，下一轮尚未发出')).toBeVisible();
    expect(screen.queryByText('核对已保存的回复')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button',{name:'核对并继续本轮'}));
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({handoffId,action:'recover',
      expectedVersion:'v1',expectedRevision:11,discardRunningClaim:true}));
  });
  it('分别显示旧事项就绪回执和未接单的助手', async()=>{
    const onControl=vi.fn().mockResolvedValue(undefined);
    const task=normalizeTask({projectId:'p',taskId:'t',revision:1,allowedActions:['retry_dispatch'],
      dispatch:{...dispatch,state:'failed',recipient:'codex',canRetry:true,detail:'dispatch_not_claimed',
        readiness:{received:2,total:3}}})!;
    render(<DispatchIssues task={task} onControl={onControl} onRefresh={vi.fn()}/>);
    expect(screen.getByText(/已收到 2\/3 份回执/)).toBeVisible();
    expect(onControl).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button',{name:'仅重试Codex'}));
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({handoffId,action:'retry_dispatch'}));
  });
  it('日常事项有多个异常时单独重试未发送的那条，保留其他助手的状态', async () => {
    const user = userEvent.setup();
    const task = normalizeTask({projectId:'project',taskId:'task',revision:3,currentVersion:'v1',
      allowedActions:['retry_dispatch'], dispatchIssues:[
        {...dispatch,state:'failed', recipient:'gemini',notSent:true,canRetry:true},
        {...dispatch,state:'failed', handoffId:'other',recipient:'codex',canRetry:true}
      ]})!;
    const onControl = vi.fn().mockResolvedValue(undefined);
    render(<DispatchIssues task={task} onControl={onControl} onRefresh={vi.fn()}/>);
    await user.click(screen.getByRole('button',{name:'Codex · 可重试'}));
    expect(screen.queryByText('仅重试Gemini')).toBeNull();
    await user.click(screen.getByRole('button',{name:'Gemini · 未发送'}));
    expect(onControl).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button',{name:'仅重试Gemini'}));
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({handoffId,action:'retry_dispatch'}));
    expect(screen.getByRole('button',{name:'Codex · 可重试'})).toBeEnabled();
  });

  it('连续占用后可在原交办上重试或选择其他助手接手', async () => {
    const user = userEvent.setup();
    const onControl = vi.fn().mockResolvedValue(undefined);
    const openPermissions = vi.fn();
    const task = normalizeTask({ projectId: 'p', taskId: 't', revision: 2, currentVersion: 'v1',
      allowedActions: ['retry_dispatch', 'reassign'], dispatch: { ...dispatch, state: 'failed', recipient: 'deepseek',
        detail: 'provider_session_busy', busyAttempts: 5, canRetry: true } })!;
    render(<DispatchStatus task={task} onRefresh={vi.fn()} onControl={onControl} onOpenTaskExecutionPermissions={openPermissions} />);
    expect(screen.getByText(/连续 5 次报告会话占用/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '选择其他助手接手' }));
    expect(openPermissions).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: '重试派发' }));
    expect(onControl).toHaveBeenCalledWith(expect.objectContaining({ action: 'retry_dispatch', handoffId }));
  });
  it.each(['dispatch', 'timeline', 'unknown'])('按 %s 中的交办记录显示认证失败的助手', (source) => {
    const task = normalizeTask({ projectId: 'project', taskId: 'task', currentOwner: 'antigravity',
      dispatch: { handoffId, detail: 'provider_authentication_required', state: 'authentication_required',
        ...(source === 'dispatch' && { recipient: 'deepseek' }) } })!;
    const timeline = normalizeTimelineList([
      { eventId: 'unrelated', projectId: 'project', taskId: 'task', handoffId: 'another-handoff',
        eventType: 'status', sender: 'antigravity', status: 'waiting_login' },
      ...(source === 'timeline' ? [{ eventId: 'login', projectId: 'project', taskId: 'task', handoffId,
        eventType: 'status', sender: 'deepseek', status: 'waiting_login' }] : []),
    ]);
    render(<DispatchStatus task={task} timeline={timeline} onRefresh={vi.fn()} />);
    expect(screen.getByText(source === 'unknown'
      ? '运行账号需要登录或更新凭证' : '请登录 DeepSeek 或更新凭证')).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity/)).not.toBeInTheDocument();
  });

  it.each(['retry_dispatch', 'recover'] as const)('额度耗尽后可先改默认模型，再用它执行 %s', async action => {
    const user = userEvent.setup();
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 12, currentVersion: 'v1',
      allowedActions: [action], dispatch: { handoffId, detail: 'provider_quota_exhausted',
        state: action === 'recover' ? 'needs_check' : 'failed', canRetry: action === 'retry_dispatch',
        canRecover: action === 'recover' } })!;
    const onOpenTaskModels = vi.fn();
    const onControl = vi.fn().mockResolvedValue(undefined);
    render(<DispatchStatus task={task} onControl={onControl} onRefresh={vi.fn()} onOpenTaskModels={onOpenTaskModels} />);
    expect(screen.getByText('当前模型的可用额度已用完。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '更改事项默认模型' }));
    expect(onOpenTaskModels).toHaveBeenCalledOnce();
    expect(onControl).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: action === 'recover' ? '确认上次已停止并重派' : '重试派发' }));
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ handoffId, action, useTaskModel: true }));
  });

  it.each([
    { issue: { ...dispatch, canStartOnce: true, canRetry: true, detail: 'dispatch_budget_paused' }, action: 'start_once', label: '仅启动本次' },
    { issue: { ...dispatch, canStartOnce: true, detail: 'dispatch_budget_paused' }, action: 'start_once', label: '仅启动本次' },
    { issue: { ...dispatch, state: 'failed', canRetry: true }, action: 'retry_dispatch', label: '重试派发' },
    { issue: { ...dispatch, canRecover: true }, action: 'recover', label: '确认上次已停止并重派' },
  ] satisfies Array<{ issue: Partial<TaskDispatchIssue>; action: TaskControlRequest['action']; label: string }>)('只提交当前交办允许的 $action', async ({ issue, action, label }) => {
    const user = userEvent.setup();
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 51, currentVersion: 'v1',
      allowedActions: action === 'start_once' ? ['start_once', 'retry_dispatch'] : [action], dispatch: issue })!;
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>().mockResolvedValue(undefined);
    const onRefresh = vi.fn();
    render(<DispatchStatus task={task} onControl={onControl} onRefresh={onRefresh} />);
    if (action === 'start_once') {
      expect(screen.getByText(/已达到自动启动上限/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重试派发' })).not.toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: label }));
    expect(await screen.findByRole('status')).toHaveTextContent(/已提交/);
    expect(onControl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectId: 'project', taskId: 'task', action, handoffId,
      expectedRevision: 51, expectedVersion: 'v1', requestId: expect.any(String),
      ...(action === 'recover' && { discardRunningClaim: true }),
    }));
    if (action !== 'recover') expect(onControl.mock.calls[0][0]).not.toHaveProperty('discardRunningClaim');
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('次数用完时出现恢复入口，恢复派发后收起', async () => {
    const user = userEvent.setup();
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 51, currentVersion: 'v1',
      status: 'needs_check', mode: 'workflow', allowedActions: ['reset_automatic_budget', 'start_once'],
      dispatch: { ...dispatch, canStartOnce: true, detail: 'dispatch_budget_paused' } })!;
    const onControl = vi.fn<(request: TaskControlRequest) => Promise<void>>().mockResolvedValue(undefined);
    const onRefresh = vi.fn();
    const runningTask = { ...task, dispatch: undefined, status: 'in_progress' as const };
    const { rerender } = render(<DispatchStatus task={runningTask} onControl={onControl} onRefresh={onRefresh} />);
    expect(screen.queryByRole('region', { name: '自动派发状态' })).not.toBeInTheDocument();

    rerender(<DispatchStatus task={task} onControl={onControl} onRefresh={onRefresh} />);
    expect(screen.getByRole('button', { name: '仅启动本次' })).toBeInTheDocument();
    expect(screen.getByText(/保留运行记录/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '恢复自动启动次数' }));
    expect(await screen.findByRole('status')).toHaveTextContent('已恢复本事项的自动启动次数');
    expect(onControl).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project', taskId: 'task', action: 'reset_automatic_budget',
      expectedRevision: 51, expectedVersion: 'v1', requestId: expect.any(String),
    });
    expect(onRefresh).toHaveBeenCalledOnce();

    rerender(<DispatchStatus task={{ ...runningTask, revision: 52 }} onControl={onControl} onRefresh={onRefresh} />);
    expect(screen.queryByRole('region', { name: '自动派发状态' })).not.toBeInTheDocument();
  });

  it('原会话被占用时只显示派发重试入口', () => {
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 51, currentVersion: 'v1',
      allowedActions: ['reset_automatic_budget', 'retry_dispatch'],
      dispatch: { ...dispatch, state: 'failed', canRetry: true, detail: 'provider_session_busy' } })!;
    render(<DispatchStatus task={task} onControl={vi.fn()} onRefresh={vi.fn()} />);

    expect(screen.getByText('原会话当前无法写入。会话释放后，可重试这条交办。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试派发' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复自动启动次数' })).not.toBeInTheDocument();
    expect(screen.queryByText(/保留运行记录/)).not.toBeInTheDocument();
  });

  it('原会话被占用并等待自动续接时，只允许刷新来查看同一条交办', async () => {
    const user = userEvent.setup();
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 51, currentVersion: 'v1',
      allowedActions: ['retry_dispatch', 'recover', 'reset_automatic_budget'],
      dispatch: { ...dispatch, detail: 'provider_session_busy' } })!;
    const onControl = vi.fn();
    const onRefresh = vi.fn();
    render(<DispatchStatus task={task} onControl={onControl} onRefresh={onRefresh} />);

    expect(screen.getByText('等待原会话释放')).toBeInTheDocument();
    expect(screen.getByText(`交接 ${handoffId}`)).toBeInTheDocument();
    expect(screen.getByText('这条交办已保留，工作台将短暂重试原会话。')).toBeInTheDocument();
    expect(screen.getByText(/核对原会话.*上一轮仍在执行.*等它结束/)).toBeInTheDocument();
    expect(screen.queryByText(/DeepSeek已停止/)).not.toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: '刷新事项状态' });
    expect(screen.getAllByRole('button')).toEqual([refresh]);
    expect(screen.queryByText(/释放后再重试派发/)).not.toBeInTheDocument();
    await user.click(refresh);
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onControl).not.toHaveBeenCalled();
  });

  it('仅在DeepSeek的等待状态中说明如何核对端口和退出客户端', async () => {
    const user = userEvent.setup();
    const task = normalizeTask({ projectId: 'project', taskId: 'task', currentOwner: 'codex',
      dispatch: { ...dispatch, recipient: 'deepseek', detail: 'provider_session_busy' } })!;
    const onControl = vi.fn();
    const onRefresh = vi.fn();
    render(<DispatchStatus task={task} onControl={onControl} onRefresh={onRefresh} />);

    await user.click(screen.getByText('DeepSeek已停止，还在等待怎么办'));
    expect(screen.getByText(/Hub 状态.*127\.0\.0\.1:4318.*Start-Our-Future-Desktop\.cmd/)).toBeVisible();
    expect(screen.getByText(/没有其他运行中的会话.*退出 DeepSeek Harness/)).toBeVisible();
    expect(screen.getByText(/等下一轮自动重试/)).toBeVisible();
    expect(onControl).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('结果待核对时解释已知的超时，隐藏其它原始错误', () => {
    const task = normalizeTask({ projectId: 'project', taskId: 'task', revision: 51, currentVersion: 'v1',
      allowedActions: ['recover'], dispatch: { ...dispatch, canRecover: true, detail: 'provider_timeout' } })!;
    const props = { onControl: vi.fn(), onRefresh: vi.fn() };
    const { rerender } = render(<DispatchStatus task={task} {...props} />);

    expect(screen.getByText('派发结果待核对')).toBeInTheDocument();
    expect(screen.getByText('上次运行超时，尚未收到完成回执。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认上次已停止并重派' })).toBeInTheDocument();

    const rawDetail = 'sensitive provider diagnostics';
    rerender(<DispatchStatus task={{ ...task, dispatch: { ...task.dispatch!, detail: rawDetail } }} {...props} />);
    expect(screen.getByText('派发结果待核对')).toBeInTheDocument();
    expect(screen.queryByText(rawDetail)).not.toBeInTheDocument();
    expect(screen.queryByText(/上次运行超时/)).not.toBeInTheDocument();
  });

  it.each([
    ['native_agent_terminated', 'Antigravity 报告本轮因错误终止，工作台未收到有效回执。'],
    ['provider_connection_lost', '助手与工作台的连接已中断。请核对原会话和已有改动后再决定是否重新派发。'],
    ['native_turn_ended_without_receipt', 'Antigravity 的本轮运行已结束，工作台未收到有效回执。'],
    ['provider_native_receipt_timeout', '等待 Antigravity 回执已超时。请打开该事项的原会话，核对本轮是否已经停止。'],
  ])('显示原生状态 %s，等待操作者处理', (detail, message) => {
    const task = normalizeTask({ projectId: 'project', taskId: 'task',
      dispatch: { ...dispatch, recipient: 'antigravity', detail } })!;
    const control = vi.fn();
    render(<DispatchStatus task={task} onControl={control} onRefresh={vi.fn()} />);
    expect(screen.getByText(message)).toBeVisible();
    expect(control).not.toHaveBeenCalled();
  });
});
