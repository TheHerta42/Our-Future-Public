import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAntigravityNativeRunner } from './antigravity-native-runner.mjs';

const TOKEN = randomUUID();

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-native-runner-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspaceDir = join(directory, 'enrolled');
  const workDir = join(directory, 'runtime');
  await Promise.all([mkdir(workspaceDir), mkdir(workDir)]);
  return {
    recipient: 'antigravity', purpose: 'daily', nativeProjectId: 'fixture-native-project',
    projectId: 'test-project', taskId: 'test-task', handoffId: 'test-handoff',
    runId: 'test-run', inputVersion: 1, taskTitle: '测试事项', workspaceDir, workDir,
    mcpUrl: 'http://127.0.0.1:19875/mcp', mcpToken: TOKEN,
  };
}

test('a scoped native Stop before claim reaches the runner; a simultaneous Hub receipt wins', async t => {
  for (const [terminationReason, expected, accepted] of [
    ['ERROR', 'native_agent_terminated', false],
    ['NO_TOOL_CALL', 'native_turn_ended_without_receipt', false],
    ['ERROR', undefined, true],
  ]) {
    const job = { ...await workspace(t), runId: randomUUID() };
    const externalRunId = randomUUID();
    let checks = 0;
    const runner = createAntigravityNativeRunner({
      workspaceDir: job.workspaceDir, pollIntervalMs: 5, timeoutMs: 3000,
      async launchNative({ prompt, workspaceDir }) {
        const hooks = JSON.parse(await readFile(join(workspaceDir, '.agents', 'hooks.json'), 'utf8'));
        const [{ command }] = hooks['our-future-turn-status'].Stop;
        assert.ok(!command.includes(TOKEN) && !command.includes(prompt));
        const child = spawn(command, { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const closed = once(child, 'close');
        const output = [];
        child.stdout.on('data', bytes => output.push(bytes));
        child.stdin.end(JSON.stringify({ hookEventName: 'Stop', fullyIdle: true, terminationReason,
          workspacePaths: [workspaceDir], conversationId: externalRunId, lastUserInput: prompt, error: 'private client detail' }));
        assert.equal((await closed)[0], 0);
        assert.deepEqual(JSON.parse(Buffer.concat(output)), { decision: 'stop' });
        return { state: 'started', nativeProjectLinked: true, externalRunId };
      },
    });
    const result = await runner.run(job, { hasAcceptedReceipt: () => ++checks > 1 && accepted });
    assert.equal(result.state, accepted ? 'finished' : 'interrupted');
    assert.equal(result.reason, expected);
    assert.equal(result.externalRunId, externalRunId);
    assert.deepEqual(await readdir(job.workDir), []);
    assert.deepEqual(await readdir(job.workspaceDir), []);
  }
});

test('existing workspace hooks are preserved and do not prevent the normal Hub receipt', async t => {
  const job = await workspace(t);
  const dir = join(job.workspaceDir, '.agents');
  const file = join(dir, 'hooks.json');
  const existingHooks = JSON.stringify({ custom: { Stop: [] } });
  await mkdir(dir);
  await writeFile(file, existingHooks);
  const runner = createAntigravityNativeRunner({ workspaceDir: job.workspaceDir, async launchNative() {
    assert.equal(await readFile(file, 'utf8'), existingHooks);
    return { state: 'started', nativeProjectLinked: true, externalRunId: randomUUID() };
  } });
  assert.equal((await runner.run(job, { hasAcceptedReceipt: () => true })).state, 'finished');
  assert.equal(await readFile(file, 'utf8'), existingHooks);
  assert.deepEqual(await readdir(job.workDir), []);
});
