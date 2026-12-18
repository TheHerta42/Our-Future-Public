import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createAcpRunner } from './acp-runner.mjs'
import { createTerminalApproval } from './terminal-approval.mjs'

const credential = 'test-credential-only-for-the-bridge'
const fakeAcp = `
const readline = require('node:readline');
const fs = require('node:fs');
const testKind = process.argv[2];
const send = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));
let decisionRecorded = false;
readline.createInterface({input:process.stdin}).on('line',line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') return send({id:request.id,result:{protocolVersion:1}});
  if (request.method === 'session/new') return send({id:request.id,result:{sessionId:'local-acp',
    models:{currentModelId:'fixture-model'}}});
  if (request.method === 'session/prompt') {
    const structured = ['structured','foreign-hub','foreign-then-qualified','regex-foreign','raw-spoof','antigravity-qualified','qualified-spoof','delegated','delegated-spoof'].includes(testKind);
    send({method:'session/update',params:{sessionId:'local-acp',update:{sessionUpdate:'tool_call',
      toolCallId:'ledger-call',title:'Read ledger from our-future-hub',
      ...(!structured && {name:'mcp__our-future-hub__read_evidence'}),
      ...(['structured','foreign-hub'].includes(testKind) && {mcpServerName:testKind==='structured'?'our-future-hub':'other-mcp',toolName:'claim_next'}),
      ...(testKind==='foreign-then-qualified' && {mcpServerName:'other-mcp',toolName:'apply_project_patch'}),
      ...(testKind==='regex-foreign' && {mcpServerName:'[',toolName:'apply_project_patch'}),
      kind:testKind==='dangerous'||structured?'execute':'read'}}});
    const permission = {id:99,method:'session/request_permission',params:{
      sessionId:testKind==='wrong-session'?'another-session':'local-acp',
      toolCall:{toolCallId:'ledger-call',
        ...(!structured && {name:testKind==='dangerous'?'unit-shell':'mcp__our-future-hub__read_evidence'}),
        ...(testKind==='antigravity-qualified' && {name:'mcp_our-future-hub_claim_next'}),
        ...(['delegated','foreign-then-qualified'].includes(testKind) && {name:'mcp_our-future-hub_apply_project_patch'}),
        rawInput:{hidden:'raw-input-secret',
          ...(testKind==='qualified-spoof' && {name:'mcp_our-future-hub_claim_next'}),
          ...(testKind==='raw-spoof' && {mcpServerName:'our-future-hub',toolName:'claim_next'}),
          ...(testKind==='delegated-spoof' && {mcpServerName:'our-future-hub',toolName:'apply_project_patch'})}},
      reason:'Read v1.\\u001b[31m Contact sample@example.test. token=${credential} https://example.test/?code=never-export',
      options:[{kind:'allow_always',optionId:'permanent',name:'Always allow'},
      ...(testKind==='always-only'?[]:[{kind:'allow_once',optionId:'one-use',name:'Allow once'}]),
      ...(testKind==='multiple-options'?[{kind:'allow_once',optionId:'another',name:'Another one-use choice'}]:[])] }};
    send(permission);
    send(permission);
    return;
  }
  if (request.id === 99 && request.result) {
    if (decisionRecorded) return;
    decisionRecorded = true;
    fs.writeFileSync('mock-decision.json',JSON.stringify(request.result));
    send({id:3,result:{stopReason:'end_turn'}});
    return;
  }
  if (request.method === 'session/cancel') process.exit(0);
});
`

async function exercise(t, mode, requestApproval, approvalMode) {
  const scratch = await mkdtemp(join(tmpdir(), 'our-future-acp-test-'))
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 4 }))
  await writeFile(join(scratch, 'acp'), fakeAcp, 'utf8')
  const runner = createAcpRunner({
    executable: process.execPath, args: ['acp', mode], timeoutMs: 5000, requestApproval, approvalMode,
  })
  const events = []
  const starts = []
  const result = await runner.run({
    projectId: 'ledger-demo', taskId: 'check-totals', handoffId: 'handoff-1',
    runId: 'attempt-1', inputVersion: 'v1', workDir: scratch, recipient: 'antigravity',
    mcpUrl: 'http://127.0.0.1:4318/mcp', mcpToken: credential,
  }, { onEvent: event => events.push(event), onStarted: started => starts.push(started) })
  const outcome = JSON.parse(await readFile(join(scratch, 'mock-decision.json'), 'utf8')).outcome
  if (mode === 'delegated') return { result, outcome, events, starts }
  assert.deepEqual(events.filter(event => event.type !== 'tool_blocked'), [
    { type: 'approval', kind: 'permission', approvalCount: 1 },
    { type: 'approval_result', ...result.approvalDecision },
  ])
  assert.equal(result.approvalDecision.kind, 'permission')
  assert.equal(result.approvalDecision.approvalCount, 1)
  assert.doesNotMatch(JSON.stringify(events), /sample@example|test-credential|raw-input-secret|never-export/)
  assert.equal(result.approvalCount, 1)
  assert.equal(starts.length, 1)
  return { result, outcome, events }
}

