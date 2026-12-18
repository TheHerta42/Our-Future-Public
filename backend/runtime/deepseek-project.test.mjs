import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { createDeepseekDirectoryGrant, createDeepseekProjectLink, createDeepseekSessionLink } from './deepseek-project.mjs'

const baseUrl = 'http://127.0.0.1:19387/codex-bridge'
const request = { projectId: 'example-project', workspaceDir: resolve('example-directory'), title: 'Example Project' }

function reply(value, status = 200) {
  return Response.json({ ok: true, protocolVersion: 1, value }, { status })
}

function errorReply(code, status) {
  return Response.json({ ok: false, protocolVersion: 1, error: { code } }, { status })
}

test('only an explicitly supplied local bridge may receive workspace information', async () => {
  const failIfCalled = () => assert.fail('Unexpected bridge operation')
  const manual = createDeepseekProjectLink({ fetchImpl: failIfCalled })
  const remote = createDeepseekProjectLink({ baseUrl: 'http://example.com/bridge', token: 'test-token', fetchImpl: failIfCalled })
  assert.equal((await manual(request)).state, 'manual')
  assert.equal((await remote(request)).state, 'unavailable')
})

test('native registration requires permission and verifies the workspace returned by the bridge', async () => {
  const calls = []
  let allowed = false
  let path = request.workspaceDir
  const link = createDeepseekProjectLink({ baseUrl, token: 'test-token', async fetchImpl(url, init) {
    assert.equal(init.headers.Authorization, 'Bearer test-token')
    assert.equal(init.redirect, 'error')
    calls.push([url, init.method, init.body && JSON.parse(init.body)])
    if (url === `${baseUrl}/workspaces`) return reply({ items: [] })
    if (url === `${baseUrl}/capabilities`) return reply({ capabilities: { workspaces: { create: allowed } } })
    assert.equal(url, `${baseUrl}/workspaces/create`)
    return reply({ workspace: { workspaceId: 'workspace-123', path } })
  } })

  assert.equal((await link(request)).state, 'manual')
  assert.equal(calls.some(([, method]) => method === 'POST'), false)
  allowed = true
  assert.deepEqual(await link(request), { state: 'linked', nativeProjectId: 'workspace-123' })
  const [, , original] = calls.at(-1)
  assert.equal(original.path, request.workspaceDir)
  assert.equal(original.title, request.title)
  path = resolve('different-directory')
  assert.equal((await link(request)).state, 'unavailable')
  assert.equal(calls.at(-1)[2].requestId, original.requestId)
})

test('a pre-existing native workspace is recognized with a read-only bridge token', async () => {
  const link = createDeepseekProjectLink({ baseUrl, token: 'test-token', async fetchImpl(url, init) {
    assert.equal(url, `${baseUrl}/workspaces`)
    assert.equal(init.method, 'GET')
    return reply({ items: [{ workspaceId: 'existing', path: request.workspaceDir, status: 'ok' }] })
  } })
  assert.deepEqual(await link(request), { state: 'linked', nativeProjectId: 'existing' })
})

test('native session linking requires an advertised capability and matching receipt', async () => {
  const sessionId = '11111111-1111-4111-8111-111111111111'
  const taskTitle = '工作台事项标题'
  let allowed = false
  let renameAttachedSession = false
  let matches = true
  let attachCalls = 0
  const link = createDeepseekSessionLink({ baseUrl, token: 'test-token', async fetchImpl(url, init) {
    if (url === `${baseUrl}/capabilities`) return reply({ capabilities: { workspaces: { attachSession: allowed, renameAttachedSession } } })
    attachCalls++
    assert.equal(url, `${baseUrl}/workspaces/attach-session`)
    assert.equal(init.method, 'POST')
    const payload = JSON.parse(init.body)
    assert.equal(payload.path, request.workspaceDir)
    assert.equal(payload.sessionId, sessionId)
    assert.equal(payload.title, renameAttachedSession ? taskTitle : undefined)
    return reply({ attached: true, sessionId: matches ? sessionId : 'different',
      workspace: { workspaceId: 'attached', path: request.workspaceDir },
      ...(renameAttachedSession && { sessionTitleSynced: true }) })
  } })
  const operation = { ...request, sessionId, taskTitle }
  assert.equal((await link(operation)).state, 'manual')
  assert.equal(attachCalls, 0)
  allowed = true
  assert.deepEqual(await link(operation), { state: 'linked', nativeProjectId: 'attached' })
  renameAttachedSession = true
  assert.deepEqual(await link(operation), { state: 'linked', nativeProjectId: 'attached', sessionTitleSynced: true })
  matches = false
  assert.equal((await link(operation)).state, 'unavailable')
})

test('only the opt-in native bridge can request exact directory authorization', async () => {
  let exposed = false
  let code = 'auth/project-directory-forbidden'
  const config = { baseUrl, token: 'test-token', async fetchImpl(url, init) {
    if (url === `${baseUrl}/workspaces`) return reply({ items: [] })
    if (url === `${baseUrl}/capabilities`) {
      return reply({ capabilities: { workspaces: { create: true }, directories: { grant: exposed } } })
    }
    if (url === `${baseUrl}/workspaces/create`) return errorReply(code, 403)
    assert.equal(url, `${baseUrl}/directories/grant`)
    assert.deepEqual(JSON.parse(init.body).path, request.workspaceDir)
    return reply({ granted: true, created: true, directory: request.workspaceDir })
  } }
  const link = createDeepseekProjectLink(config)
  const grant = createDeepseekDirectoryGrant(config)
  assert.equal((await link(request)).state, 'manual')
  assert.equal((await grant(request)).state, 'unsupported')
  exposed = true
  assert.equal((await link(request)).state, 'authorization_required')
  code = 'auth/local-client-only'
  assert.equal((await link(request)).state, 'manual')
  assert.deepEqual(await grant(request), { state: 'granted', created: true, directory: request.workspaceDir })
})
