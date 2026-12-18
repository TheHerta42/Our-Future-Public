const byId = id => document.getElementById(id);
const names = { codex: 'Codex', antigravity: 'Antigravity', deepseek: 'DeepSeek', gemini: 'Gemini', workbuddy: 'WorkBuddy', 'workbuddy-intl': '国际版 WorkBuddy' };
const initials = { codex: 'C', antigravity: 'A', deepseek: 'D', gemini: 'G' };
const nameOf = member => Object.hasOwn(names, member) ? names[member] : '助手';
const modes = { auto: '自动接话', manual: '需助手主动接话', unavailable: '暂不可用' };
const daily = 'our-future-daily';
const projectPicker = byId('project');
const draft = byId('draft');
const send = byId('send');
const management=byId('chat-management');
management.addEventListener('change',()=>{
  if(!activeProject || management.disabled) return;
  composerFor(activeProject).management=management.value;
  saveComposer(activeProject);
});
const scroll = byId('scroll');
const turns = byId('turns');
const form = byId('composer');
const reader = byId('message-reader');
const drafts = new Map();
const sends = new Set();
const reopenRequests = new Map();
const expanded = new Set();
const unread = new Set();
const rows = new Map();
const query = byId('query');
let activeProject = '';
let messages = [];
let capabilities;
let nextBefore;
let refreshTimer, currentRead, toastTimer;
let ready = false;
let followNext = true;
let composing = false;
let ctrlSend = storageGet('our_future_chat_ctrl') === true;
let searchResults = [];
let hit = -1;
let targetSignature = '';
let latestSignature = '';
let readerText = '';

function storageGet(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}
function storageSet(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* In-memory fallback. */ }
}
function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function button(text, handler, className = 'message-action') {
  const control = element('button', className, text);
  control.type = 'button';
  control.addEventListener('click', handler);
  return control;
}
function iconButton(label, path, handler) {
  const btn = button('', handler, 'icon-btn');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', path);
  svg.append(line);
  btn.append(svg);
  return btn;
}
function toast(text) {
  clearTimeout(toastTimer);
  const el = byId('toast');
  el.textContent = text;
  el.hidden = false;
  toastTimer = setTimeout(() => { el.hidden = true; }, 2200);
}
async function copy(text, control) {
  try {
    await navigator.clipboard.writeText(text);
    if (control.closest('dialog')) {
      const original = control.textContent;
      control.textContent = '已复制';
      setTimeout(() => { control.textContent = original; }, 1500);
    } else toast('已复制');
  } catch {
    const area = element('textarea', 'visually-hidden');
    area.value = text;
    (control.closest('dialog') || document.body).append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* Manual selection remains available. */ }
    area.remove();
    control.focus({ preventScroll: true });
    toast(ok ? '已复制' : '复制受限，请选中文字手动复制');
  }
}

