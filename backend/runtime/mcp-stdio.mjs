import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import { GEMINI_TASK_TOOLS, HUB_LOCAL_ACTION_TOOLS, HUB_PERMISSION_TOOLS, HUB_PERMISSION_TOOL_TIMEOUT_MS } from './deepseek-native-plugin/hub-tool-names.js'

const longerCalls = new Set([...HUB_PERMISSION_TOOLS, ...GEMINI_TASK_TOOLS, 'read_context'])

async function fromEventStream(response, id) {
  const stream = response.body?.pipeThrough(new TextDecoderStream())
  if (!stream) throw new Error('Missing MCP stream')
  const reader = stream.getReader()
  let buffer = ''
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      buffer += next.value
      if (buffer.length > 1024 * 1024) throw new Error('MCP reply is too large')
      let frame
      while ((frame = /\r?\n\r?\n/.exec(buffer))) {
        const split = frame.index
        const event = buffer.slice(0, split)
        buffer = buffer.slice(split + frame[0].length)
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = JSON.parse(data)
        if (message.id === id) return message
      }
    }
    throw new Error('MCP stream ended before the reply')
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function serveMcpStdio(credentialFor, describeFailure, {
  input = process.stdin, output = process.stdout, actionWaitMs = 25_000,
} = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  const write = message => output.write(JSON.stringify(message) + '\n')
  let sessionId
  let protocolVersion
  let sessionKey
  let lifetime = new AbortController()
  const actions = new Map()
  const stop = () => { lifetime.abort(); actions.clear() }

  async function exchange(message, credential, signal) {
    let stage = 'transport'
    let status
    try {
      const headers = {
        authorization: 'Bearer ' + credential.token,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      }
      if (sessionId) headers['mcp-session-id'] = sessionId
      if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion
      const timeout = message.method === 'tools/call' && longerCalls.has(message.params?.name)
        ? HUB_PERMISSION_TOOL_TIMEOUT_MS : 20_000
      const response = await fetch(credential.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
      status = response.status
      stage = 'http'
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error('MCP HTTP request failed')
      }
      stage = 'reply'
      sessionId = response.headers.get('mcp-session-id') ?? sessionId
      if (message.id === undefined) {
        await response.body?.cancel()
        return
      }
      const data = response.headers.get('content-type')?.includes('text/event-stream')
        ? await fromEventStream(response, message.id)
        : await response.json()
      if (data?.id !== message.id) throw new Error('MCP reply ID did not match')
      if (message.method === 'initialize') protocolVersion = data.result?.protocolVersion
      return data
    } catch (error) {
      const detail = describeFailure?.({ method: message.method, stage, status, scopeDenied: error?.code === 'MCP_SCOPE' })
      if (message.id !== undefined) return { jsonrpc: '2.0', id: message.id,
        error: { code: -32000, message: detail ?? 'Our Future Hub MCP request failed' } }
    }
  }

  // Some ACP clients stop waiting for a single tool call at 60 s. Keep the original
  // Hub operation alive across short polls, preserving its permission prompt and result.
  async function awaitAction(message, credential) {
    const { name, arguments: args } = message.params
    const key = args.requestId
    const previous = actions.get(key)
    if (previous && !isDeepStrictEqual(previous.params, message.params)) {
      return { jsonrpc: '2.0', id: message.id, result: { isError: true,
        content: [{ type: 'text', text: '此 requestId 已用于另一项操作，请核对原请求。' }] } }
    }
    const action = previous ?? { params: message.params, result: exchange(message, credential, lifetime.signal) }
    actions.set(key, action)
    let timer
    try {
      const reply = await Promise.race([action.result, new Promise(resolve => { timer = setTimeout(resolve, actionWaitMs) })])
      if (reply) {
        actions.delete(key)
        return { ...reply, id: message.id }
      }
      const wait = { status: 'pending', requestId: key,
        message: `工作台仍在等待确认或执行。请用 ${name} 的相同参数和原 requestId 继续等待最终结果。` }
      return { jsonrpc: '2.0', id: message.id, result: { structuredContent: wait,
        content: [{ type: 'text', text: JSON.stringify(wait) }] } }
    } finally {
      clearTimeout(timer)
    }
  }

  for await (const line of lines) {
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') continue
    try {
      const credential = await credentialFor(message)
      if (credential.sessionKey !== sessionKey) {
        stop()
        lifetime = new AbortController()
        sessionId = undefined
        protocolVersion = undefined
        sessionKey = credential.sessionKey
      }
      const action = message.method === 'tools/call' && message.id !== undefined && HUB_LOCAL_ACTION_TOOLS.includes(message.params?.name) &&
        typeof message.params?.arguments?.requestId === 'string'
      const reply = action ? await awaitAction(message, credential) : await exchange(message, credential, lifetime.signal)
      if (reply) write(reply)
    } catch (error) {
      const detail = describeFailure?.({ method: message.method, stage: 'grant', scopeDenied: error?.code === 'MCP_SCOPE' })
      if (message.id !== undefined) write({ jsonrpc: '2.0', id: message.id,
        error: { code: -32000, message: detail ?? 'Our Future Hub MCP request failed' } })
    }
  }
  stop()
}
