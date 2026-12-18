import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';
import './WorkbenchDialog.css';

interface Props {
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  onClose: () => void;
  closeLabel?: string;
  busy?: boolean;
  wide?: boolean;
  children: ReactNode;
}

// 放在浏览器顶层，仍然沿用原组件的表单、草稿和项目作用域。
export function WorkbenchDialog({ title, subtitle, icon: Icon, onClose, closeLabel = '关闭', busy, wide, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    const first = dialog.querySelector<HTMLElement>('[data-dialog-focus]:enabled')
      ?? dialog.querySelector<HTMLButtonElement>('.wb-dialog-close:enabled');
    first?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close?.();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} className="wb-dialog" data-wide={!!wide} aria-labelledby={titleId} aria-modal="true"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented) {
          event.preventDefault();
          if (!busy) onClose();
        }
      }}>
      <header className="wb-dialog-top">
        <span className="wb-dialog-symbol"><Icon size={20} aria-hidden="true" /></span>
        <div>
          <h2 id={titleId}>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button className="wb-dialog-close" type="button" aria-label={closeLabel} title={closeLabel}
          disabled={busy} onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </header>
      <div className="wb-dialog-body">{children}</div>
    </dialog>
  );
}
