import { timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { createDesktopTurns } from './desktop-turns.js';
import { directoryKey, openDirectoryGrants } from './directory-grants.js';

export const name = 'our-future-native-link';
export const inject = ['workspaceRegistry', 'sessionController', 'agents', 'tools'];

const host = '127.0.0.1';
const prefix = '/our-future-dsh';
const bodyLimit = 8192;
const sessionIdentifier = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const hubOrigin = 'http://127.0.0.1:4318';

export async function readNativeLinkConfiguration(path = new URL('./our-future-native.local.json', import.meta.url)) {
  const text = await readFile(path, 'utf8')
    .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (text === null) return null;
  const { enabled, port, token, directories, allowDirectoryGrants, allowDesktopDispatch } = JSON.parse(text.replace(/^\uFEFF/, '')) ?? {};
  if (enabled !== true || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
    !Array.isArray(directories) || (!directories.length && allowDirectoryGrants !== true) || directories.length > 50 ||
    directories.some(path => typeof path !== 'string' || !isAbsolute(path))) return null;
  return { port, token, directories, ...(allowDirectoryGrants === true && { allowDirectoryGrants }),
    ...(allowDesktopDispatch === true && { allowDesktopDispatch }) };
}

async function canonicalDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  try {
    const resolved = await realpath(path);
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ protocolVersion: 1, ...value }));
}

async function jsonBody(req, limit = bodyLimit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function projectView(workspace, status = 'ok') {
  return { workspaceId: workspace.id, path: workspace.path, title: workspace.title, status };
}

export function createNativeLinkServer(registry, {
  token, directories, renameSession, announceSession, allowDirectoryGrants = false, grantFile, signal, desktopTurns,
}) {
  const expectedAuth = Buffer.from(`Bearer ${token}`);
  const allowed = Promise.all(directories.map(canonicalDirectory))
    .then(paths => new Set(paths.filter(Boolean).map(directoryKey)));
  const persistedGrants = allowDirectoryGrants && grantFile ? openDirectoryGrants(grantFile).catch(() => null) : null;

  async function dispatch(req, res) {
    const fail = (status, code) => send(res, status, { ok: false, error: { code } });
    const ok = (value, requestId) => send(res, 200, { ok: true, value, requestId });
    if (req.headers.host !== `${host}:${res.socket.localPort}` || req.headers.origin !== undefined) {
      return fail(403, 'auth/local-client-only');
    }
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (provided.length !== expectedAuth.length || !timingSafeEqual(provided, expectedAuth)) {
      return fail(401, 'auth/required');
    }

    const [scope, grants] = await Promise.all([allowed, persistedGrants]);
    const inScope = directory => {
      const key = directoryKey(directory);
      return scope.has(key) || grants?.has(key) === true;
    };
    if (req.method === 'GET' && req.url === `${prefix}/capabilities`) {
      const ready = scope.size > 0 || grants !== null;
      return ok({ capabilities: {
        workspaces: { create: ready, attachSession: ready, renameAttachedSession: ready && !!renameSession },
        directories: { grant: grants !== null },
        ...(desktopTurns && { turns: { dispatch: ready, hubOrigin, taskPermissions: true, workspaceToolsVersion: 2 } }),
      } });
    }
    if (req.method === 'GET' && req.url === `${prefix}/workspaces`) {
      const matches = registry.list().filter(workspace => inScope(workspace.path));
      return ok({ items: await Promise.all(matches.map(async workspace => projectView(workspace, await workspace.status()))) });
    }

    const startTurn = req.url === `${prefix}/turns/start`;
    const turnStatus = req.url === `${prefix}/turns/status`;
    const cancelTurn = req.url === `${prefix}/turns/cancel`;
    if (req.method === 'POST' && (startTurn || turnStatus || cancelTurn)) {
      if (!desktopTurns) return fail(404, 'request/unsupported');
      const input = await jsonBody(req, 16_384);
      if (!input || typeof input.requestId !== 'string' || !sessionIdentifier.test(input.requestId) ||
          typeof input.sessionId !== 'string' || !sessionIdentifier.test(input.sessionId) ||
          typeof input.path !== 'string' || (startTurn && (typeof input.prompt !== 'string' || !input.prompt.trim() ||
            input.prompt.length > 9000 || typeof input.mcpUrl !== 'string' ||
            typeof input.mcpToken !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(input.mcpToken) ||
            (input.workspaceId != null && typeof input.workspaceId !== 'string')))) return fail(400, 'request/bad-request');
      const directory = await canonicalDirectory(input.path);
      if (!directory || !inScope(directory)) return fail(403, 'auth/project-directory-forbidden');
      const result = startTurn
        ? await desktopTurns.start(input, directory, await registry.resolveByPath(directory))
        : await desktopTurns.command(input, directory, cancelTurn);
      return result.code ? fail(result.status, result.code) : ok(result, input.requestId);
    }

    const create = req.url === `${prefix}/workspaces/create`;
    const attach = req.url === `${prefix}/workspaces/attach-session`;
    const grant = req.url === `${prefix}/directories/grant`;
    if (req.method !== 'POST' || (!create && !attach && !grant)) return fail(404, 'request/unsupported');
    if (grant && !allowDirectoryGrants) return fail(403, 'auth/directory-grants-disabled');
    if (grant && !grants) return fail(503, 'bridge/directory-grants-unavailable');
    const input = await jsonBody(req);
    if (!input || typeof input.requestId !== 'string' || !/^[\w-]{1,128}$/.test(input.requestId) ||
      (create && input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) ||
      (attach && input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200)) ||
      (attach && (typeof input.sessionId !== 'string' || !sessionIdentifier.test(input.sessionId)))) {
      return fail(400, 'request/bad-request');
    }
    const directory = await canonicalDirectory(input.path);
    if (grant) {
      if (!directory) return fail(400, 'request/project-directory-invalid');
      if (directoryKey(input.path) !== directoryKey(directory)) return fail(409, 'auth/project-directory-changed');
      try {
        const created = !inScope(directory) && await grants.add(directory, signal);
        return ok({ directory, granted: true, created }, input.requestId);
      } catch {
        return fail(503, 'bridge/directory-grants-unavailable');
      }
    }
    if (!directory || !inScope(directory)) return fail(403, 'auth/project-directory-forbidden');

    if (create) {
      const existing = await registry.resolveByPath(directory);
      const workspace = existing ?? await registry.create(directory, input.title);
      return ok({ workspace: projectView(workspace), reused: Boolean(existing) }, input.requestId);
    }

    const workspace = await registry.resolveByPath(directory);
    if (!workspace) return fail(404, 'workspace/not-found');
    try {
      // The native registry reads the stored session header and requires its actual cwd to match the workspace.
      await workspace.attachSession(input.sessionId);
    } catch {
      return fail(409, 'session/header-unavailable-or-cwd-mismatch');
    }
    if (!workspace.sessionIds.includes(input.sessionId)) return fail(409, 'session/attachment-not-confirmed');
    let sessionTitleSynced = false;
    if (renameSession && input.title !== undefined && !signal?.aborted) {
      const title = input.title.trim();
      sessionTitleSynced = await renameSession(input.sessionId, title).then(accepted => accepted === title).catch(() => false);
    }
    const sessionListNotified = announceSession ? await announceSession(input.sessionId).catch(() => false) : false;
    return ok({ workspace: projectView(workspace), sessionId: input.sessionId, attached: true, sessionListNotified,
      ...(input.title !== undefined && { sessionTitleSynced }) }, input.requestId);
  }

  return createServer({ requestTimeout: 7000, headersTimeout: 5000 }, (req, res) => {
    void dispatch(req, res).catch(() => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else send(res, 500, { ok: false, error: { code: 'bridge/internal' } });
    });
  });
}

