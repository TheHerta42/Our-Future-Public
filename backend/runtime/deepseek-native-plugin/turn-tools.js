import { randomUUID } from 'node:crypto';
import { GEMINI_TASK_TOOLS, HUB_PERMISSION_TOOLS, HUB_PERMISSION_TOOL_TIMEOUT_MS, HUB_RECEIPT_TOOLS } from './hub-tool-names.js';

const hubTools = new Set(['request_collaboration', ...HUB_RECEIPT_TOOLS, ...HUB_PERMISSION_TOOLS, ...GEMINI_TASK_TOOLS]);
const longerCalls = new Set([...HUB_PERMISSION_TOOLS, ...GEMINI_TASK_TOOLS, 'read_context']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireMcpEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid local Our Future MCP endpoint.');
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/mcp' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid local Our Future MCP endpoint.');
  }
  return url;
}

function selectToolSpecs(result) {
  if (!Array.isArray(result?.tools)) throw new Error('Invalid Our Future tool list.');
  const byName = new Map();
  for (const spec of result.tools) {
    if (!hubTools.has(spec?.name)) continue;
    if (byName.has(spec.name) || typeof spec.description !== 'string' ||
        spec.inputSchema?.type !== 'object' || !isRecord(spec.inputSchema.properties)) {
      throw new Error('Invalid Our Future tool definition.');
    }
    byName.set(spec.name, spec);
  }
  if (!HUB_RECEIPT_TOOLS.every(name => byName.has(name))) throw new Error('The Our Future handoff tools are incomplete.');
  return [...hubTools].filter(name => byName.has(name)).map(name => byName.get(name));
}

function describeToolFailure(result) {
  try {
    const content = result.content.find(block => block?.type === 'text' && typeof block.text === 'string');
    const detail = JSON.parse(content?.text);
    if (typeof detail.code === 'string' && /^[a-z0-9_]+$/i.test(detail.code) && typeof detail.message === 'string') {
      return `${detail.code}: ${detail.message}`.slice(0, 500);
    }
  } catch {
    // This proxy only displays the structured errors returned by the Hub.
  }
  return 'Our Future rejected the handoff tool call.';
}

export async function prepareTurnTools({ agent, mcpUrl, mcpToken, signal, prepareSignal, isTurnActive }) {
  const endpoint = requireMcpEndpoint(mcpUrl);
  if (typeof mcpToken !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(mcpToken)) {
    throw new Error('Invalid Our Future run authorization.');
  }
  const lifetime = new AbortController();
  const disposers = [];
  const dispose = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal?.removeEventListener('abort', dispose);
    for (const release of disposers.splice(0).reverse()) {
      try { release(); } catch { /* The native agent may already have disposed its tool scope. */ }
    }
  };
  if (signal?.aborted) dispose();
  else signal?.addEventListener('abort', dispose, { once: true });

  async function rpc(method, params, executionSignal) {
    const timeout = method === 'tools/call' && longerCalls.has(params?.name) ? HUB_PERMISSION_TOOL_TIMEOUT_MS : 60_000;
    const sources = [lifetime.signal, AbortSignal.timeout(timeout)];
    if (executionSignal) sources.push(executionSignal);
    const requestSignal = AbortSignal.any(sources);
    if (requestSignal.aborted) throw new Error('Our Future tool request was cancelled.');
    const id = randomUUID();
    let result;
    try {
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${mcpToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) }),
      });
      if (!response.ok) throw new Error('Hub request failed.');
      result = await response.json();
    } catch {
      throw new Error(requestSignal.aborted ? 'Our Future tool request was cancelled.' : 'Could not contact the Our Future tools.');
    }
    if (requestSignal.aborted) throw new Error('Our Future tool request was cancelled.');
    if (result?.jsonrpc !== '2.0' || result.id !== id || !isRecord(result.result) || JSON.stringify(result).includes(mcpToken)) {
      throw new Error('Invalid response from the Our Future tools.');
    }
    return result.result;
  }

  const accepts = owner => !lifetime.signal.aborted && owner === agent && isTurnActive();
  const names = [];
  try {
    const specs = selectToolSpecs(await rpc('tools/list', undefined, prepareSignal));
    for (const spec of specs) {
      const name = `mcp__our-future-hub__${spec.name}`;
      const release = agent.ctx.tools.register({
        name,
        description: spec.description,
        parameters: spec.inputSchema,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
          if (!accepts(exec.agent) || exec.signal.aborted) throw new Error('This Our Future handoff is not active in this turn.');
          if (!isRecord(args)) throw new Error('Our Future tool arguments must be a JSON object.');
          const result = await rpc('tools/call', { name: spec.name, arguments: args }, exec.signal);
          if (!accepts(exec.agent)) throw new Error('This Our Future handoff is not active in this turn.');
          if (result.isError === true) throw new Error(describeToolFailure(result));
          if (!isRecord(result.structuredContent)) throw new Error('Invalid Our Future tool result.');
          return result.structuredContent;
        },
      }, { when: ({ agent: owner, signal: stepSignal }) => !stepSignal.aborted && accepts(owner) });
      disposers.push(release);
      if (lifetime.signal.aborted) {
        // A native tool-change listener may abort while register() emits its update.
        disposers.pop()();
        throw new Error('Our Future tool registration was cancelled.');
      }
      if (prepareSignal?.aborted) throw new Error('Our Future tool registration was cancelled.');
      names.push(name);
    }
    return { dispose, names };
  } catch (error) {
    dispose();
    throw error;
  }
}
