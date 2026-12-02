import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter } from '../api/hubAdapter';
import type { OperatorNotice } from '../types/hub';
import { useWorkbenchNotices } from './useWorkbenchNotices';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('仅静默当前前台事项的工具受阻，其他事项、后台和真正等待确认的提醒继续送达', () => {
  const notify = vi.fn().mockResolvedValue({ shown: true });
  vi.stubGlobal('ourFutureDesktop', { isDesktop: true, notify });
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  let publish!: (notice: OperatorNotice) => void;
  const adapter = Object.assign(new HttpHubAdapter(), {
    watchOperatorNotices(onNotice: typeof publish) { publish = onNotice; return () => {}; },
  });
  const refresh = vi.fn();
  const hook = renderHook(({ taskId }) => useWorkbenchNotices(adapter, 'p', taskId, null, refresh),
    { initialProps: { taskId: 'task' } });
  const notice: OperatorNotice = { projectId: 'p', taskId: 'task', eventId: '1',
    taskTitle: '测试事项', kind: 'needs_attention', summary: '测试命令 受阻 · 测试原因' };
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
