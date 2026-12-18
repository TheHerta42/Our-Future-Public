import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CasualChat } from './casual-chat.mjs';
import { createGeminiChatResponder, startCasualWorker } from './casual-runner.mjs';
import { createAcpRunner } from './runtime/acp-runner.mjs';
import { HubStore } from './store.mjs';

const project = 'casual-room';

function room(t) {
  const store = new HubStore(':memory:');
  const chat = new CasualChat(store);
  const workers = [];
  const errors = [];
  store.registerProject({ projectId: project, title: 'Casual room' });
  t.after(async () => {
    for (const worker of workers) await worker.close();
    store.close();
    assert.deepEqual(errors, []);
  });
  return {
    chat,
    post(text) { return chat.post(project, { requestId: randomUUID(), text }); },
    worker(responder, graceMs = 0) {
      const worker = startCasualWorker(chat, responder, { graceMs, reportError: error => errors.push(error) });
      workers.push(worker);
      return worker;
    },
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('timed out waiting for chat state');
}

test('competing workers start just one model and preserve project-local conversation context', async t => {
  const { chat, post, worker } = room(t);
  const first = post('刚才去散步了');
  let calls = [];
  function responder(member) {
    return { member, async respond({ message, history }) {
      calls.push({ member, id: message.id, history });
      await delay(5);
      return '散步开心吗？';
    } };
  }
  const one = worker(responder('antigravity'));
  const two = worker(responder('deepseek'));
  await until(() => chat.list(project).messages[0].status === 'replied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, first.id);
  assert.deepEqual(calls[0].history, []);
  const second = post('特别开心！');
  one.wake();
  two.wake();
  await until(() => chat.list(project).messages[1].status === 'replied');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].id, second.id);
  assert.equal(calls[1].history[0].reply.text, '散步开心吗？');
});

test('a failed attempt waits for manual reopen, a stale completion cannot publish', async t => {
  const { chat, post, worker } = room(t);
  const message = post('最近好吗');
  let calls = 0;
  let release;
  const instance = worker({ member: 'antigravity', async respond({ signal }) {
    calls++;
    if (calls === 1) throw Object.assign(new Error('secret detail'), { code: 'provider_authentication_required' });
    if (calls === 2) {
      await new Promise(resolve => { release = resolve; });
      assert.equal(signal.aborted, true);
      return '过期结果';
    }
    return '最近挺好的';
  } });
  const current = () => chat.list(project).messages[0];
  await until(() => current().status === 'failed');
  assert.match(current().failureReason, /登录/);
  assert.doesNotMatch(current().failureReason, /secret/);
  instance.wake();
  await delay(10);
  assert.equal(calls, 1);
  const reopen = () => {
    chat.reopen(project, { requestId: randomUUID(), messageId: message.id, claimVersion: current().claimVersion });
    instance.wake();
  };
  reopen();
  await until(() => !!release);
  reopen();
  release();
  await until(() => current().status === 'replied');
  assert.equal(current().reply.text, '最近挺好的');
  assert.equal(calls, 3);
});

test('an active member can take an open or freshly reopened message before automatic generation', async t => {
  const { chat, post, worker } = room(t);
  const one = post('大家好');
  const current = () => chat.list(project).messages[0];
  let calls = 0;
  const instance = worker({ member: 'antigravity', async respond() { calls++; return '自动回复'; } }, 100);
  await delay(10);
  const claim = member => chat.claim(project, member, { requestId: randomUUID(), messageId: one.id });
  assert.ok(claim('codex').acquired);
  await delay(115);
  assert.equal(calls, 0);
  // The original post is older than the grace period; reopen grants a new one.
  chat.reopen(project, { requestId: randomUUID(), messageId: one.id, claimVersion: current().claimVersion });
  instance.wake();
  await delay(10);
  const second = claim('deepseek');
  assert.ok(second.acquired);
  chat.reply(project, 'deepseek', { requestId: randomUUID(), messageId: one.id, claimToken: second.claimToken, text: '你好呀' });
  await delay(110);
  assert.equal(calls, 0);
  assert.equal(current().reply.member, 'deepseek');
});

