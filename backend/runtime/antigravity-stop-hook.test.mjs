import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { antigravityPromptSha256, recordAntigravityStop, runStopHook } from './antigravity-stop-hook.mjs';

async function setup(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'native-stop-')));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const workspaceDir = join(temp, 'project');
  const workDir = join(temp, 'private-run');
  await Promise.all([mkdir(workspaceDir), mkdir(workDir)]);
  const scopeFile = join(workDir, 'scope.json');
  const runId = randomUUID();
  const conversationId = randomUUID();
  const markerFile = join(workDir, 'antigravity-stop-' + conversationId + '.json');
  const lastUserInput = 'test assignment\n' + runId;
  const scope = { workspaceDir, runId, resumeSessionId: conversationId, promptSha256: antigravityPromptSha256(lastUserInput) };
  await writeFile(scopeFile, JSON.stringify(scope));
  const event = { hookEventName: 'Stop', terminationReason: 'ERROR', fullyIdle: true, conversationId,
    workspacePaths: [workspaceDir], lastUserInput: lastUserInput.replace('\n', '\r\n'), error: 'private diagnostics' };
  return { scope, scopeFile, markerFile, event };
}

test('records a single scoped terminal reason and never stores provider input or diagnostics', async t => {
  const { scope, scopeFile, markerFile, event } = await setup(t);
  assert.deepEqual(await Promise.all([recordAntigravityStop(scopeFile, event),
    recordAntigravityStop(scopeFile, { ...event, terminationReason: 'error' })]), [true, true]);
  const record = { runId: scope.runId, conversationId: event.conversationId, reason: 'native_agent_terminated' };
  assert.deepEqual(JSON.parse(await readFile(markerFile, 'utf8')), record);
  assert.equal(await recordAntigravityStop(scopeFile, { ...event, terminationReason: 'USER_CANCELED' }), false);
  assert.deepEqual(JSON.parse(await readFile(markerFile, 'utf8')), record);
});

test('ignores another session, workspace or dispatch and requires a terminal Stop event', async t => {
  const { scopeFile, markerFile, event } = await setup(t);
  for (const change of [{ conversationId: randomUUID() }, { conversationId: '../another-file' },
    { workspacePaths: [] }, { workspacePaths: [tmpdir()] }, { workspacePaths: [...event.workspacePaths, tmpdir()] },
    { lastUserInput: 'an earlier dispatch' }, { hookEventName: 'PostInvocation' },
    { terminationReason: 'unknown' }, { fullyIdle: false }]) {
    assert.equal(await recordAntigravityStop(scopeFile, { ...event, ...change }), false);
  }
  await assert.rejects(readFile(markerFile), { code: 'ENOENT' });
  assert.equal(await recordAntigravityStop(scopeFile, { ...event, terminationReason: 'NO_TOOL_CALL' }), true);
  assert.equal(JSON.parse(await readFile(markerFile, 'utf8')).reason, 'native_turn_ended_without_receipt');
});

test('on a first turn the marker is keyed to the actual native conversation', async t => {
  const { scope, scopeFile, markerFile, event } = await setup(t);
  delete scope.resumeSessionId;
  await writeFile(scopeFile, JSON.stringify(scope));
  assert.equal(await recordAntigravityStop(scopeFile, { ...event, conversationId: randomUUID() }), true);
  await assert.rejects(readFile(markerFile), { code: 'ENOENT' });
  assert.equal(await recordAntigravityStop(scopeFile, event), true);
  assert.equal(JSON.parse(await readFile(markerFile, 'utf8')).conversationId, event.conversationId);
});

test('always allows the native stop, including oversized or malformed input and missing run scope', async t => {
  const { scopeFile, markerFile, event } = await setup(t);
  await rm(scopeFile);
  for (const payload of [JSON.stringify(event), 'invalid', 'x'.repeat(1024 * 1024 + 1)]) {
    let stdout = '';
    await runStopHook(scopeFile, Readable.from([payload]), { write: text => { stdout += text; } });
    assert.deepEqual(JSON.parse(stdout), { decision: 'stop' });
  }
  await assert.rejects(readFile(markerFile), { code: 'ENOENT' });
});
