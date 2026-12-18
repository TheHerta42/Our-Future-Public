import type { ComposerScopeState } from '../hooks/useConsoleState';

const STORE = 'our_future:plain-composer:v1';
const MAX_CHARS = 16000;
const MAX_DRAFTS = 30;

// Unsent text only, never a second request queue. A tab may leave for /chat.html at
// any moment, including while a dispatch is awaiting acknowledgement.
function mayStore(text: string) {
  return text.length <= MAX_CHARS && text.trim().length > 0 &&
    !/^\s*\/云端文件交办/.test(text) &&
    !/(?:\b(?:bearer\s+|(?:sk|ghp|github_pat|xox[baprs])[-_])[\w-]{8,}|PRIVATE KEY|(?:passw(?:or)?d|secret|token|api[-_ ]?key|密码|密钥|口令|验证码)\s*[=:：\s])/i.test(text);
}

export type Draft = Pick<ComposerScopeState, 'draft' | 'captureToGoal'>;
export function recoverable(state:ComposerScopeState | undefined): Draft | undefined {
  if (!state || state.addressOnly || state.sending || state.pendingRequest || state.uncertain || state.error ||
      state.attachments?.files.length || !mayStore(state.draft)) return;
  return {draft:state.draft, captureToGoal:state.captureToGoal};
}
export function acceptable(value:unknown): value is Draft {
  if (!value || typeof value !== 'object') return false;
  const d=value as Partial<Draft>;
  return typeof d.draft==='string' && mayStore(d.draft) && typeof d.captureToGoal==='boolean';
}
// Only opaque identifiers persist across new tabs. No server URL, conversation or draft.
const LOCATION='our_future:same-origin:location:v1';
function validId(value:unknown):value is string {
  return typeof value==='string' && /^[\w.-]{1,160}$/.test(value);
}
export function rememberLocation(projectId:string,taskId:string) {
  if (validId(projectId) && validId(taskId))
    try {localStorage.setItem(LOCATION,JSON.stringify([projectId,taskId]));} catch { /* private mode */ }
}
export function lastLocation(){
  try {
    const pair:unknown=JSON.parse(localStorage.getItem(LOCATION) || 'null');
    if (Array.isArray(pair) && pair.length===2 && pair.every(validId))
      return {sourceMode:'hub' as const,hubUrl:'',projectId:pair[0] as string,taskId:pair[1] as string};
  } catch { /* corrupt data is ignored */ }
  return null;
}
function readEntries() {
  const items: [string, Draft][] = [];
  const raw: unknown = JSON.parse(sessionStorage.getItem(STORE) || '[]');
  if (Array.isArray(raw)) for (const entry of raw.slice(-MAX_DRAFTS)) {
    if (!Array.isArray(entry)) continue;
    const [scope, saved] = entry;
    if (typeof scope !== 'string' || !/^(demo|hub)::/.test(scope) ||
        !acceptable(saved)) continue;
    items.push([scope, { draft: saved.draft, captureToGoal: saved.captureToGoal }]);
  }
  return items;
}

export function restoreDrafts(empty: ComposerScopeState): Record<string, ComposerScopeState> {
  try {
    return Object.fromEntries(readEntries().map(([key, saved]) => [key, { ...empty, ...saved, ...(/^\s*[@＠]/.test(saved.draft) && {recovered:true}) }]));
  } catch { return {}; }
}

export function rememberDrafts(states: Record<string, ComposerScopeState>, submitting?: string) {
  try {
    const entries: [string, Draft][] = [];
    for (const [scope, state] of Object.entries(states)) {
      const draft=recoverable(state);
      if (scope === submitting || !draft || /[?#]|:\/\/[^\s/]+@/.test(scope)) continue;
      entries.push([scope, draft]);
    }
    if (entries.length) sessionStorage.setItem(STORE, JSON.stringify(entries.slice(-MAX_DRAFTS)));
    else sessionStorage.removeItem(STORE);
  } catch {
    // Storage denial or quota exhaustion must never leave a stale sendable copy.
    try { sessionStorage.removeItem(STORE); } catch { /* memory-only */ }
  }
}
