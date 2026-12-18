import type { GeminiSlot } from './geminiAssistant';

export type GeminiAccountAuthStatus =
  | 'authenticated'
  | 'login_required'
  | 'no_gemini_tab'
  | 'offline'
  | 'unknown';

export interface GeminiAccountSlotStatus {
  slot: GeminiSlot;
  label: string;
  port: number;
  active: boolean;
  busy?: boolean;
  pendingCheck?:boolean;
  reachable: boolean;
  browser: string | null;
  authStatus: GeminiAccountAuthStatus;
  email: string | null;
  accountName: string | null;
  canAutoLaunch: boolean;
}

export interface GeminiAccountsSnapshot {
  activeSlot: GeminiSlot;
  busy: boolean;
  autoLaunch: boolean;
  accounts: GeminiAccountSlotStatus[];
}

export interface GeminiAccountsApi {
  status(signal?: AbortSignal): Promise<GeminiAccountsSnapshot>;
  switchSlot(slot: GeminiSlot, signal?: AbortSignal): Promise<GeminiAccountsSnapshot>;
  openBrowser(slot: GeminiSlot, signal?: AbortSignal): Promise<GeminiAccountsSnapshot>;
}

const VALID_AUTH_STATUSES = new Set<GeminiAccountAuthStatus>([
  'authenticated',
  'login_required',
  'no_gemini_tab',
  'offline',
  'unknown',
]);

export function readGeminiAccountsSnapshot(raw: unknown): GeminiAccountsSnapshot {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gemini账号状态格式无效。');
  }
  const data = raw as Record<string, unknown>;
  if ((data.activeSlot !== 'edge' && data.activeSlot !== 'chrome') || !Array.isArray(data.accounts)) {
    throw new Error('Gemini账号状态格式无效。');
  }

  const accounts: GeminiAccountSlotStatus[] = data.accounts.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Gemini账号条目无效。');
    }
    const row = item as Record<string, unknown>;
    if ((row.slot !== 'edge' && row.slot !== 'chrome') || typeof row.port !== 'number') {
      throw new Error('Gemini账号槽位无效。');
    }
    const authStatus = VALID_AUTH_STATUSES.has(row.authStatus as GeminiAccountAuthStatus)
      ? (row.authStatus as GeminiAccountAuthStatus)
      : 'unknown';
    return {
      slot: row.slot,
      label: typeof row.label === 'string' ? row.label : row.slot === 'chrome' ? '账号二 · Chrome' : '账号一 · Edge',
      port: row.port,
      active: row.active === true,
      ...(typeof row.busy==='boolean' && {busy:row.busy}),
      ...(row.pendingCheck===true && {pendingCheck:true}),
      reachable: row.reachable === true,
      browser: typeof row.browser === 'string' ? row.browser : null,
      authStatus,
      email: typeof row.email === 'string' ? row.email : null,
      accountName: typeof row.accountName === 'string' ? row.accountName : null,
      canAutoLaunch: row.canAutoLaunch === true,
    };
  });

  return {
    activeSlot: data.activeSlot,
    busy: data.busy === true,
    autoLaunch: data.autoLaunch === true,
    accounts,
  };
}
