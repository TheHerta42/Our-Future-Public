import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAcpRunner } from './acp-runner.mjs'
import { desktopModelOverlay } from './deepseek-acp-profile.mjs'

const sessionId = '00000000-0000-4000-8000-000000000100'
const fakeAcp = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const mode = process.argv[2];
const sessionId = '${sessionId}';
const sticky = mode.startsWith('sticky');
const failure = existsSync('provider-error') ? JSON.parse(readFileSync('provider-error','utf8')) : null;
let model = 'm.default';
const alternative = mode === 'deepseek-route' ? '["gateway-test","vendor/model:free"]' : 'm.alt';
let effort = 'medium';
function options() {
  return [{category:'model',id:'backendModel',currentValue:model,options:[
    {group:'recommended',name:'Recommended',options:[{value:'m.default'},{value:alternative},{value:alternative},{value:'not a model'},...(sticky?[{value:'m.next'}]:[])]}
  ]}, ...(mode.startsWith('thought') ? [{id:'thought_level',category:'thought_level',type:'select',
    currentValue:effort, options:[{value:'low'},{value:'medium'}, ...(model==='m.alt'?[{value:'high'}]:[{value:'xhigh'}]),{value:'weird'}]}] : [])];
}
const packet = data => console.log(JSON.stringify({jsonrpc:'2.0',...data}));
createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  appendFileSync('traffic',JSON.stringify({method,params,model})+'\\n');
  const reply = result => packet({id,result});
  if (failure?.method===method) return packet({id,error:failure.error});
  const reject = code => packet({id,error:{code,message: code===-32000?'Authentication required':'Unsupported'}});
  if (method==='initialize') return reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}},loadSession:mode==='reload'}});
  if (method==='session/new' || method==='session/resume') {
    if (mode==='auth') return reject(-32000);
    if (mode==='exit') return process.exit();
    if (mode==='legacy') return reply({sessionId,models:{currentModelId:model,availableModels:[{modelId:'m.default'},{modelId:'m.alt'}]}});
    if (sticky) {
      if (method==='session/resume') model=readFileSync('last-model','utf8');
      else if (existsSync('client-default')) model=readFileSync('client-default','utf8');
      const freshProbe = method==='session/new' && !params.mcpServers.length;
      if (freshProbe && mode==='sticky-unreported') return reply({sessionId:'probe-session'});
      return reply({sessionId:freshProbe?'probe-session':sessionId,configOptions:options()});
    }
    return reply({sessionId,configOptions:options()});
  }
  if (method==='session/set_model') {
    model=params.modelId;
    return reply({models:{currentModelId:model}});
  }
  if (method==='session/set_config_option') {
    if (params.configId==='thought_level') {
      if (mode!=='thought-mismatch') effort=params.value;
      if (mode==='thought-notify') {
        reply({});
        return setTimeout(()=>packet({method:'session/update',params:{sessionId,
          update:{sessionUpdate:'config_option_update',configOptions:options()}}}),10);
      }
      return reply({configOptions:options()});
    }
    if (params.configId!=='backendModel' || mode==='unavailable') return reject(-32601);
    if (mode==='timeout') return;
    if (mode!=='mismatch') model=params.value;
    if (sticky) writeFileSync('last-model', model);
    if (mode==='notify' || mode==='foreign') {
      reply({});
      return setTimeout(()=> packet({method:'session/update',params:{sessionId:mode==='foreign'?'different':sessionId,
        update:{sessionUpdate:'config_option_update',configOptions:options()}}}),10);
    }
    if (mode==='reload' || mode==='silent') return reply({});
    return reply({configOptions:options()});
  }
  if (method==='session/load') return reply({sessionId,configOptions:options()});
  if (method==='session/prompt') {
    if (mode==='quota-topic') packet({method:'session/update',params:{sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text:'A billing error such as insufficient_quota can be handled in your program.'}
    }}});
    return reply({stopReason:'end_turn'});
  }
  if (method==='session/cancel') return process.exit();
});
`

async function fixture(t, mode) {
  const workDir = await mkdtemp(join(tmpdir(), 'our-future-acp-models-'))
  t.after(() => rm(workDir, { recursive: true, force: true, maxRetries: 5 }))
  await writeFile(join(workDir, 'acp'), fakeAcp)
  const runner = createAcpRunner({ executable: process.execPath, args: ['acp', mode], resumeSessions: true, timeoutMs: 4000 })
  const job = { recipient: 'antigravity', projectId:'test', taskId:'t', handoffId:'h', runId:'r', inputVersion:'v1',
    workspaceDir: workDir, mcpUrl:'http://127.0.0.1:4318/mcp', mcpToken:'fixture-only' }
  const traffic = async () => (await readFile(join(workDir,'traffic'),'utf8')).trim().split('\n').map(JSON.parse)
  return { workDir, runner, job, traffic }
}

test('ACP reads the advertised reasoning option, verifies notifications and rechecks after a model switch', async t => {
  const {runner, workDir, job, traffic} = await fixture(t, 'thought-notify')
  const caps = await runner.probe({workDir})
  assert.deepEqual(caps.reasoning[0], {model:'m.default', levels:['low','medium','xhigh'], current:'medium'})
  const first = await runner.run({...job, requestedModel:'m.alt', reasoningEffort:'high'})
  assert.equal(first.requestedReasoningEffort,'high')
  assert.equal(first.state,'finished')
  const blocked = await runner.run({...job, requestedModel:'m.alt', reasoningEffort:'xhigh'})
  assert.equal(blocked.reason,'provider_reasoning_effort_unavailable')
  assert.equal((await traffic()).filter(call=>call.method==='session/prompt').length,1)
})
test('ACP never prompts if the reasoning setter acknowledges a different level', async t => {
  const {runner, job, traffic} = await fixture(t, 'thought-mismatch')
  const result = await runner.run({...job, reasoningEffort:'low'})
  assert.equal(result.reason,'provider_reasoning_effort_unavailable')
  assert.equal((await traffic()).some(call=>call.method==='session/prompt'),false)
})

test('ACP discovery uses real option IDs and grouped values without sending a prompt or binding tools', async t => {
  const {runner, workDir, traffic} = await fixture(t, 'normal')
  assert.deepEqual(await runner.probe({ workDir }), { probed:true, authStatus:'ready', defaultModel:'m.default',
    candidates:['m.default','m.alt'], switchSupported:true, note:null })
  const calls = await traffic()
  assert.deepEqual(calls.map(x=>x.method), ['initialize','session/new','session/set_config_option'])
  assert.deepEqual(calls[1].params.mcpServers, [])
  assert.deepEqual(calls[2].params, { sessionId, configId:'backendModel', value:'m.default' })
})

test('the ACP model overlay shares desktop routes without loading desktop plugins', () => {
  const acp = [
    { id: 'llm-pi-ai', config: { providers: { acpOnly: { api: 'acp' }, same: { api: 'old' } } } },
    { id: 'acp', config: { sessionListPageSize: 12 } },
  ]
  const desktop = [
    { id: 'llm-pi-ai', config: { providers: { same: { api: 'desktop' }, desktopOnly: { api: 'desktop' } } } },
    { id: 'agent-default-model', config: { provider: 'desktopOnly', model: 'free' } },
    { insert: [{ id: 'desktop-ui', name: 'desktop-ui' }] },
  ]
  const shared = [{ id: 'llm-pi-ai', config: { providers: { same: { api: 'shared' } } } }]
  assert.deepEqual(desktopModelOverlay(acp, desktop, shared), [
    { id: 'llm-pi-ai', config: { providers: { acpOnly: { api: 'acp' }, same: { api: 'shared' }, desktopOnly: { api: 'desktop' } } } },
    { id: 'agent-default-model', config: { provider: 'desktopOnly', model: 'free', reasoningEffort: undefined } },
    { id: 'acp', config: { sessionListPageSize: 12, provider: 'desktopOnly', model: 'free' } },
  ])
})

test('ACP discovery distinguishes authentication, unsupported selection, early close, and slow setter', async t => {
  for (const [mode, expected] of [
    ['auth', {probed:false,authStatus:'login_required',note:'provider_authentication_required'}],
    ['unavailable', {probed:true,authStatus:'ready',switchSupported:false}],
    ['exit', {probed:false,note:'provider_process_closed'}],
    ['timeout', {probed:true,defaultModel:'m.default',switchSupported:null,note:'provider_timeout'}],
  ]) {
    const {runner, workDir} = await fixture(t, mode)
    const value = await runner.probe({workDir,timeoutMs:1200})
    for (const [key, field] of Object.entries(expected)) assert.equal(value[key],field, mode)
  }
})

test('new and resumed ACP sessions confirm the requested model before session/prompt', async t => {
  for (const mode of ['normal','notify','reload','legacy','deepseek-route']) {
    const {runner, job, traffic} = await fixture(t, mode)
    const starts = []
    const requestedModel = mode === 'deepseek-route' ? '["gateway-test","vendor/model:free"]' : 'm.alt'
    const result = await runner.run({...job, requestedModel, ...(mode==='notify' && {resumeSessionId:sessionId})},
      {onStarted: meta => starts.push(meta)})
    assert.equal(result.state,'finished',mode)
    assert.equal(result.effectiveModel,requestedModel)
    assert.equal(result.modelSource,'acp_confirmed')
    assert.equal(starts[0].effectiveModel,requestedModel)
    assert.equal(starts[0].modelSource,'acp_confirmed')
    const calls = await traffic()
    assert.equal(calls.find(x=>x.method==='session/prompt').model,requestedModel)
    if (mode==='notify') assert.ok(calls.some(x=>x.method==='session/resume'))
    if (mode==='reload') assert.ok(calls.some(x=>x.method==='session/load'))
  }
})

test('no ACP prompt starts on rejection, missing model or unverified selection', async t => {
  for (const [mode, requestedModel, reason] of [
    ['normal','bad id','model_unavailable'], ['normal','unknown','model_unavailable'],
    ['unavailable','m.alt','model_switch_rejected'], ['mismatch','m.alt','model_unconfirmed'],
    ['silent','m.alt','model_unconfirmed'], ['foreign','m.alt','model_unconfirmed'],
  ]) {
    const {runner, job, traffic} = await fixture(t, mode)
    const result = await runner.run({...job,requestedModel})
    assert.equal(result.state,'blocked',mode)
    assert.equal(result.reason,reason,mode)
    assert.equal((await traffic()).some(x=>x.method==='session/prompt'),false,mode)
  }
})

test('ACP default choice keeps old launch behavior and explicit same-model selection needs no switch', async t => {
  for (const requestedModel of [undefined,'m.default']) {
    const {runner, job, traffic} = await fixture(t, 'normal')
    const result = await runner.run({...job,requestedModel})
    assert.equal(result.effectiveModel,'m.default')
    assert.equal(result.modelSource,requestedModel ? 'acp_confirmed' : 'acp_default')
    assert.equal((await traffic()).some(x=>x.method==='session/set_config_option'),false)
  }
})

test('a resumed task restores the current client default after a one-turn override, keeping its original conversation', async t => {
  const { runner, job, workDir, traffic } = await fixture(t, 'sticky')
  const overridden = await runner.run({ ...job, requestedModel: 'm.alt' })
  assert.equal(overridden.externalRunId, sessionId)
  assert.equal(overridden.effectiveModel, 'm.alt')
  await writeFile(join(workDir, 'client-default'), 'm.next')
  const started = []
  const restored = await runner.run({ ...job, resumeSessionId: sessionId, resetToClientDefault: true }, {
    onStarted: meta => started.push(meta),
  })
  assert.equal(restored.state, 'finished')
  assert.equal(restored.effectiveModel, 'm.next')
  assert.equal(restored.modelSource, 'acp_default')
  assert.equal(started[0].effectiveModel, 'm.next')
  const calls = await traffic()
  const resume = calls.find(c => c.method === 'session/resume')
  assert.equal(resume.params.sessionId, sessionId)
  assert.deepEqual(calls.filter(c => c.method === 'session/prompt').map(c => [c.params.sessionId, c.model]),
    [[sessionId, 'm.alt'], [sessionId, 'm.next']])
  const probes = calls.filter(c => c.method === 'session/new' && !c.params.mcpServers.length)
  assert.equal(probes.length, 1)
  assert.equal(probes[0].params.cwd, workDir)
})

test('a missing default during restoration leaves the resumed task untouched', async t => {
  const { runner, job, traffic } = await fixture(t, 'sticky-unreported')
  assert.equal((await runner.run({ ...job, requestedModel: 'm.alt' })).state, 'finished')
  const restored = await runner.run({ ...job, resumeSessionId: sessionId, resetToClientDefault: true })
  assert.equal(restored.state, 'blocked')
  assert.equal(restored.reason, 'model_unconfirmed')
  const calls = await traffic()
  assert.equal(calls.some(c => c.method === 'session/resume'), false)
  assert.equal(calls.filter(c => c.method === 'session/prompt').length, 1)
})

const quotaError = { code: -32603, message: 'Internal error', data: { error: { code: 'insufficient_quota' } } }
const rateError = { code: -32603, message: 'Internal error', data: { error: { code: 'rate_limit_exceeded' } } }

test('structured ACP resource failures survive each model-operation fallback and never retry a prompt', async t => {
  for (const [method, error, reason] of [
    ['session/new', quotaError, 'provider_quota_exhausted'],
    ['session/resume', rateError, 'provider_rate_limited'],
    ['session/set_config_option', quotaError, 'provider_quota_exhausted'],
    ['session/load', rateError, 'provider_rate_limited'],
    ['session/prompt', quotaError, 'provider_quota_exhausted'],
    ['session/prompt', { code: -32603, message: 'Internal error', data: { details: 'turn failed: too many requests' } }, 'provider_rate_limited'],
  ]) {
    const { runner, workDir, job, traffic } = await fixture(t, 'reload')
    await writeFile(join(workDir, 'provider-error'), JSON.stringify({ method, error }))
    const result = await runner.run({ ...job, requestedModel: 'm.alt', ...(method === 'session/resume' && { resumeSessionId: sessionId }) })
    assert.equal(result.state, 'blocked', method)
    assert.equal(result.reason, reason, method)
    assert.equal((await traffic()).filter(c => c.method === 'session/prompt').length, method === 'session/prompt' ? 1 : 0)
  }
})

test('ACP discovery retains capability uncertainty and distinguishes authentication from resource limits', async t => {
  const { runner, workDir } = await fixture(t, 'normal')
  await writeFile(join(workDir, 'provider-error'), JSON.stringify({ method: 'session/set_config_option', error: quotaError }))
  const probe = await runner.probe({ workDir })
  assert.equal(probe.note, 'provider_quota_exhausted')
  assert.equal(probe.probed, true)
  assert.equal(probe.authStatus, 'ready')
  assert.equal(probe.switchSupported, null)
  await writeFile(join(workDir, 'provider-error'), JSON.stringify({ method: 'session/new', error: rateError }))
  assert.deepEqual(await runner.checkAuthentication({ workDir }), { status: 'unavailable', code: 'provider_rate_limited' })
  const unavailable = await runner.probe({ workDir })
  assert.equal(unavailable.note, 'provider_rate_limited')
  assert.equal(unavailable.probed, false)
  assert.equal(unavailable.authStatus, 'unknown')
  await writeFile(join(workDir, 'provider-error'), JSON.stringify({ method: 'session/new',
    error: { ...quotaError, code: -32000, message: 'Authentication required' } }))
  assert.deepEqual(await runner.checkAuthentication({ workDir }), { status: 'login_required', code: 'provider_authentication_required' })
})

test('ACP chat distinguishes quota in actual provider errors from a normal assistant discussion of billing', async t => {
  const { runner, workDir } = await fixture(t, 'quota-topic')
  const reply = await runner.chat({ workDir, prompt: 'Explain billing errors.' })
  assert.equal(reply.state, 'finished')
  assert.match(reply.text, /insufficient_quota/)
  await writeFile(join(workDir, 'provider-error'), JSON.stringify({ method: 'session/prompt', error: quotaError }))
  const blocked = await runner.chat({ workDir, prompt: 'Continue.' })
  assert.equal(blocked.state, 'blocked')
  assert.equal(blocked.reason, 'provider_quota_exhausted')
})
