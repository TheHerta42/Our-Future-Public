import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { HttpHubAdapter } from '../api/hubAdapter';
import { TaskSessions } from './TaskSessions';

it('同一助手可列出多岗会话、复制续接编号，并按需显示历史轮次', async () => {
  const user = userEvent.setup();
  const base = { member: 'codex', provider: 'codex-app-server', createdAt: '2026-12-12T15:00:00Z', workspaceMatches: true };
  const records = [
    { ...base, sessionId: 'a', stages: ['draft', 'finalize'], currentRound: true, contextPercent: 67 },
    { ...base, sessionId: 'b', stages: ['execute'], currentRound: true, generation: 2 },
    { ...base, sessionId: 'c', stages: ['approve'], currentRound: false },
    { ...base, sessionId: 'd', roleName: '世界观', currentRound: true, coordinator: false },
    { ...base, sessionId: 'e', roleName: '总策划', currentRound: true, coordinator: true },
  ];
  const http = new HttpHubAdapter('http://localhost:4318');
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(records));
  try {
    render(<TaskSessions projectId="game" taskId="festival" load={http.getTaskSessions.bind(http)} />);
    await user.click(screen.getByRole('button', { name: '事项会话' }));
    expect(await screen.findByText('初拟 / 定稿')).toBeVisible();
    expect(screen.getByText('上次占用 67%')).toBeVisible();
    expect(screen.getByText('世界观')).toBeVisible();
    expect(screen.getByText('汇总 · 总策划')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '复制Codex·世界观的会话编号' }));
    expect(await navigator.clipboard.readText()).toBe('d');
    expect(screen.queryByText('历史 · 终审')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '复制Codex·执行 · 续 2的会话编号' }));
    expect(await navigator.clipboard.readText()).toBe('b');
    await user.click(screen.getByRole('button', { name: '查看历史会话（1）' }));
    expect(screen.getByText('历史 · 终审')).toBeVisible();
    fetch.mockResolvedValueOnce(Response.json([...records, records[0]]));
    await expect(http.getTaskSessions('game', 'festival')).rejects.toThrow('事项会话数据无效');
  } finally { fetch.mockRestore(); }
});
