import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HubAdapterError, MockHubAdapter } from '../api/hubAdapter';
import type { QuickDispatchRequest, RunnerModelCapabilities } from '../types/hub';
import { useConsoleState } from './useConsoleState';

afterEach(cleanup);

it('changing addressee drops the previous model and a late probe, while retry preserves the exact model and request ID', async () => {
  const adapter = Object.assign(new MockHubAdapter(), {
    sendQuickDispatch: vi.fn(async (request: QuickDispatchRequest) =>
      ({ requestId: request.requestId, eventId: 'y', handoffId: 'h', status: 'queued' })),
  });
  const list = adapter.listProjectTasks.bind(adapter);
  vi.spyOn(adapter, 'listProjectTasks').mockImplementation(async (...args) => (await list(...args)).map(task => ({
    ...task, allowedActions: [...task.allowedActions, 'quick_dispatch'],
  })));
  const probes = adapter.getProjectModelCapabilities.bind(adapter);
  let resolveCat!: (value: RunnerModelCapabilities) => void;
  const catProbe = new Promise<RunnerModelCapabilities>(resolve => { resolveCat = resolve; });
  vi.spyOn(adapter, 'getProjectModelCapabilities').mockImplementation((projectId, member) =>
    member === 'antigravity' ? catProbe : probes(projectId, member));
  const { result } = renderHook(() => useConsoleState({
    adapterOverride: adapter, disableAutoHubProbe: true, disablePersistence: true,
  }));
  await waitFor(() => expect(result.current.selectedTask?.taskId).toBe('check-totals'));
  act(() => result.current.updateDraft('@Antigravity 复核'));
  act(() => result.current.updateModelChoice('cat-test'));
  act(() => result.current.updateDraft('@Codex 执行'));
  expect(result.current.composerState.modelChoice).toBeUndefined();
  await waitFor(() => expect(result.current.modelCapabilities?.defaultModel).toBe('demo-codex'));
  await act(async () => resolveCat(await probes('ledger-demo', 'antigravity')));
  expect(result.current.modelCapabilities?.defaultModel).toBe('demo-codex');

  act(() => result.current.updateModelChoice(null));
  adapter.sendQuickDispatch.mockRejectedValueOnce(new HubAdapterError('DISCONNECTED', '网络中断'));
  await act(async () => { expect(await result.current.sendGroupMessage('codex')).toBe(false); });
  expect(result.current.composerState.modelChoice).toBeNull();
  await act(async () => { expect(await result.current.sendGroupMessage('codex')).toBe(true); });
  const [[first], [retry]] = adapter.sendQuickDispatch.mock.calls;
  expect(first.requestedModel).toBeNull();
  expect(retry).toEqual(first);
  expect(result.current.composerState.modelChoice).toBeUndefined();
});

it('reuses a model change after a lost response and immediately refreshes the selected task', async () => {
  const adapter = new MockHubAdapter();
  const save = adapter.updateTaskMemberModel.bind(adapter);
  const patch = vi.spyOn(adapter, 'updateTaskMemberModel').mockImplementationOnce(async request => {
    await save(request);
    throw new HubAdapterError('DISCONNECTED', '回执丢失');
  });
  const { result } = renderHook(() => useConsoleState({
    adapterOverride: adapter, disableAutoHubProbe: true, disablePersistence: true,
  }));
  await waitFor(() => expect(result.current.updateTaskMemberModel).toBeTypeOf('function'));
  await act(async () => {
    await expect(result.current.updateTaskMemberModel!('codex', 'dragon-v2')).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });
  await act(async () => result.current.updateTaskMemberModel!('codex', 'dragon-v2'));
  expect(patch.mock.calls[1]).toEqual(patch.mock.calls[0]);
  expect(result.current.selectedTask?.memberModels).toEqual({ codex: 'dragon-v2' });
});

it('a late save for one task never replaces model settings in the newly selected task', async () => {
  const adapter = new MockHubAdapter();
  const alternate = await adapter.createTask({ projectId: 'ledger-demo', taskId: 'next-task', title: '下一项', goal: '测试切换',
    memberModels: { codex: 'other-model' } });
  const save = adapter.updateTaskMemberModel.bind(adapter);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(adapter, 'updateTaskMemberModel').mockImplementationOnce(async request => {
    await gate;
    return save(request);
  });
  const { result } = renderHook(() => useConsoleState({
    adapterOverride: adapter, disableAutoHubProbe: true, disablePersistence: true,
  }));
  await waitFor(() => expect(result.current.updateTaskMemberModel).toBeTypeOf('function'));
  act(() => result.current.selectTask('check-totals'));
  await waitFor(() => expect(result.current.selectedTask?.taskId).toBe('check-totals'));
  const saving = result.current.updateTaskMemberModel!('codex', 'new-model');
  act(() => result.current.selectTask(alternate.taskId));
  await waitFor(() => expect(result.current.selectedTask?.taskId).toBe(alternate.taskId));
  await act(async () => { release(); await saving; });
  expect(result.current.selectedTask?.memberModels).toEqual({ codex: 'other-model' });
  expect((await adapter.listProjectTasks('ledger-demo')).find(row => row.taskId === 'check-totals')?.memberModels)
    .toEqual({ codex: 'new-model' });
});
