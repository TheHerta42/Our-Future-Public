import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { serveMcpStdio } from './mcp-stdio.mjs';
import { antigravityHubTools } from './antigravity-project.mjs';

const path = process.argv[2];
const tokenFormat = /^[A-Za-z0-9_-]{16,128}$/;
const tools = new Set(antigravityHubTools);
const methods = new Set(['initialize', 'ping', 'tools/list', 'tools/call', 'notifications/initialized']);

function validateScope(message, grant) {
  if (message.method !== 'tools/call') return;
  const { name, arguments: args } = message.params ?? {};
  if (!tools.has(name) || args?.projectId !== grant.projectId || args?.handoffId !== grant.handoffId ||
      ('runId' in args && args.runId !== grant.runId) ||
      (name === 'claim_next' ? args.runId !== grant.runId : typeof args.claimId !== 'string' || !args.claimId)) {
    throw Object.assign(new Error('Tool call is outside the active grant'), { code: 'MCP_SCOPE' });
  }
}

async function readGrant(message) {
  const grant = JSON.parse(await readFile(path, 'utf8'));
  const endpoint = new URL(grant.url);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      endpoint.pathname !== '/mcp' || !endpoint.port || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || typeof grant.token !== 'string' || !tokenFormat.test(grant.token) ||
      ![grant.projectId, grant.handoffId, grant.runId].every(value => typeof value === 'string' && value.length > 0)) {
    throw new Error('Invalid native MCP grant');
  }
  validateScope(message, grant);
  return { endpoint, token: grant.token, sessionKey: grant.runId };
}

function describeFailure({ method, stage, status, scopeDenied }) {
  const operation = methods.has(method) ? method : 'other';
  const outcome = scopeDenied ? 'scope' : stage === 'http' ? 'HTTP ' + status : stage;
  const summary = 'Our Future native MCP request failed (' + operation + ', ' + outcome + ')';
  process.stderr.write(summary + '\n');
  return summary;
}

if (typeof path !== 'string' || !isAbsolute(path)) {
  process.stderr.write('Our Future native MCP grant path is unavailable.\n');
  process.exitCode = 1;
} else {
  await serveMcpStdio(readGrant, describeFailure);
}
