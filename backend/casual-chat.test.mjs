import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CasualChat } from './casual-chat.mjs';
import { HubStore } from './store.mjs';

function createRoom(store, projectId = 'room', members) {
  store.registerProject({ projectId, title: '日常聊天', members });
}

test('legacy chat migration preserves receipts, holds stale messages and marks interrupted automatic turns for manual retry', t => {
  const path = mkdtempSync(join(tmpdir(), 'our-future-chat-migration-'));
  const file = join(path, 'room.sqlite');
  let store = new HubStore(file);
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }); });
  createRoom(store);
  let chat = new CasualChat(store);
  const first = chat.post('room', { requestId: 'existing', text: '原版记录' });
  const stale = chat.post('room', { requestId: 'old-open', text: '旧版待接话' });
  const claim = chat.claim('room', 'codex', { requestId: 'first-claim', messageId: first.id });
  const posted = chat.reply('room', 'codex', { requestId: 'first-reply', messageId: first.id, claimToken: claim.claimToken, text: '原版答复' });
  // Return the isolated fixture to the previous production schema.
  store.db.exec(`DROP INDEX chat_current_open;
    ALTER TABLE chat_messages DROP COLUMN recipient;
    ALTER TABLE chat_messages DROP COLUMN automatic_epoch;
    ALTER TABLE chat_messages DROP COLUMN claimed_automatically;`);
  store.close();
  store = new HubStore(file);
  chat = new CasualChat(store);
  assert.deepEqual(chat.list('room').messages[0], posted);
  assert.equal(chat.list('room').messages[1].awaitingRetry, true);
  assert.equal(chat.nextOpen('codex'), null);
  assert.equal(chat.post('room', { requestId: 'old-open', text: '旧版待接话' }).id, stale.id);
  assert.equal(chat.nextOpen('codex'), null);
  chat.reopen('room', { messageId: stale.id, requestId: 'continue', claimVersion: stale.claimVersion, recipient: 'codex' });
  const interrupted = chat.claim('room', 'codex', { requestId: 'auto', messageId: stale.id }, { automatic: true });
  assert.equal(interrupted.acquired, true);
  store.close();
  store = new HubStore(file);
  chat = new CasualChat(store);
  const item = chat.list('room').messages[1];
  assert.equal(item.status, 'failed');
  assert.match(item.failureReason, /重新接话/);
  assert.equal(chat.nextOpen('codex'), null);
  assert.throws(() => chat.reply('room', 'codex', { requestId: 'late', messageId: stale.id,
    claimToken: interrupted.claimToken, text: '过期答案' }), { code: 'CHAT_CLAIM_LOST' });
});

