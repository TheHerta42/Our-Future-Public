import assert from 'node:assert/strict';
import test from 'node:test';
import { MEMBER_PERSONAS } from './personas.mjs';
import { assignmentPrompt as acpPrompt } from './runtime/acp-runner.mjs';
import { assignmentPrompt as codexPrompt } from './runtime/codex-runner.mjs';
import { mcpResponse } from './rpc.mjs';

const scope = { projectId: 'project', taskId: 'task', handoffId: 'handoff', runId: 'run', inputVersion: 'v1' };

test('each assignment runner keeps the actual member voice when the same stage moves between members', () => {
  for (const [member, build] of [['codex', codexPrompt], ['antigravity', acpPrompt], ['deepseek', acpPrompt]]) {
    const prompt = build({ ...scope, purpose: 'workflow', step: 'supervise', recipient: member });
    assert.ok(prompt.includes(MEMBER_PERSONAS[member].prompt));
    for (const [other, persona] of Object.entries(MEMBER_PERSONAS)) {
      if (other !== member) assert.ok(!prompt.includes(persona.prompt));
    }
    assert.match(prompt, /workflow\.recentChatter/);
    assert.match(prompt, /独立核对定稿和实际成果/);
    assert.match(prompt, /claim_next[\s\S]+read_context[\s\S]+read_evidence/);
    const daily = build({ ...scope, purpose: 'daily', recipient: member });
    assert.ok(daily.includes(MEMBER_PERSONAS[member].prompt));
    assert.doesNotMatch(daily, /recentChatter|独立核对定稿和实际成果/);
  }
});

function call(member, name, args, { chat, execution } = {}) {
  return mcpResponse({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { member }, {}, execution, chat).result;
}

test('pull participants receive their own chat voice only after winning, and workflow guidance on a formal claim', () => {
  for (const [member, persona] of Object.entries(MEMBER_PERSONAS)) {
    for (const acquired of [false, true]) {
      const chat = { claim: () => ({ acquired }) };
      const { structuredContent } = call(member, 'chat_claim', { projectId: 'project', messageId: 'message', requestId: 'request' }, { chat });
      if (acquired) {
        assert.ok(structuredContent.replyGuidance.includes(persona.prompt));
        assert.doesNotMatch(structuredContent.replyGuidance, /finish|read_context|领单|验收/);
      } else assert.equal(structuredContent.replyGuidance, undefined);
    }
    const execution = { readContext: () => ({ mode: 'workflow' }) };
    const { structuredContent } = call(member, 'read_context', { projectId: 'project', handoffId: 'handoff', claimId: 'claim' }, { execution });
    assert.ok(structuredContent.speakingGuidance.includes(persona.prompt));
    assert.match(structuredContent.speakingGuidance, /workflow\.recentChatter/);
  }
});

test('finish accepts empty public text for the Hub fallback and validates typed per-check results', () => {
  const receipt = { projectId: 'project', handoffId: 'handoff', claimId: 'claim', requestId: 'request', inputVersion: 'v1', result: {} };
  const execution = { finish: (_project, _member, body) => body };
  const checks = [{ id: 'A', status: 'passed' }, { id: 'B', status: 'failed', reason: '切换后显示旧数据' }, { id: 'C', status: 'pending' }];
  const send = fields => call('codex', 'finish', { ...receipt, ...fields }, { execution });
  assert.deepEqual(send({ summary: '', checkResults: checks }).structuredContent.checkResults, checks);
  assert.equal(send({ summary: '', publicSummary: '旧接口摘要' }).structuredContent.summary, '旧接口摘要');
  assert.equal(send({ summary: '新摘要', publicSummary: '旧摘要' }).structuredContent.summary, '新摘要');
  for (const invalid of ['A', { status: 'passed' }, { id: 'A', status: 'maybe' }, { id: 'B', status: 'failed', hidden: true }]) {
    assert.equal(send({ checkResults: [invalid] }).isError, true);
  }
});
