import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpHubAdapter } from '../api/hubAdapter';
import type { WorkBuddyInvitation, WorkBuddyPairingApi, WorkBuddyState } from '../api/workBuddyPairing';
import { ProjectConnectionPanel } from './ProjectConnectionPanel';

const project = 'paper';
const disabled: WorkBuddyState = { available: true, enabled: false, state: 'disabled' };
const cert = '-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----';

function invitation(projectId = project): WorkBuddyInvitation {
  return { projectId, origin: 'https://127.0.0.1:40404', hubFingerprint: 'ab'.repeat(32),
    deviceFingerprint: 'cd'.repeat(32), pairingCode: 'test-code', expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

function panel(api: WorkBuddyPairingApi, projectId = project, international?: WorkBuddyPairingApi) {
  return <ProjectConnectionPanel open projectName={projectId} onOpenChange={vi.fn()} workBuddyPairing={api} workBuddyIntlPairing={international} connections={{ projectId, directory: null, apps: [] }}
    workspaceLabel="" refreshError={null} onRefresh={() => {}} onPickDirectory={async () => ({ cancelled: true, source: 'desktop_app' })}
    onUpdate={async () => {}} onAuthorizeDirectory={async () => {}} />;
}

async function startInvite() {
  fireEvent.click(await screen.findByRole('button', { name: 'WorkBuddy（国内版） 桌面桥 · 未启用' }));
  fireEvent.change(screen.getByRole('textbox', { name: /设备公开证书/ }), { target: { value: cert } });
  fireEvent.click(screen.getByRole('button', { name: '为此项目启用并生成配对码' }));
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('仅向当前项目提交公开证书，设备确认后清除配对码，支持按项目撤销', async () => {
  const issued = invitation();
  let status: WorkBuddyState = disabled;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ deviceCertificate: cert });
      status = { available: true, enabled: true, state: 'pending', expiresAt: issued.expiresAt, deviceFingerprint: issued.deviceFingerprint };
      return Response.json(issued);
    }
    if (init?.method === 'DELETE') status = disabled;
    return Response.json(status);
  });
  const api = new HttpHubAdapter('http://127.0.0.1:4321').workBuddyPairing;
  render(panel(api));
  fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy（国内版） 桌面桥/ }));
  const textarea = screen.getByRole('textbox', { name: /设备公开证书/ });
  fireEvent.change(textarea, { target: { value: cert + '\n-----BEGIN PRIVATE KEY-----' } });
  expect(screen.getByRole('button', { name: '为此项目启用并生成配对码' })).toBeDisabled();
  fireEvent.change(textarea, { target: { value: cert } });
  fireEvent.click(screen.getByRole('button', { name: '为此项目启用并生成配对码' }));
  expect(await screen.findByText(issued.pairingCode)).toBeInTheDocument();
  expect(screen.getByText(issued.hubFingerprint)).toBeInTheDocument();
  status = { available: true, enabled: true, state: 'paired', deviceFingerprint: issued.deviceFingerprint };
  fireEvent.click(screen.getByRole('button', { name: '刷新配对状态' }));
  expect(await screen.findByRole('button', { name: /WorkBuddy（国内版） 桌面桥 · 已配对/ })).toBeInTheDocument();
  expect(screen.queryByText(issued.pairingCode)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销本项目配对' }));
  expect(await screen.findByRole('button', { name: /WorkBuddy（国内版） 桌面桥 · 未启用/ })).toBeInTheDocument();
  expect(fetch.mock.calls.every(([url]) => url === 'http://127.0.0.1:4321/api/v1/projects/paper/workbuddy')).toBe(true);
});

it('切换项目或关闭面板后不再显示尚未返回的一次性码', async () => {
  let resolve!: (value: WorkBuddyInvitation) => void;
  const api = { status: vi.fn(async () => disabled),
    invite: vi.fn(() => new Promise<WorkBuddyInvitation>(done => { resolve = done; })), revoke: vi.fn(async () => disabled) };
  const view = render(panel(api));
  await startInvite();
  const issued = invitation();
  view.rerender(panel(api, 'other'));
  await act(async () => resolve(issued));
  await startInvite();
  fireEvent.click(screen.getByRole('button', { name: /WorkBuddy（国内版） 桌面桥/ }));
  await act(async () => resolve(invitation('other')));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /WorkBuddy（国内版） 桌面桥/ })));
  expect(screen.queryByText(issued.pairingCode)).toBeNull();
  expect(api.invite.mock.calls).toHaveLength(2);
});

