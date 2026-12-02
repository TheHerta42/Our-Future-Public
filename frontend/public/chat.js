const byId = id => document.getElementById(id);
const names = { codex: 'Codex', antigravity: 'Antigravity', deepseek: 'DeepSeek' };
const projectPicker = byId('project');
const draft = byId('draft');
const send = byId('send');
const scroll = byId('scroll');
const history = byId('history');
const form = byId('composer');
const drafts = new Map();
const sends = new Set();
const reopenRequests = new Map();
const expandedMessages = new Set();
const reader = byId('message-reader');
let projects = [];
let activeProject = '';
let pageBefore = null;
let nextBefore = null;
let rendered = '';
let refreshTimer;
let currentRead;
let ready = false;
let followNext = true;

function storageGet(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}

function storageSet(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* Private window or quota. */ }
}

function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function composerFor(id) {
  if (!drafts.has(id)) {
    const saved = storageGet('our_future_public_chat_draft:' + id);
    drafts.set(id, {
      text: typeof saved?.text === 'string' ? saved.text : '',
      pending: typeof saved?.pending === 'string' ? saved.pending : null,
      error: '',
    });
  }
  return drafts.get(id);
}

function saveComposer(id) {
  const { text, pending } = composerFor(id);
  storageSet('our_future_public_chat_draft:' + id, { text, pending });
}

