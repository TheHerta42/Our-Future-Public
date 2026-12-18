import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter } from './hubAdapter';
import { readTeamView } from './team';
import type { TeamCommand, TeamPlan } from '../types/team';

const role = { id: 'world', member: 'codex', name: '世界观', duty: '梳理世界设定', effort: 'high' } as const;
const plan: TeamPlan = { brief: '社区文化节', roles: [role, { ...role, id: 'story', name: '剧情' }], parallelism: 2 };
const batch = { id: 'batch', brief: plan.brief, createdAt: new Date().toISOString(), inputVersion: 'v1', status: 'active',
  items: [{ ...role, coordinator: false, status: 'running', handoffId: 'h1' }] };

afterEach(() => vi.restoreAllMocks());

it('岗位方案走项目地址，读取和保存无需先选事项或发交办',async()=>{
  const roster={name:'世界设定',roles:[{name:'策划',duty:''}],parallelism:1};
  const entry={...roster,id:'x',changedAt:'2026-12-15',revision:1};
  const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({rosters:[]}))
    .mockResolvedValueOnce(Response.json({rosters:[entry]}));
  const api=new HttpHubAdapter('http://localhost:4318').team.rosters!;
  const command={action:'save' as const,roster,requestId:'save-1'};
  expect(await api.list('p/b')).toEqual([]);
  expect(await api.change('p/b',command)).toEqual([entry]);
  expect(fetch.mock.calls.map(([url,init])=>[url,init?.method])).toEqual([
    ['http://localhost:4318/api/v1/projects/p%2Fb/team-rosters','GET'],
    ['http://localhost:4318/api/v1/projects/p%2Fb/team-rosters','POST'],
  ]);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual(command);
});

it('专业协作使用当前事项地址，只派选中的岗位仍保留完整分工和请求编号', async () => {
  const request: TeamCommand = { action: 'launch', plan, roleIds: ['world'], requestId: 'launch-1', expectedVersion: 'v1' };
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ plan: null, batches: [] }))
    .mockResolvedValueOnce(Response.json({ plan, batches: [batch] }));
  const api = new HttpHubAdapter('http://localhost:4318').team;
  expect(await api.load('p/a', 't?b')).toEqual({ plan: null, batches: [] });
  expect(await api.submit('p/a', 't?b', request)).toEqual({ plan, batches: [batch] });
  expect(fetch.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
    ['http://localhost:4318/api/v1/projects/p%2Fa/tasks/t%3Fb/team', 'GET'],
    ['http://localhost:4318/api/v1/projects/p%2Fa/tasks/t%3Fb/team', 'POST'],
  ]);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual(request);
});

it('拒绝无效并行数、错误岗位数据与缺失交办编号，保留后端冲突提示', async () => {
  for (const payload of [
    { plan: { ...plan, parallelism: 9 }, batches: [] },
    { plan: { ...plan, roles: [{}] }, batches: [] },
    { plan, batches: [{ ...batch, items: [{ ...batch.items[0], handoffId: undefined }] }] },
  ]) expect(() => readTeamView(payload)).toThrow('专业协作数据不完整');
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ message: '请先完成本轮' }, { status: 409 }));
  const request: TeamCommand = { action: 'launch', plan, requestId: 'r', expectedVersion: 'v1' };
  await expect(new HttpHubAdapter('').team.submit('p', 't', request)).rejects.toThrow('请先完成本轮');
});
