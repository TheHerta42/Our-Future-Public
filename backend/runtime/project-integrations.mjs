import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { createCodexRunner } from './codex-runner.mjs';
import { createCodexProjectLink, probeCodexModels } from './codex-project.mjs';
import { createAcpRunner } from './acp-runner.mjs';
import { createAntigravityNativeRunner, probeAntigravityNativeModels, supportsAntigravityNativeRun } from './antigravity-native-runner.mjs';
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs';
import { resolveAntigravityConfig } from './index.mjs';
import { createDeepseekRunner } from './deepseek-runner.mjs';
import { preferDeepseekDesktopRunner } from './deepseek-desktop-runner.mjs';
import { createDeepseekDirectoryGrant, createDeepseekProjectLink, createDeepseekSessionLink } from './deepseek-project.mjs';
import { readNativeLinkConfiguration } from './deepseek-native-plugin/index.js';
import { createProjectDirectoryGrants } from './project-directory-grants.mjs';
import { directoryKey } from './deepseek-native-plugin/directory-grants.js';

const absolutePath = path => typeof path === 'string' && isAbsolute(path);

async function privateTarget(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      // A previously protected Windows directory can deny opening its handle for
      // realpath while still permitting verification that it is an ordinary entry.
      if ((await lstat(path)).isSymbolicLink()) throw error;
    } else if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = dirname(path);
    return parent === path ? path : join(await privateTarget(parent), basename(path));
  }
}

function antigravityWorkspaceRoutes(workspaceSidecars, makeRoute, projectIdPattern) {
  if (!Array.isArray(workspaceSidecars)) throw new TypeError('Expected a list of Antigravity workspace Sidecars');
  const routes = new Map();
  const nativeProjects = new Set();
  const queues = new Set();
  const keys = new Set();
  const mcpServers = new Set();
  for (const item of workspaceSidecars) {
    if (!absolutePath(item?.workspaceDir) || !absolutePath(item.queueDir) || !absolutePath(item.keyFile) ||
        typeof item.nativeProjectId !== 'string' || !projectIdPattern.test(item.nativeProjectId)) {
      throw new TypeError('Antigravity workspace Sidecars require absolute directory, queue and key paths and a native project ID');
    }
    const directory = directoryKey(item.workspaceDir);
    const queue = directoryKey(item.queueDir);
    const key = directoryKey(item.keyFile);
    const nativeProjectId = item.nativeProjectId.toLowerCase();
    const mcpServerName = item.mcpServerName === undefined ? 'our-future-hub' : item.mcpServerName;
    if (mcpServers.has(mcpServerName)) {
      throw new TypeError('Each Antigravity workspace Sidecar requires a distinct MCP server name');
    }
    if (routes.has(directory) || nativeProjects.has(nativeProjectId) || queues.has(queue) || keys.has(key)) {
      throw new TypeError('Each Antigravity workspace Sidecar requires a distinct directory, native project, queue and key');
    }
    nativeProjects.add(nativeProjectId);
    queues.add(queue);
    keys.add(key);
    mcpServers.add(mcpServerName);
    routes.set(directory, makeRoute({ ...item, nativeProjectId, projectMode: 'bound', mcpServerName }));
  }
  return routes;
}

async function deepseekBridge(options, env) {
  const baseUrl = env.OUR_FUTURE_DEEPSEEK_BRIDGE_URL;
  const token = env.OUR_FUTURE_DEEPSEEK_BRIDGE_TOKEN;
  if (baseUrl && token) return { baseUrl, token };
  if (typeof options.bridgeConfig !== 'string' || !isAbsolute(options.bridgeConfig)) return {};

  const local = await readNativeLinkConfiguration(options.bridgeConfig).catch(() => null);
  return local ? { baseUrl: `http://127.0.0.1:${local.port}/our-future-dsh`, token: local.token } : {};
}

