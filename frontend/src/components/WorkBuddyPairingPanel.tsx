import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { getMemberProfile } from '../constants/members';
import type { WorkBuddyMember } from '../types/hub';
import type { WorkBuddyInvitation, WorkBuddyPairingApi, WorkBuddyState } from '../api/workBuddyPairing';

const publicCertificate = /^-----BEGIN CERTIFICATE-----\s+[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----$/;
const labels = { disabled: '未启用', pending: '等待设备确认', paired: '已配对' };

export function WorkBuddyPairingPanel({ api, projectId, member = 'workbuddy', compact = false }: {
  api: WorkBuddyPairingApi; projectId: string; member?: WorkBuddyMember; compact?: boolean;
}) {
  const name = getMemberProfile(member).name;
  const edition = member === 'workbuddy-intl' ? ' --edition intl' : '';
  const [view, setView] = useState<WorkBuddyState | null>(null);
  const [open, setOpen] = useState(false);
  const [certificate, setCertificate] = useState('');
  const [invitation, setInvitation] = useState<WorkBuddyInvitation | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  const mutation = useRef(false);
  const formId = useId();
  const deviceId = useId();

  const refresh = useCallback(async () => {
    if (mutation.current || (request.current && !request.current.signal.aborted)) return;
    const controller = new AbortController();
    request.current = controller;
    try {
      const next = await api.status(projectId, controller.signal);
      if (controller.signal.aborted) return;
      setView(next);
      setError('');
      setInvitation(current => next.available && next.state === 'pending' &&
        next.deviceFingerprint === current?.deviceFingerprint && next.expiresAt === current?.expiresAt ? current : null);
    } catch {
      if (!controller.signal.aborted) {
        setInvitation(null);
        setError('暂时无法读取项目配对状态。');
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [api, projectId]);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);

  const pending = view?.available && view.state === 'pending';
  const paired = view?.available && view.state === 'paired';
  const managedHere = view?.available && view.managedHere;
  const canConnectLocal = Boolean(api.connectLocal && view?.available && view.localDeviceAvailable &&
    (view.state === 'disabled' || view.state === 'paired' && !view.managedHere));
  useEffect(() => {
    if (paired !== undefined) window.dispatchEvent(new Event('workbuddy-pairing-changed'));
  }, [projectId, paired, managedHere]);
  useEffect(() => {
    if (!open || !pending) return;
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [open, pending, refresh]);

  useEffect(() => {
    if (!invitation) return;
    const timer = window.setTimeout(() => {
      setInvitation(null);
      void refresh();
    }, Math.max(0, Date.parse(invitation.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [invitation, refresh]);

  function toggle() {
    if (open) {
      request.current?.abort();
      mutation.current = false;
      setSaving(false);
      setCertificate('');
      setInvitation(null);
      setError('');
    } else {
      void refresh();
    }
    setOpen(!open);
  }

  async function change(action: 'revoke' | 'invite' | 'connect') {
    if (mutation.current || (action === 'invite' && !publicCertificate.test(certificate.trim()))) return;
    if (action === 'connect' && !canConnectLocal) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    mutation.current = true;
    setSaving(true);
    setError('');
    setInvitation(null);
    try {
      if (action === 'connect' && api.connectLocal) {
        const result = await api.connectLocal(projectId, controller.signal);
        if (!controller.signal.aborted) setView(result);
      } else if (action === 'revoke') {
        const result = await api.revoke(projectId, controller.signal);
        if (!controller.signal.aborted) setView(result);
      } else {
        const result = await api.invite(projectId, certificate.trim(), controller.signal);
        if (controller.signal.aborted) return;
        setCertificate('');
        setView({ available: true, enabled: true, state: 'pending',
          localDeviceAvailable: view?.available && view.localDeviceAvailable,
          deviceFingerprint: result.deviceFingerprint, expiresAt: result.expiresAt });
        setInvitation(result);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '更新项目配对失败。');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = false;
        setSaving(false);
      }
      if (request.current === controller) request.current = null;
    }
  }

  if (!view) return error && <p role="status">{name} · {error} <button type="button" className="ghost-mini-btn" onClick={() => void refresh()}>重试</button></p>;
  if (!view.available) return <p role="status">{name} · 本机 Hub 当前无法连接此助手。</p>;
  const validCertificate = publicCertificate.test(certificate.trim());
  return (
    <section className={compact ? 'workbuddy-pairing' : 'project-connections workbuddy-pairing'}>
      <div className="project-app-actions">
        {canConnectLocal && <button type="button" className="ghost-mini-btn is-retry" disabled={saving}
          aria-label={paired ? `启用${name}的本机托管` : `连接本机${name}`} onClick={() => void change('connect')}>
          {saving ? '连接中…' : paired ? '启用本机托管' : '连接本机'}
        </button>}
        <button type="button" className="ghost-mini-btn" aria-expanded={open} aria-controls={formId} onClick={toggle}>
          {compact ? '项目连接' : `${name} 桌面桥`} · {view.localVerified === false ? '设备待核对' : view.managedHere ? '已连接本机' : labels[view.state]}
        </button>
      </div>
      {error && <div className="inline-alert inline-alert-error" role="alert">{error}</div>}
      {open && <div id={formId} className="project-connections-body">
        {view.state === 'disabled' && <details open={!view.localDeviceAvailable || undefined}>
          <summary>手动连接设备</summary>
          <label htmlFor={deviceId}>设备公开证书（PEM）</label>
          <p>运行 <code>workbuddy-bridge.exe device{edition}</code>，打开输出路径中的 <code>device-cert.pem</code>，粘贴完整证书。</p>
          <textarea id={deviceId} value={certificate} maxLength={16384} disabled={saving} rows={4}
            autoComplete="off" spellCheck={false} onChange={event => setCertificate(event.target.value)} />
          {certificate.trim() && !validCertificate && <p>请只粘贴完整的 BEGIN CERTIFICATE 至 END CERTIFICATE 段。</p>}
          <button type="button" className="ink-button" disabled={!validCertificate || saving} onClick={() => void change('invite')}>
            为此项目启用并生成配对码
          </button>
        </details>}
        {view.deviceFingerprint && <p>设备指纹 <code>{view.deviceFingerprint}</code></p>}
        {invitation && Date.parse(invitation.expiresAt) > Date.now() && <>
          <p>核对设备指纹后，运行 <code>workbuddy-bridge.exe pair{edition}</code>，按提示输入以下信息。</p>
          <p>Hub 地址 <code>{invitation.origin}</code></p>
          <p>Hub 指纹 <code>{invitation.hubFingerprint}</code></p>
          <p>一次性配对码 <code>{invitation.pairingCode}</code></p>
          <p>有效至 <time dateTime={invitation.expiresAt}>{new Date(invitation.expiresAt).toLocaleTimeString()}</time>。关闭面板后隐藏。</p>
        </>}
        {view.state === 'pending' && !invitation && <p>已有待确认邀请。若需要新配对码，请先撤销本项目邀请。</p>}
        {view.state === 'paired' && <p>{view.localVerified === false
          ? '项目保存了配对，本机设备未通过验证。请进入中转站核对设备或换绑本机。'
          : view.managedHere
          ? '此电脑自动领取交办。新事项请在对应客户端打开可见的空白会话；继续原事项时请打开原会话。'
          : '已连接设备。手动连接的设备由该设备上的桥处理交办。'}</p>}
        <div className="project-app-actions">
          <button type="button" className="ghost-mini-btn" disabled={saving} onClick={() => void refresh()}>刷新配对状态</button>
          {view.enabled && <button type="button" className="ghost-mini-btn" disabled={saving} onClick={() => void change('revoke')}>
            {view.state === 'pending' ? '撤销本项目邀请' : '撤销本项目配对'}
          </button>}
        </div>
      </div>}
    </section>
  );
}
