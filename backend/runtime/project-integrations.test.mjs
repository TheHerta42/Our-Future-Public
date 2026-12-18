import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { antigravityHubTools } from './antigravity-project.mjs';
import { launchInApp, runAntigravitySidecarMailbox } from './antigravity-sidecar.mjs';
import { directoryKey } from './deepseek-native-plugin/directory-grants.js';
import { createProjectIntegrations } from './project-integrations.mjs';

async function workspaceSidecars(t) {
  const parent = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(parent, 'of-workspace-sidecars-')));
  const projectsDir = join(root, 'projects');
  const workDir = join(root, 'runs');
  const filename = join(root, 'hub.sqlite');
  const directoryGrantsFile = `${filename}.antigravity.directory-grants.json`;
  const workers = [];
  t.after(async () => {
    for (const { controller } of workers) controller.abort();
    await Promise.all(workers.map(({ promise }) => promise));
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(projectsDir), mkdir(workDir)]);

  async function addProject(nativeProjectId, workspaceDir, name, mcpServerName = 'our-future-hub') {
    await writeFile(join(projectsDir, `${nativeProjectId}.json`), JSON.stringify({
      id: nativeProjectId, name, isWorkspaceOnly: false,
      projectResources: { resources: [{ folderUri: pathToFileURL(workspaceDir).href }] },
      permissionGrants: { permissionGrants: { allow: antigravityHubTools.map(tool => `mcp(${mcpServerName}/${tool})`) } },
    }));
  }

  const routes = await Promise.all(['alpha', 'beta'].map(async name => {
    const route = { workspaceDir: join(root, name), queueDir: join(root, `${name}-queue`),
      keyFile: join(root, `${name}-key`), nativeProjectId: randomUUID(), mcpServerName: `our-future-hub-${name}` };
    await Promise.all([mkdir(route.workspaceDir), mkdir(route.queueDir), writeFile(route.keyFile, randomBytes(32))]);
    await addProject(route.nativeProjectId, route.workspaceDir, `${name} in Antigravity`, route.mcpServerName);
    return route;
  }));

  async function start(route, launch) {
    const controller = new AbortController();
    const settings = { ...route, directoryGrantsFile, projectMode: 'bound' };
    const promise = runAntigravitySidecarMailbox(settings, launch, {
      signal: controller.signal, boundNativeProjectId: route.nativeProjectId,
    });
    workers.push({ controller, promise });
    const ready = join(route.queueDir, 'ready.json');
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await stat(ready).catch(() => null))?.isFile()) return () => { controller.abort(); return promise; };
      await delay(20);
    }
    assert.fail('Bound worker did not publish a heartbeat');
  }

  const configure = (workspaceSidecars = routes, nativeAppOptions = {}) => createProjectIntegrations({
    antigravity: { executable: process.execPath,
      nativeApp: { projectsDir, requireProjectMcpGrants: true, workspaceSidecars, ...nativeAppOptions } },
  }, {}, { filename });
  return { root, routes, projectsDir, workDir, addProject, configure, start };
}

function nativeJob(route, workDir, projectId, title) {
  return {
    ...route, recipient: 'antigravity', purpose: 'daily', projectId, title, taskTitle: title,
    taskId: 'task', handoffId: randomUUID(), runId: randomUUID(), inputVersion: 1, workDir,
    mcpUrl: 'http://127.0.0.1:19875/mcp', mcpToken: 'isolated-integration-test-token',
  };
}

test('strict desktop integrations require an authorized native project before starting a runner', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'of-native-integrations-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const executable = process.execPath;
  await mkdir(workspaceDir);
  const { adapters, runners, directoryGrants, nativeRequiredMembers } = await createProjectIntegrations({
    codex: { executable, desktop: { codexHome: root } },
    antigravity: { executable, nativeApp: { projectsDir: root, sidecar: { queueDir: root, keyFile: join(root, 'key') } } },
  }, {}, { filename: join(root, 'hub.sqlite') });
  assert.deepEqual(nativeRequiredMembers, ['codex', 'antigravity']);
  assert.equal((await runners.antigravity.probe({ workspaceDir })).switchSupported, false);
  for (const member of nativeRequiredMembers) {
    const job = { recipient: member, projectId: 'hub-test', title: 'Native test', workspaceDir };
    assert.equal((await adapters[member](job)).state, 'authorization_required');
    assert.equal((await runners[member].run(job, {})).reason, 'provider_native_project_required');
    assert.deepEqual(await directoryGrants[member](job), { state: 'granted', directory: workspaceDir });
    assert.notEqual((await adapters[member](job)).state, 'linked');
  }
});

