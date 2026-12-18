import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter, MockHubAdapter } from '../api/hubAdapter';
import { useTaskInboxes } from './useTaskInboxes';
import { formatInboxTime, latestInboxFirst } from '../lib/inboxTime';
import type { InboxEntrySummary } from '../types/hub';

it('orders returns by delivery across assistants and dates, breaking ties independently of private sequence numbers', () => {
  const items = [
    { handoffId: 'z', sequence: 99, createdAt: '2026-01-02T22:00:00Z', submittedAt: '2026-01-03T02:00:00Z' },
    { handoffId: 'a', sequence: 2, createdAt: '2026-01-03T02:00:00Z' },
    { handoffId: 'new', sequence: 1, createdAt: '2026-01-01T12:30:00Z', submittedAt: '2026-01-03T10:42:00+08:00' },
    { handoffId: 'missing', sequence: 100, createdAt: '' },
  ] as InboxEntrySummary[];
  expect(items.sort(latestInboxFirst).map(i => i.handoffId)).toEqual(['new', 'a', 'z', 'missing']);
  expect(formatInboxTime('2026-01-02T22:00:00Z')).toMatch(/01\/03.*06:00:00/);
  expect(formatInboxTime('22:52:04')).toBe('22:52:04');
});

afterEach(() => vi.restoreAllMocks());

it('counts each recipient’s visible entries on the selected demo task, including the operator', async () => {
  const adapter = new MockHubAdapter({ ledgerStage: 'completed' });
  const project = (await adapter.listProjects()).find(item => item.projectId === 'ledger-demo')!;
  const { result, rerender } = renderHook(({ taskId }) => useTaskInboxes(adapter, project, taskId, 0), {
    initialProps: { taskId: 'check-totals' },
  });
  await waitFor(() => expect(result.current.counts).toEqual({ user: 1, codex: 1, antigravity: 1, deepseek: 0 }));
  expect(result.current.total).toBe(3);
  rerender({ taskId: 'check-reimburse-v2' });
  expect(result.current.total).toBeNull();
  await waitFor(() => expect(result.current.counts).toEqual({ user: 0, codex: 0, antigravity: 1, deepseek: 0 }));
  expect(result.current.total).toBe(1);
  expect(result.current.mailboxes.antigravity.entries?.[0].handoffId).toBe('handoff-02');
});

it('uses task-scoped HTTP requests, ignores late results and keeps failed counts distinct from zero', async () => {
  const project = (await new MockHubAdapter().listProjects()).find(item => item.projectId === 'ledger-demo')!;
  const adapter = new HttpHubAdapter('http://localhost');
  let finishOldRequest!: (response: Response) => void;
  const waiting = new Promise<Response>(resolve => { finishOldRequest = resolve; });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/tasks/old/inboxes/user')) return waiting;
    if (path.endsWith('/tasks/new/inboxes/codex')) return Response.json({}, { status: 503 });
    if (path.endsWith('/tasks/new/inboxes/user')) return Response.json([
      { projectId: 'ledger-demo', taskId: 'new', recipient: 'user', handoffId: 'ok' },
      { projectId: 'ledger-demo', taskId: 'old', recipient: 'user', handoffId: 'other-task' },
      { projectId: 'ledger-demo', taskId: 'new', recipient: 'codex', handoffId: 'other-recipient' },
    ]);
    return Response.json([]);
  });
  const { result, rerender } = renderHook(({ taskId }) => useTaskInboxes(adapter, project, taskId, 0), {
    initialProps: { taskId: 'old' },
  });
  await waitFor(() => expect(result.current.counts.codex).toBe(0));
  rerender({ taskId: 'new' });
  await waitFor(() => expect(result.current.mailboxes.codex.error).toBeTruthy());
  await act(async () => { finishOldRequest(Response.json([])); });
  expect(result.current.counts).toEqual({ user: 1, antigravity: 0, deepseek: 0, codex: null });
  expect(result.current.total).toBeNull();
  expect(fetch.mock.calls.every(([input]) => String(input).includes('/tasks/'))).toBe(true);
});
