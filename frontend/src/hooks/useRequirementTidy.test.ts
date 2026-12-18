import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MockHubAdapter } from '../api/hubAdapter';
import type { QuickDispatchRequest } from '../types/hub';
import { useConsoleState } from './useConsoleState';

afterEach(cleanup);

it('sends one directed tidy assignment to the handling assistant and never assigns an operator decision to its initiator', async () => {
  const adapter = Object.assign(new MockHubAdapter(), {
    sendQuickDispatch: vi.fn(async (request: QuickDispatchRequest) => ({
      requestId: request.requestId, eventId: 'tidy-request', handoffId: 'tidy-handoff', status: 'queued',
    })),
  });
  const tasks = adapter.listProjectTasks.bind(adapter);
  let operatorDecision = false;
  vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (...args) => (await tasks(...args)).map(task =>
    operatorDecision ? { ...task, currentOwner: 'user', status: 'needs_check' } : task));
  const group = vi.spyOn(adapter, 'sendPublicGroupMessage');
  const { result } = renderHook(() => useConsoleState({
    adapterOverride: adapter, disableAutoHubProbe: true, disablePersistence: true,
  }));
  await waitFor(() => expect(result.current.selectedTask?.currentOwner).toBe('antigravity'));
  await act(() => result.current.requestRequirementTidy());
  expect(adapter.sendQuickDispatch).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'quick_dispatch', recipient: 'antigravity', taskId: 'check-totals',
  }));
  expect(result.current.requirement?.pendingTidy).toMatchObject({ recipient: 'antigravity', handoffId: 'tidy-handoff' });

  operatorDecision = true;
  act(() => result.current.refreshAll());
  await waitFor(() => expect(result.current.selectedTask?.currentOwner).toBe('user'));
  await expect(result.current.requestRequirementTidy()).rejects.toThrow('请选择项目中的助手');
  expect(adapter.sendQuickDispatch).toHaveBeenCalledTimes(1);
  expect(group).not.toHaveBeenCalled();
});