function composerFor(id) {
  if (!drafts.has(id)) {
    const saved = storageGet('our_future_chat_draft:' + id);
    drafts.set(id, {
      text: typeof saved?.text === 'string' ? saved.text : '',
      management:['free','authorized','central','autonomous','ask','solo'].includes(saved?.management)?saved.management:saved?.pending?'authorized':'free',
      pending: typeof saved?.pending === 'string' ? saved.pending : null,
      recipient: typeof saved?.recipient === 'string' ? saved.recipient : '',
      error: '',
    });
  }
  return drafts.get(id);
}
function saveComposer(id) {
  const { text, pending, recipient, management } = composerFor(id);
  storageSet('our_future_chat_draft:' + id, { text, pending, recipient, management });
}
function currentMember(member) {
  return capabilities?.members.find(item => item.member === member);
}
function available(member) {
  return member && ['auto', 'manual'].includes(member.mode);
}
function sendBlocked(state) {
  if (!ready) return true;
  // Retries preserve the entire original payload even after a capability change.
  if (state.pending) return false;
  if (state.recipient) return !capabilities?.targeting || !available(currentMember(state.recipient));
  return capabilities && !capabilities.members.some(available);
}
function choose(member) {
  const state = composerFor(activeProject);
  if (!activeProject || state.pending || (member && !available(currentMember(member)))) return;
  state.recipient = member;
  state.error = '';
  saveComposer(activeProject);
  renderComposer();
  draft.focus();
}
function renderTargets(state) {
  const targets = byId('targets');
  const choices = capabilities?.targeting ? capabilities.members : [];
  const signature = JSON.stringify(choices);
  if (targetSignature !== signature) {
    targetSignature = signature;
    const free = button('自由接话', () => choose(''), '');
    free.dataset.member = '';
    free.title = '由先接到消息的一位助手回复';
    targets.replaceChildren(free, ...choices.map(({ member, mode, note }) => {
      const option = button(nameOf(member), () => choose(member), '');
      option.dataset.member = member;
      option.dataset.mode = mode;
      option.title = [modes[mode], note].filter(Boolean).join(' · ');
      option.setAttribute('aria-label', nameOf(member) + '，' + option.title);
      return option;
    }));
  }
  targets.hidden = !choices.length && !state.recipient;
  for (const btn of targets.children) {
    btn.setAttribute('aria-pressed', String(btn.dataset.member === state.recipient));
    btn.disabled = Boolean(state.pending) || Boolean(btn.dataset.member && !available(currentMember(btn.dataset.member)));
  }
  const member = currentMember(state.recipient);
  const line = byId('members');
  const warning = ready && !!sendBlocked(state);
  line.classList.toggle('warn', warning);
  let note;
  if (!ready) note = activeProject ? '正在连接，会保留草稿' : '';
  else if (warning) note = state.recipient
    ? nameOf(state.recipient) + '暂不可用，请切换接话人'
    : '暂时没有可接话的助手，请检查连接';
  else if (member) note = member.note || modes[member.mode];
  else if (capabilities) {
    const auto = capabilities.members.filter(item => item.mode === 'auto').map(item => nameOf(item.member));
    note = auto.length ? auto.join('、') + '可自动接话' : '需已连接的助手主动接话';
  } else note = '先接到消息的一位助手回复';
  if (line.textContent !== note) line.textContent = note;
  const notes = (capabilities?.members ?? []).filter(item => item.note).map(item => nameOf(item.member) + ' · ' + item.note);
  line.title = notes.join('\n');
  draft.placeholder = state.recipient ? '和' + nameOf(state.recipient) + '说点什么…'
    : choices.length ? '说点什么，或输入 @ 点名…' : '说点什么…';
}
function resizeDraft() {
  const pinned = nearEnd();
  draft.style.height = 'auto';
  draft.style.height = draft.scrollHeight + 'px';
  if (pinned) jumpLatest();
  else updateJump();
}
function renderComposer() {
  const state = composerFor(activeProject);
  const busy = sends.has(activeProject);
  if (draft.value !== state.text) {
    draft.value = state.text;
    resizeDraft();
  }
  draft.disabled = !activeProject || busy || Boolean(state.pending);
  management.value=state.management;
  management.disabled=draft.disabled;
  send.disabled = !activeProject || !!sendBlocked(state) || busy || !state.text.trim();
  byId('send-label').textContent = busy ? '发送中…' : state.pending ? '重试发送' : '发送';
  const alert = state.error || (state.pending && !busy ? '上次发送尚未确认，重试会沿用原编号。' : '');
  byId('write-error-text').textContent = alert;
  byId('write-error').hidden = !alert;
  byId('unlock').hidden = !state.pending || busy;
  byId('counter').hidden = state.text.length < 12000;
  byId('counter').textContent = state.text.length + ' / 16000';
  byId('shortcut').textContent = ctrlSend ? 'Ctrl + Enter 发送' : 'Enter 发送';
  byId('shortcut').title = ctrlSend ? 'Enter 换行，点击切换为 Enter 发送' : 'Shift + Enter 换行，点击切换为 Ctrl + Enter 发送';
  byId('starters').hidden = !ready || !!state.text || byId('welcome').hidden;
  renderTargets(state);
}
function updateDraft(text) {
  if (draft.disabled) return;
  const state = composerFor(activeProject);
  state.text = text;
  state.error = '';
  saveComposer(activeProject);
  renderComposer();
  resizeDraft();
}
function insertDraft(prefix) {
  if (draft.disabled) return;
  if (prefix.length + draft.value.length > draft.maxLength) return toast('草稿太长，无法插入更多内容');
  updateDraft(prefix + draft.value);
  draft.focus();
  draft.setSelectionRange(prefix.length, prefix.length);
}
function mention(text) {
  if (!capabilities?.targeting) return;
  const match = /^[@＠]([^\s，,：:]+)(?:[\s，,：:]+|$)/u.exec(text);
  if (!match) return;
  const member = Object.keys(names).find(id => names[id] === match[1] || id === match[1].toLowerCase());
  if (typeof member === 'string') return { member, rest: text.slice(match[0].length) };
}
function consumeMention(onSend = false) {
  const route = mention(draft.value);
  if (!route || (!onSend && !/[\s，,：:]/u.test(draft.value))) return true;
  if (!available(currentMember(route.member))) {
    composerFor(activeProject).error = nameOf(route.member) + '暂时无法接话，请选择其他助手。';
    renderComposer();
    return false;
  }
  if (mention(route.rest)) {
    composerFor(activeProject).error = '每句由一位助手接话，请只在开头点名一位。';
    renderComposer();
    return false;
  }
  choose(route.member);
  updateDraft(route.rest);
  return true;
}

