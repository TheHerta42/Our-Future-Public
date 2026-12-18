import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter } from './hubAdapter';

const directory = 'C:\\Example\\原有工作目录';
const workspace = { workspaceId: 'workspace-a', name: '研究', directory, available: true };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => vi.restoreAllMocks());

it('reuses a saved directory by ID and sends only an alias when renaming', async () => {
  const renamed = { ...workspace, name: '调研资料' };
  const savedProject = { projectId: 'paper', title: '论文', workspaceId: workspace.workspaceId, workspaceLabel: directory };
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json([workspace]))
    .mockResolvedValueOnce(json(workspace, 201))
    .mockResolvedValueOnce(json(renamed))
    .mockResolvedValueOnce(json(savedProject, 201));
  const base = 'http://127.0.0.1:4318';
  const adapter = new HttpHubAdapter(base);

  expect(await adapter.listWorkspaces()).toEqual([workspace]);
  expect(await adapter.createWorkspace({ name: ' 研究 ', directory })).toEqual(workspace);
  expect(await adapter.renameWorkspace(workspace.workspaceId, ' 调研资料 ')).toEqual(renamed);
  expect(await adapter.createProject({
    projectId: 'paper', title: '论文', workspaceId: workspace.workspaceId, members: ['antigravity'],
  })).toMatchObject(savedProject);

  expect(fetch.mock.calls[0]?.[0]).toBe(`${base}/api/v1/workspaces`);
  const [createUrl, createRequest] = fetch.mock.calls[1]!;
  expect(createUrl).toBe(`${base}/api/v1/workspaces`);
  expect(createRequest?.method).toBe('POST');
  expect(JSON.parse(String(createRequest?.body))).toEqual({ name: '研究', directory });
  const [renameUrl, renameRequest] = fetch.mock.calls[2]!;
  expect(renameUrl).toBe(`${base}/api/v1/workspaces/workspace-a`);
  expect(renameRequest?.method).toBe('PATCH');
  expect(JSON.parse(String(renameRequest?.body))).toEqual({ name: '调研资料' });
  const [projectUrl, projectRequest] = fetch.mock.calls[3]!;
  expect(projectUrl).toBe(`${base}/api/v1/projects`);
  expect(JSON.parse(String(projectRequest?.body))).toEqual({
    projectId: 'paper', title: '论文', description: '', workspaceId: 'workspace-a', members: ['antigravity'],
  });
});

it('uses legacy folder selection only when the local catalog endpoint is unsupported', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(json({}, 404))
    .mockResolvedValueOnce(json({}, 401));
  const adapter = new HttpHubAdapter('http://127.0.0.1:4318');
  await expect(adapter.listWorkspaces()).resolves.toBeNull();
  await expect(adapter.listWorkspaces()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
});
