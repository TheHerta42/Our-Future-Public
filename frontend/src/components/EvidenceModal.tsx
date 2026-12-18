import { useLayoutEffect, useRef } from 'react';
import {
  AlertTriangle,
  Download,
  FileText,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { EvidenceViewerState } from '../hooks/useConsoleState';
import type { EvidenceRef } from '../types/hub';
import { ReceiptDocument, receiptFileFormat } from './ReceiptDocument';

interface EvidenceModalProps {
  viewer: EvidenceViewerState;
  onClose: () => void;
  onRetry: (evidenceRef: EvidenceRef) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function EvidenceModal({
  viewer,
  onClose,
  onRetry,
}: EvidenceModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    if (!viewer.isOpen) return;
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.key === 'Tab') {
        const modal = modalRef.current;
        if (!modal) return;
        const focusables = Array.from(
          modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.tabIndex !== -1);

        if (focusables.length === 0) {
          event.preventDefault();
          modal.focus();
          return;
        }
        if (focusables.length === 1) {
          event.preventDefault();
          focusables[0].focus();
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || active === first || !modal.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !modal.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [viewer.isOpen, onClose]);

  if (!viewer.isOpen || !viewer.evidenceRef) {
    return null;
  }
  const documentFormat = viewer.payload && receiptFileFormat(viewer.payload.name, viewer.payload.mimeType);

  return (
    <div
      className="modal-backdrop evidence-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={modalRef}
        className="evidence-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="evidence-modal-title"
        tabIndex={-1}
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <FileText size={18} aria-hidden="true" />
            <div>
              <h3 id="evidence-modal-title">{viewer.evidenceRef.name}</h3>
              <span className="modal-subtitle" title={viewer.evidenceRef.authorizedEndpoint}>
                证据预览{viewer.evidenceRef.version ? ' · ' + viewer.evidenceRef.version : ''}
              </span>
            </div>
          </div>

          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭证据预览并返回"
          >
            <X size={16} />
            <span>返回</span>
          </button>
        </div>

        <div className="modal-body">
          {viewer.loading ? (
            <div className="loading-stack" role="status" aria-live="polite">
              <div className="skeleton-line" />
              <div className="skeleton-card" />
              <span className="loading-caption">
                正在通过后端授权入口获取证据快照…
              </span>
            </div>
          ) : viewer.error ? (
            <div className="evidence-error-box" role="alert">
              <AlertTriangle size={22} aria-hidden="true" />
              <div>
                <strong>证据暂不可用</strong>
                <p>{viewer.error}</p>
                <div className="modal-actions-row">
                  <button
                    type="button"
                    className="subtle-button"
                    onClick={() => onRetry(viewer.evidenceRef!)}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    <span>重新尝试获取</span>
                  </button>
                  <button
                    type="button"
                    className="primary-button"
                    onClick={onClose}
                  >
                    关闭预览
                  </button>
                </div>
              </div>
            </div>
          ) : viewer.payload ? (
            <>
              <div className="evidence-meta-strip">
                <span className="evidence-auth-pill">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>后端已授权只读</span>
                </span>
                <span>{viewer.payload.lineCount} 行</span>
                <time title={viewer.payload.fetchedAt} dateTime={viewer.payload.fetchedAt}>
                  {Number.isFinite(Date.parse(viewer.payload.fetchedAt)) ?
                    new Date(viewer.payload.fetchedAt).toLocaleString('zh-CN',{hour12:false}) : viewer.payload.fetchedAt} 读取
                </time>
                {viewer.payload.downloadEndpoint && (
                  <a
                    className="evidence-download-link"
                    href={viewer.payload.downloadEndpoint}
                    download={viewer.payload.name}
                  >
                    <Download size={13} aria-hidden="true" />
                    <span>下载原文件</span>
                  </a>
                )}
              </div>

              {viewer.payload.sha256 && (
                <details className="evidence-sha-bar">
                  <summary>SHA-256 校验值与来源</summary>
                  <code>{viewer.payload.sha256}</code>
                  {viewer.evidenceRef.authorizedEndpoint && <code>{viewer.evidenceRef.authorizedEndpoint}</code>}
                </details>
              )}

              {documentFormat ? (
                <div data-testid="evidence-content-preview">
                  <ReceiptDocument text={viewer.payload.contentPreview} format={documentFormat} />
                </div>
              ) : <pre
                className="evidence-code-preview"
                data-testid="evidence-content-preview"
              >
                {viewer.payload.contentPreview}
              </pre>}

              {viewer.payload.note && (
                <p className="evidence-footnote">{viewer.payload.note}</p>
              )}

              <div className="modal-footer-actions">
                <button
                  type="button"
                  className="subtle-button"
                  onClick={() => onRetry(viewer.evidenceRef!)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>重新核对快照</span>
                </button>
                <button
                  type="button"
                  className="ink-button"
                  onClick={onClose}
                >
                  关闭预览
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