function clock(value) {
  const time = element('time');
  const date = new Date(value);
  if (!Number.isNaN(date.valueOf())) {
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString('zh-CN');
    time.textContent = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return time;
}
function dayLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return '今天';
  now.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return '昨天';
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
}

// Render only a small, text-only Markdown subset. Never insert a sender's HTML.
function inline(target, text) {
  let cursor = 0;
  for (const token of text.matchAll(/\*\*([^*\n]+)\*\*|`([^`\n]+)`/g)) {
    target.append(text.slice(cursor, token.index), element(token[1] ? 'strong' : 'code', '', token[1] || token[2]));
    cursor = token.index + token[0].length;
  }
  target.append(text.slice(cursor));
}
function format(target, text) {
  target.replaceChildren();
  let cursor = 0;
  for (const match of text.matchAll(/^```([^\n`]*)\n([\s\S]*?)^```\s*$/gm)) {
    inline(target, text.slice(cursor, match.index));
    const block = element('div', 'code-block');
    const head = element('div');
    const code = match[2].replace(/\r?\n$/, '');
    head.append(element('span', '', match[1].trim() || '代码'),
      button('复制代码', event => copy(code, event.currentTarget)));
    block.append(head, element('pre', '', code));
    target.append(block);
    cursor = match.index + match[0].length;
  }
  inline(target, text.slice(cursor));
}
function messageBody(header, className, text, messageId, part, sender) {
  const body = element('div', className + ' message-content');
  body.id = 'chat-' + part + '-' + messageId;
  const key = JSON.stringify([activeProject, messageId, part]);
  const controls = element('div', 'actions');
  const chars = Array.from(text);
  const lines = text.split(/\r?\n/);
  if (chars.length > 480 || lines.length > 10) {
    const preview = Array.from(lines.slice(0, 7).join('\n')).slice(0, 320).join('').trimEnd() + '…';
    const toggle = button('', () => {
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      draw();
      updateJump();
    });
    toggle.setAttribute('aria-controls', body.id);
    function draw() {
      const full = expanded.has(key);
      body.classList.toggle('folded', !full);
      if (full) format(body, text);
      else body.textContent = preview;
      toggle.setAttribute('aria-expanded', String(full));
      toggle.textContent = full ? '收起' : '展开全文';
    }
    draw();
    const open = button('独立查看', () => {
      byId('reader-title').textContent = sender + '的发言';
      readerText = text;
      format(byId('reader-text'), text);
      reader.showModal();
      reader.scrollTop = 0;
    });
    open.setAttribute('aria-haspopup', 'dialog');
    controls.append(toggle, open);
  } else format(body, text);
  controls.append(
    iconButton('复制' + sender + '的消息', 'M9 9h11v12H9ZM15 9V3H3v12h6', event => copy(text, event.currentTarget)),
    iconButton('引用' + sender + '的消息', 'M10 5 3 12l7 7v-4h4c4 0 5 1 7 4 0-8-3-10-11-10Z',
      () => insertDraft('> ' + sender + '：' + text.replace(/\r?\n/g, '\n> ') + '\n\n')),
  );
  if (part === 'user') header.prepend(controls);
  else header.append(controls);
  return body;
}

