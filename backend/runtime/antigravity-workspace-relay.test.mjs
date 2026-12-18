import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from '../server.mjs';
import { createAntigravityNativeRunner } from './antigravity-native-runner.mjs';

test('native relay reaches the live Hub with only this handoff grant, works in the project, reports a block and submits a receipt', { timeout: 25_000 }, async t => {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'of-native-workspace-relay-')));
  const directory = join(temporary, 'workspace');
  await mkdir(directory);
  await writeFile(join(directory, 'example.txt'), 'original');
  const native = createAntigravityNativeRunner({ workspaceDir: directory, pollIntervalMs: 5, timeoutMs: 5000 });
  const finished = Promise.withResolvers();
  const runner = { ...native, async run(job, hooks) {
    const result = await native.run({ ...job, nativeProjectId: 'isolated-native-fixture' }, {
      ...hooks, async onStarted(metadata) {
        await hooks.onStarted(metadata);
        // Drive the same project-local stdio MCP configuration the native app receives.
        const config = JSON.parse(await readFile(join(directory, '.agents', 'mcp_config.json'), 'utf8')).mcpServers['our-future-hub'];
        const child = spawn(config.command, config.args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        let id = 0;
        async function rpc(method, params) {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
          const reply = JSON.parse((await replies.next()).value);
          assert.equal(reply.id, id);
          assert.ok(!reply.error, JSON.stringify(reply.error));
          assert.ok(!reply.result.isError, JSON.stringify(reply.result.content));
          return reply.result;
        }
        const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).structuredContent;
        try {
          await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
          const offered = (await rpc('tools/list')).tools.map(({ name }) => name);
          for (const name of ['run_terminal_command', 'inspect_browser_page', 'write_external_file', 'report_tool_block']) {
            assert.ok(offered.includes(name) && config.enabledTools.includes(name), name);
          }
          const { projectId, handoffId, runId, inputVersion } = job;
          const { claimId } = await tool('claim_next', { projectId, handoffId, runId, requestId: 'claim' });
          const scope = { projectId, handoffId, claimId };
          await tool('read_context', scope);
          const source = await tool('read_project_file', { ...scope, path: 'example.txt' });
          assert.equal(source.text, 'original');
          await tool('apply_project_patch', { ...scope, requestId: 'patch', changes: [
            { path: 'example.txt', baseSha256: source.sha256, content: 'written through native relay' }] });
          const outside = join(temporary, 'approved.txt');
          const write = tool('write_external_file', { ...scope, requestId: 'external-file', path: outside,
            baseSha256: null, content: 'one approved change' });
          const approvalUrl = hub.origin + '/api/v1/system/approvals';
          const headers = { Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json' };
          const approve = async () => {
            for (let attempt = 0; attempt < 100; attempt++) {
              const [row] = await (await fetch(approvalUrl, { headers })).json();
              if (!row) { await delay(20); continue; }
              assert.equal(row.action, 'external_write');
              assert.ok(row.scope.includes(outside) && row.scope.includes('one approved change'));
              await assert.rejects(readFile(outside), { code: 'ENOENT' });
              assert.equal((await fetch(approvalUrl + '/' + row.id, { method: 'POST', headers,
                body: JSON.stringify({ decision: 'allow_once' }) })).status, 200);
              return;
            }
            assert.fail('No operation approval appeared in the workbench');
          };
          const [externalResult] = await Promise.all([write, approve()]);
          assert.equal(externalResult.changed, true);
          assert.equal(await readFile(outside, 'utf8'), 'one approved change');
          const warning = await tool('report_tool_block', { ...scope, requestId: 'report', tool: 'fixture', reason: 'fixture action unavailable' });
          assert.equal(warning.reported, true);
          const receipt = await tool('finish', { ...scope, inputVersion, requestId: 'finish',
            summary: 'Finished', result: { body: 'Isolated native relay confirmed.' } });
          assert.equal(receipt.accepted, true);
        } finally {
          child.stdin.end();
          await replies.return();
        }
      },
    }).catch(error => { finished.reject(error); throw error; });
    finished.resolve(result);
    return result;
  } };
  const operatorToken = 'test-native-relay-operator';
  const hub = await startHub({ filename: ':memory:', port: 0, operatorToken, autoDispatch: false,
    integrations: { runners: { antigravity: runner }, adapters: { antigravity: async () => ({ state: 'linked', nativeProjectId: 'isolated-native-fixture' }) } },
    runRoot: join(temporary, 'runs') });
  t.after(async () => { await hub.close(); await rm(temporary, { recursive: true, force: true }); });
  const create = async (path, body) => {
    const response = await fetch(hub.origin + '/api/v1' + path, { method: 'POST', headers: {
      Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    return result;
  };
  const { workspaceId } = await create('/workspaces', { name: 'Native relay fixture', directory });
  await create('/projects', { projectId: 'native-fixture', title: 'Native relay', workspaceId });
  await create('/projects/native-fixture/tasks', { taskId: 'task', title: 'Check relay',
    goal: 'Check fixture project', launchMembers: ['antigravity'] });
  hub.dispatch();
  assert.equal((await finished.promise).state, 'finished');
  assert.equal(await readFile(join(directory, 'example.txt'), 'utf8'), 'written through native relay');
  assert.equal(hub.store.db.prepare("SELECT COUNT(*) AS n FROM timeline_events WHERE status='tool_blocked' AND sender='antigravity'").get().n, 1);
});
