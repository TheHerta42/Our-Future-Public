import { useCallback, useEffect, useRef, useState } from 'react';
import type { GeminiAccountSlotStatus, GeminiAccountsApi, GeminiAccountsSnapshot } from '../api/geminiAccounts';
import type { GeminiSlot } from '../api/geminiAssistant';

interface GeminiAccountsPanelProps {
  api: GeminiAccountsApi;
  onChanged?: () => void;
}

function describeAccount(account: GeminiAccountSlotStatus): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (account.authStatus === 'authenticated') {
    if (account.email) {
      const displayName =
        account.accountName && account.accountName.toLowerCase() !== account.email.toLowerCase()
          ? `${account.accountName} (${account.email})`
          : account.email;
      return { text: displayName, tone: 'ok' };
    }
    return { text: '已登录 Google', tone: 'ok' };
  }
  if (account.authStatus === 'login_required') {
    return { text: '未登录 Google', tone: 'warn' };
  }
  if (account.authStatus === 'no_gemini_tab') {
    return { text: '浏览器已开，未打开 Gemini 页', tone: 'muted' };
  }
  if (account.authStatus === 'offline') {
    return {
      text: account.canAutoLaunch ? '未启动（派单时自动拉起）' : '未启动',
      tone: 'muted',
    };
  }
  return { text: '状态检测中 / 请稍后刷新', tone: 'muted' };
}

export function GeminiAccountsPanel({ api, onChanged }: GeminiAccountsPanelProps) {
  const [snapshot, setSnapshot] = useState<GeminiAccountsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const mutationRef = useRef(false);

  const refresh = useCallback(async () => {
    if (mutationRef.current) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    try {
      const next = await api.status(controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(next);
      setError(null);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : '暂时无法读取云端账号状态。');
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [api]);

  useEffect(() => {
    void refresh();
    return () => requestRef.current?.abort();
  }, [refresh]);

  async function runAction(kind: 'switch' | 'open', slot: GeminiSlot) {
    if (mutationRef.current) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    mutationRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = kind === 'switch'
        ? await api.switchSlot(slot, controller.signal)
        : await api.openBrowser(slot, controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(next);
      onChanged?.();
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof Error ? cause.message : '更新云端账号状态失败。');
      }
    } finally {
      mutationRef.current = false;
      if (requestRef.current === controller) requestRef.current = null;
      setSaving(false);
    }
  }

  return (
    <section className="gemini-accounts-panel" aria-label="Gemini账号状态">
      <div className="gemini-accounts-head">
        <span>专用浏览器账号</span>
        <button
          type="button"
          className="ghost-mini-btn"
          disabled={loading || saving}
          onClick={() => void refresh()}
        >
          {loading ? '检测中…' : '刷新账号'}
        </button>
      </div>

      {error && (
        <div className="inline-alert inline-alert-error" role="alert">
          {error}
        </div>
      )}

      {snapshot && (
        <ul className="gemini-accounts-list" role="list">
          {snapshot.accounts.map((account) => {
            const desc = describeAccount(account);
            return (
              <li
                key={account.slot}
                className={`gemini-account-item ${account.active ? 'is-active' : ''}`}
                data-gemini-slot={account.slot}
              >
                <div className="gemini-account-row-top">
                  <strong>
                    {account.label} ({account.port})
                  </strong>
                  {account.busy!==undefined && <span className="gemini-account-default-tag">{account.pendingCheck?'上轮待核对':account.busy?'接单中':'空闲'}</span>}
                  {account.active && <span className="gemini-account-default-tag">当前默认</span>}
                </div>
                <div className={`gemini-account-identity tone-${desc.tone}`}>{desc.text}</div>
                <div className="gemini-account-actions">
                  {!account.active && (
                    <button
                      type="button"
                      className="ghost-mini-btn"
                      disabled={saving || (snapshot.busy && (account.busy!==false || !snapshot.accounts.some(a=>a.pendingCheck)))}
                      onClick={() => void runAction('switch', account.slot)}
                    >
                      设为默认
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost-mini-btn"
                    disabled={saving}
                    onClick={() => void runAction('open', account.slot)}
                  >
                    打开窗口
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="gemini-accounts-note">
        Edge 与 Chrome 可分别接单。请在两边确认默认账号，同一浏览器内的交办按顺序执行。
      </p>
    </section>
  );
}