test('claim and reply survive restarts, fence stale grants and permit independent turns', t => {
  const path = mkdtempSync(join(tmpdir(), 'our-future-chat-'));
  let store = new HubStore(join(path, 'store.db'));
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }); });
  createRoom(store);
  let chat = new CasualChat(store);
  const post = (text, requestId) => chat.post('room', { text, requestId });
  const first = post('第一句', 'post-1');
  const second = post('第二句', 'post-2');
  assert.equal(post('第一句', 'post-1').id, first.id);
  assert.throws(() => post('换内容', 'post-1'), { code: 'REQUEST_CONFLICT' });

  const claim = { requestId: 'claim-1', messageId: first.id };
  const grant = chat.claim('room', 'deepseek', claim);
  assert.ok(grant.acquired);
  assert.equal(chat.claim('room', 'deepseek', claim).claimToken, grant.claimToken);
  assert.equal(chat.claim('room', 'deepseek', { ...claim, requestId: 'same-member' }).acquired, false);
  assert.equal(chat.claim('room', 'codex', claim).acquired, false);
  assert.equal(chat.nextOpen('antigravity').id, second.id);
  const other = chat.claim('room', 'codex', { requestId: 'claim-2', messageId: second.id });
  assert.ok(other.acquired);
  assert.equal(chat.nextOpen('antigravity'), null);

  store.close();
  store = new HubStore(join(path, 'store.db'));
  chat = new CasualChat(store);
  assert.equal(chat.list('room').messages[0].claimedBy, 'deepseek');
  assert.equal(chat.claim('room', 'deepseek', claim).claimToken, grant.claimToken);

  const reset = { messageId: first.id, requestId: 'reopen', claimVersion: grant.message.claimVersion };
  assert.equal(chat.reopen('room', reset).status, 'open');
  const renewed = chat.claim('room', 'deepseek', { ...claim, requestId: 'claim-3' });
  assert.notEqual(renewed.claimToken, grant.claimToken);
  assert.equal(renewed.message.claimVersion, 2);
  assert.equal(chat.reopen('room', reset).status, 'claimed'); // old click replay is harmless
  assert.throws(() => chat.reopen('room', { ...reset, requestId: 'stale' }), { code: 'CHAT_STATE_CHANGED' });
  assert.deepEqual(chat.claim('room', 'deepseek', claim), { acquired: false, message: renewed.message });
  const reply = { requestId: 'reply', messageId: first.id, claimToken: grant.claimToken, text: '接第一句' };
  assert.throws(() => chat.reply('room', 'deepseek', reply), { code: 'CHAT_CLAIM_LOST' });
  assert.throws(() => chat.reply('room', 'codex', { ...reply, claimToken: renewed.claimToken }), { code: 'CHAT_CLAIM_LOST' });
  reply.claimToken = renewed.claimToken;
  const done = chat.reply('room', 'deepseek', reply);
  assert.equal(done.reply.text, '接第一句');
  assert.deepEqual(chat.reply('room', 'deepseek', reply), done);
  assert.throws(() => chat.reply('room', 'deepseek', { ...reply, requestId: 'second-reply' }), { code: 'CHAT_CLAIM_LOST' });
  assert.throws(() => chat.reopen('room', { messageId: first.id, claimVersion: 2, requestId: 'late' }), { code: 'CHAT_STATE_CHANGED' });
  assert.equal(chat.claim('room', 'deepseek', { ...claim, requestId: 'claim-3' }).acquired, false);

  const failure = { messageId: second.id, claimToken: other.claimToken, reason: '连接中断' };
  const failed = chat.fail('room', 'codex', failure);
  assert.equal(failed.failureReason, failure.reason);
  assert.equal(failed.status, 'failed');
  assert.equal(chat.nextOpen('codex'), null);
  assert.equal(chat.reopen('room', { messageId: second.id, claimVersion: failed.claimVersion, requestId: 'retry-failed' }).status, 'open');
  assert.equal(chat.nextOpen('codex').id, second.id);
  assert.match(JSON.stringify(chat.list('room')), /接第一句/);
  assert.ok(!JSON.stringify(chat.list('room')).includes(other.claimToken));
});

test('project history pagination, bounded past context, and membership are independent of tasks', t => {
  const store = new HubStore(':memory:');
  t.after(() => store.close());
  const chat = new CasualChat(store);
  createRoom(store, 'private', ['codex']);
  createRoom(store);
  const hidden = chat.post('private', { text: '另一项目', requestId: '0' });
  const turns = Array.from({ length: 102 }, (_, index) => chat.post('room', { text: String(index), requestId: String(index) }));
  assert.equal(chat.nextOpen('codex').id, hidden.id);
  assert.deepEqual(chat.nextOpen('antigravity'), turns[0]);
  assert.throws(() => chat.list('private', 'antigravity'), { code: 'FORBIDDEN' });
  assert.throws(() => chat.claim('room', 'codex', { messageId: hidden.id, requestId: 'other-room' }), { code: 'CHAT_NOT_FOUND' });
  assert.throws(() => chat.claim('room', 'user', { messageId: turns[0].id, requestId: 'operator' }), { code: 'CHAT_MEMBER_REQUIRED' });
  const latest = chat.list('room');
  assert.deepEqual(latest.messages, turns.slice(2));
  assert.equal(latest.nextBefore, turns[2].id);
  assert.deepEqual(chat.list('room', 'deepseek', { before: latest.nextBefore }), { messages: turns.slice(0, 2), nextBefore: null });
  assert.deepEqual(chat.contextBefore('room', turns[50].id, 'codex'), turns.slice(38, 50));
  assert.throws(() => chat.contextBefore('private', hidden.id, 'antigravity'), { code: 'FORBIDDEN' });
  assert.throws(() => chat.post('room', { requestId: 'blank', text: '   ' }), { code: 'INVALID_CHAT_TEXT' });
  assert.deepEqual(store.listTasks('room', 'user'), []);
});
