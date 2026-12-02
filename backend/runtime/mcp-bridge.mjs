import { serveMcpStdio } from './mcp-stdio.mjs'

const token = process.env.OUR_FUTURE_RUN_MCP_TOKEN
const endpoint = new URL(process.env.OUR_FUTURE_RUN_MCP_URL)
if (!token || endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)
  || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  throw new Error('An authenticated loopback MCP endpoint is required')
}

await serveMcpStdio(() => ({ endpoint, token }))
