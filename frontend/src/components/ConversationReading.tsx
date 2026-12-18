import { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, Check, Copy, Quote, Search, X, SlidersHorizontal, MessagesSquare, Inbox } from 'lucide-react';
import type { PublicTimelineEvent } from '../types/hub';
import { getMemberProfile } from '../constants/members';
import { formatInboxTime } from '../lib/inboxTime';
import { ReceiptDocument } from './ReceiptDocument';

type Filter = 'all' | 'dialogue' | 'receipts' | 'saved';
const views = [['all','全部'], ['dialogue','对话'], ['receipts','回执'], ['saved','收藏']] as const;
const densityKey = 'workbench.reading.compact';
const markers = (scope: string) => 'workbench.saved.v1.' + scope;
function load(scope: string): Set<string> {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(markers(scope)) || '[]');
    if (Array.isArray(list)) return new Set(list.filter(id => typeof id === 'string'));
  } catch { /* keep the session usable even when storage is disabled */ }
  return new Set();
}

export function useConversation(scope: string, events: (PublicTimelineEvent & { historicalDispatch?: boolean })[]) {
  const [saved, setSaved] = useState(() => ({ scope, ids: load(scope) }));
  const ids = useMemo(() => saved.scope === scope ? saved.ids : load(scope), [saved, scope]);
  const [view, setView] = useState<Filter>('all');
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [compact, setCompact] = useState(() => {
    try { return localStorage.getItem(densityKey) === 'true'; } catch { return false; }
  });
  const [temporary, setTemporary] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  function toggle(id: string) {
    const next = new Set(ids);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSaved({ scope, ids: next });
    try { localStorage.setItem(markers(scope), JSON.stringify([...next])); } catch { setTemporary(true); }
  }
  function clear() { setView('all'); setQuery(''); setSearch(false); }
  useEffect(() => { clear(); setTemporary(false); }, [scope]);
  useEffect(() => {
    const open = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.key.toLowerCase() !== 'f' ||
          e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      if (!document.querySelector('.conversation-tools')) return;
      e.preventDefault(); setSearch(true); input.current?.focus();
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, []);
  useEffect(() => { if (search) input.current?.focus(); }, [search]);
  const term = query.trim().toLocaleLowerCase();
  const filtered = useMemo(() => events.filter(event => {
    if (view === 'dialogue' && (event.historicalDispatch || event.eventType === 'status' || event.eventType === 'receipt')) return false;
    if (view === 'receipts' && event.eventType !== 'receipt') return false;
    if (view === 'saved' && !ids.has(event.eventId)) return false;
    if (!term) return true;
    return [getMemberProfile(event.sender).name, event.summary, event.activityDetail,
      event.recipient && getMemberProfile(event.recipient).name].some(value => value?.toLocaleLowerCase().includes(term));
  }), [events, view, ids, term]);
  function setDensity(next: boolean) {
    setCompact(next);
    try { localStorage.setItem(densityKey, String(next)); } catch { /* tab only */ }
  }
  return { view, setView, ids, toggle, compact, setDensity, query, setQuery, search, setSearch, input,
    clear, temporary, filtered, active: Boolean(term || view !== 'all'), filterKey: JSON.stringify([scope, term, view]) };
}

export function ConversationTools({ reading, children }: { reading: ReturnType<typeof useConversation>; children: React.ReactNode }) {
  const r = reading;
  const settings = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      if (settings.current && !settings.current.contains(e.target as Node)) settings.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('focusin', close); };
  }, []);
  return <div className="conversation-tools">
    <div className="reading-tabs" role="group" aria-label="消息筛选">
      {views.map(([id, name]) => <button key={id} type="button" onClick={() => r.setView(id)}
        aria-pressed={r.view === id} title={id === 'dialogue' ? '只看对话，略去状态和回执' : name}>
        {id === 'dialogue' && <MessagesSquare size={14} />}{id === 'receipts' && <Inbox size={14} />}
        {id === 'saved' && <Bookmark size={14} />}{name}</button>)}
    </div>
    <button type="button" className="read-icon" aria-label="搜索当前事项消息" title="搜索当前事项消息 (Ctrl+Shift+F)"
      aria-expanded={r.search} onClick={() => { r.setSearch(!r.search); r.setQuery(''); }}><Search size={16}/></button>
    <details ref={settings} className="reading-settings" onKeyDown={e => {
      if (e.key === 'Escape' && settings.current) { settings.current.open = false; settings.current.querySelector('summary')?.focus(); }
    }}>
      <summary className="read-icon" aria-label="阅读设置" title="阅读设置"><SlidersHorizontal size={16}/></summary>
      <div className="reading-options">
        <strong>消息间距</strong>
        <div className="reading-density">{['舒展', '紧凑'].map((name, i) => <button type="button" key={name}
          aria-pressed={i === Number(r.compact)} onClick={() => r.setDensity(Boolean(i))}>{name}</button>)}</div>
        <strong>长消息预览</strong>{children}
      </div>
    </details>
    {r.search && <div className="reading-search">
      <Search size={15}/><input type="search" ref={r.input} aria-label="搜索消息或发言人" placeholder="搜索消息或发言人"
        value={r.query} onChange={e => r.setQuery(e.target.value)} onKeyDown={e => {
          if (e.key === 'Escape' && !e.nativeEvent.isComposing) { r.setQuery(''); r.setSearch(false); }
        }}/>
      <span role="status">{r.filtered.length} 条</span>
      <button type="button" aria-label="关闭消息搜索" onClick={() => {r.setQuery(''); r.setSearch(false);}}><X size={16}/></button>
    </div>}
    {r.temporary && <small role="status">当前浏览器禁止存储，收藏仅本次有效</small>}
  </div>;
}

