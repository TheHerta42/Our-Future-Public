import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { serveMcpStdio } from './mcp-stdio.mjs';

test('slow workspace operations keep one Hub request across MCP polls and isolate grant changes', async t => {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = createInterface({ input: output })[Symbol.asyncIterator]();
  const requests = [];
  let sessionKey = 'first-run';
  t.mock.method(globalThis, 'fetch', async (_url, { body, signal }) => {
    const { id } = JSON.parse(body);
    const ready = Promise.withResolvers();
    requests.push({ ready, signal });
    signal.addEventListener('abort', () => ready.reject(signal.reason), { once: true });
    const result = { structuredContent: await ready.promise };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const serving = serveMcpStdio(() => ({ endpoint: 'http://127.0.0.1/mcp', token: 'unit', sessionKey }),
    undefined, { input, output, actionWaitMs: 15 });
  t.after(async () => { input.end(); await serving; output.end(); });
  let id = 0;
  const poll = async (changed = {}) => {
    const args = { projectId: 'p', handoffId: 'h', claimId: 'c', requestId: 'op-1', command: 'Get-Location', ...changed };
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name: 'run_terminal_command', arguments: args } }) + '\n');
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    return reply.result;
  };
  assert.equal((await poll()).structuredContent.status, 'pending');
  assert.equal((await poll({ command: 'different' })).isError, true);
  assert.equal((await poll()).structuredContent.status, 'pending');
  assert.equal(requests.length, 1);
  requests[0].ready.resolve({ stdout: 'result', exitCode: 0 });
  assert.deepEqual((await poll()).structuredContent, { stdout: 'result', exitCode: 0 });
  assert.equal(requests.length, 1);

  assert.equal((await poll({ requestId: 'op-2' })).structuredContent.status, 'pending');
  sessionKey = 'second-run';
  assert.equal((await poll({ requestId: 'op-2' })).structuredContent.status, 'pending');
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].signal.aborted, false);
  requests[2].ready.resolve({ stdout: 'second' });
  assert.deepEqual((await poll({ requestId: 'op-2' })).structuredContent, { stdout: 'second' });
});