function renderComposer() {
  const state = composerFor(activeProject);
  if (draft.value !== state.text) draft.value = state.text;
  const busy = sends.has(activeProject);
  draft.disabled = !activeProject || busy || Boolean(state.pending);
  send.disabled = !activeProject || !ready || busy || !state.text.trim();
  send.textContent = busy ? '发送中…' : state.pending ? '重试发送' : '发送';
  const alert = byId('write-error');
  alert.textContent = state.error || (state.pending && !busy ? '上次发送尚未确认，可用原编号重试。' : '');
  alert.hidden = !alert.textContent;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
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

function messageBody(header, className, text, messageId, part, sender) {
  const body = element('p', className, text);
  const characters = Array.from(text);
  if (characters.length <= 80 && !/[\r\n]/.test(text)) return body;

  const key = JSON.stringify([activeProject, messageId, part]);
  const firstLine = text.trim().split(/[\r\n]/, 1)[0];
  const preview = Array.from(firstLine).slice(0, 80).join('').trimEnd() + '…';
  body.id = 'chat-' + part + '-' + messageId;
  const toggle = element('button', 'message-action');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', body.id);
  function renderFold() {
    const expanded = expandedMessages.has(key);
    body.classList.toggle('folded', !expanded);
    body.textContent = expanded ? text : preview;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '收起' : '展开全文';
  }
  toggle.addEventListener('click', () => {
    if (expandedMessages.has(key)) expandedMessages.delete(key);
    else expandedMessages.add(key);
    renderFold();
  });
  renderFold();
  const open = element('button', 'message-action', '独立查看');
  open.type = 'button';
  open.setAttribute('aria-haspopup', 'dialog');
  open.addEventListener('click', () => {
    byId('reader-title').textContent = sender + '的发言';
    byId('reader-text').textContent = text;
    reader.showModal();
  });
  header.append(toggle, open);
  return body;
}

function renderTurn(message) {
  const row = element('li', 'turn');
  row.dataset.status = message.status;
  row.dataset.messageId = message.id;
  const author = names[message.claimedBy] ?? '助手';
  const status = {
    open: '待接话', claimed: author + '正在回复', replied: author + '已回复', failed: author + '回复中断',
  };
  const label = status[message.status] ?? '状态待同步';
  const mark = element('span', 'mark', '#' + message.id.slice(0, 8));
  mark.title = '消息编号 ' + message.id;
  const meta = element('div', 'turn-meta');
  meta.append(element('strong', '', '你'), mark, clock(message.createdAt), element('span', 'state', label));
  row.append(meta, messageBody(meta, 'turn-text', message.text, message.id, 'user', '你'));
  if (message.status === 'replied' && message.reply) {
    const reply = element('div', 'reply');
    reply.dataset.member = message.reply.member;
    const who = element('div', 'reply-head');
    const sender = names[message.reply.member] ?? '助手';
    who.append(element('strong', '', sender), clock(message.reply.createdAt));
    reply.append(who, messageBody(who, 'bubble', message.reply.text, message.id, 'reply', sender));
    row.append(reply);
  }
  if (message.status === 'claimed' || message.status === 'failed') {
    const controls = element('details', 'reopen');
    controls.append(element('summary', '', message.status === 'failed' ? '重新接话' : '接话中断？'));
    if (message.failureReason) controls.append(element('p', '', message.failureReason));
    controls.append(element('p', '', '重新开放后，这次接话会失效。'));
    const button = element('button', '', '重新开放这句');
    button.type = 'button';
    button.addEventListener('click', () => reopen(message, button));
    controls.append(button);
    row.append(controls);
  }
  return row;
}

function setChildren(parent, ...children) {
  parent.textContent = '';
  parent.append(...children);
}

function emptyState(title, caption = '') {
  byId('empty').hidden = false;
  byId('empty-title').textContent = title;
  byId('empty-note').textContent = caption;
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
    const message = response.status === 401 ? '请从本机 Hub 终端的控制台启动链接重新进入。'
      : data?.message || '无法读取本机 Hub，请检查连接。';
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
  return error.status ? error.message : '暂时连不上本机 Hub，请检查连接。';
}

function stopRead() {
  clearTimeout(refreshTimer);
  currentRead?.abort();
}

async function refresh() {
  stopRead();
  if (!activeProject) return;
  const controller = new AbortController();
  currentRead = controller;
  const { signal } = controller;
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 12000);
  try {
    const path = chatPath(activeProject) + (pageBefore ? '?before=' + encodeURIComponent(pageBefore) : '');
    const data = await api(path, undefined, signal);
    if (signal.aborted) return;
    if (!Array.isArray(data.messages)) throw new Error('消息格式异常');
    nextBefore = data.nextBefore ?? null;
    byId('older').hidden = !nextBefore;
    byId('latest').hidden = !pageBefore;
    history.hidden = !pageBefore && !nextBefore;
    const signature = JSON.stringify(data.messages);
    if (signature !== rendered) {
      const nearEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 75;
      const openTurn = byId('turns').querySelector('details[open]')?.closest('li')?.dataset.messageId;
      const rows = data.messages.map(renderTurn);
      rows.find(row => row.dataset.messageId === openTurn)?.querySelector('details')?.setAttribute('open', '');
      setChildren(byId('turns'), ...rows);
      rendered = signature;
      if (rows.length) byId('empty').hidden = true;
      else emptyState('今天想聊点什么？', '发出一句话，先接到的助手会回复你。');
      if (followNext || nearEnd) scroll.scrollTop = scroll.scrollHeight;
      followNext = false;
    }
    ready = true;
    showReadError();
  } catch (error) {
    if (signal.aborted && !timedOut) return;
    ready = false;
    if (!rendered) emptyState('聊天记录暂时不可用');
    showReadError(errorText(error));
  } finally {
    clearTimeout(timeout);
    if (currentRead === controller) {
      renderComposer();
      if (!document.hidden) refreshTimer = setTimeout(refresh, ready ? 1800 : 5000);
    }
  }
}

function selectProject(id) {
  stopRead();
  if (reader.open) reader.close();
  activeProject = id;
  pageBefore = nextBefore = null;
  followNext = true;
  ready = false;
  rendered = '';
  showReadError();
  setChildren(byId('turns'));
  history.hidden = true;
  const project = projects.find(p => p.projectId === id);
  byId('members').textContent = (project?.activeMembers ?? []).map(member => names[member]).filter(Boolean).join(' · ');
  emptyState('正在读取聊天记录…');
  renderComposer();
  const url = new URL(location.href);
  url.searchParams.set('project', id);
  window.history.replaceState(null, '', url);
  byId('chat-link').href = url.pathname + url.search;
  const prior = storageGet('our_future_public_console_state_v1');
  if (!prior || prior.sourceMode === 'hub' && (!prior.hubUrl || prior.hubUrl === location.origin)) {
    storageSet('our_future_public_console_state_v1', {
      sourceMode: 'hub', hubUrl: '', projectId: id, taskId: prior?.projectId === id ? prior.taskId : null,
    });
  }
  void refresh();
}

