import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  FileText,
  X,
} from 'lucide-react';
import {
  getMemberProfile,
  getTimelineStatusLabel,
} from '../constants/members';
import type { MemberId, PublicTimelineEvent } from '../types/hub';
import { MemberBadge, MemberEmblem } from './MemberBadge';

interface MessageDetailModalProps {
  event: PublicTimelineEvent | null;
  jumpTargetMember?: MemberId | null;
  onClose: () => void;
  onOpenInbox?: (member: MemberId, handoffId: string) => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function MessageDetailModal({
  event,
  jumpTargetMember,
  onClose,
  onOpenInbox,
}: MessageDetailModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    setCopyState('idle');
    if (!event) return;
    closeButtonRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        const modal = modalRef.current;
        if (!modal) return;
        const focusables = Array.from(
          modal.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.tabIndex !== -1);
        if (focusables.length === 0) {
          e.preventDefault();
          modal.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !modal.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !modal.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [event, onClose]);

  if (!event) return null;

  const profile = getMemberProfile(event.sender);
  const inboxLabel = jumpTargetMember === 'user'
    ? '查看我的收件箱'
    : jumpTargetMember && `查看${getMemberProfile(jumpTargetMember).name}收件箱详情`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(event.summary);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={modalRef}
        className="arch-modal message-detail-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="msg-detail-modal-title"
        data-testid="message-detail-modal"
        tabIndex={-1}
      >
        <div className="modal-header">
          <div className="modal-title-group">
            <span className={`row-seal ${profile.accentClass}`}>
              <MemberEmblem memberId={event.sender} />
            </span>
            <div>
              <h3 id="msg-detail-modal-title">
                {profile.name} 的完整消息（{event.summary.length} 字）
              </h3>
              <span className="modal-subtitle">
                {profile.engineLabel} · {event.createdAt}
                {event.inputVersion ? ` · 版本 ${event.inputVersion}` : ''}
                {event.handoffId ? ` · 交接 ${event.handoffId}` : ''}
              </span>
            </div>
          </div>

          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭消息全文窗口"
          >
            <X size={15} />
            <span>关闭</span>
          </button>
        </div>

        <div className="modal-body">
          <div className="msg-modal-meta-bar">
            <MemberBadge memberId={event.sender} showEngine size="sm" />
            {event.recipient && (
              <span className="row-route">
                <ArrowRight size={12} aria-hidden="true" />
                <MemberBadge memberId={event.recipient} size="sm" />
              </span>
            )}
            <span className={`status-pill status-${event.status}`}>
              {getTimelineStatusLabel(event.status)}
            </span>
            <button
              type="button"
              className="subtle-button msg-copy-btn"
              onClick={() => void handleCopy()}
            >
              {copyState === 'copied' ? (
                <>
                  <Check size={13} aria-hidden="true" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy size={13} aria-hidden="true" />
                  <span>复制全文</span>
                </>
              )}
            </button>
            {event.handoffId && jumpTargetMember && inboxLabel && onOpenInbox && (
              <button
                type="button"
                className="icon-button"
                aria-label={inboxLabel}
                title={inboxLabel}
                onClick={() => {
                  onClose();
                  onOpenInbox(jumpTargetMember, event.handoffId!);
                }}
              >
                <ArrowUpRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
          {copyState === 'failed' && <span role="status">复制未成功，可选中下方正文后复制。</span>}

          <div
            className="msg-modal-content"
            data-testid="message-detail-content"
          >
            {event.summary}
          </div>

          {event.collapsibleNote && (
            <div className="msg-modal-note">
              <div className="detail-section-label">
                <FileText size={12} aria-hidden="true" />
                <span> 附带复核依据</span>
              </div>
              <p>{event.collapsibleNote}</p>
            </div>
          )}

        </div>
      </div>
    </div>
  );
}