function reopenControls(message) {
  if(message.failureReason==='调度已收回') return;
  const changeable = capabilities?.targeting === true && !message.delegatedBy;
  if (!['failed','claimed'].includes(message.status) && !((changeable || message.awaitingRetry) && message.status === 'open')) return;
  const controls = element('details', 'reopen');
  const label = message.status === 'failed' || message.awaitingRetry ? '重新接话'
    : message.status === 'claimed' ? '接话中断？' : '更换接话人';
  controls.append(element('summary', '', label));
  if (message.failureReason) controls.append(element('p', '', message.failureReason));
  if (message.status === 'claimed') controls.append(element('p', '', '确认后，本次接话的迟到回复将失效。'));
  let picker;
  if (changeable) {
    picker = element('select');
    picker.setAttribute('aria-label', '重新指定接话人');
    picker.add(new Option('自由接话',''));
    for (const { member } of capabilities.members.filter(available)) picker.add(new Option(nameOf(member), member));
    picker.value = available(currentMember(message.recipient)) ? message.recipient : '';
    controls.append(picker);
  }
  const apply = button('确认重新接话', () => reopen(message, apply, picker));
  apply.disabled = changeable && !capabilities.members.some(available);
  controls.append(apply);
  return controls;
}
function renderTurn(message, day, grouped) {
  const row = element('li', grouped ? 'turn grouped' : 'turn');
  row.dataset.status = message.status;
  row.dataset.messageId = message.id;
  if (day) row.append(element('div','day',day));
  const meta = element('div', 'turn-meta');
  if (message.recipient) meta.append(element('span', 'address', '@' + nameOf(message.recipient)));
  const by=message.delegatedBy?nameOf(message.delegatedBy)+({worker:' · 交办',review:' · 申请审批',summary:' · 接回处理'}[message.delegateStep] || ' · 协作'):'你';
  meta.append(element('strong', '', by), clock(message.createdAt));
  const status = {
    open: message.awaitingRetry ? '已暂停，等待重新接话' : '等待接话',
    claimed: nameOf(message.claimedBy) + '正在回复', failed: nameOf(message.claimedBy) + '回复中断',
  };
  if (status[message.status]) meta.append(element('span', 'state', status[message.status]));
  let content=message.text;
  if(message.delegateStep==='summary' || message.delegateStep==='review') content=content.split('\n')[0];
  if(message.batchId) {
    const record=element('a','chat-delegations',message.delegationState==='pending'?'去确认分工':'查看调度');
    record.href='/?source=hub#delegations';record.target='_blank';record.rel='noopener';meta.append(record);
  }
  row.append(meta, messageBody(meta, 'turn-text', content, message.id, 'user', by));
  if (message.status === 'replied' && message.reply) {
    const reply = element('div', 'reply');
    reply.dataset.member = message.reply.member;
    const who = element('div', 'reply-head');
    const sender = nameOf(message.reply.member);
    who.append(element('strong', '', sender), clock(message.reply.createdAt));
    const avatar = element('span', 'avatar', initials[message.reply.member] || sender[0]);
    avatar.setAttribute('aria-hidden', 'true');
    reply.append(avatar, who, messageBody(who, 'bubble', message.reply.text, message.id, 'reply', sender));
    row.append(reply);
  }
  const controls = reopenControls(message);
  if (controls) row.append(controls);
  return row;
}
function emptyState(title, caption = '', welcome = false) {
  byId('empty').hidden = false;
  byId('empty-title').textContent = title;
  byId('empty-note').textContent = caption;
  byId('welcome').hidden = !welcome;
  byId('starters').hidden = !welcome;
}
function nearEnd() {
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 65;
}
function updateJump() {
  if (nearEnd()) unread.clear();
  byId('latest').hidden = !messages.length || nearEnd();
  byId('latest-label').textContent = unread.size ? unread.size + ' 条新消息' : '回到最新';
}
function jumpLatest() {
  scroll.scrollTop = scroll.scrollHeight;
  unread.clear();
  updateJump();
}
function renderTurns(next, older = false) {
  const pinned = !older && (followNext || nearEnd());
  const anchor = !pinned && Array.from(turns.children).find(row => row.offsetTop + row.offsetHeight > scroll.scrollTop);
  const distance = anchor && anchor.offsetTop - scroll.scrollTop;
  const ids = new Set(next.map(item => item.id));
  for (const [id, row] of rows) {
    if (ids.has(id)) continue;
    row.node.remove();
    rows.delete(id);
    unread.delete(id);
  }
  let previous, previousDay;
  for (const [index, message] of next.entries()) {
    const day = dayLabel(message.createdAt);
    const separator = day !== previousDay ? day : '';
    previousDay = day;
    const grouped = !separator && previous && !previous.reply && message.recipient === previous.recipient &&
      Date.parse(message.createdAt) - Date.parse(previous.createdAt) < 180000;
    previous = message;
    const prior = rows.get(message.id);
    const signature = JSON.stringify([message, separator, grouped, message.status !== 'replied' && targetSignature]);
    if (prior?.signature === signature) continue;
    if (!pinned && !older && (!prior || (!prior.message.reply && message.reply))) unread.add(message.id);
    const node = renderTurn(message, separator, grouped);
    if (prior) {
      if (prior.node.querySelector('details[open]')) {
        node.querySelector('details')?.setAttribute('open', '');
        const value = prior.node.querySelector('select')?.value;
        const picker = node.querySelector('select');
        if (picker && (!value || available(currentMember(value)))) picker.value = value || '';
      }
      prior.node.replaceWith(node);
    } else turns.insertBefore(node, turns.children[index] || null);
    rows.set(message.id, { node, signature, message });
  }
  messages = next;
  byId('history').hidden = !nextBefore;
  if (next.length) byId('empty').hidden = true;
  else emptyState('今天想聊点什么？', '这里可以随便聊聊，不会创建任务。', true);
  followNext = false;
  if (query.value) search(false);
  if (pinned) jumpLatest();
  else {
    const replacement = anchor && rows.get(anchor.dataset.messageId);
    if (replacement) scroll.scrollTop = replacement.node.offsetTop - distance;
    updateJump();
  }
}
function search(move = true) {
  const term = query.value.trim().toLowerCase();
  const prior = searchResults[hit];
  searchResults = [];
  if (term) {
    for (const message of messages) {
      if (message.text.toLowerCase().includes(term)) searchResults.push('chat-user-' + message.id);
      if (message.reply?.text.toLowerCase().includes(term)) searchResults.push('chat-reply-' + message.id);
    }
  }
  hit = !move && searchResults.includes(prior) ? searchResults.indexOf(prior) : searchResults.length - 1;
  showHit(move);
}
function showHit(move) {
  turns.querySelector('.search-hit')?.classList.remove('search-hit');
  const count = searchResults.length;
  const selected = byId(searchResults[hit]);
  byId('previous').disabled = byId('next').disabled = count < 2;
  byId('find-count').textContent = !query.value.trim() ? '' : count ? (hit + 1) + ' / ' + count : '无结果';
  if (selected) {
    selected.classList.add('search-hit');
    if (move) {
      if (selected.classList.contains('folded')) {
        selected.previousElementSibling?.querySelector('[aria-expanded=false]')?.click();
      }
      selected.scrollIntoView?.({ block: 'center' });
    }
  }
}
function stepHit(delta) {
  if (!searchResults.length) return;
  hit = (hit + delta + searchResults.length) % searchResults.length;
  showHit(true);
}
function toggleSearch(open) {
  byId('finder').hidden = !open;
  byId('find').setAttribute('aria-expanded', String(open));
  query.value = '';
  search();
  if (open) query.focus();
  else byId('find').focus();
}
function showReadError(text = '') {
  byId('read-error-text').textContent = text;
  byId('read-error').hidden = !text;
}
async function api(path, body, signal) {
  if (!signal) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try { return await api(path, body, controller.signal); }
    finally { clearTimeout(timeout); }
  }
  const response = await fetch('/api/v1/projects' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin', cache: 'no-store', signal,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    const message = response.status === 401 ? '登录已过期，请从主工作台托盘菜单打开「日常聊天」。'
      : data?.message || '无法读取工作台，请检查连接。';
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return data;
}
function chatPath(project) {
  return '/' + encodeURIComponent(project) + '/chat';
}
function errorText(error) {
  return error.status ? error.message : '暂时连不上本机工作台，请检查连接。';
}
function stopRead() {
  clearTimeout(refreshTimer);
  currentRead?.abort();
  currentRead = null;
}
async function refresh(older = false, manual = false) {
  stopRead();
  if (!activeProject) return;
  const controller = new AbortController();
  currentRead = controller;
  const { signal } = controller;
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 12000);
  byId('older').disabled = older;
  byId('refresh').classList.toggle('busy', manual);
  try {
    const path = chatPath(activeProject) + (older ? '?before=' + encodeURIComponent(nextBefore) : '');
    const data = await api(path, undefined, signal);
    if (currentRead !== controller || signal.aborted) return;
    if (!Array.isArray(data.messages)) throw new Error('消息格式异常');
    // Leave selection, open controls and the reader's position alone during idle polling.
    const signature = older ? '' : JSON.stringify(data);
    if (signature && signature === latestSignature && ready && !followNext) {
      showReadError();
      if (manual) toast('已刷新');
      return;
    }
    const previous = messages;
    capabilities = Array.isArray(data.capabilities?.members) ? data.capabilities : undefined;
    // Poll just the latest page, keeping older pages that were explicitly loaded.
    const overlap = previous.findIndex(item => item.id === data.messages[0]?.id);
    let next;
    if (older) {
      next = [...data.messages.filter(item => !rows.has(item.id)), ...previous];
      nextBefore = data.nextBefore ?? null;
    } else if (overlap > 0 && data.nextBefore) next = [...previous.slice(0, overlap), ...data.messages];
    else {
      next = data.messages;
      nextBefore = data.nextBefore ?? null;
    }
    ready = true;
    showReadError();
    renderTargets(composerFor(activeProject));
    renderTurns(next, older);
    latestSignature = signature;
    if (manual) toast('已刷新');
  } catch (error) {
    if (currentRead !== controller || (signal.aborted && !timedOut)) return;
    ready = older && ready;
    if (!messages.length) emptyState('聊天记录暂时不可用');
    showReadError(errorText(error));
  } finally {
    clearTimeout(timeout);
    if (currentRead === controller) {
      currentRead = null;
      byId('older').disabled = false;
      byId('refresh').classList.remove('busy');
      renderComposer();
      const waiting = messages.some(message => !message.awaitingRetry && ['open', 'claimed'].includes(message.status));
      if (!document.hidden) refreshTimer = setTimeout(() => refresh(), ready && waiting ? 1200 : 5000);
    }
  }
}
function selectProject(id) {
  stopRead();
  if (reader.open) reader.close();
  if (!byId('finder').hidden) toggleSearch(false);
  activeProject = id;
  latestSignature = '';
  composing = false;
  nextBefore = null;
  capabilities = undefined;
  followNext = true;
  ready = false;
  messages = [];
  unread.clear();
  rows.clear();
  turns.replaceChildren();
  showReadError();
  byId('history').hidden = byId('latest').hidden = true;
  emptyState('正在读取聊天记录…');
  renderComposer();
  const url = new URL(location.href);
  url.searchParams.set('project', id);
  window.history.replaceState(null, '', url);
  byId('chat-link').href = url.pathname + url.search;
  storageSet('our_future_chat_room', id);
  void refresh();
}
async function loadProjects() {
  projectPicker.disabled = true;
  byId('refresh').disabled = true;
  try {
    const projects = await api('');
    if (!Array.isArray(projects)) throw new Error('项目格式异常');
    if (!projects.some(project => project.projectId === daily)) projects.unshift({ projectId: daily, title: '日常群聊' });
    const requested = new URL(location.href).searchParams.get('project');
    const preferred = requested || storageGet('our_future_chat_room');
    projectPicker.replaceChildren(...projects.map(project => {
      const option = new Option(project.title, project.projectId);
      option.title = project.workspaceLabel ?? project.title;
      return option;
    }));
    projectPicker.disabled = false;
    showReadError();
    if (requested && !projects.some(project => project.projectId === requested)) {
      const option = new Option('请选择聊天空间', '', true, true);
      option.disabled = true;
      projectPicker.prepend(option);
      option.selected = true;
      emptyState('找不到这个项目', '请选择要进入的聊天空间。');
      return;
    }
    const selected = projects.some(project => project.projectId === preferred) ? preferred : daily;
    projectPicker.value = selected;
    selectProject(selected);
  } catch (error) {
    emptyState('暂时无法打开聊天室');
    projectPicker.replaceChildren(new Option('未连接'));
    showReadError(errorText(error));
  } finally { byId('refresh').disabled = false; }
}

