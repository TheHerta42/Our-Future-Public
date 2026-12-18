import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';

const projectId = 'chat-integration';
const projectPath = `/api/v1/projects/${projectId}`;

async function setup(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-chat-http-'));
  const operatorToken = randomUUID();
  const assistantTokens = Object.fromEntries(['antigravity', 'codex', 'deepseek'].map(member => [member, randomUUID()]));
  const options = { filename: join(directory, 'hub.sqlite'), port: 0, operatorToken, assistantTokens, ...overrides };
  let hub = await startHub(options);
  t.after(async () => {
    try { await hub.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });

  async function operator(path, body, status) {
    const response = await fetch(hub.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    if (status) assert.equal(response.status, status, value.message);
    else assert.ok(response.ok, `${path} ${response.status} ${value.message ?? ''}`);
    return value;
  }

  async function call(member, name, args, { denied = false } = {}) {
    const response = await fetch(hub.origin + '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistantTokens[member]}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
        params: { name, arguments: { projectId, ...args } } }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(Boolean(result.isError), denied, `${member} ${name} expected denied=${denied}`);
    return result.structuredContent;
  }

  await operator('/api/v1/projects', { projectId, title: '日常聊天' });
  return {
    operator, call,
    post: (requestId, text) => operator(projectPath + '/chat', { requestId, text }),
    claim: (member, messageId, requestId = randomUUID()) => call(member, 'chat_claim', { messageId, requestId }),
    list: async () => (await operator(projectPath + '/chat')).messages,
    restart: async (changes = {}) => { await hub.close(); Object.assign(options, changes); hub = await startHub(options); },
    assertNoTaskDispatch() {
      for (const table of ['tasks', 'execution_workflows', 'handoffs', 'outbox', 'execution_runs']) {
        assert.equal(hub.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
      }
    },
  };
}

async function waitForMessage(api, id, status, path = projectPath + '/chat') {
  const until = Date.now() + 5000;
  do {
    const message = (await api.operator(path)).messages.find(item => item.id === id);
    if (message?.status === status) return message;
    await delay(15);
  } while (Date.now() < until);
  assert.fail('Message did not reach ' + status);
}

test('daily room is lazy, lists real chat routes and rejects undeliverable messages rather than queuing silently', async t => {
  const api = await setup(t, { assistantTokens: {} });
  const path = '/api/v1/projects/our-future-daily/chat';
  assert.equal((await api.operator('/api/v1/projects')).some(item => item.projectId === 'our-future-daily'), false);
  const { capabilities } = await api.operator(path);
  assert.equal(capabilities.targeting, true);
  assert.ok(capabilities.members.every(item => item.mode === 'unavailable'));
  await api.operator(path, { requestId: 'offline', text: '保留草稿' }, 409);
  assert.deepEqual((await api.operator(path)).messages, []);
  const chat = { member: 'codex', async respond({ message }) { return '收到' + message.text; } };
  await api.restart({ casualResponder: chat, casualGraceMs: 0 });
  const current = await api.operator(path);
  assert.deepEqual(current.capabilities.members.filter(item => item.mode === 'auto').map(item => item.member), ['codex']);
  await api.operator(path, { requestId: 'unsupported', text: '保留草稿', recipient: 'gemini' }, 409);
  const first = await api.operator(path, { requestId: 'online', text: '第一句' });
  assert.equal((await waitForMessage(api, first.id, 'replied', path)).reply.text, '收到第一句');
  api.assertNoTaskDispatch();
});

test('targeting fences manual claims and open retargets are versioned and replay-safe', async t => {
  const api = await setup(t);
  const path = projectPath + '/chat';
  const first = await api.operator(path, { requestId: 'target', text: '轮到谁？', recipient: 'codex' });
  assert.equal((await api.claim('deepseek', first.id)).acquired, false);
  await api.operator(path, { requestId: 'target', text: '轮到谁？', recipient: 'deepseek' }, 409);
  const update = { requestId: 'retarget', claimVersion: first.claimVersion, recipient: 'deepseek' };
  const reopen = path + '/' + first.id + '/reopen';
  const second = await api.operator(reopen, update);
  assert.equal(second.recipient, 'deepseek');
  assert.ok(second.claimVersion > first.claimVersion);
  assert.deepEqual(await api.operator(reopen, update), second);
  await api.operator(reopen, { ...update, requestId: 'outdated' }, 409);
  assert.equal((await api.claim('codex', first.id)).acquired, false);
  assert.equal((await api.claim('deepseek', first.id)).acquired, true);
  const restricted = 'only-dragon';
  await api.operator('/api/v1/projects', { projectId: restricted, title: '单聊', members: ['codex'] });
  await api.operator('/api/v1/projects/' + restricted + '/chat', { requestId: 'not-in-room', text: '你好', recipient: 'deepseek' }, 400);
  api.assertNoTaskDispatch();
});

test('restarting, reopening the page, posting other turns and replaying a lost response never send old open messages', async t => {
  const api = await setup(t);
  const stale = await api.post('before-restart', '待发送的旧消息');
  const calls = [];
  await api.restart({ casualGraceMs: 0, casualResponder: {
    member: 'codex', async respond({ message, history }) {
      calls.push({ text: message.text, history });
      return '你好';
    },
  } });
  assert.equal((await api.list())[0].awaitingRetry, true);
  assert.equal((await api.claim('deepseek', stale.id)).acquired, false);
  await api.post('before-restart', stale.text);
  const fresh = await api.post('fresh', '刚发的消息');
  await waitForMessage(api, fresh.id, 'replied');
  assert.deepEqual(calls, [{ text: '刚发的消息', history: [] }]);
  const restart = { requestId: 'explicit', claimVersion: stale.claimVersion, recipient: 'codex' };
  await api.operator(projectPath + '/chat/' + stale.id + '/reopen', restart);
  await waitForMessage(api, stale.id, 'replied');
  assert.deepEqual(calls[1], { text: stale.text, history: [] });
  assert.equal(calls.length, 2);
  api.assertNoTaskDispatch();
});

test('a stalled turn times out, late replies cannot replace a retargeted answer and a following turn sees only public history', async t => {
  const delayed = Promise.withResolvers();
  const calls = [];
  const api = await setup(t, { casualGraceMs: 0, casualTimeoutMs: 120, casualResponder: [
    { member: 'antigravity', async respond() { return delayed.promise; } },
    { member: 'codex', async respond({ message, history }) {
      calls.push({ text: message.text, prior: history.map(entry => entry.reply.text) });
      return 'Codex回复' + message.text;
    } },
  ] });
  const path = projectPath + '/chat';
  const first = await api.operator(path, { requestId: 'late', recipient: 'antigravity', text: '甲' });
  const failed = await waitForMessage(api, first.id, 'failed');
  assert.match(failed.failureReason, /超时/);
  assert.deepEqual(calls, []);
  await api.operator(path + '/' + first.id + '/reopen', { requestId: 'redirect', recipient: 'codex', claimVersion: failed.claimVersion });
  const next = await api.operator(path, { requestId: 'next', recipient: 'codex', text: '乙' });
  delayed.resolve('过期的回答');
  await waitForMessage(api, next.id, 'replied');
  assert.deepEqual(calls, [{ text: '甲', prior: [] }, { text: '乙', prior: ['Codex回复甲'] }]);
  assert.equal((await api.list())[0].reply.member, 'codex');
  api.assertNoTaskDispatch();
});

test('an explicit handover aborts the old responder promptly even if the old client ignores cancellation', async t => {
  let original;
  const api = await setup(t, { casualTimeoutMs: 60000, casualResponder: [
    { member: 'codex', respond({ signal }) { original = signal; return new Promise(() => {}); } },
    { member: 'antigravity', async respond() { return 'Antigravity接到了'; } },
  ] });
  const path = projectPath + '/chat';
  const first = await api.operator(path, { requestId: 'chat-one', text: '有人吗', recipient: 'codex' });
  const claimed = await waitForMessage(api, first.id, 'claimed');
  await api.operator(path + '/' + first.id + '/reopen', { requestId: 'transfer', claimVersion: claimed.claimVersion, recipient: 'antigravity' });
  assert.equal((await waitForMessage(api, first.id, 'replied')).reply.text, 'Antigravity接到了');
  assert.equal(original.aborted, true);
  api.assertNoTaskDispatch();
});

test('two authenticated assistants race for one message, then a different assistant can answer the next', async t => {
  const api = await setup(t);
  const text = '刚从图书馆回来。';
  const [first, retry] = await Promise.all([api.post('send-first', text), api.post('send-first', text)]);
  assert.equal(first.id, retry.id);
  assert.equal(first.status, 'open');
  assert.equal((await api.list()).length, 1);
  await api.operator(projectPath + '/chat', { requestId: 'send-first', text: '不同的一句' }, 409);

  const members = ['codex', 'antigravity'];
  const claims = await Promise.all(members.map(member => api.claim(member, first.id)));
  assert.equal(claims.filter(result => result.acquired).length, 1);
  const index = claims.findIndex(result => result.acquired);
  const winner = members[index];
  const other = members[1 - index];
  const { claimToken } = claims[index];
  assert.ok(claimToken);
  assert.ok(!claims[1 - index].claimToken);
  const [claimed] = await api.list();
  assert.equal(claimed.claimedBy, winner);
  assert.equal(claimed.status, 'claimed');
  assert.ok(!JSON.stringify(claimed).includes(claimToken));
  const preview = await api.call(other, 'chat_list', {});
  assert.ok(!JSON.stringify(preview).includes(claimToken));
  const answer = { messageId: first.id, claimToken, requestId: 'answer-first', text: '今天看了什么书？' };
  await api.call(other, 'chat_reply', answer, { denied: true });

  const next = await api.post('send-next', text);
  assert.notEqual(next.id, first.id);
  const anotherClaim = await api.claim(other, next.id);
  assert.ok(anotherClaim.acquired);
  await api.call(other, 'chat_reply', { ...answer, messageId: next.id, claimToken: anotherClaim.claimToken,
    requestId: 'answer-next', text: '路上有没有见到校园里的猫？' });
  await Promise.all([api.call(winner, 'chat_reply', answer), api.call(winner, 'chat_reply', answer)]);
  await api.call(winner, 'chat_reply', { ...answer, requestId: 'replace-first', text: '第二个答案' }, { denied: true });

  await api.restart();
  const messages = await api.list();
  assert.equal(messages.length, 2);
  for (const [turn, member, replyText] of [
    [first, winner, answer.text], [next, other, '路上有没有见到校园里的猫？'],
  ]) {
    const record = messages.find(row => row.id === turn.id);
    assert.equal(record.status, 'replied');
    assert.equal(record.claimedBy, member);
    assert.equal(record.reply.member, member);
    assert.equal(record.reply.text, replyText);
  }
  assert.equal((await api.claim('deepseek', first.id)).acquired, false);
  assert.deepEqual(await api.operator(projectPath + '/tasks'), []);
  api.assertNoTaskDispatch();
});

test('reopening one claimed turn fences a late reply and project members stay scoped', async t => {
  const api = await setup(t);
  const message = await api.post('send-one', '午饭做什么好？');
  const old = await api.claim('codex', message.id);
  const reopen = { requestId: 'reopen-one', claimVersion: old.message.claimVersion };
  const path = `${projectPath}/chat/${message.id}/reopen`;
  assert.equal((await api.operator(path, reopen)).status, 'open');
  const next = await api.claim('deepseek', message.id);
  assert.ok(next.acquired);
  await api.operator(path, { ...reopen, requestId: 'stale-click' }, 409);
  await api.call('codex', 'chat_reply', { messageId: message.id, claimToken: old.claimToken,
    requestId: 'late-reply', text: '旧回复' }, { denied: true });
  await api.call('deepseek', 'chat_reply', { messageId: message.id, claimToken: next.claimToken,
    requestId: 'current-reply', text: '试试番茄炒蛋？' });
  const [record] = await api.list();
  assert.equal(record.reply.member, 'deepseek');
  assert.equal(record.reply.text, '试试番茄炒蛋？');

  const privateRoom = 'codex-only';
  await api.operator('/api/v1/projects', { projectId: privateRoom, title: '另一间聊天', members: ['codex'] });
  const privateMessage = await api.operator(`/api/v1/projects/${privateRoom}/chat`, { requestId: 'private', text: '另一间的消息' });
  await api.call('deepseek', 'chat_list', { projectId: privateRoom }, { denied: true });
  await api.call('deepseek', 'chat_claim', { projectId: privateRoom, messageId: privateMessage.id,
    requestId: 'wrong-room' }, { denied: true });
  await api.call('codex', 'chat_claim', { messageId: privateMessage.id, requestId: 'wrong-project-id' }, { denied: true });
  assert.equal((await api.list()).length, 1);
  api.assertNoTaskDispatch();
});
