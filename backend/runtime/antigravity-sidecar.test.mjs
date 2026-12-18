import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createAntigravitySidecarLaunch, launchInApp, runAntigravitySidecarMailbox } from './antigravity-sidecar.mjs';
import { directoryKey } from './deepseek-native-plugin/directory-grants.js';

async function setup(t) {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'our-future-sidecar-mailbox-'));
  const queueDir = join(root, 'queue');
  const workspaceDir = join(root, 'project');
  const keyFile = join(root, 'key');
  const key = randomBytes(32);
  await Promise.all([mkdir(queueDir), mkdir(workspaceDir), writeFile(keyFile, key)]);
  const running = [];
  t.after(async () => {
    for (const { controller } of running) controller.abort();
    await Promise.allSettled(running.map(worker => worker.promise));
    assert.equal(dirname(resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  const config = { queueDir, workspaceDir, keyFile, projectId: 'native-test', nativeProjectId: randomUUID() };
  const request = { projectId: config.projectId, nativeProjectId: config.nativeProjectId, title: 'Test task', prompt: 'PRIVATE TEST PROMPT' };
  const start = (launch, workerConfig = config, options = {}) => {
    const controller = new AbortController();
    const promise = runAntigravitySidecarMailbox(workerConfig, launch, { signal: controller.signal, ...options });
    running.push({ controller, promise });
    return async () => { controller.abort(); await promise; };
  };
  return { config, request, start, key };
}

async function waitForFile(path) {
  for (let n = 0; n < 150; n++) {
    if ((await stat(path).catch(() => null))?.isFile()) return;
    await pause(20);
  }
  assert.fail('Mailbox file was not published');
}

test('signed requests are claimed once during concurrent submission and after restart', async t => {
  const { config, request, start, key } = await setup(t);
  const externalRunId = randomUUID();
  const runId = randomUUID();
  let starts = 0;
  const firstStop = start(async job => {
    starts++;
    assert.equal(job.runId, runId);
    assert.equal(job.prompt, request.prompt);
    return { state: 'started', externalRunId, nativeProjectLinked: true, exitCode: 0, rawText: 'discard' };
  });
  await waitForFile(join(config.queueDir, 'ready.json'));
  const launch = createAntigravitySidecarLaunch(config);
  const [first, repeated] = await Promise.all([launch({ ...request, runId }), launch({ ...request, runId })]);
  assert.deepEqual(first, { state: 'started', externalRunId, nativeProjectLinked: true, exitCode: 0 });
  assert.deepEqual(first, repeated);
  assert.equal(starts, 1);
  const resultPath = join(config.queueDir, runId, 'result.json');
  const result = await readFile(resultPath, 'utf8');
  assert.ok(!result.includes(request.prompt) && !result.includes(key.toString('hex')) && !result.includes('discard'));
  assert.deepEqual((await readdir(join(config.queueDir, runId))).sort(), ['claimed', 'result.json']);

  await firstStop();
  const nextStop = start(async () => { starts++; return { state: 'uncertain' }; });
  assert.deepEqual(await launch({ ...request, runId }), first);
  await pause(300);
  assert.equal(starts, 1);
  await nextStop();
});

test('a wrong project, unsigned request, and cancelled queued request cannot reach the App callback', async t => {
  const { config, request, start } = await setup(t);
  const firstRun = randomUUID();
  const cancelledRun = randomUUID();
  const forgedRun = randomUUID();
  let releaseFirst;
  const firstCanFinish = new Promise(resolveJob => { releaseFirst = resolveJob; });
  const calls = [];
  const stop = start(async (job, signal) => {
    calls.push(job.runId);
    signal.addEventListener('abort', releaseFirst, { once: true });
    try {
      if (!signal.aborted) await firstCanFinish;
    } finally {
      signal.removeEventListener('abort', releaseFirst);
    }
    return { state: 'uncertain', reason: 'native_sidecar_confirmation_missing' };
  });
  await waitForFile(join(config.queueDir, 'ready.json'));
  const launch = createAntigravitySidecarLaunch(config);
  const wrong = await launch({ ...request, runId: randomUUID(), nativeProjectId: randomUUID() });
  assert.equal(wrong.state, 'blocked');

  await mkdir(join(config.queueDir, forgedRun));
  await writeFile(join(config.queueDir, forgedRun, 'request.json'), JSON.stringify({
    payload: { ...request, runId: forgedRun, expiresAt: Date.now() + 30000 }, signature: '0'.repeat(64),
  }));

  const active = launch({ ...request, runId: firstRun });
  await waitForFile(join(config.queueDir, firstRun, 'claimed'));
  const cancellation = new AbortController();
  const cancelled = launch({ ...request, runId: cancelledRun, signal: cancellation.signal });
  await waitForFile(join(config.queueDir, cancelledRun, 'request.json'));
  cancellation.abort();
  assert.deepEqual(await cancelled, { state: 'blocked', reason: 'provider_cancelled' });
  releaseFirst();
  assert.equal((await active).state, 'uncertain');
  await pause(300);
  assert.deepEqual(calls, [firstRun]);
  await stop();
});

test('workspace-contained mailbox and malformed local key are blocked before writes', async t => {
  const { config, request } = await setup(t);
  const wrongQueue = createAntigravitySidecarLaunch({ ...config, queueDir: config.workspaceDir });
  assert.equal((await wrongQueue({ ...request, runId: randomUUID() })).state, 'blocked');
  await writeFile(config.keyFile, 'short');
  const badKey = createAntigravitySidecarLaunch(config);
  assert.equal((await badKey({ ...request, runId: randomUUID() })).state, 'blocked');
  assert.deepEqual(await readdir(config.queueDir), []);
});

test('shared signed mailbox dispatches two granted workspaces and rejects parent, child and stale grants', async t => {
  const { config, request, start } = await setup(t);
  const workspaceDir = await realpath(config.workspaceDir);
  const second = join(dirname(workspaceDir), 'second');
  const child = join(workspaceDir, 'child');
  await Promise.all([mkdir(second), mkdir(child)]);
  const directoryGrantsFile = join(dirname(workspaceDir), 'dir-grants.json');
  const writeGrants = directories => writeFile(directoryGrantsFile, JSON.stringify({ version: 1, directories }));
  await writeGrants([workspaceDir, second]);
  const settings = { queueDir: config.queueDir, keyFile: config.keyFile, directoryGrantsFile, projectMode: 'override' };
  const secondId = randomUUID();
  const launches = [];
  start(async job => {
    launches.push([job.nativeProjectId, job.workspaceDir]);
    return { state: 'started', externalRunId: randomUUID(), nativeProjectLinked: true };
  }, settings);
  await waitForFile(join(config.queueDir, 'ready.json'));
  const launch = createAntigravitySidecarLaunch(settings);
  const first = { ...request, workspaceDir, runId: randomUUID() };
  const other = { ...request, projectId: 'other-project', nativeProjectId: secondId, workspaceDir: second, runId: randomUUID() };
  assert.equal((await launch(first)).state, 'started');
  assert.equal((await launch(other)).state, 'started');
  for (const unauthorized of [dirname(workspaceDir), child]) {
    assert.equal((await launch({ ...first, runId: randomUUID(), workspaceDir: unauthorized })).state, 'blocked');
  }
  await writeGrants([second]);
  assert.equal((await launch({ ...first, runId: randomUUID() })).state, 'blocked');
  assert.deepEqual(launches, [[request.nativeProjectId, workspaceDir], [secondId, second]]);
});

test('a bound shared Sidecar reports a different native project before submitting', async t => {
  const { config, request, start } = await setup(t);
  const workspaceDir = await realpath(config.workspaceDir);
  const directoryGrantsFile = join(dirname(workspaceDir), 'dir-grants.json');
  await writeFile(directoryGrantsFile, JSON.stringify({ version: 1, directories: [workspaceDir] }));
  const settings = { queueDir: config.queueDir, keyFile: config.keyFile, directoryGrantsFile, projectMode: 'bound' };
  start(() => assert.fail('different native project should not enter mailbox'), settings, { boundNativeProjectId: randomUUID() });
  await waitForFile(join(config.queueDir, 'ready.json'));
  const launch = createAntigravitySidecarLaunch(settings);
  assert.deepEqual(await launch({ ...request, workspaceDir, runId: randomUUID() }),
    { state: 'blocked', reason: 'native_sidecar_project_mismatch' });
});

test('continuation packets use the same conversation and cannot be consumed by an old worker', async t => {
  const { config, request, start, key } = await setup(t);
  const resumeSessionId = randomUUID();
  const job = { ...request, runId: randomUUID(), resumeSessionId };
  const readyPath = join(config.queueDir, 'ready.json');
  const payload = { projectId: config.projectId, nativeProjectId: config.nativeProjectId, at: Date.now() };
  const signature = createHmac('sha256', key).update('our-future/antigravity-sidecar/ready/v1\0')
    .update(JSON.stringify(payload)).digest('hex');
  await writeFile(readyPath, JSON.stringify({ payload, signature }));
  const launch = createAntigravitySidecarLaunch(config);
  assert.deepEqual(await launch(job), { state: 'blocked', reason: 'native_sidecar_resume_unavailable' });
  assert.deepEqual(await readdir(config.queueDir), ['ready.json']);

  let calls = 0;
  start(async input => {
    calls += 1;
    assert.equal(input.resumeSessionId, resumeSessionId);
    const result = { state: 'started', nativeProjectLinked: true };
    return { ...result, externalRunId: input.runId === job.runId ? input.resumeSessionId : randomUUID() };
  });
  for (let n = 0; n < 100; n++) {
    if (JSON.parse(await readFile(readyPath, 'utf8')).payload.supportsConversationResume) break;
    await pause(20);
  }
  const result = await launch(job);
  assert.deepEqual(result, { state: 'started', externalRunId: resumeSessionId, nativeProjectLinked: true, exitCode: null });
  assert.deepEqual(await launch(job), result);
  assert.equal(calls, 1);
  const mismatch = await launch({ ...job, runId: randomUUID() });
  assert.deepEqual(mismatch, { state: 'uncertain', reason: 'native_sidecar_conversation_mismatch', exitCode: null });
  assert.equal(calls, 2);
});

test('signed conversation inspection submits only the exact ID and returns a whitelisted readiness reason', async t => {
  const { config, request, start } = await setup(t);
  const resumeSessionId = randomUUID();
  const runId = randomUUID();
  start(async input => {
    assert.equal(input.resumeSessionId, resumeSessionId);
    assert.equal(input.inspectOnly, true);
    assert.equal(Object.hasOwn(input, 'prompt'), false);
    assert.equal(Object.hasOwn(input, 'title'), false);
    return { state: 'blocked', reason: 'native_sidecar_conversation_ready', untrusted: 'do not persist' };
  });
  await waitForFile(join(config.queueDir, 'ready.json'));
  const launch = createAntigravitySidecarLaunch(config);
  const inspection = await launch.inspectContinuation({ ...request, runId, resumeSessionId });
  assert.deepEqual(inspection, { state: 'blocked', reason: 'native_sidecar_conversation_ready', exitCode: null });
  assert.deepEqual(await readdir(join(config.queueDir, runId)), ['claimed', 'result.json']);
  const content = await readFile(join(config.queueDir, runId, 'result.json'), 'utf8');
  assert.ok(!content.includes(request.prompt) && !content.includes('do not persist'));
});

test('the App continuation sends one message only to the verified idle conversation with a current grant', async t => {
  const { config, request } = await setup(t);
  const workspaceDir = await realpath(config.workspaceDir);
  const projectsDir = join(dirname(config.queueDir), 'projects');
  const appConfig = join(dirname(config.queueDir), 'settings.json');
  const grantDir = join(config.queueDir, 'run-grants');
  const sidecarId = 'our-future-sidecar';
  const context = { sidecarId, executable: 'test', appConfig, projectsDir, queueDir: config.queueDir };
  const workUri = pathToFileURL(workspaceDir).href;
  const job = { ...request, workspaceDir, resumeSessionId: randomUUID(), runId: randomUUID(), expiresAt: Date.now() + 20_000 };
  const grantsName = createHash('sha256').update(directoryKey(workspaceDir)).digest('hex') + '.json';
  const grantPath = join(grantDir, grantsName);
  const { nativeProjectId, resumeSessionId } = job;
  const currentGrant = { projectId: job.projectId, runId: job.runId };
  await Promise.all([mkdir(projectsDir), mkdir(grantDir)]);
  await Promise.all([
    writeFile(join(projectsDir, nativeProjectId + '.json'), JSON.stringify({
      id: nativeProjectId, name: 'Task project', projectResources: { resources: [{ folderUri: workUri }] },
    })),
    writeFile(appConfig, JSON.stringify({ sidecars: { [sidecarId]: { projectId: nativeProjectId, enabled: true } } })),
    writeFile(grantPath, JSON.stringify(currentGrant)),
  ]);
  const commands = [];
  let metadata = {
    projectId: nativeProjectId, rootConversationId: resumeSessionId, workspaceUris: [workUri],
    sourceMetadata: { sidecar: { sidecarId } },
  };
  let runState = 'RUN_STATE_IDLE';
  const harness = {
    async invoke(executable, args) {
      assert.equal(executable, 'test');
      commands.push(args);
      assert.equal(args[1], resumeSessionId);
      return { exitCode: 0, started: true, output: JSON.stringify(metadata) };
    },
    async readConversation(id) {
      assert.equal(id, resumeSessionId);
      return { conversation: { id, metadata: { projectId: nativeProjectId }, state: { runState } } };
    },
  };
  assert.deepEqual(await launchInApp(context, job, undefined, 'override', harness), {
    state: 'started', exitCode: 0, externalRunId: resumeSessionId, nativeProjectLinked: true,
  });
  assert.deepEqual(commands, [
    ['get-conversation-metadata', resumeSessionId],
    ['send-message', resumeSessionId, job.prompt],
    ['get-conversation-metadata', resumeSessionId],
  ]);
  const sendCount = () => commands.filter(([verb]) => verb !== 'get-conversation-metadata').length;
  runState = 'RUN_STATE_RUNNING';
  assert.equal((await launchInApp(context, job, undefined, 'override', harness)).reason, 'native_sidecar_conversation_busy');
  runState = 'RUN_STATE_IDLE';
  await writeFile(grantPath, JSON.stringify({ ...currentGrant, runId: randomUUID() }));
  assert.equal((await launchInApp(context, job, undefined, 'override', harness)).reason, 'native_sidecar_scope_changed');
  const inspection = { ...job, inspectOnly: true, title: undefined, prompt: undefined };
  assert.equal((await launchInApp(context, inspection, undefined, 'override', harness)).reason, 'native_sidecar_conversation_ready');
  await writeFile(grantPath, JSON.stringify(currentGrant));
  metadata = { ...metadata, workspaceUris: [pathToFileURL(projectsDir).href] };
  assert.equal((await launchInApp(context, job, undefined, 'override', harness)).reason, 'native_sidecar_conversation_mismatch');
  assert.equal(sendCount(), 1);
});