test('Gemini receives only public chat contents in a private workspace with the tool-free agent selected', async () => {
  let workspace;
  const responder = createGeminiChatResponder({ OUR_FUTURE_AGY_PATH: process.execPath }, { userDefaults: true,
    createRunner({ executable, args }) {
      assert.equal(executable, process.execPath);
      assert.deepEqual(args, ['acp', '--disable-telemetry', '--agent', 'our-future-chat', '--sandbox']);
      return { async chat({ workDir, prompt }) {
        workspace = workDir;
        const definition = await readFile(join(workDir, '.agents', 'agents', 'our-future-chat.md'), 'utf8');
        assert.match(definition, /本轮由 Antigravity 处理/);
        assert.doesNotMatch(definition, /finish|领单|recentChatter/);
        assert.ok((await stat(join(workDir, '.git'))).isDirectory());
        assert.match(definition, /tools: \[\]/);
        assert.match(definition, /excludeDefaultComponents: true/);
        assert.match(definition, /inheritCustomizations: false/);
        assert.match(prompt, /之前的公开聊天/);
        assert.match(prompt, /Codex/);
        assert.match(prompt, /天气好/);
        assert.match(prompt, /现在出门吗/);
        assert.doesNotMatch(prompt, /foreign task detail|hidden-identifier/);
        return { state: 'finished', text: '走呀！' };
      } };
    },
  });
  const text = await responder.respond({
    message: { id: 'hidden-identifier', text: '现在出门吗', body: 'foreign task detail' },
    history: [{ text: '天气好', reply: { text: '阳光不错', member: 'codex' } }],
    signal: new AbortController().signal,
  });
  assert.equal(text, '走呀！');
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
});

const fixture = `
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.argv[2];
const send = body => console.log(JSON.stringify({jsonrpc:'2.0', ...body}));
const update = (sessionId, sessionUpdate, text) => send({method:'session/update',params:{sessionId,
  update:{sessionUpdate, content:{type:'text',text}}}});
readline.createInterface({input:process.stdin}).on('line',line => {
  const msg = JSON.parse(line);
  fs.appendFileSync('traffic', line + '\\n');
  if (msg.method === 'initialize') return send({id:msg.id,result:{protocolVersion:1}});
  if (msg.method === 'session/new') {
    if(mode==='signed-out') return send({id:msg.id,error:{code:-32000,message:'Authentication required: private@example.test'}});
    return send({id:msg.id,result:{sessionId:'s'}});
  }
  if (msg.method !== 'session/prompt') return;
  if(mode==='tool') return send({id:77,method:'session/request_permission',params:{sessionId:'s',options:[]}});
  if(mode==='internal-tool') return update('s','tool_call','no tools in this session');
  update('other','agent_message_chunk','cross-session');
  update('s','agent_thought_chunk','private thoughts');
  if(mode!=='empty') {
    update('s','agent_message_chunk','你好');
    update('s','agent_message_chunk','呀！');
  }
  send({id:msg.id,result:{stopReason:'end_turn'}});
});
`;

test('text ACP exposes no Hub tools, denies permissions and only accepts a complete assistant answer', async t => {
  for (const [mode, reason] of [['ok', null], ['empty', 'chat_reply_empty'], ['tool', 'chat_capability_requested'],
    ['internal-tool', 'chat_capability_requested'], ['signed-out', 'provider_authentication_required']]) {
    const dir = await mkdtemp(join(tmpdir(), 'our-future-chat-wire-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
    await writeFile(join(dir, 'acp'), fixture);
    const acp = createAcpRunner({ executable: process.execPath, args: ['acp', mode], timeoutMs: 2500,
      requestApproval: () => { throw new Error('chat must never prompt for approval'); } });
    const result = await acp.chat({ workDir: dir, prompt: '你好' });
    const wire = (await readFile(join(dir, 'traffic'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(wire[0].params.clientCapabilities, {});
    assert.deepEqual(wire[1].params.mcpServers, []);
    assert.equal(wire.filter(msg => msg.method === 'session/prompt').length, mode === 'signed-out' ? 0 : 1);
    if (reason) assert.equal(result.reason, reason);
    else assert.deepEqual(result, { state: 'finished', text: '你好呀！' });
    if (mode === 'tool') assert.equal(wire.find(msg => msg.id === 77)?.result?.outcome?.outcome, 'cancelled');
  }
});
