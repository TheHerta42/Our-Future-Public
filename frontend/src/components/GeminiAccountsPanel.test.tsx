import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { GeminiAccountsApi, GeminiAccountsSnapshot } from '../api/geminiAccounts';
import { GeminiAccountsPanel } from './GeminiAccountsPanel';

describe('GeminiAccountsPanel', () => {
  it('显示两个专用浏览器账号状态，并支持设为默认和打开窗口', async () => {
    const user = userEvent.setup();
    const initial: GeminiAccountsSnapshot = {
      activeSlot: 'chrome',
      busy: false,
      autoLaunch: true,
      accounts: [
        {
          slot: 'edge',
          label: '账号一 · Edge',
          port: 9222,
          active: false,
          reachable: true,
          browser: 'Edg/158.0',
          authStatus: 'login_required',
          email: null,
          accountName: null,
          canAutoLaunch: true,
        },
        {
          slot: 'chrome',
          label: '账号二 · Chrome',
          port: 9223,
          active: true,
          reachable: true,
          browser: 'Chrome/158.0',
          authStatus: 'authenticated',
          email: 'alice@example.test',
          accountName: 'Alice',
          canAutoLaunch: true,
        },
      ],
    };

    const switched: GeminiAccountsSnapshot = {
      ...initial,
      activeSlot: 'edge',
      accounts: initial.accounts.map((item) => ({ ...item, active: item.slot === 'edge' })),
    };

    const api: GeminiAccountsApi = {
      status: vi.fn().mockResolvedValue(initial),
      switchSlot: vi.fn().mockResolvedValue(switched),
      openBrowser: vi.fn().mockResolvedValue(switched),
    };
    const onChanged = vi.fn();

    render(<GeminiAccountsPanel api={api} onChanged={onChanged} />);

    expect(await screen.findByText('Alice (alice@example.test)')).toBeInTheDocument();
    expect(screen.getByText('未登录 Google')).toBeInTheDocument();

    const edgeItem = screen.getByText('账号一 · Edge (9222)').closest('li')!;
    const chromeItem = screen.getByText('账号二 · Chrome (9223)').closest('li')!;
    expect(within(chromeItem).getByText('当前默认')).toBeInTheDocument();

    await user.click(within(edgeItem).getByRole('button', { name: '设为默认' }));
    await waitFor(() => expect(api.switchSlot).toHaveBeenCalledWith('edge', expect.any(AbortSignal)));
    expect(within(edgeItem).getByText('当前默认')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);

    await user.click(within(chromeItem).getByRole('button', { name: '打开窗口' }));
    await waitFor(() => expect(api.openBrowser).toHaveBeenCalledWith('chrome', expect.any(AbortSignal)));
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('操作失败时展示错误提示', async () => {
    const user = userEvent.setup();
    const initial: GeminiAccountsSnapshot = {
      activeSlot: 'chrome',
      busy: false,
      autoLaunch: true,
      accounts: [
        {
          slot: 'edge',
          label: '账号一 · Edge',
          port: 9222,
          active: false,
          reachable: false,
          browser: null,
          authStatus: 'offline',
          email: null,
          accountName: null,
          canAutoLaunch: true,
        },
        {
          slot: 'chrome',
          label: '账号二 · Chrome',
          port: 9223,
          active: true,
          reachable: true,
          browser: 'Chrome/158.0',
          authStatus: 'authenticated',
          email: 'bob@example.test',
          accountName: null,
          canAutoLaunch: true,
        },
      ],
    };

    const api: GeminiAccountsApi = {
      status: vi.fn().mockResolvedValue(initial),
      switchSlot: vi.fn().mockRejectedValue(new Error('已有 Gemini 任务占用槽位。')),
      openBrowser: vi.fn(),
    };

    render(<GeminiAccountsPanel api={api} />);
    expect(await screen.findByText('未启动（派单时自动拉起）')).toBeInTheDocument();
    expect(screen.getByText('bob@example.test')).toBeInTheDocument();

    const edgeItem = screen.getByText('账号一 · Edge (9222)').closest('li')!;
    await user.click(within(edgeItem).getByRole('button', { name: '设为默认' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('已有 Gemini 任务占用槽位。');
  });
});