export function apply(ctx) {
  ctx.effect(() => {
    const lifecycle = new AbortController();
    let server;
    const registry = ctx.workspaceRegistry;
    void readNativeLinkConfiguration().then(config => {
      if (!config || lifecycle.signal.aborted) return;
      server = createNativeLinkServer(registry, {
        ...config,
        grantFile: new URL('./our-future-native.grants.local.json', import.meta.url),
        signal: lifecycle.signal,
        ...(config.allowDesktopDispatch && typeof ctx.sessionController.prompt === 'function' && {
          desktopTurns: createDesktopTurns(ctx, { hubOrigin, signal: lifecycle.signal }),
        }),
        ...(typeof ctx.sessionController.rename === 'function' && {
          async renameSession(sessionId, title) {
            const result = await ctx.sessionController.rename({ sessionId, title });
            return result.title;
          },
        }),
        async announceSession(sessionId) {
          const { items } = await ctx.sessionController.list({}, AbortSignal.timeout(3000));
          const summary = items.find(item => item.sessionId === sessionId);
          if (!summary) return false;
          ctx.emit('api-session/added', summary);
          return true;
        },
      });
      server.on('error', error => console.error(`Our Future native link listener unavailable (${error.code ?? 'unknown'}).`));
      server.listen(config.port, host);
    }).catch(() => console.error('Our Future native link could not read its local configuration.'));
    return () => {
      lifecycle.abort();
      server?.close();
      server?.closeAllConnections();
    };
  });
}
