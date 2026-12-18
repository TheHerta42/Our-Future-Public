import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter, MockHubAdapter } from './hubAdapter';
import { normalizeTask } from './normalize';
import type { CreateTaskRequest } from '../types/hub';

afterEach(() => vi.restoreAllMocks());

const fishModel = '["gateway-test","vendor/model:free"]';
const task: CreateTaskRequest = { projectId: 'ledger-demo', taskId: 'chosen-models', title: '核账', goal: '核对明细',
  memberModels: { codex: 'codex-test', antigravity: 'gemini-test', deepseek: fishModel } };

it('probes the selected project and assistant before a task exists and persists all selected models at creation', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ managed: true, probed: true, switchSupported: true, candidates: [fishModel] }))
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json([task]));
  const adapter = new HttpHubAdapter('http://localhost:4318');
  expect(await adapter.getProjectModelCapabilities(task.projectId, 'deepseek')).toMatchObject({ candidates: [fishModel] });
  expect(fetch.mock.calls[0]?.[0]).toBe('http://localhost:4318/api/v1/projects/ledger-demo/models?member=deepseek');
  expect(await adapter.createTask(task)).toMatchObject({ memberModels: task.memberModels });
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).memberModels).toEqual(task.memberModels);
  expect(await adapter.listProjectTasks(task.projectId)).toMatchObject([{ memberModels: task.memberModels }]);
  expect(normalizeTask({ ...task, memberModels: undefined })?.memberModels).toBeUndefined();
  expect(normalizeTask({ ...task, memberModels: { codex: 'x', user: 'operator', deepseek: false } })?.memberModels).toEqual({ codex: 'x' });
});

it('the demo saves models on their own task and reports clearly separated sample candidates per assistant', async () => {
  const adapter = new MockHubAdapter();
  await adapter.createTask(task);
  expect(await adapter.listExecutionRuns(task.projectId, task.taskId)).toEqual([]);
  expect(await adapter.listProjectTasks(task.projectId)).toEqual(expect.arrayContaining([
    expect.objectContaining({ taskId: task.taskId, memberModels: task.memberModels }),
  ]));
  const cat = await adapter.getProjectModelCapabilities(task.projectId, 'antigravity');
  const dragon = await adapter.getProjectModelCapabilities(task.projectId, 'codex');
  expect(cat.candidates).not.toEqual(dragon.candidates);
  expect(dragon.note).toContain('样例');
  expect((await adapter.createTask({ ...task, taskId: 'default', memberModels: undefined })).memberModels).toEqual({});
});

it('scopes cloud model probes to the selected account and retains both desktop settings', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ candidates: [] }));
  const adapter = new HttpHubAdapter('http://localhost:4318');
  await adapter.getProjectModelCapabilities(task.projectId, 'gemini', { geminiSlot: 'chrome' });
  await adapter.getProjectModelCapabilities(task.projectId, 'workbuddy-intl', { geminiSlot: 'chrome' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'http://localhost:4318/api/v1/projects/ledger-demo/models?member=gemini&geminiSlot=chrome',
    'http://localhost:4318/api/v1/projects/ledger-demo/models?member=workbuddy-intl',
  ]);
  const memberModels = { gemini: '["Gemini Tasks","快速"]', workbuddy: '["workbuddy","国内模型"]',
    'workbuddy-intl': '["workbuddy-intl","国际模型"]' };
  expect(normalizeTask({ ...task, memberModels })?.memberModels).toEqual(memberModels);
});

it('quick dispatch sends three distinct choices: task default, client default and explicit model', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    requestId: 'x', eventId: 'y', handoffId: 'h', status: 'queued',
  }));
  const adapter = new HttpHubAdapter('http://localhost:4318');
  const base = { kind: 'quick_dispatch' as const, recipient: 'codex' as const, taskId: task.taskId,
    projectId: task.projectId, requestId: 'x', text: '@Codex 核对', expectedVersion: 'v1' };
  await adapter.sendQuickDispatch(base);
  await adapter.sendQuickDispatch({ ...base, requestedModel: null });
  await adapter.sendQuickDispatch({ ...base, requestedModel: 'override' });
  const sent = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(sent[0]).not.toHaveProperty('requestedModel');
  expect(sent[1].requestedModel).toBeNull();
  expect(sent[2].requestedModel).toBe('override');
});

it('saves an existing member default, confirms the server choice and retries a failed dispatch with task settings', async () => {
  const request = { projectId: 'my project', taskId: 'my task', member: 'antigravity' as const,
    model: null, expectedRevision: 6, requestId: 'change-model' };
  const updated = { ...task, projectId: request.projectId, taskId: request.taskId, memberModels: {}, revision: 7 };
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(updated))
    .mockResolvedValueOnce(Response.json({ ...updated, memberModels: { antigravity: 'wrong-model' } }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const adapter = new HttpHubAdapter('http://localhost:4318');
  expect(await adapter.updateTaskMemberModel(request)).toMatchObject({ revision: 7, memberModels: {} });
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('http://localhost:4318/api/v1/projects/my%20project/tasks/my%20task/models');
  expect(init?.method).toBe('PATCH');
  expect(JSON.parse(String(init?.body))).toEqual({
    member: 'antigravity', model: null, expectedRevision: 6, requestId: 'change-model',
  });
  await expect(adapter.updateTaskMemberModel(request)).rejects.toMatchObject({ status: 409 });
  await adapter.controlTask({ projectId: request.projectId, taskId: request.taskId, action: 'retry_dispatch',
    handoffId: 'failed-turn', requestId: 'retry-with-new-model', expectedVersion: 'v1', useTaskModel: true });
  expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toMatchObject({ handoffId: 'failed-turn', useTaskModel: true });
});

it('updates only the selected member, replays duplicate saves and rejects stale changes in demo mode', async () => {
  const adapter = new MockHubAdapter();
  await adapter.createTask(task);
  const before = (await adapter.listProjectTasks(task.projectId)).find(row => row.taskId === task.taskId)!;
  const request = { projectId: task.projectId, taskId: task.taskId, member: 'deepseek' as const,
    model: 'fish-v2', expectedRevision: before.revision!, requestId: 'first' };
  const [changed, duplicate] = await Promise.all([adapter.updateTaskMemberModel(request), adapter.updateTaskMemberModel(request)]);
  expect(duplicate).toEqual(changed);
  expect(changed).toMatchObject({ revision: request.expectedRevision + 1, memberModels: { ...task.memberModels, deepseek: 'fish-v2' } });
  await expect(adapter.updateTaskMemberModel({ ...request, requestId: 'outdated', model: null }))
    .rejects.toMatchObject({ status: 409 });
  const cleared = await adapter.updateTaskMemberModel({ ...request, model: null, expectedRevision: changed.revision!, requestId: 'clear' });
  expect(cleared.memberModels).toEqual({ codex: 'codex-test', antigravity: 'gemini-test' });
  await expect(adapter.updateTaskMemberModel(request)).rejects.toMatchObject({ status: 409 });
  expect((await adapter.listProjectTasks(task.projectId)).find(row => row.taskId === task.taskId)).toEqual(cleared);
});