export async function createProjectIntegrations(config, env = process.env, { filename } = {}) {
  const protectedPaths = [env.CODEX_HOME, env.DSH_HOME];
  const runners = {};
  const adapters = {};
  const workspaceRoutes = {};
  const sessionLinks = {};
  const directoryGrants = {};
  const nativeRequiredMembers = [];
  function useDirectoryGrants(member) {
    if (typeof filename !== 'string' || !isAbsolute(filename)) {
      throw new TypeError('Desktop project integrations require an absolute Hub database path');
    }
    const file = `${filename}.${member}.directory-grants.json`;
    protectedPaths.push(file);
    const { has, grant } = createProjectDirectoryGrants(file);
    directoryGrants[member] = grant;
    nativeRequiredMembers.push(member);
    return { file, has };
  }

  if (config.codex?.desktop) {
    const { executable, desktop: { codexHome, allowStandaloneSessions = false } } = config.codex;
    protectedPaths.push(codexHome);
    const { has: isDirectoryAuthorized } = useDirectoryGrants('codex');
    const link = createCodexProjectLink({ executable, desktop: { codexHome, isDirectoryAuthorized } });
    const { createCodexAppServerRunner } = await import('./codex-app-server-runner.mjs');
    adapters.codex = allowStandaloneSessions ? Object.assign(async params => {
      const observed = await link(params);
      return observed.state === 'manual' && await isDirectoryAuthorized(params)
        ? { state: 'session_ready', detail: '此目录已授权。Codex 可以为事项开会话并在原会话里续接。' }
        : observed;
    }, { shouldRefresh: link.shouldRefresh }) : link;
    runners.codex = {
      ...createCodexRunner({ executable }),
      taskSessionProvider: 'codex-app-server',
      probe: options => probeCodexModels({ executable, codexHome }, options),
      async run(job, hooks) {
        const blocked = { state: 'blocked', reason: 'provider_native_project_required', provider: 'codex-app-server' };
        const signal = hooks?.signal ?? job.signal;
        if (signal?.aborted) return { state: 'cancelled', reason: 'provider_cancelled', provider: blocked.provider };
        if (allowStandaloneSessions && (job.resumeSessionId ? !job.resumeNativeProjectId : !job.nativeProjectId)) {
          if (!(await isDirectoryAuthorized(job))) return blocked;
          return createCodexAppServerRunner({ executable, codexHome, projectId: null, allowStandaloneSession: true })
            .run({ ...job, nativeProjectId: null }, hooks);
        }
        if (!job.nativeProjectId || (job.resumeSessionId && job.resumeNativeProjectId !== job.nativeProjectId)) return blocked;
        const current = await link({ ...job, signal });
        if (current.state !== 'linked' || current.nativeProjectId !== job.nativeProjectId) return blocked;
        return createCodexAppServerRunner({ executable, codexHome, projectId: current.nativeProjectId }).run(job, hooks);
      },
    };
  } else if (config.codex) {
    const { executable, desktopProject, nativeProjects } = config.codex;
    const cli = createCodexRunner({ executable });
    const link = createCodexProjectLink({ executable });
    let workspaceDir;
    adapters.codex = link;
    runners.codex = cli;
    if (desktopProject) {
      if (typeof desktopProject.projectId !== 'string' || !desktopProject.projectId.trim() ||
          typeof desktopProject.nativeProjectId !== 'string' || !desktopProject.nativeProjectId.trim() ||
          typeof desktopProject.workspaceDir !== 'string' || !isAbsolute(desktopProject.workspaceDir)) {
        throw new Error('Codex desktop enrollment requires both project IDs and an absolute workspace.');
      }
      workspaceDir = await realpath(desktopProject.workspaceDir);
      const preferred = createCodexProjectLink({ executable, preferredProjectId: desktopProject.nativeProjectId });
      adapters.codex = Object.assign(params => params.projectId === desktopProject.projectId
        ? preferred(params) : link(params), {
        shouldRefresh: app => app.nativeProjectId !== desktopProject.nativeProjectId && app.projectId === desktopProject.projectId,
      });
    }
    if (desktopProject || nativeProjects === true) {
      const { createCodexAppServerRunner } = await import('./codex-app-server-runner.mjs');
      runners.codex = {
        ...cli,
        probe(options) {
          const native = (desktopProject && options.projectId === desktopProject.projectId) ||
            (nativeProjects === true && options.nativeProjectId);
          return native ? probeCodexModels({ executable }, options) : cli.probe(options);
        },
        run(job, hooks) {
          const pinned = desktopProject && job.projectId === desktopProject.projectId;
          if (pinned && job.workspaceDir !== workspaceDir) return { state: 'blocked', reason: 'provider_workspace_required' };
          const projectId = pinned ? desktopProject.nativeProjectId : job.nativeProjectId;
          if ((!pinned && nativeProjects !== true) || !projectId) return cli.run(job, hooks);
          const appServer = createCodexAppServerRunner({ executable, projectId });
          return appServer.run({ ...job, nativeProjectId: projectId }, hooks);
        },
      };
    }
  }
  if (config.antigravity) {
    const options = config.antigravity;
    const local = resolveAntigravityConfig({
      ...env,
      OUR_FUTURE_AGY_PATH: options.executable ?? env.OUR_FUTURE_AGY_PATH,
      OUR_FUTURE_AGY_PROFILE: options.profile ?? env.OUR_FUTURE_AGY_PROFILE,
      OUR_FUTURE_AGY_APP_DATA_DIR: options.appDataDir ?? env.OUR_FUTURE_AGY_APP_DATA_DIR,
    });
    const acp = createAcpRunner({ executable: local.executable, args: local.acpArgs, assignmentTimeoutMs: ASSIGNMENT_TIMEOUT_MS });
    const enrollment = options.nativeDesktop;
    const native = options.nativeApp;
    protectedPaths.push(local.profile, native?.projectsDir, native?.runGrantsDir);
    for (const route of [native?.sidecar, ...(Array.isArray(native?.workspaceSidecars) ? native.workspaceSidecars : []), enrollment?.sidecar]) {
      if (route) protectedPaths.push(route.queueDir, route.keyFile);
    }
    const { antigravityProjectId, createAntigravityProjectLink, verifyAntigravityProject } = await import('./antigravity-project.mjs');
    const openApp = createAntigravityProjectLink({ executable: options.appExecutable });
    if (options.nativeApp) {
      const { projectsDir, sidecar, workspaceSidecars, runGrantsDir, requireProjectMcpGrants = false } = options.nativeApp;
      if (!absolutePath(projectsDir)) throw new TypeError('Antigravity native App linkage requires an absolute project directory');
      if (runGrantsDir !== undefined && !absolutePath(runGrantsDir)) {
        throw new TypeError('Antigravity run grants need an absolute directory');
      }
      const { file: directoryGrantsFile, has: hasDirectoryGrant } = useDirectoryGrants('antigravity');
      const { createAntigravitySidecarLaunch } = await import('./antigravity-sidecar.mjs');
      function makeRoute({ queueDir, keyFile, nativeProjectId, projectMode, workspaceDir, mcpServerName }) {
        const launchNative = createAntigravitySidecarLaunch({ queueDir, keyFile, directoryGrantsFile, projectMode, workspaceDir });
        const runner = createAntigravityNativeRunner({ launchNative, hasDirectoryGrant,
          grantDirectory: runGrantsDir ?? join(queueDir, 'run-grants'), mcpServerName });
        return { nativeProjectId, launchNative, runner, mcpServerName };
      }
      const routes = workspaceSidecars === undefined ? null : antigravityWorkspaceRoutes(workspaceSidecars, makeRoute, antigravityProjectId);
      if (!routes && (!absolutePath(sidecar?.queueDir) || !absolutePath(sidecar.keyFile))) {
        throw new TypeError('Antigravity native App linkage requires absolute Sidecar queue and key paths');
      }
      const fallback = routes ? null : makeRoute({ queueDir: sidecar.queueDir, keyFile: sidecar.keyFile, projectMode: sidecar.projectMode });
      const routeForDirectory = workspaceDir => routes
        ? typeof workspaceDir === 'string' && routes.get(directoryKey(workspaceDir))
        : fallback;
      if (routes) workspaceRoutes.antigravity = directory => Boolean(routeForDirectory(directory));
      const routeIssue = (route, nativeProjectId) => !route ? 'native_sidecar_route_missing'
        : route.nativeProjectId && (typeof nativeProjectId !== 'string' || route.nativeProjectId !== nativeProjectId.toLowerCase())
          ? 'native_sidecar_project_mismatch' : null;
      adapters.antigravity = createAntigravityProjectLink({
        executable: options.appExecutable,
        cliExecutable: !routes && options.nativeApp.registerWithCli === true ? local.executable : undefined,
        projectsDir, hasDirectoryGrant, requireProjectMcpGrants,
        nativeProjectForDirectory: workspaceDir => routeForDirectory(workspaceDir)?.nativeProjectId,
        mcpServerForDirectory: workspaceDir => routeForDirectory(workspaceDir)?.mcpServerName,
        checkSidecar(params) {
          const route = routeForDirectory(params.workspaceDir);
          const reason = routeIssue(route, params.nativeProjectId);
          return reason ? { state: 'blocked', reason } : route.launchNative.checkReady(params);
        },
      });
      runners.antigravity = {
        members: ['antigravity'],
        supportsTaskPermissions: false,
        usesProjectDirectory: true,
        taskSessionProvider: 'antigravity-native',
        supports: supportsAntigravityNativeRun,
        probe: probeAntigravityNativeModels,
        async run(job, hooks) {
          if (job.taskPermissionsManaged) {
            return { state: 'blocked', reason: 'provider_task_permissions_unsupported', provider: 'antigravity-native' };
          }
          if (!job.nativeProjectId) {
            return { state: 'blocked', reason: 'provider_native_project_required', provider: 'antigravity-native' };
          }
          const route = routeForDirectory(job.workspaceDir);
          const reason = routeIssue(route, job.nativeProjectId);
          if (reason) return { state: 'blocked', reason, provider: 'antigravity-native' };
          if (requireProjectMcpGrants && !await verifyAntigravityProject({
            projectsDir, workspaceDir: job.workspaceDir, nativeProjectId: job.nativeProjectId, requireProjectMcpGrants,
            mcpServerName: route.mcpServerName,
          })) {
            return { state: 'blocked', reason: 'provider_native_project_mcp_grants_required', provider: 'antigravity-native' };
          }
          return route.runner.run(job, hooks);
        },
      };
    } else if (enrollment) {
      if (typeof enrollment.projectId !== 'string' || !enrollment.projectId.trim() ||
          typeof enrollment.nativeProjectId !== 'string' || !enrollment.nativeProjectId.trim() ||
          typeof enrollment.workspaceDir !== 'string' || !isAbsolute(enrollment.workspaceDir)) {
        throw new Error('Antigravity native enrollment requires both project IDs and an absolute workspace.');
      }
      const workspaceDir = await realpath(enrollment.workspaceDir);
      let launchNative;
      if (enrollment.sidecar) {
        const { createAntigravitySidecarLaunch } = await import('./antigravity-sidecar.mjs');
        launchNative = createAntigravitySidecarLaunch({
          queueDir: enrollment.sidecar.queueDir, keyFile: enrollment.sidecar.keyFile, workspaceDir,
          projectId: enrollment.projectId, nativeProjectId: enrollment.nativeProjectId,
        });
      }
      const desktop = createAntigravityNativeRunner({ workspaceDir, launchNative,
        grantFile: launchNative ? join(enrollment.sidecar.queueDir, 'current-grant.json') : undefined });
      adapters.antigravity = params => params.projectId === enrollment.projectId && params.workspaceDir === workspaceDir
        ? { state: 'linked', nativeProjectId: enrollment.nativeProjectId, detail: '已登记并核对 Antigravity 原生项目和目录。' }
        : openApp(params);
      runners.antigravity = {
        ...acp,
        probe: options => options.projectId === enrollment.projectId ? probeAntigravityNativeModels() : acp.probe(options),
        run(job, hooks) {
          if (job.projectId === enrollment.projectId && desktop.supports(job)) {
            return desktop.run({ ...job, nativeProjectId: enrollment.nativeProjectId }, hooks);
          }
          return acp.run(job, hooks);
        },
      };
    } else {
      runners.antigravity = acp;
      adapters.antigravity = openApp;
    }
  }
  if (config.deepseek) {
    const { dshHome, bridgeConfig } = config.deepseek;
    protectedPaths.push(dshHome, bridgeConfig);
    if (absolutePath(bridgeConfig)) protectedPaths.push(join(dirname(bridgeConfig), 'our-future-native.grants.local.json'));
    const bridge = await deepseekBridge(config.deepseek, env);
    runners.deepseek = preferDeepseekDesktopRunner(createDeepseekRunner({ executable: config.deepseek.executable,
      dshHome: config.deepseek.dshHome, handoffTimeout: config.deepseek.handoffTimeout }), bridge);
    adapters.deepseek = createDeepseekProjectLink(bridge);
    const linkSession = createDeepseekSessionLink(bridge);
    if (linkSession) sessionLinks.deepseek = linkSession;
    const grantDirectory = createDeepseekDirectoryGrant(bridge);
    if (grantDirectory) directoryGrants.deepseek = grantDirectory;
  }
  const privatePaths = [...new Set(protectedPaths.filter(absolutePath).map(path => resolve(path)))];
  const privateTargets = await Promise.all(privatePaths.map(privateTarget));
  return { runners, adapters, sessionLinks, directoryGrants, nativeRequiredMembers, workspaceRoutes,
    protectedPaths: [...new Set([...privatePaths, ...privateTargets])] };
}
