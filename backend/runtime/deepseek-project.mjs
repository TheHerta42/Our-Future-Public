import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'

const manualLink = {
  state: 'manual',
  detail: '在 DeepSeek Harness 的工作区选择器中添加同一个项目目录。',
}

function normalizedPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null
  const normalized = normalize(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function localBridgeUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) && url.port &&
      !url.username && !url.password && !url.search && !url.hash && url.pathname !== '/') {
      return url.href.replace(/\/+$/, '')
    }
  } catch {
    // Only an explicitly configured loopback bridge is eligible.
  }
  return null
}

export function bridgeRequest({ baseUrl, token, fetchImpl = fetch }) {
  const endpoint = localBridgeUrl(baseUrl)
  if (!endpoint || typeof token !== 'string' || !/^\S+$/.test(token)) return null

  return async (path, payload, signal) => {
    const response = await fetchImpl(`${endpoint}${path}`, {
      method: payload ? 'POST' : 'GET',
      redirect: 'error',
      signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(payload ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    })
    if (!response.ok) {
      const reply = await response.json().catch(() => null)
      const errorCode = reply?.ok === false && reply.protocolVersion === 1 && typeof reply.error?.code === 'string'
        ? reply.error.code : undefined
      return { status: response.status, errorCode }
    }
    const reply = await response.json()
    if (reply?.ok !== true || reply.protocolVersion !== 1) return { status: 502 }
    return { status: response.status, value: reply.value, requestId: reply.requestId }
  }
}

// Compatible with both the local Our Future bundle and codex-dsh-collab protocol v1.
export function createDeepseekProjectLink(config = {}) {
  if (!config.baseUrl && !config.token) return async () => ({ ...manualLink })
  const request = bridgeRequest(config)
  if (!request) {
    return async () => ({ state: 'unavailable', detail: 'DeepSeek 工作区桥接需要有效的回环地址和授权凭证。' })
  }

  return async ({ projectId, title, workspaceDir, signal: cancellation }) => {
    const expectedPath = normalizedPath(workspaceDir)
    if (!expectedPath) return { state: 'unavailable', detail: 'DeepSeek 工作区需要本机绝对目录。' }
    const matches = workspace => typeof workspace?.workspaceId === 'string' && workspace.workspaceId &&
      normalizedPath(workspace.path) === expectedPath
    const linked = workspace => ({ state: 'linked', nativeProjectId: workspace.workspaceId })
    const limit = AbortSignal.timeout(5000)
    const signal = cancellation ? AbortSignal.any([limit, cancellation]) : limit

    try {
      const listing = await request('/workspaces', undefined, signal)
      if (listing.status === 401 || listing.status === 403) {
        return { ...manualLink, detail: 'DeepSeek 工作区桥接未获授权，请在 DeepSeek Harness 中添加同一目录。' }
      }
      if (Array.isArray(listing.value?.items)) {
        const workspace = listing.value.items.find(item => item.status === 'ok' && matches(item))
        if (workspace) return linked(workspace)
      }

      const capability = await request('/capabilities', undefined, signal)
      if (capability.value?.capabilities?.workspaces?.create !== true) {
        return { ...manualLink, detail: 'DeepSeek 桥接未开放工作区创建，请在 DeepSeek Harness 中添加同一目录。' }
      }
      const digest = createHash('sha256').update(JSON.stringify([projectId, expectedPath, title])).digest('hex')
      const result = await request('/workspaces/create', {
        requestId: `our-future-${digest}`,
        path: workspaceDir,
        title,
      }, signal)
      const workspace = result.value?.workspace
      if (matches(workspace)) return linked(workspace)
      if (result.status === 403 && result.errorCode === 'auth/project-directory-forbidden' &&
        capability.value.capabilities?.directories?.grant === true) {
        return { state: 'authorization_required', detail: 'DeepSeek 桌面端需要授权此项目的确切目录。' }
      }
      if (result.status === 401 || result.status === 403) {
        return { ...manualLink, detail: 'DeepSeek 桥接对这一路径没有创建权限，请在 DeepSeek Harness 中添加同一目录。' }
      }
      return { state: 'unavailable', detail: 'DeepSeek 桥接未确认登记同一个工作区。' }
    } catch {
      return { state: 'unavailable', detail: '无法读取已配置的 DeepSeek 工作区桥接，请核对桌面端连接。' }
    }
  }
}

export function createDeepseekDirectoryGrant(config = {}) {
  const request = bridgeRequest(config)
  if (!request) return null
  return async ({ projectId, workspaceDir, signal: cancellation }) => {
    const expectedPath = normalizedPath(workspaceDir)
    if (!expectedPath) return { state: 'unavailable', detail: '请选择实际存在的本机项目目录。' }
    const limit = AbortSignal.timeout(5000)
    const signal = cancellation ? AbortSignal.any([limit, cancellation]) : limit

    try {
      const capability = await request('/capabilities', undefined, signal)
      if (!capability.value) return { state: 'unavailable', detail: '暂时无法确认 DeepSeek 桌面端的授权能力。' }
      if (capability.value.capabilities?.directories?.grant !== true) {
        return { state: 'unsupported', detail: 'DeepSeek 桌面端未开放工作台目录授权。' }
      }
      const digest = createHash('sha256').update(JSON.stringify([projectId, expectedPath])).digest('hex')
      const result = await request('/directories/grant', { requestId: `our-future-${digest}`, path: workspaceDir }, signal)
      if (result.value?.granted === true && normalizedPath(result.value.directory) === expectedPath) {
        return { state: 'granted', directory: result.value.directory, created: result.value.created === true }
      }
      if (result.errorCode === 'auth/project-directory-changed') {
        return { state: 'unavailable', detail: '该目录的实际路径已变化，请刷新后重新确认。' }
      }
      return { state: 'unavailable', detail: 'DeepSeek 桌面端未确认保存此项目的目录授权。' }
    } catch {
      return { state: 'unavailable', detail: '无法连接 DeepSeek 桌面端以授权项目目录。' }
    }
  }
}

export function createDeepseekSessionLink(config = {}) {
  const request = bridgeRequest(config)
  if (!request) return null
  return async ({ projectId, workspaceDir, sessionId, taskTitle, signal: cancellation }) => {
    const expectedPath = normalizedPath(workspaceDir)
    if (!expectedPath || typeof sessionId !== 'string' || !sessionId) {
      return { state: 'unavailable', detail: 'DeepSeek 会话归组需要实际项目目录和会话编号。' }
    }

    const limit = AbortSignal.timeout(5000)
    const signal = cancellation ? AbortSignal.any([limit, cancellation]) : limit
    try {
      const capability = await request('/capabilities', undefined, signal)
      const capabilities = capability.value?.capabilities?.workspaces
      if (capabilities?.attachSession !== true) {
        return { state: 'manual', detail: '当前 DeepSeek 桌面桥接未开放已有会话归组。' }
      }
      const title = capabilities.renameAttachedSession === true && typeof taskTitle === 'string' ? taskTitle.trim() : ''
      const digest = createHash('sha256').update(JSON.stringify([projectId, expectedPath, sessionId])).digest('hex')
      const result = await request('/workspaces/attach-session', {
        requestId: `our-future-${digest}`, path: workspaceDir, sessionId,
        ...(title && title.length <= 200 && { title }),
      }, signal)
      const workspace = result.value?.workspace
      if (result.value?.attached === true && result.value.sessionId === sessionId &&
        typeof workspace?.workspaceId === 'string' && workspace.workspaceId && normalizedPath(workspace.path) === expectedPath) {
        return { state: 'linked', nativeProjectId: workspace.workspaceId,
          ...(title && typeof result.value.sessionTitleSynced === 'boolean' && { sessionTitleSynced: result.value.sessionTitleSynced }) }
      }
      return { state: 'unavailable', detail: 'DeepSeek 桌面端未确认这个会话已归入同目录工作区。' }
    } catch {
      return { state: 'unavailable', detail: '无法连接 DeepSeek 桌面桥接以归组会话。' }
    }
  }
}