test('one explicit consent opts into the offered ACP one-use option and redacts request details', async t => {
  const approvals = []
  const { result, outcome } = await exercise(t, 'normal', async display => {
    approvals.push(display)
    display.onPromptShown()
    await setImmediate()
    return true
  })
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].title, 'Read ledger from our-future-hub')
  assert.equal(approvals[0].name, 'our-future-hub/read_evidence')
  assert.equal(approvals[0].option, 'Allow once')
  assert.match(approvals[0].reason, /Read v1/)
  assert.doesNotMatch(JSON.stringify(approvals), /sample@example|test-credential|raw-input-secret|never-export|\\u001b|Always allow/)
  assert.deepEqual(outcome, { outcome: 'selected', optionId: 'one-use' })
  assert.equal(result.state, 'finished')
  assert.deepEqual(result.approvalDecision, { kind: 'permission', approvalCount: 1,
    outcome: 'approved', reason: 'approved_once', hubTool: 'read_evidence', promptShown: true })
})

test('headless and explicitly declined requests leave the run waiting for approval', async t => {
  const cases = [
    { reason: 'interactive_disabled' },
    { reason: 'terminal_unavailable', mode: 'terminal_unavailable' },
    { reason: 'user_declined', promptShown: true, approve({ onPromptShown }) { onPromptShown(); return false } },
    { reason: 'approval_prompt_failed', approve() { throw new Error('private terminal failure') } },
  ]
  for (const scenario of cases) {
    const { result, outcome } = await exercise(t, 'normal', scenario.approve, scenario.mode)
    assert.deepEqual(outcome, { outcome: 'cancelled' })
    assert.equal(result.state, 'blocked')
    assert.equal(result.reason, 'provider_approval_required')
    assert.equal(result.approvalDecision.outcome, 'denied')
    assert.equal(result.approvalDecision.reason, scenario.reason)
    assert.equal(result.approvalDecision.promptShown, scenario.promptShown ?? false)
  }
})

test('permanent, ambiguous, terminal, foreign-server and foreign-session requests cannot reach the consent prompt', async t => {
  for (const [mode, reason] of [
    ['always-only', 'option_missing'], ['multiple-options', 'option_ambiguous'], ['dangerous', 'unsafe_tool'],
    ['foreign-hub', 'unsafe_tool'], ['foreign-then-qualified', 'unsafe_tool'], ['regex-foreign', 'unsafe_tool'],
    ['raw-spoof', 'unsafe_tool'], ['qualified-spoof', 'unsafe_tool'], ['wrong-session', 'outside_session'],
  ]) {
    let reached = false
    const { result, outcome, events } = await exercise(t, mode, () => { reached = true; return true })
    if (mode === 'dangerous') assert.ok(events.some(event => event.type === 'tool_blocked' && event.tool === 'unit-shell'))
    assert.equal(reached, false, mode)
    assert.deepEqual(outcome, { outcome: 'cancelled' })
    assert.equal(result.reason, 'provider_approval_required')
    assert.equal(result.approvalDecision.reason, reason)
    assert.equal(result.approvalDecision.promptShown, false)
  }
})

test('structured Our Future Hub identity lets the operator confirm a tool categorized as execute', async t => {
  const { result, outcome } = await exercise(t, 'structured', display => {
    assert.equal(display.kind, 'execute')
    assert.equal(display.name, 'our-future-hub/claim_next')
    display.onPromptShown()
    return true
  })
  assert.deepEqual(outcome, { outcome: 'selected', optionId: 'one-use' })
  assert.equal(result.approvalDecision.hubTool, 'claim_next')
  assert.equal(result.approvalDecision.promptShown, true)
  assert.equal(result.state, 'finished')
})

test('the Antigravity ACP tool-call envelope identifies the scoped Hub operation', async t => {
  const { result } = await exercise(t, 'antigravity-qualified', display => {
    assert.equal(display.verifiedHubTool, 'claim_next')
    return true
  })
  assert.equal(result.approvalDecision.outcome, 'approved')
  assert.equal(result.approvalDecision.hubTool, 'claim_next')
})

test('the verified patch tool forwards to Hub authorization with no provider approval prompt', async t => {
  const { result, outcome, events, starts } = await exercise(t, 'delegated', () => assert.fail('Unexpected provider prompt'))
  assert.deepEqual(outcome, { outcome: 'selected', optionId: 'one-use' })
  assert.equal(result.state, 'finished')
  assert.equal(result.approvalCount, 0)
  assert.deepEqual(events, [])
  assert.equal(starts.length, 1)

  const spoof = await exercise(t, 'delegated-spoof', () => assert.fail('Unverified tool must stay blocked'))
  assert.deepEqual(spoof.outcome, { outcome: 'cancelled' })
  assert.equal(spoof.result.approvalDecision.reason, 'unsafe_tool')
})

test('terminal confirmation requires a TTY and explicit y or yes', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  assert.equal(createTerminalApproval({ input, output }), undefined)
  input.isTTY = true
  output.isTTY = true
  const confirm = createTerminalApproval({ input, output })
  let prompts = 0
  const display = { title: 'Read ledger', name: 'read_evidence', reason: 'Fixed snapshot', kind: 'read',
    option: 'Allow once', onPromptShown() { prompts++ } }
  const decline = confirm(display)
  input.write('\n')
  assert.equal(await decline, false)
  const allow = confirm(display)
  input.write('y\n')
  assert.equal(await allow, true)
  assert.equal(prompts, 2)
  const cancellation = new AbortController()
  const pending = confirm({ ...display, signal: cancellation.signal })
  cancellation.abort()
  assert.equal(await pending, false)
})