export function MessageActions({ event, saved, toggle, quote, locate }: {
  event: PublicTimelineEvent; saved: boolean; toggle: () => void; quote?: () => void; locate?: () => void;
}) {
  const [state, setState] = useState<'done' | 'failed'>();
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => setState(undefined), 2200);
    return () => clearTimeout(timer);
  }, [state]);
  return <div className="message-tools">
    {state && <span role="status">{state === 'done' ? '已复制' : '请手动选择复制'}</span>}
    {locate && <button type="button" className="locate-message" title="在全部消息中定位" onClick={locate}>看上下文</button>}
    {quote && <button type="button" aria-label="引用到输入框" title="引用到输入框" onClick={quote}><Quote size={14}/></button>}
    <button type="button" title="复制消息全文" aria-label="复制消息全文" onClick={async () => {
      try { await navigator.clipboard.writeText(event.summary); setState('done'); } catch { setState('failed'); }
    }}>{state === 'done' ? <Check size={14}/> : <Copy size={14}/>}</button>
    <button type="button" aria-pressed={saved} title={saved ? '取消收藏' : '收藏这条消息'}
      aria-label={saved ? '取消收藏' : '收藏这条消息'} onClick={toggle}><Bookmark fill={saved ? 'currentColor' : 'none'} size={14}/></button>
  </div>;
}
export function MessageBody({ text }: { text: string }) {
  return /(?:^|\n)\s*(?:#{1,6}\s|>\s|[-*+]\s|\d+[.)]\s|\x60{3}|~~~|\|.*\|)|\*\*[^*]+\*\*|\x60[^\x60]+\x60|\]\(https?:/m.test(text)
    ? <ReceiptDocument text={text} /> : <>{text}</>;
}
export const clock = (date: string) => formatInboxTime(date).match(/\b(\d\d?:\d\d)(?::\d\d)?$/)?.[1] ?? formatInboxTime(date);
export function dayKey(date: string) {
  return formatInboxTime(date).match(/^\d{4}\/\d{2}\/\d{2}/)?.[0] ?? '';
}
export function adjacent(a: PublicTimelineEvent | undefined, b: PublicTimelineEvent) {
  if (!a || a.sender !== b.sender || a.eventType !== 'message' || b.eventType !== 'message' ||
      b.capturedToGoal || b.deferredMessageId || b.workflowRequirement || b.collapsibleNote ||
      a.handoffId || b.handoffId || a.workflowStage || b.workflowStage || a.recipient !== b.recipient ||
      a.inputVersion !== b.inputVersion || a.status !== b.status || dayKey(a.createdAt) !== dayKey(b.createdAt)) return false;
  const elapsed = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return elapsed >= 0 && elapsed < 180000;
}
