import type { DirectoryPickResult } from '../types/hub';

export interface DesktopAppStatus {
  appVersion: string;
  hubOrigin: string | null;
  hubStatus: 'starting' | 'running' | 'stopped' | 'error';
  hubVersion?: string | null;
  hubMode: 'demo' | 'hub';
  dbPath: string | null;
  logDir: string | null;
  lastError: string | null;
}

export interface OurFutureDesktopApi {
  readonly isDesktop: true;
  readonly platform: string;
  getAppStatus(): Promise<DesktopAppStatus>;
  pickDirectory(
    initialPath?: string,
  ): Promise<{ cancelled: boolean; path?: string }>;
  openPathInExplorer(
    targetPath: string,
  ): Promise<{ ok: boolean; error?: string }>;
  notify(payload: DesktopNotificationTarget & { title: string; body: string }): Promise<{ shown: boolean }>;
  restartHub(): Promise<{ ok: boolean; hubOrigin?: string; error?: string }>;
  openLogsFolder(): Promise<{ ok: boolean }>;
  quitApp(): Promise<void>;
  onFocusTask(listener: (payload: DesktopNotificationTarget) => void): () => void;
}

interface DesktopNotificationTarget {
  projectId?: string;
  taskId?: string;
  openApprovals?: boolean;
}

declare global {
  interface Window {
    ourFutureDesktop?: OurFutureDesktopApi;
  }
}

export function getDesktopBridge(): OurFutureDesktopApi | null {
  if (typeof window === 'undefined') return null;
  const api = window.ourFutureDesktop;
  if (!api || api.isDesktop !== true) return null;
  return api;
}

export function isDesktopApp(): boolean {
  return getDesktopBridge() !== null;
}

export async function pickDirectoryViaDesktop(
  initialPath?: string,
): Promise<DirectoryPickResult | null> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.pickDirectory !== 'function') {
    return null;
  }
  const result = await bridge.pickDirectory(initialPath);
  if (!result || result.cancelled || !result.path) {
    return { cancelled: true, source: 'desktop_app' };
  }
  return {
    cancelled: false,
    path: result.path,
    isPartialBrowserPath: false,
    source: 'desktop_app',
  };
}

export async function openDirectoryInExplorer(
  targetPath: string,
): Promise<{ ok: boolean; error?: string }> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.openPathInExplorer !== 'function') {
    return { ok: false, error: '当前运行在普通浏览器中，无法直接打开本地资源管理器。' };
  }
  return await bridge.openPathInExplorer(targetPath);
}

export async function sendDesktopNotification(payload: DesktopNotificationTarget & { title: string; body: string }): Promise<boolean> {
  const bridge = getDesktopBridge();
  if (!bridge || typeof bridge.notify !== 'function') return false;
  try {
    const res = await bridge.notify(payload);
    return Boolean(res?.shown);
  } catch {
    return false;
  }
}