test('workspace Sidecars select the configured native projects and resume in their own signed mailboxes', async t => {
  const { root, routes, workDir, addProject, configure, start } = await workspaceSidecars(t);
  const [alpha, beta] = routes;
  const duplicateId = randomUUID();
  const unbound = join(root, 'unbound');
  const unboundId = randomUUID();
  await mkdir(unbound);
  await Promise.all([
    addProject(duplicateId, alpha.workspaceDir, 'Title that matches the duplicate'),
    addProject(unboundId, unbound, 'Granted project without a Sidecar'),
  ]);

  const { adapters, runners, directoryGrants } = await configure();
  const link = adapters.antigravity;
  const makeJob = (route, projectId, title) => nativeJob(route, workDir, projectId, title);
  const jobs = [makeJob(alpha, 'renamed-alpha', 'Title that matches the duplicate'), makeJob(beta, 'renamed-beta', 'Unrelated Hub title')];
  const unrouted = makeJob({ workspaceDir: unbound, nativeProjectId: unboundId }, 'unbound', 'Granted project without a Sidecar');
  for (const job of [...jobs, unrouted]) {
    assert.equal((await link(job)).state, 'authorization_required');
    assert.equal((await directoryGrants.antigravity(job)).state, 'granted');
  }

  const sessions = routes.map(() => randomUUID());
  const accepted = new Set();
  const handled = routes.map(() => []);
  const stop = await Promise.all(routes.map((route, index) => start(route, async input => {
    assert.equal(input.workspaceDir, route.workspaceDir);
    assert.equal(input.nativeProjectId, route.nativeProjectId);
    assert.equal(input.projectId, jobs[index].projectId);
    const config = JSON.parse(await readFile(join(route.workspaceDir, '.agents', 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(config.mcpServers), [route.mcpServerName]);
    const grantPath = config.mcpServers[route.mcpServerName].args[1];
    assert.equal(dirname(grantPath), join(route.queueDir, 'run-grants'));
    const grant = JSON.parse(await readFile(grantPath, 'utf8'));
    assert.equal(grant.runId, input.runId);
    assert.equal(grant.projectId, input.projectId);
    handled[index].push({ runId: input.runId, resumeSessionId: input.resumeSessionId });
    accepted.add(input.runId);
    return { state: 'started', externalRunId: sessions[index], nativeProjectLinked: true };
  })));
  const heartbeats = await Promise.all(routes.map(async route =>
    JSON.parse(await readFile(join(route.queueDir, 'ready.json'), 'utf8'))));
  assert.deepEqual(heartbeats.map(ready => ready.payload.boundNativeProjectId), [alpha.nativeProjectId, beta.nativeProjectId]);

  for (const [index, job] of jobs.entries()) {
    const result = await link(job);
    assert.equal(result.state, 'linked');
    assert.equal(result.nativeProjectId, routes[index].nativeProjectId);
    assert.equal(await link.shouldRefresh(job), false);
  }
  const missingRoute = await link(unrouted);
  assert.equal(missingRoute.state, 'manual');
  assert.equal(missingRoute.nativeProjectId, unboundId);
  assert.match(missingRoute.detail, /此工作区还需配置/);
  assert.equal((await runners.antigravity.run(unrouted)).reason, 'native_sidecar_route_missing');
  assert.equal((await runners.antigravity.run({ ...jobs[0], workspaceDir: undefined })).reason, 'native_sidecar_route_missing');
  for (const [index, job] of jobs.entries()) {
    assert.equal((await runners.antigravity.run({ ...job, nativeProjectId: routes[1 - index].nativeProjectId })).reason,
      'native_sidecar_project_mismatch');
  }
  assert.deepEqual(handled, [[], []]);

  const run = job => runners.antigravity.run(job, { signal: AbortSignal.timeout(8000), hasAcceptedReceipt: id => accepted.has(id) });
  const first = await Promise.all(jobs.map(run));
  assert.deepEqual(first.map(result => result.state), ['finished', 'finished']);
  assert.deepEqual(first.map(result => result.externalRunId), sessions);
  const next = jobs.map((job, index) => ({ ...job, handoffId: randomUUID(), runId: randomUUID(),
    resumeSessionId: sessions[index], resumeNativeProjectId: job.nativeProjectId }));
  const resumed = await Promise.all(next.map(run));
  assert.deepEqual(resumed.map(result => result.state), ['finished', 'finished']);
  assert.deepEqual(resumed.map(result => result.externalRunId), sessions);

  for (const [index, route] of routes.entries()) {
    assert.deepEqual(handled[index], [{ runId: jobs[index].runId, resumeSessionId: undefined },
      { runId: next[index].runId, resumeSessionId: sessions[index] }]);
    const dirs = await readdir(route.queueDir);
    for (const job of [jobs[index], next[index]]) assert.ok(dirs.includes(job.runId));
    for (const job of [jobs[1 - index], next[1 - index]]) assert.ok(!dirs.includes(job.runId));
    assert.deepEqual(await readdir(join(route.queueDir, 'run-grants')), []);
  }

  await stop[1]();
  await writeFile(join(beta.queueDir, 'ready.json'), JSON.stringify(heartbeats[0]));
  assert.equal((await link(jobs[0])).state, 'linked');
  assert.equal((await link(jobs[1])).state, 'manual');
  assert.equal(await link.shouldRefresh(jobs[1]), true);
});

test('bound workspaces reuse the stable relay grant directory for new turns and App continuation', async t => {
  const { root, routes, projectsDir, workDir, configure, start } = await workspaceSidecars(t);
  const runGrantsDir = join(routes[0].queueDir, 'run-grants');
  const appConfig = join(root, 'sidecars.json');
  const sidecars = routes.map(({ nativeProjectId }, index) => ({ id: `workspace-${index}`, projectId: nativeProjectId, enabled: true }));
  await writeFile(appConfig, JSON.stringify({ sidecars: Object.fromEntries(sidecars.map(({ id, ...binding }) => [id, binding])) }));
  const { runners, directoryGrants } = await configure(routes, { runGrantsDir });
  const jobs = routes.map((route, index) => nativeJob(route, workDir, `project-${index}`, `Title ${index}`));
  for (const job of jobs) assert.equal((await directoryGrants.antigravity(job)).state, 'granted');

  const accepted = new Set();
  const sessions = routes.map(() => randomUUID());
  const expectedPaths = routes.map(route => join(runGrantsDir,
    createHash('sha256').update(directoryKey(route.workspaceDir)).digest('hex') + '.json'));
  const pathsSeen = routes.map(() => []);
  const sends = routes.map(() => []);
  await Promise.all(routes.map((route, index) => start(route, async (input, signal) => {
    const sidecarId = sidecars[index].id;
    const sessionId = sessions[index];
    const context = { executable: 'test-app', appConfig, projectsDir, sidecarId, queueDir: route.queueDir, runGrantsDir };
    const appMetadata = { projectId: route.nativeProjectId, rootConversationId: sessionId,
      workspaceUris: [pathToFileURL(route.workspaceDir).href], sourceMetadata: { sidecar: { sidecarId } } };
    const harness = {
      async invoke(executable, [verb, target]) {
        assert.equal(executable, context.executable);
        assert.equal(target, sessionId);
        if (verb === 'send-message') sends[index].push(target);
        else assert.equal(verb, 'get-conversation-metadata');
        return { exitCode: 0, started: true, output: JSON.stringify(appMetadata) };
      },
      async readConversation(id) {
        assert.equal(id, sessionId);
        return { conversation: { id, metadata: { projectId: route.nativeProjectId }, state: { runState: 'RUN_STATE_IDLE' } } };
      },
    };
    const mcpConfig = JSON.parse(await readFile(join(route.workspaceDir, '.agents', 'mcp_config.json'), 'utf8'));
    const grantPath = mcpConfig.mcpServers[route.mcpServerName].args[1];
    pathsSeen[index].push(grantPath);
    assert.equal(grantPath, expectedPaths[index]);
    const grant = JSON.parse(await readFile(grantPath, 'utf8'));
    assert.equal(grant.projectId, input.projectId);
    assert.equal(grant.runId, input.runId);

    if (!input.resumeSessionId) {
      accepted.add(input.runId);
      return { state: 'started', externalRunId: sessionId, nativeProjectLinked: true };
    }
    if (index === 1) {
      const defaultPath = { ...context, runGrantsDir: undefined };
      assert.equal((await launchInApp(defaultPath, input, signal, 'bound', harness)).reason, 'native_sidecar_scope_changed');
      assert.deepEqual(sends[index], []);
    }
    const result = await launchInApp(context, input, signal, 'bound', harness);
    if (result.state === 'started') accepted.add(input.runId);
    return result;
  })));

  const run = job => runners.antigravity.run(job, { signal: AbortSignal.timeout(8000), hasAcceptedReceipt: id => accepted.has(id) });
  const started = await Promise.all(jobs.map(run));
  assert.deepEqual(started.map(result => [result.state, result.externalRunId]), sessions.map(id => ['finished', id]), JSON.stringify(started));
  const next = jobs.map((job, index) => ({ ...job, handoffId: randomUUID(), runId: randomUUID(),
    resumeSessionId: sessions[index], resumeNativeProjectId: job.nativeProjectId }));
  const resumed = await Promise.all(next.map(run));
  assert.deepEqual(resumed.map(result => [result.state, result.externalRunId]), sessions.map(id => ['finished', id]));
  assert.deepEqual(pathsSeen, expectedPaths.map(path => [path, path]));
  assert.notEqual(expectedPaths[0], expectedPaths[1]);
  assert.deepEqual(sends, sessions.map(id => [id]));
  assert.deepEqual(await readdir(runGrantsDir), []);
  await assert.rejects(stat(join(routes[1].queueDir, 'run-grants')), { code: 'ENOENT' });
});

test('workspace Sidecars reject duplicate directories, native projects, queues and keys', async t => {
  const { routes, configure } = await workspaceSidecars(t);
  const [alpha, beta] = routes;
  for (const field of ['workspaceDir', 'nativeProjectId', 'queueDir', 'keyFile']) {
    await assert.rejects(configure([alpha, { ...beta, [field]: alpha[field] }]),
      { name: 'TypeError', message: /requires a distinct directory, native project, queue and key/ });
  }
  await assert.rejects(configure([alpha, { ...beta, mcpServerName: alpha.mcpServerName }]), /distinct MCP server name/);
});

test('provider configuration protects actual sidecar secrets, profiles and pending private files without blocking project folders', async t => {
  const { root, projectsDir, routes, configure } = await workspaceSidecars(t);
  const grants = join(root, 'run-grants');
  const { protectedPaths } = await configure(routes, { runGrantsDir: grants });
  for (const path of [projectsDir, grants, ...routes.flatMap(route => [route.queueDir, route.keyFile])]) {
    assert.ok(protectedPaths.includes(path));
  }
  assert.ok(routes.every(route => !protectedPaths.includes(route.workspaceDir)));

  const privateDir = join(root, 'provider-state');
  const alias = join(root, 'state-link');
  await mkdir(privateDir);
  await symlink(privateDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const bridge = join(alias, 'local-config.json');
  const executable = join(root, 'deepseek.exe');
  await mkdir(join(root, 'resources'));
  await Promise.all([writeFile(executable, ''), writeFile(join(root, 'resources', 'app.asar'), '')]);
  const profiles = await createProjectIntegrations({ deepseek: { executable, bridgeConfig: bridge } }, {
    CODEX_HOME: join(root, 'codex-profile'), DSH_HOME: join(root, 'deepseek-profile'),
  });
  for (const path of [bridge, join(privateDir, 'local-config.json'), join(privateDir, 'our-future-native.grants.local.json'),
    join(root, 'codex-profile'), join(root, 'deepseek-profile')]) {
    assert.ok(profiles.protectedPaths.includes(path));
  }
});
