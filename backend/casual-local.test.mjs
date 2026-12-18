import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCodexChatResponder, localChatResponders } from './casual-local.mjs';
import { apply } from './runtime/deepseek-acp-guard.mjs';
import { startHub } from './server.mjs';

async function scratchDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'our-future-text-check-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test('local chat client selection never assumes project, browser or desktop-only bridges can answer', async t => {
  const scratch = await scratchDir(t);
  const invalid = join(scratch, 'gone.exe');
  assert.deepEqual(localChatResponders({ codex: { executable: invalid }, deepseek: { executable: invalid },
    antigravity: { executable: invalid }, gemini: {} }, {}, { scratch }), []);
  const configured = localChatResponders({ codex: { executable: process.execPath },
    antigravity: { executable: process.execPath } }, {}, { scratch });
  assert.deepEqual(configured.map(x => x.member), ['codex', 'antigravity']);
  assert.deepEqual(await readdir(scratch), []);
});

test('chat-only DeepSeek guard rejects all tool families including inherited project tools and its private checklist', async t => {
  const server = 'our-future-hub-0123456789abcdef';
  const vars = { OUR_FUTURE_ACP_GUARD_SERVER: server, OUR_FUTURE_ACP_TEXT_ONLY: '1' };
  const old = Object.keys(vars).map(key => [key, process.env[key]]);
  Object.assign(process.env, vars);
  t.after(() => { for (const [key, value] of old) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  } });
  t.mock.method(process.stderr, 'write', () => true);
  let guard, created, allowed;
  apply({ tools: { guard(fn) { guard = fn; } }, on(event, fn) { created = fn; } });
  await created({ agent: { ctx: { plugin(plugin) { plugin.apply({ tools: { restrict(mask) { allowed = mask.allow; } } }); } } } });
  assert.deepEqual(allowed, []);
  for (const name of ['todo_write', 'execute', 'file_read', 'mcp__' + server + '__read_context', 'mcp__our-future-hub__finish']) {
    assert.ok(guard({ name }));
  }
});

test('Codex chat reads final answer events only, refuses tool events, and never inherits project or Hub credentials', async t => {
  const scratch = await scratchDir(t);
  const fixture = `
    const mode = process.argv[1];
    const send = x => console.log(JSON.stringify(x));
    process.stdin.setEncoding('utf8');
    let prompt = '';
    process.stdin.on('data', chunk => prompt += chunk);
    process.stdin.on('end', () => {
      if (!prompt.includes('Codex') || !prompt.includes('当前消息') || !prompt.includes('只聊天') || prompt.includes('never-pass')) process.exit(3);
      if (mode === 'auth') { console.error('not logged in'); return process.exit(2); }
      send({type:'item.completed', item:{type:'reasoning', text:'private'}});
      if (mode === 'tool') send({type:'item.started', item:{type:'command_execution'}});
      send({type:'item.completed', item:{type:'agent_message', text:'你好呀'}});
      if (mode !== 'partial') send({type:'turn.completed',usage:{input_tokens:8,output_tokens:2}});
    });
  `;
  for (const [mode, failure] of [['ok'], ['tool', 'chat_capability_requested'], ['auth', 'provider_authentication_required'],
    ['partial', 'provider_turn_incomplete']]) {
    const responder = createCodexChatResponder({ executable: process.execPath }, { scratch, spawnProcess(exe, args, options) {
      assert.ok(args.includes('--ephemeral'));
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('--ignore-user-config'));
      assert.equal(args.at(-1), '-');
      assert.doesNotMatch(JSON.stringify(args), /当前消息|mcp_servers/);
      assert.equal(Object.keys(options.env).some(k => /^OUR_FUTURE|API_KEY|TOKEN/i.test(k)), false);
      return spawn(exe, ['-e', fixture, mode], options);
    } });
    const readings=[];
    const promise = responder.respond({ onUsage:r=>readings.push(r),message: { text: '当前消息', id: 'never-pass' },
      history: [{ text: '只聊天', task: 'never-pass' }], signal: AbortSignal.timeout(5000) });
    if (failure) await assert.rejects(promise, { code: failure });
    else assert.equal(await promise, '你好呀');
    assert.deepEqual(readings.map(r=>r.totalTokens),failure?[]:[10]);
    assert.deepEqual(await readdir(scratch), []);
  }
});

async function installedCli() {
  for (const bin of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    const files = process.platform === 'win32' ? [join(bin, 'codex.exe'),
      join(bin, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64',
        'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')] : [join(bin, 'codex')];
    for (const file of files) if (await stat(file).then(f => f.isFile(), () => false)) return file;
  }
}

test('installed Codex + loopback-only reply fixture: native client stays in chat, two turns retain bounded context', { timeout: 30000 }, async t => {
  const executable = await installedCli();
  if (!executable) return t.skip('未安装本机 Codex CLI');
  const scratch = await scratchDir(t);
  const home = join(scratch, 'isolated');
  await mkdir(home);
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses' || req.headers.authorization) {
      res.writeHead(400).end();
      return;
    }
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    const { input, tools } = JSON.parse(body);
    requests.push({ user: input.findLast(item => item.role === 'user').content[0].text,
      tools: tools.map(tool => tool.name ?? tool.type) });
    const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '本机接话-' + requests.length }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    const id = 'resp_' + randomUUID();
    event('response.created', { response: { id, status: 'in_progress', output: [] } });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { id, status: 'completed', output: [item] } });
    res.end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const chat = createCodexChatResponder({ executable, desktop: { codexHome: home } }, { scratch,
    spawnProcess(exe, argv, options) {
      const proxy = 'http://127.0.0.1:1';
      Object.assign(options.env, { CODEX_HOME: home, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
        HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost', TEMP: home, TMP: home });
      argv.splice(-1, 0, '--model', 'gpt-5-codex', ...['model_provider="fixture"', 'cli_auth_credentials_store="file"',
        'model_providers.fixture.name="Loopback fixture"', 'model_providers.fixture.base_url="' + base + '"',
        'model_providers.fixture.wire_api="responses"', 'model_providers.fixture.requires_openai_auth=false',
        'analytics.enabled=false', 'feedback.enabled=false'].flatMap(value => ['-c', value]));
      return spawn(exe, argv, options);
    } });
  const operatorToken = randomUUID();
  const hub = await startHub({ filename: join(scratch, 'hub.sqlite'), operatorToken, port: 0,
    casualResponder: chat, casualTimeoutMs: 9000, casualGraceMs: 0 });
  try {
    const api = async body => {
      const res = await fetch(hub.origin + '/api/v1/projects/our-future-daily/chat', {
        method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return res.json();
    };
    for (const text of ['第一轮', '继续']) {
      await api({ requestId: randomUUID(), recipient: 'codex', text });
      let current;
      do {
        await delay(30);
        current = (await api()).messages.at(-1);
      } while (['open', 'claimed'].includes(current.status));
      assert.equal(current.status, 'replied', current.failureReason);
      assert.equal(current.reply.text, '本机接话-' + requests.length);
    }
    assert.equal(requests.length, 2);
    assert.match(requests[1].user, /本机接话-1/);
    assert.doesNotMatch(requests[1].user, /inputVersion|handoffId|operatorToken/);
    assert.equal(hub.store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
    // The current noninteractive client advertises its built-in clarification
    // schema, but must have no file, project, network, planning or MCP tools.
    for (const req of requests) assert.deepEqual(req.tools.filter(name => name !== 'request_user_input'), []);
  } finally {
    await hub.close();
    server.closeAllConnections();
    server.close();
  }
});
