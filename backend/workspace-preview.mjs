import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { HubError } from './store.mjs';
import { readWorkspaceAsset, previewPdfPage } from './task-references.mjs';
import { inspectBrowserPage, normalizeBrowserPage } from './operator-tools.mjs';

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
  const encoded = '/' + parts.map(encodeURIComponent).join('/');
  if (extname(parts.at(-1)).toLowerCase() === '.pdf') {
    // Render only the already-authorized bytes. The isolated browser blocks
    // downloads and must not open a system viewer or follow PDF actions.
    const { width, height, steps } = normalizeBrowserPage({ ...options, url: 'http://127.0.0.1/' });
    if (steps.length) throw new HubError(400, 'INVALID_PDF_PREVIEW', 'PDF 为静态预览，请用 pdfPage 选择页码，不支持点击或填写。');
    const page = await previewPdfPage(entry, { width, height, pdfPage: options.pdfPage, signal });
    return { ...page, path, pagePath: encoded, title: parts.at(-1) + ' · 第 ' + page.pdfPage + ' / ' + page.pdfPages + ' 页' };
  }
  if (options.pdfPage !== undefined) throw new HubError(400, 'INVALID_PDF_PREVIEW', '只有项目内的 PDF 支持指定页码。');
  const cookie = 'of_preview_' + randomUUID().replaceAll('-', '') + '=1';
  const key = randomUUID();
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