async function reopen(message, control, picker) {
  const id = activeProject;
  const state = composerFor(id);
  const recipient = picker?.value || null;
  const key = JSON.stringify([id, message.id, message.claimVersion, recipient]);
  const requestId = reopenRequests.get(key) ?? newRequestId();
  reopenRequests.set(key, requestId);
  control.disabled = true;
  if (picker) picker.disabled = true;
  try {
    await api(chatPath(id) + '/' + encodeURIComponent(message.id) + '/reopen',
      { requestId, claimVersion: message.claimVersion, ...(picker && { recipient }) });
    reopenRequests.delete(key);
    state.error = '';
    if (id === activeProject) toast('已重新开放接话');
  } catch (error) {
    state.error = errorText(error);
  } finally {
    control.disabled = false;
    if (picker) picker.disabled = false;
    if (activeProject === id) {
      renderComposer();
      void refresh();
    }
  }
}
async function submit(event) {
  event.preventDefault();
  const id = activeProject;
  const state = composerFor(id);
  if (!id || !ready || sends.has(id) || composing || !state.text.trim()) return;
  if (!state.pending && (!consumeMention(true) || !state.text.trim())) return;
  if (sendBlocked(state)) return;
  const requestId = state.pending ?? newRequestId();
  state.pending = requestId;
  state.error = '';
  saveComposer(id);
  sends.add(id);
  renderComposer();
  try {
    const policy=state.management==='free'?{management:'free',delegationBudget:5}:state.management==='authorized'?{}:state.management==='autonomous'?
      {management:'autonomous',delegationBudget:5,delegationMembers:['codex','antigravity','deepseek']}:
      state.management==='central'?{management:'central'}:{delegationMode:state.management};
    const accepted = await api(chatPath(id), { requestId, text: state.text.trim(), ...policy, ...(state.recipient && { recipient: state.recipient }) });
    state.pending = null;
    state.management='free';
    state.text = '';
    if (activeProject === id) {
      followNext = true;
      // A successful POST already proves the message exists. Keep it on-screen if the next poll fails.
      if (accepted?.id && typeof accepted.text === 'string' && !rows.has(accepted.id)) {
        renderTurns([...messages, accepted]);
      }
      void refresh();
    }
  } catch (error) {
    const rejected = [400, 403, 404, 409, 413, 422].includes(error.status);
    if (rejected) state.pending = null;
    state.error = errorText(error) + (rejected ? '' : ' 重试会沿用这条消息的编号。');
  } finally {
    sends.delete(id);
    saveComposer(id);
    if (activeProject === id) {
      renderComposer();
      if (!draft.disabled) draft.focus({ preventScroll:true });
    }
  }
}
projectPicker.addEventListener('change', () => selectProject(projectPicker.value));
form.addEventListener('submit', submit);
draft.addEventListener('compositionstart', () => { composing = true; });
draft.addEventListener('compositionend', () => { composing = false; updateDraft(draft.value); });
draft.addEventListener('input', event => {
  updateDraft(draft.value);
  if (!composing && !event.isComposing) consumeMention();
});
draft.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !composing && !event.isComposing && event.keyCode !== 229 &&
      (!ctrlSend || event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    form.requestSubmit();
  }
});
byId('shortcut').addEventListener('click', () => {
  ctrlSend = !ctrlSend;
  storageSet('our_future_chat_ctrl', ctrlSend);
  renderComposer();
  toast(ctrlSend ? 'Enter 换行，Ctrl + Enter 发送' : 'Shift + Enter 换行，Enter 发送');
  draft.focus();
});
byId('unlock').addEventListener('click', () => {
  const state = composerFor(activeProject);
  if (!state.pending || sends.has(activeProject)) return;
  if (!window.confirm('上次发送可能已经成功。请先核对消息记录，继续编辑后再次发送将作为一条新消息。')) return;
  state.pending = null;
  state.error = '';
  saveComposer(activeProject);
  renderComposer();
  draft.focus();
});
for (const btn of byId('starters').children) btn.addEventListener('click', () => insertDraft(btn.dataset.draft));
byId('older').addEventListener('click', () => { if (nextBefore) void refresh(true); });
byId('latest').addEventListener('click', jumpLatest);
scroll.addEventListener('scroll', updateJump, { passive: true });
window.addEventListener('resize', resizeDraft);
function reload() { return activeProject ? refresh(false, true) : loadProjects(); }
byId('refresh').addEventListener('click', reload);
byId('retry').addEventListener('click', reload);
byId('find').addEventListener('click', () => toggleSearch(byId('finder').hidden));
byId('find-close').addEventListener('click', () => toggleSearch(false));
query.addEventListener('input', () => search());
query.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') { event.preventDefault(); toggleSearch(false); }
  if (event.key === 'Enter') { event.preventDefault(); stepHit(event.shiftKey ? -1 : 1); }
});
byId('previous').addEventListener('click', () => stepHit(-1));
byId('next').addEventListener('click', () => stepHit(1));
byId('copy-reader').addEventListener('click', event => copy(readerText, event.currentTarget));
reader.addEventListener('close', () => { byId('reader-text').textContent = ''; readerText = ''; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopRead();
  else if (activeProject) void refresh();
});
window.addEventListener('pagehide', stopRead);
window.addEventListener('pageshow', event => { if (event.persisted && activeProject) void refresh(); });
void loadProjects();
