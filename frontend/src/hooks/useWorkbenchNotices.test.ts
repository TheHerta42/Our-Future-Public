import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MockHubAdapter } from '../api/hubAdapter';
import type { OperatorNotice } from '../types/hub';
import { useConsoleState } from './useConsoleState';
import { useWorkbenchNotices } from './useWorkbenchNotices';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('切到后台释放两条网页长连接，回到页面补齐数据且保留正在输入的文本',async () => {
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(false);
  const stops = {timeline:vi.fn(), notices:vi.fn()};
  const adapter=Object.assign(new MockHubAdapter(),{
    watchPublicTimeline:vi.fn(()=>stops.timeline),
    watchOperatorNotices:vi.fn(()=>stops.notices),
  });
  const load=vi.spyOn(adapter,'getPublicTimeline');
  const {result}=renderHook(()=>useConsoleState({adapterOverride:adapter,disableAutoHubProbe:true,disablePersistence:true}));
  await waitFor(()=>expect(adapter.watchPublicTimeline).toHaveBeenCalled());
  expect(adapter.watchOperatorNotices).toHaveBeenCalledOnce();
  act(()=>result.current.updateDraft('只暂存的文字'));
  const before = adapter.watchPublicTimeline.mock.calls.length;
  const refreshes=load.mock.calls.length;
  const change=(value:boolean)=>act(()=>{
    hidden.mockReturnValue(value);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  change(true);
  expect(stops.timeline).toHaveBeenCalledTimes(before);
  expect(stops.notices).toHaveBeenCalledOnce();
  change(false);
  await waitFor(()=>expect(load.mock.calls.length).toBeGreaterThan(refreshes));
  expect(result.current.composerState.draft).toBe('只暂存的文字');
  expect(adapter.watchPublicTimeline.mock.calls.length).toBeGreaterThan(before);
  expect(adapter.watchOperatorNotices).toHaveBeenCalledTimes(2);
});

it('仅静默当前前台事项的工具受阻，其他事项、后台和真正等待确认的提醒继续送达', () => {
  const notify = vi.fn().mockResolvedValue({ shown: true });
  vi.stubGlobal('ourFutureDesktop', { isDesktop: true, notify });
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  let publish!: (notice: OperatorNotice) => void;
  const adapter = Object.assign(new MockHubAdapter(), {
    watchOperatorNotices(onNotice: typeof publish) { publish = onNotice; return () => {}; },
  });
  const refresh = vi.fn();
  const hook = renderHook(({ taskId }) => useWorkbenchNotices(adapter, 'p', taskId, null, refresh),
    { initialProps: { taskId: 'task' } });
  const notice: OperatorNotice = { projectId: 'p', taskId: 'task', eventId: '1',
    taskTitle: '示例', kind: 'needs_attention', summary: '演示命令 受阻 · 示例原因' };
  publish(notice);
  publish({ ...notice, status: 'tool_blocked', summary: '已拦截' });
  expect(notify).not.toHaveBeenCalled();
  publish({ ...notice, status: 'approval_required' });
  publish({ ...notice, kind: 'waiting_login' });
  publish({ ...notice, summary: '需要操作者确认' });
  expect(notify).toHaveBeenCalledTimes(3);
  hook.rerender({ taskId: 'other' });
  publish(notice);
  expect(notify).toHaveBeenCalledTimes(4);
  focus.mockReturnValue(false);
  publish({ ...notice, taskId: 'other', status: 'tool_blocked' });
  expect(notify).toHaveBeenCalledTimes(5);
});
