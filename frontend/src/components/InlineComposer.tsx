import {
  useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type RefObject, type ReactNode,
} from 'react';
import { Pin, PinOff, X } from 'lucide-react';
import { detectLeadingMention } from '../api/hubAdapter';
import { conversationRoute, mentionQuery } from '../lib/conversationRoute';
import { ASSISTANT_ROSTER, MEMBER_PROFILES } from '../constants/members';
import type { AssistantMemberId } from '../types/hub';
import './inlineComposer.css';

const extraAliases: Partial<Record<AssistantMemberId, string[]>> = {
  workbuddy: ['国内版'],
  'workbuddy-intl': ['国际版'],
};

function candidates(text: string) {
  const active = mentionQuery(text);
  if (!active) return [];
  return ASSISTANT_ROSTER.filter(id => !active.members.includes(id) && id!==active.reviewer &&
    [id, MEMBER_PROFILES[id].name, ...(extraAliases[id] ?? [])].some(name => name.toLowerCase().startsWith(active.query)));
}

export function messageWithoutAddress(text: string) {
  return mentionQuery(text) ? '' : conversationRoute(text).body;
}

interface Props {
  summary?:ReactNode;
  solo?:boolean;
  grouped?: boolean;
  free?: boolean;
  pinned?:AssistantMemberId;
  onTogglePin?:(member:AssistantMemberId)=>void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  disabled: boolean;
  sending: boolean;
  direct: AssistantMemberId | null;
  blocked: boolean;
  members?: readonly AssistantMemberId[];
  onChange: (draft: string) => void;
  onSelect: (id: AssistantMemberId) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  children: ReactNode;
}

export function InlineComposer({ summary,solo,grouped, free, pinned, onTogglePin, inputRef, draft, disabled, sending, direct, blocked, members, onChange, onSelect, onKeyDown, children }: Props) {
  const menuId = useId();
  const hintId = useId();
  const [focused, setFocused] = useState(false);
  const [choice, setChoice] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const options = focused && !disabled && !composing && dismissed !== draft ? candidates(draft).filter(id => !members || members.includes(id)) : [];
  const active = choice < options.length ? choice : 0;
  const addressed = detectLeadingMention(draft);
  const body = messageWithoutAddress(draft);
  const incomplete = !!draft.trim() && !body.trim();
  const anotherMention = direct && body.split(/(?=@)/).some(part => detectLeadingMention(part));
  const showRoute = !!addressed && !blocked && !grouped;
  const hasMenu = Boolean(options.length);

  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    function resize() {
      if (!field) return;
      field.style.height = 'auto';
      field.style.height = field.scrollHeight + 'px';
    }
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!field || field.clientWidth === width) return;
      width = field.clientWidth;
      resize();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft, inputRef]);

  useLayoutEffect(() => {
    if (hasMenu) document.getElementById(menuId + active)?.scrollIntoView?.({ block: 'nearest' });
  }, [active, hasMenu, menuId]);

  function select(member: AssistantMemberId) {
    setChoice(0);
    onSelect(member);
  }

  function keyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (disabled || composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (hasMenu && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setChoice((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        select(options[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        setDismissed(draft);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && incomplete) {
      e.preventDefault();
      return;
    }
    onKeyDown(e);
  }

  return <div className="composer-grid">
    <div className="composer-field">
      {hasMenu && <div className="composer-suggestions" id={menuId} role="listbox" aria-label="点名助手">
        {options.map((id, index) => <div id={menuId + index} key={id} role="option" aria-selected={index === active}
          onMouseDown={e => e.preventDefault()} onClick={() => select(id)}>
          <strong>{MEMBER_PROFILES[id].name}</strong><span>{MEMBER_PROFILES[id].engineLabel}</span>
        </div>)}
        <div className="composer-menu-hint">↑ ↓ 切换　回车选中　Esc 关闭</div>
      </div>}
      <textarea
        ref={inputRef} rows={1} value={draft} disabled={disabled && !sending}
        readOnly={sending} aria-busy={sending}
        onChange={e => { if (!disabled) { setChoice(0); setDismissed(null); onChange(e.target.value); } }}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onCompositionStart={() => { composingRef.current = true; setComposing(true); }}
        onCompositionEnd={() => { composingRef.current = false; setComposing(false); }}
        onKeyDown={keyDown}
        placeholder={disabled ? '当前无法发言' : solo?'本事项独立完成 · @ 一位助手，未点名只留言': free?'@ 一位助手说目标，或连续 @ 分工。未点名只留言':'写消息，输入 @ 选择助手'}
        title="回车发送，Shift + Enter 换行"
        aria-label="在公开群发言" aria-autocomplete="list"
        aria-describedby={showRoute ? hintId : undefined}
        aria-controls={hasMenu ? menuId : undefined}
        aria-activedescendant={hasMenu ? menuId + active : undefined}
      />
      {addressed && !grouped && <div className="composer-route">
        <button type="button" onClick={() => { onChange(messageWithoutAddress(draft)); inputRef.current?.focus(); }}
          disabled={disabled} aria-label="取消点名，保留正文" title="取消点名，保留正文">
          {MEMBER_PROFILES[addressed].name} <X size={12} aria-hidden="true" />
        </button>
        {direct && onTogglePin && <button type="button" disabled={disabled} aria-pressed={pinned===direct}
          title="在当前事项发送后保留点名，删除点名即取消" onClick={()=>onTogglePin(direct)}>
          {pinned===direct?<><PinOff size={12}/>已固定</>:<><Pin size={12}/>固定点名</>}
        </button>}
        {showRoute && <span id={hintId} aria-live="polite">
          {sending ? '发送中…' : summary || (incomplete ? '继续输入正文' : anotherMention
            ? free?'由首位助手根据正文安排协作':'正文中的 @ 仅作说明。多人请在开头连续点名' : direct ? '回车将直接派发' : '回车只发群消息，不会派发')}
        </span>}
      </div>}
    </div>
    {children}
  </div>;
}
