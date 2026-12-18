import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from './deepseek-acp-guard.mjs';
import { assignmentPrompt } from './acp-runner.mjs';
import { HUB_PERMISSION_TOOLS, HUB_RECEIPT_TOOLS, NATIVE_TOOL_DENIAL } from './deepseek-native-plugin/hub-tool-names.js';

test('only the current agent-local Hub is advertised and accepted, with actionable corrections for stale names', async t => {
  const server = 'our-future-hub-0123456789abcdef';
  const oldServer = 'our-future-hub-fedcba9876543210';
  const original = process.env.OUR_FUTURE_ACP_GUARD_SERVER;
  process.env.OUR_FUTURE_ACP_GUARD_SERVER = server;
  t.after(() => {
    if (original === undefined) delete process.env.OUR_FUTURE_ACP_GUARD_SERVER;
    else process.env.OUR_FUTURE_ACP_GUARD_SERVER = original;
  });
  const stderr = [];
  t.mock.method(process.stderr, 'write', chunk => { stderr.push(chunk); return true; });
  let guard, created;
  apply({
    tools: { guard(callback) { guard = callback; } },
    on(event, callback) { assert.equal(event, 'agent/created'); created = callback; },
  });
  const masks = [];
  await created({ agent: { ctx: { async plugin(plugin) {
    assert.deepEqual(plugin.inject, ['tools']);
    plugin.apply({ tools: { restrict(mask) { masks.push(mask); } } });
  } } } });
  assert.deepEqual(masks, [{ allow: ['todo_write'] }]);
  assert.equal(guard({ name: 'todo_write' }), undefined);
  const fullName = (scope, op) => `mcp__${scope}__${op}`;
  for (const op of [...HUB_RECEIPT_TOOLS, ...HUB_PERMISSION_TOOLS, 'control']) {
    assert.equal(guard({ name: fullName(server, op) }), undefined);
    for (const stale of ['our-future-hub', oldServer]) {
      assert.ok(guard({ name: fullName(stale, op) }).includes(fullName(server, op)));
    }
  }
  for (let i = 0; i < 100; i++) {
    assert.ok(guard({ name: fullName('our-future-hub', 'claim_next') }).includes(fullName(server, 'claim_next')));
    assert.equal(guard({ name: 'terminal' }), NATIVE_TOOL_DENIAL);
  }
  for (const name of ['claim_next', 'mcp__other__claim_next', fullName(server + '-extra', 'claim_next'),
    fullName(server, 'unknown'), fullName('our-future-hub', 'unknown')]) {
    assert.equal(guard({ name }), NATIVE_TOOL_DENIAL);
  }
  assert.equal(stderr.filter(line => line.endsWith(':terminal\n')).length, 1);
  assert.equal(stderr.filter(line => line.endsWith(':mcp__our-future-hub__claim_next\n')).length, 0);

  const prompt = assignmentPrompt({ projectId: 'demo', handoffId: 'handoff', runId: 'run', resumeSessionId: 'old-session' }, server);
  assert.ok(prompt.includes(fullName(server, 'claim_next')));
  assert.ok(prompt.includes(fullName(server, 'read_context')));
  assert.ok(!prompt.includes(fullName('our-future-hub', 'claim_next')));
});
