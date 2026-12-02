import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { HubError } from './store.mjs';
import { readWorkspaceAsset } from './task-references.mjs';
import { inspectBrowserPage } from './operator-tools.mjs';

const types = { '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm' };

function assetParts(path) {
  const parts = typeof path === 'string' ? path.replaceAll('\\', '/').split('/') : [];
  if (!parts.length || parts.some(p => !p || p === '.' || p === '..' || /[:\x00-\x1f\x7f?#]/.test(p))) {
    throw new HubError(400, 'INVALID_WORKSPACE_PREVIEW', '请填写绑定目录内的相对文件路径，例如 dist/index.html。');
  }
  return parts;
}

export async function previewWorkspacePage(options) {
  const { path, directory, protectedPaths, signal } = options;
  const parts = assetParts(path);
  // Pin and validate the requested entry before opening a listener; a missing or linked entry is a tool failure.
  const entry = await readWorkspaceAsset(directory, join(directory, ...parts), protectedPaths);
  const cookie = 'of_preview_' + randomUUID().replaceAll('-', '') + '=1';
  const key = randomUUID();
  const encoded = '/' + parts.map(encodeURIComponent).join('/');
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port) {
        res.writeHead(403).end(); return;
      }
      if (url.pathname === encoded && url.searchParams.get('entry') === key) {
        res.setHeader('Set-Cookie', cookie + '; Path=/; HttpOnly; SameSite=Strict');
      } else if (!req.headers.cookie?.split(/;\s*/).includes(cookie)) {
        res.writeHead(403).end(); return;
      }
      const target = assetParts(decodeURIComponent(url.pathname.slice(1)));
      const bytes = url.pathname === encoded ? entry : await readWorkspaceAsset(directory, join(directory, ...target), protectedPaths);
      res.writeHead(200, { 'Content-Type': types[extname(target.at(-1)).toLowerCase()] ?? 'application/octet-stream',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
      res.end(bytes);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    signal?.throwIfAborted();
    const url = 'http://127.0.0.1:' + server.address().port + encoded + '?entry=' + key;
    const { url: finalUrl, ...result } = await inspectBrowserPage({ ...options, url });
    return { ...result, path, pagePath: new URL(finalUrl).pathname };
  } finally {
    const closing = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closing;
  }
}
