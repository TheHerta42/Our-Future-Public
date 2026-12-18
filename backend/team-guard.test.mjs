import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { TaskPermissions } from './task-permissions.mjs';
import { teamCommand } from './team.mjs';
import { mcpResponse } from './rpc.mjs';
import { permissionToolsFor } from './runtime/deepseek-native-plugin/hub-tool-names.js';

const projectId = 'guard', taskId = 'star', member = 'codex';
const role = (id, name) => ({ id, name, member, duty: '设计' + name });
const plan = { brief: '游戏序章', parallelism: 2,
  roles: [role('story', '剧情'), role('cards', '卡牌')], coordinator: role('lead', '汇总') };

async function fixture(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'guard-')));
  const directory = join(folder, 'project');
  const reference = join(folder, 'story.md');
  const store = new HubStore(':memory:');
  t.after(async () => { store.close(); await rm(folder, { recursive: true, force: true }); });
  await mkdir(directory);
  await writeFile(reference, '外部资料');
  await writeFile(join(directory, 'design.md'), '序章');
  const execution = new HubExecution(store);
  const unexpected = () => assert.fail('specialists must never request approval');
  const permissions = new TaskPermissions({ store, execution, protectedPaths: [],
    connections: { binding: () => ({ directory }) },
    approvals: { requestPermission: unexpected, requestOperation: unexpected } });
  store.registerProject({ projectId, title: '游戏' });
  store.createTask({ projectId, taskId, title: '序章' });
  permissions.setDailyExecutor(projectId, taskId, member);
  permissions.saveGrant(projectId, taskId, { member, kind: 'project_write', path: directory });
  permissions.saveGrant(projectId, taskId, { member, kind: 'test', scope: 'check', path: directory });
  const items = teamCommand(store, execution, projectId, taskId,
    { action: 'launch', requestId: 'launch', expectedVersion: 'v1', plan }).batches[0].items;

  async function start(index) {
    const { handoffId } = items[index];
    const run = execution.reserveDispatch({ handoffId, members: [member] });
    assert.ok(run?.team, 'assignment was reserved');
    execution.markStarted(run.runId);
    const rpc = (method, params, identity = { member, run }) => mcpResponse({ jsonrpc: '2.0', id: 1,
      method, params }, identity, store, execution, null, permissions, { eligible: () => true });
    const tools = rpc('tools/list').result.tools.map(tool => tool.name);
    const call = async (name, args, identity) => {
      const { result } = await rpc('tools/call', { name, arguments: { projectId, handoffId, ...args } }, identity);
      if (result.isError) throw Object.assign(new Error(result.content[0].text), JSON.parse(result.content[0].text));
      return result.structuredContent;
    };
    const { claimId } = await call('claim_next', { requestId: 'claim-1' });
    const context = await call('read_context', { claimId });
    const receipt = { claimId, inputVersion: run.inputVersion };
    const save = (text = '成果') => call('submit_evidence', { ...receipt, requestId: 'save-2',
      name: 'design.md', mimeType: 'text/markdown', text });
    const finish = evidenceIds => call('finish', { ...receipt, requestId: 'finish-3',
      outcome: 'complete', result: { body: '完成' }, summary: '已完成', evidenceIds });
    return { run, context, call, tools, claimId, receipt, save, finish, scope: { claimId, handoffId, runId: run.runId } };
  }
  return { permissions, execution, start, reference };
}

test('specialist tools and permissions are read-only even if this member holds all executor grants', async t => {
  const { permissions, start, reference } = await fixture(t);
  const a = await start(0);
  assert.equal(a.context.executionPermissions.teamReadOnly, true);
  assert.equal(a.context.executionPermissions.isExecutor, false);
  assert.deepEqual(a.context.executionPermissions.grants, []);
  for (const tool of ['send_handoff', 'apply_project_patch', 'edit_project_text', 'run_project_test',
    'run_terminal_command', 'inspect_browser_page', 'write_external_file', 'gemini_task_submit']) {
    assert.ok(!a.tools.includes(tool));
    assert.ok(!permissionToolsFor(a.run).includes(tool));
    await assert.rejects(a.call(tool, { claimId: a.claimId }), { code: 'TOOL_FORBIDDEN' });
  }
  for (const action of ['project_write', 'test', 'run_terminal_command', 'inspect_browser_page', 'write_external_file']) {
    assert.throws(() => permissions.claim(projectId, member, a.scope, action), { code: 'TEAM_READ_ONLY' });
  }
  const read = () => a.call('read_reference_file', { claimId: a.claimId, path: reference });
  await assert.rejects(read(), { code: 'TEAM_READ_ONLY' });
  permissions.saveGrant(projectId, taskId, { member, kind: 'file', access: 'read', path: reference });
  assert.match(JSON.stringify(await read()), /外部资料/);
  const project = await a.call('read_project_file', { claimId: a.claimId, path: 'design.md' });
  assert.match(JSON.stringify(project), /序章/);
});

test('parallel seats can reuse request counters but cannot read, checkpoint or deliver sibling work', async t => {
  const { start, execution, permissions } = await fixture(t);
  const [a, b] = await Promise.all([start(0), start(1)]);
  assert.notEqual(a.claimId, b.claimId);
  const [first, second] = await Promise.all([a.save('一'), b.save('二')]);
  assert.notEqual(first.id, second.id);
  assert.equal((await a.save('一')).id, first.id);
  await assert.rejects(a.save('修改'), { code: 'REQUEST_CONFLICT' });
  const read = { claimId: a.claimId, evidenceId: first.id };
  assert.equal((await a.call('read_evidence', read)).text, '一');
  await assert.rejects(a.call('read_context', { claimId: a.claimId }, { member }), { code: 'RUN_SCOPE' });
  await assert.rejects(b.call('read_evidence', { ...read, handoffId: a.run.handoffId }), { code: 'RUN_SCOPE' });
  await assert.rejects(b.call('read_evidence', { ...read, claimId: b.claimId }), { code: 'FORBIDDEN' });
  const forged = { evidenceIds: [first.id] };
  for (const fields of [forged, { completion: forged }]) {
    await assert.rejects(b.call('checkpoint', { ...b.receipt, ...fields, requestId: 'checkpoint-1' }), { code: 'FORBIDDEN' });
  }
  await assert.rejects(b.finish([first.id]), { code: 'FORBIDDEN' });
  const accepted = await a.finish([first.id]);
  assert.equal(accepted.accepted, true);
  assert.deepEqual(await a.finish([first.id]), { ...accepted, created: false, replayed: true });
  await assert.rejects(a.call('finish', { ...a.receipt, requestId: 'late-4', evidenceIds: [second.id],
    result: { body: '越权' } }), { code: 'CLAIM_CLOSED' });
  assert.equal((await b.finish([second.id])).accepted, true);
  execution.markDispatchEnded(a.run.runId);
  execution.markDispatchEnded(b.run.runId);
  const lead = await start(2);
  assert.equal(lead.context.executionPermissions.isExecutor, true);
  assert.ok(lead.tools.includes('apply_project_patch'));
  assert.equal((await lead.call('read_evidence', { ...read, claimId: lead.claimId })).text, '一');
  for (const status of ['completed', 'cancelled']) {
    execution.workflow = () => ({ status });
    execution.workflowContext = () => ({ roles: { execute: member } });
    const claim = () => permissions.claim(projectId, member, lead.scope, 'project_write');
    assert.equal(claim().isExecutor, true);
    execution.workflowContext = () => ({ roles: { execute: 'deepseek' } });
    assert.throws(claim, { code: 'EXECUTOR_REQUIRED' });
  }
});