it('邀请过期后在打开的面板内移除配对码', async () => {
  const issued = { ...invitation(), expiresAt: new Date(Date.now() + 3000).toISOString() };
  const api = { status: vi.fn(async () => disabled), invite: vi.fn(async () => issued), revoke: vi.fn(async () => disabled) };
  render(panel(api));
  fireEvent.click(await screen.findByRole('button', { name: /WorkBuddy（国内版） 桌面桥/ }));
  vi.useFakeTimers();
  fireEvent.change(screen.getByRole('textbox', { name: /设备公开证书/ }), { target: { value: cert } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '为此项目启用并生成配对码' })));
  expect(screen.getByText(issued.pairingCode)).toBeInTheDocument();
  await act(async () => vi.advanceTimersByTimeAsync(3500));
  expect(screen.queryByText(issued.pairingCode)).toBeNull();
});

it('桥未启用时在同一项目关联中标明不可连接', async () => {
  const api = { status: vi.fn(async (): Promise<WorkBuddyState> => ({ available: false })), invite: vi.fn(), revoke: vi.fn() };
  const view = render(panel(api));
  expect(await screen.findByText(/WorkBuddy（国内版） · 本机 Hub 当前无法连接此助手/)).toBeInTheDocument();
  expect(api.status).toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: '助手项目关联' })).toBeVisible();
  expect(screen.queryByRole('button', { name: /连接本机/ })).not.toBeInTheDocument();
  api.status.mockResolvedValue({ available: false, reason: 'bridge_unavailable' });
  view.rerender(panel(api, 'other'));
  expect(await screen.findByText(/WorkBuddy（国内版） · 本机 Hub 当前无法连接此助手/)).toBeInTheDocument();
});

it('同项目显示两个设备，国际版撤销只向国际版地址发请求', async () => {
  const issued = invitation();
  const paired = { available: true, enabled: true, state: 'paired', deviceFingerprint: issued.deviceFingerprint };
  let intlPaired = true;
  const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/workbuddy-intl')) {
      if (init?.method === 'DELETE') intlPaired = false;
      return Response.json({ ...(intlPaired ? paired : disabled), member: 'workbuddy-intl' });
    }
    return Response.json(paired);
  });
  const adapter = new HttpHubAdapter('http://127.0.0.1:4321');
  render(panel(adapter.workBuddyPairing, project, adapter.workBuddyIntlPairing));
  const domestic = await screen.findByRole('button', { name: /国内版.*已配对/ });
  const international = await screen.findByRole('button', { name: /国际版.*已配对/ });
  fireEvent.click(international);
  const section = within(international.closest('section')!);
  expect(section.getByText(/手动连接的设备由该设备上的桥处理/)).toBeInTheDocument();
  fireEvent.click(section.getByRole('button', { name: '撤销本项目配对' }));
  await screen.findByRole('button', { name: /国际版.*未启用/ });
  expect(domestic).toHaveTextContent('已配对');
  expect(calls.mock.calls.filter(([,init]) => init?.method === 'DELETE').map(([url]) => String(url)))
    .toEqual(['http://127.0.0.1:4321/api/v1/projects/paper/workbuddy-intl']);
});

it('国际版在同一项目关联选择连接本机，使用正确版本并避免接管已有设备', async () => {
  const deviceFingerprint = invitation().deviceFingerprint;
  const available = { ...disabled, localDeviceAvailable: true };
  const paired = { available: true, enabled: true, state: 'paired', localDeviceAvailable: true, deviceFingerprint };
  const calls = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).endsWith('/workbuddy-intl')) return init?.method === 'POST'
      ? Response.json({ error: '已有其他设备配对。' }, { status: 409 }) : Response.json(paired);
    if (init?.method === 'POST') {
      expect(JSON.parse(String(init.body))).toEqual({ action: 'connect_local' });
      return Response.json({ ...paired, managedHere: true, member: 'workbuddy-intl' });
    }
    return Response.json({ ...available, member: 'workbuddy-intl' });
  });
  const adapter = new HttpHubAdapter('http://127.0.0.1:4321');
  render(panel(adapter.workBuddyPairing, project, adapter.workBuddyIntlPairing));
  expect(await screen.findByRole('button', { name: /国内版.*已配对/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '连接本机WorkBuddy（国内版）' })).not.toBeInTheDocument();
  const connect = await screen.findByRole('button', { name: '连接本机WorkBuddy AI（国际版）' });
  fireEvent.click(connect);
  expect(await screen.findByRole('button', { name: /国际版.*已连接本机/ })).toBeInTheDocument();
  expect(calls.mock.calls.filter(([,init]) => init?.method === 'POST').map(([url]) => String(url)))
    .toEqual(['http://127.0.0.1:4321/api/v1/projects/paper/workbuddy-intl']);
  fireEvent.click(screen.getByRole('button', { name: '启用WorkBuddy（国内版）的本机托管' }));
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /国内版.*已配对/ })).toBeInTheDocument();
});