async function loadProjects() {
  projectPicker.disabled = true;
  try {
    projects = await api('');
    if (!Array.isArray(projects)) throw new Error('项目格式异常');
    const consoleState = storageGet('our_future_public_console_state_v1');
    const requested = new URL(location.href).searchParams.get('project');
    const preferred = requested || (consoleState?.sourceMode === 'hub' ? consoleState.projectId : null);
    setChildren(projectPicker, ...projects.map(project => {
      const option = element('option', '', project.title + (project.workspaceLabel ? ' · ' + project.workspaceLabel : ''));
      option.value = project.projectId;
      return option;
    }));
    if (!projects.length) {
      projectPicker.append(element('option', '', '暂无项目'));
      emptyState('还没有可用项目', '请先到协作控制台新建项目，再回到这里选择项目并发言。');
      showReadError();
      return;
    }
    projectPicker.disabled = false;
    if (requested && !projects.some(project => project.projectId === requested)) {
      const placeholder = element('option', '', '请选择项目');
      placeholder.value = '';
      placeholder.disabled = placeholder.selected = true;
      projectPicker.prepend(placeholder);
      emptyState('找不到这个项目', '请选择要进入的项目。');
      return;
    }
    const selected = projects.some(project => project.projectId === preferred) ? preferred : projects[0].projectId;
    projectPicker.value = selected;
    selectProject(selected);
  } catch (error) {
    emptyState('暂时无法打开聊天室');
    setChildren(projectPicker, element('option', '', '未连接'));
    showReadError(errorText(error));
  }
}

async function reopen(message, button) {
  const projectId = activeProject;
  const state = composerFor(projectId);
  const key = [projectId, message.id, message.claimVersion].join('/');
  const requestId = reopenRequests.get(key) ?? newRequestId();
  reopenRequests.set(key, requestId);
  button.disabled = true;
  try {
    await api(chatPath(projectId) + '/' + encodeURIComponent(message.id) + '/reopen',
      { requestId, claimVersion: message.claimVersion });
    reopenRequests.delete(key);
    state.error = '';
  } catch (error) {
    state.error = errorText(error);
  } finally {
    button.disabled = false;
    if (activeProject === projectId) {
      renderComposer();
      void refresh();
    }
  }
}

async function submit(event) {
  event.preventDefault();
  const id = activeProject;
  const state = composerFor(id);
  if (!id || !ready || !state.text.trim() || sends.has(id)) return;
  const requestId = state.pending ?? newRequestId();
  state.pending = requestId;
  state.error = '';
  saveComposer(id);
  sends.add(id);
  renderComposer();
  try {
    await api(chatPath(id), { requestId, text: state.text.trim() });
    state.pending = null;
    state.text = '';
    if (activeProject === id) {
      pageBefore = null;
      followNext = true;
      void refresh();
    }
  } catch (error) {
    const rejected = [400, 409, 413, 422].includes(error.status);
    if (rejected) state.pending = null;
    state.error = errorText(error) + (rejected ? '' : ' 重试会沿用这条消息的编号。');
  } finally {
    sends.delete(id);
    saveComposer(id);
    if (activeProject === id) {
      renderComposer();
      if (!draft.disabled) draft.focus();
    }
  }
}

projectPicker.addEventListener('change', () => selectProject(projectPicker.value));
form.addEventListener('submit', submit);
draft.addEventListener('input', () => {
  const state = composerFor(activeProject);
  state.text = draft.value;
  state.error = '';
  saveComposer(activeProject);
  renderComposer();
});
draft.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    form.requestSubmit();
  }
});
function flipPage(before) {
  pageBefore = before;
  rendered = '';
  followNext = true;
  void refresh();
}
byId('older').addEventListener('click', () => { if (nextBefore) flipPage(nextBefore); });
byId('latest').addEventListener('click', () => flipPage(null));
byId('refresh').addEventListener('click', () => activeProject ? refresh() : loadProjects());
reader.addEventListener('close', () => { byId('reader-text').textContent = ''; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopRead();
  else if (activeProject) void refresh();
});
void loadProjects();
