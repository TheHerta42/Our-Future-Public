import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAcpRunner } from './acp-runner.mjs'

const fakeAcp = `
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.argv[2];
const send = message => console.log(JSON.stringify({jsonrpc:'2.0', ...message}));
const authError = {code:-32000,message:'Authentication required: fake-private-email@example.test'};
readline.createInterface({input:process.stdin}).on('line',line => {
  const request = JSON.parse(line);
  fs.appendFileSync('traffic.ndjson',JSON.stringify(request)+'\\n');
  if (request.method === 'initialize') {
    if (mode === 'init-error') return send({id:request.id,error:authError});
    return send({id:request.id,result:{protocolVersion:mode === 'bad-protocol' ? 99 : 1}});
  }
  if (request.method === 'session/new') {
    if (mode === 'stall') return;
    if (mode === 'signed-out') return send({id:request.id,error:authError});
    if (mode === 'generic-error') return send({id:request.id,error:{code:-32000,message:'OAuth network connection timed out'}});
    if (mode === 'wrong-code') return send({id:request.id,error:{...authError,code:-32603}});
    if (mode === 'permission') {
      send({id:'ask',method:'session/request_permission',params:{toolCall:{name:'foreign'}}});
      return;
    }
    return send({id:request.id,result:mode === 'missing-session' ? {} : {sessionId:'fixture-session'}});
  }
  if (request.id === 'ask' && request.error) return send({id:2,result:{sessionId:'fixture-session'}});
});
`

async function fixture(t, mode, options) {
  const workDir = await mkdtemp(join(tmpdir(), 'our-future-auth-test-'))
  t.after(() => rm(workDir, { recursive: true, force: true, maxRetries: 4 }))
  await writeFile(join(workDir, 'acp'), fakeAcp, 'utf8')
  return { workDir, runner: createAcpRunner({
    executable: process.execPath, args: ['acp', mode], authCheckTimeoutMs: 3000, ...options,
  }) }
}

async function readTraffic(workDir) {
  return (await readFile(join(workDir, 'traffic.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
}

test('a cached ACP session is ready without prompting a model or registering tools', async t => {
  const { workDir, runner } = await fixture(t, 'ready')
  assert.deepEqual(await runner.checkAuthentication({ workDir }), { status: 'ready' })
  const traffic = await readTraffic(workDir)
  assert.deepEqual(traffic.map(message => message.method), ['initialize', 'session/new'])
  assert.deepEqual(traffic[1].params, { cwd: workDir, mcpServers: [] })
})

test('only the explicit ACP authentication-required session response is treated as signed out', async t => {
  for (const [mode, status, code] of [
    ['signed-out', 'login_required', 'provider_authentication_required'],
    ['generic-error', 'unavailable', 'provider_probe_failed'],
    ['wrong-code', 'unavailable', 'provider_probe_failed'],
    ['init-error', 'unavailable', 'provider_probe_failed'],
    ['bad-protocol', 'unavailable', 'provider_protocol_unsupported'],
    ['missing-session', 'unavailable', 'provider_session_missing'],
  ]) {
    const { workDir, runner } = await fixture(t, mode)
    assert.deepEqual(await runner.checkAuthentication({ workDir }), { status, code }, mode)
  }
})

test('an authentication check cannot route unexpected provider permission prompts', async t => {
  let requestedApproval = false
  const { workDir, runner } = await fixture(t, 'permission', {
    requestApproval() { requestedApproval = true; return true },
  })
  assert.deepEqual(await runner.checkAuthentication({ workDir }), { status: 'ready' })
  assert.equal(requestedApproval, false)
  const traffic = await readTraffic(workDir)
  assert.equal(traffic.length, 3)
  assert.equal(traffic[2].id, 'ask')
  assert.equal(traffic[2].error.code, -32601)
  assert.equal(traffic.some(message => message.method === 'session/prompt'), false)
})

test('the bounded authentication check reports timeouts and cancellation without reclassifying them', async t => {
  const { workDir, runner } = await fixture(t, 'stall', { authCheckTimeoutMs: 100 })
  assert.deepEqual(await runner.checkAuthentication({ workDir }), { status: 'unavailable', code: 'provider_timeout' })
  assert.deepEqual(await runner.checkAuthentication({ workDir, signal: AbortSignal.abort() }),
    { status: 'unavailable', code: 'provider_cancelled' })
})
