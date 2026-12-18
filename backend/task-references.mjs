import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, normalize, parse, relative, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HubError } from './store.mjs';

const WINDOWS = process.platform === 'win32';
const MAX_NAMES = 500;
const MAX_BYTES = 1024 * 1024;
const PDF_OUTPUT_LIMIT = 192 * 1024;
const REFERENCE_MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const runExecutable = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const mediaTypes = new Map([
  ['.pdf', 'application/pdf'], ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.json', 'application/json'], ['.csv', 'text/csv'], ['.md', 'text/markdown'],
]);
const binaryExtensions = new Set(['.pdf', '.docx', '.xlsx', '.png', '.jpg', '.jpeg']);

const PDF_READER = String.raw`
import json
import sys

def result(status, **fields):
    sys.stdout.buffer.write(json.dumps(dict(status=status, **fields), ensure_ascii=False).encode("utf-8"))

try:
    import pymupdf
except ImportError:
    try:
        import fitz as pymupdf
    except ImportError:
        result("unavailable")
        sys.exit(0)

try:
    data = sys.stdin.buffer.read(1048577)
    if len(data) > 1048576:
        result("invalid")
        sys.exit(0)
    with pymupdf.open(stream=data, filetype="pdf") as document:
        if document.needs_pass:
            result("password_required")
            sys.exit(0)
        if len(sys.argv) == 4:
            # Static PDF preview: a single pinned page, never a URL, embedded
            # application, action, form submission, or another path on disk.
            import base64
            import math
            number, width, height = map(int, sys.argv[1:])
            if not 1 <= number <= len(document):
                result("page_missing", pages=len(document))
                sys.exit(0)
            page = document[number - 1]
            rect = page.rect
            if not all(math.isfinite(n) and 0.01 <= n <= 100000 for n in (rect.width, rect.height)):
                raise ValueError("invalid page geometry")
            scale = min(width / rect.width, height / rect.height)
            pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), colorspace=pymupdf.csRGB, alpha=False)
            if pix.width > width + 1 or pix.height > height + 1:
                raise ValueError("unexpected page dimensions")
            canvas = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, width, height), False)
            canvas.clear_with(255)
            pix.set_origin(max(0, (width - pix.width) // 2), max(0, (height - pix.height) // 2))
            canvas.copy(pix, canvas.irect)
            try:
                text = page.get_text()[:4000].strip()
            except Exception:
                text = ""
            result("preview", pages=len(document), text=text,
                   png=base64.b64encode(canvas.tobytes("png")).decode("ascii"))
            sys.exit(0)
        pages = min(len(document), 80)
        remaining = 24000
        parts = []
        truncated = pages < len(document)
        for index in range(pages):
            text = document[index].get_text().strip()
            if text:
                text = "".join(c for c in text if c in "\n\t" or ord(c) >= 32)
                parts.append(text[:remaining])
                truncated = truncated or len(text) > remaining
                remaining -= min(len(text), remaining) + 2
            if remaining <= 0:
                truncated = truncated or index + 1 < pages
                break
        text = "\n\n".join(parts).strip()
        if text:
            result("extracted", content=text, truncated=truncated)
        else:
            result("no_text", truncated=truncated)
except Exception:
    result("invalid")
`;

async function pdfPython() {
  const override = process.env.OUR_FUTURE_PDF_PYTHON ?? process.env.CODEX_PRIMARY_RUNTIME_PYTHON;
  const binary = WINDOWS ? 'python.exe' : 'python3';
  const search = (process.env.PATH ?? '').split(delimiter)
    .map(entry => entry.replace(/^"(.*)"$/, '$1')).filter(isAbsolute);
  const candidates = override ? [override] : search.map(directory => join(directory, binary));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (WINDOWS && extname(candidate).toLowerCase() !== '.exe')) continue;
    try {
      const actual = await realpath(candidate);
      if ((await stat(actual)).isFile()) return actual;
    } catch { /* Try another installed interpreter. */ }
  }
  return null;
}

// Both paths run a fixed reader with bytes on stdin. Never interpolate project
// paths, PDF text, or a caller-specified script in the interpreter arguments.
async function readPdf(data, preview) {
  const executable = await pdfPython();
  if (!executable) return { status: 'unavailable' };
  const envNames = new Set(['SYSTEMROOT', 'WINDIR', 'PATH', 'TEMP', 'TMP']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => envNames.has(key.toUpperCase())));
  try {
    const args = preview ? [preview.pdfPage, preview.width, preview.height].map(String) : [];
    const processResult = runExecutable(executable, ['-I', '-B', '-c', PDF_READER, ...args], {
      cwd: REFERENCE_MODULE_DIR, env, windowsHide: true, timeout: 5_000,
      maxBuffer: preview ? 10 * 1024 * 1024 : PDF_OUTPUT_LIMIT, signal: preview?.signal,
    });
    const stdin = processResult.child.stdin;
    stdin.on('error', () => {});
    stdin.end(data);
    const { stdout } = await processResult;
    const result = JSON.parse(stdout);
    if (preview) return result;
    if (result.status === 'extracted' && typeof result.content === 'string') return result;
    if (['invalid', 'no_text', 'password_required'].includes(result.status)) {
      return { status: result.status, ...(result.truncated && { truncated: true }) };
    }
  } catch { preview?.signal?.throwIfAborted(); }
  return { status: 'unavailable' };
}

export async function previewPdfPage(data, { width, height, pdfPage = 1, signal }) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(pdfPage) || pdfPage < 1 ||
      !Number.isInteger(width) || width < 320 || width > 1920 ||
      !Number.isInteger(height) || height < 240 || height > 1200) {
    throw new HubError(400, 'INVALID_PDF_PREVIEW', '页码从 1 开始。预览宽度为 320–1920，高度为 240–1200。');
  }
  if (data.length > MAX_BYTES) throw tooLarge();
  if (!data.subarray(0, 1024).includes('%PDF-')) {
    throw new HubError(422, 'INVALID_PDF', '未找到 PDF 文件头，请核对文件。');
  }
  const result = await readPdf(data, { width, height, pdfPage, signal });
  signal?.throwIfAborted();
  if (result.status === 'page_missing') {
    throw new HubError(400, 'PDF_PAGE_MISSING', '这份 PDF 共 ' + result.pages + ' 页，请调整预览页码。');
  }
  if (result.status === 'password_required') {
    throw new HubError(422, 'PDF_LOCKED', '这份 PDF 需要密码，无法直接预览。');
  }
  if (result.status === 'invalid') {
    throw new HubError(422, 'INVALID_PDF', '此 PDF 页面无法渲染，请检查文件是否完整。');
  }
  const png = Buffer.from(result.status === 'preview' && typeof result.png === 'string' ? result.png : '', 'base64');
  if (!Number.isSafeInteger(result.pages) || result.pages < pdfPage || png.length < 24 ||
      !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) {
    throw new HubError(503, 'PDF_PREVIEW_UNAVAILABLE', '本机 PDF 阅读组件未能生成预览。请核对 PyMuPDF 环境或使用 read_reference_file 读取正文。');
  }
  return { width, height, pdfPage, pdfPages: result.pages, png,
    text: String(result.text ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, 4000),
    sourceSha256: createHash('sha256').update(data).digest('hex') };
}

const unavailable = () => new HubError(404, 'REFERENCE_UNAVAILABLE', '参考路径不可用，或经过了重解析点、链接或特殊文件。');
const outside = () => new HubError(403, 'REFERENCE_SCOPE_MISMATCH', '参考路径超出事项授权范围。');
const blocked = () => new HubError(403, 'REFERENCE_SCOPE_FORBIDDEN', '该位置包含 Hub 的运行数据，请选择具体的其他参考目录或文件。');
const tooLarge = () => new HubError(413, 'REFERENCE_FILE_TOO_LARGE', '参考文件超过 1 MiB 读取上限。');

export function normalizeReferencePath(value) {
  const invalid = () => new HubError(400, 'INVALID_REFERENCE_PATH', '请输入本机文件或目录的完整绝对路径。');
  if (typeof value !== 'string' || value.length > 32767 || /[\u0000-\u001f\u007f]/.test(value) ||
      !isAbsolute(value)) throw invalid();
  const components = WINDOWS ? value.slice(3).split(/[\\/]/) : value.split('/');
  if (components.includes('..')) throw invalid();
  if (WINDOWS && (!/^[A-Za-z]:[\\/]/.test(value) || components.some(part => part && part !== '.' &&
      (/[<>:"|?*]|[. ]$/.test(part) || /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))))) {
    throw invalid();
  }
  const result = normalize(value);
  return result.length > parse(result).root.length && result.endsWith(sep) ? result.slice(0, -1) : result;
}

function within(root, target) {
  const fromRoot = relative(root, target);
  return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot);
}

function scopeAllows(grant, operation, target, canonical = false) {
  if (!grant || !['read', 'list'].includes(grant.operation) || !['read', 'list'].includes(operation)) return false;
  if (operation === 'read' && grant.operation !== 'read') return false;
  const root = normalizeReferencePath(grant.path);
  const targetPath = normalizeReferencePath(target);
  if (canonical && WINDOWS &&
      targetPath !== root && !targetPath.startsWith(root.endsWith(sep) ? root : root + sep)) return false;
  const same = relative(root, targetPath) === '';
  if (grant.kind === 'file') return operation === 'read' && same;
  return grant.kind === 'directory' && within(root, targetPath) && (operation === 'list' || !same);
}

export function referencePathAllows(grant, operation, target) {
  try { return scopeAllows(grant, operation, target); } catch { return false; }
}

// Pin each Windows component until the operation finishes. Other handles cannot
// rename or convert a pinned entry into a reparse point while we use its path.
const WINDOWS_REFERENCE = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class HubReferencePin : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    private readonly List<SafeFileHandle> handles = new List<SafeFileHandle>();
    private SafeFileHandle target;
    public string Path { get; private set; }
    public bool IsDirectory { get; private set; }

    public HubReferencePin(string requested, bool read) {
        try {
            string part = System.IO.Path.GetPathRoot(requested);
            List<string> components = new List<string> { part };
            foreach (string name in requested.Substring(part.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries)) {
                part = System.IO.Path.Combine(part, name);
                components.Add(part);
            }
            for (int index = 0; index < components.Count; index++) {
                bool isTarget = index == components.Count - 1;
                // OPEN_REPARSE_POINT | BACKUP_SEMANTICS. Share only reads.
                target = CreateFile(components[index], isTarget && read ? 0x80000000u : 0x80u,
                    1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
                handles.Add(target);
                FileInfo info;
                if (target.IsInvalid || !GetFileInformationByHandle(target, out info)) {
                    throw new IOException("Cannot open reference", new Win32Exception());
                }
                IsDirectory = (info.Attributes & 0x10) != 0;
                if ((info.Attributes & 0x400) != 0 || (!isTarget && !IsDirectory) || (!IsDirectory && info.Links != 1)) {
                    throw new IOException("Unsafe reference path");
                }
            }
            StringBuilder finalPath = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(target, finalPath, (uint)finalPath.Capacity, 0);
            string nameByHandle = finalPath.ToString();
            if (length == 0 || length >= finalPath.Capacity || !nameByHandle.StartsWith(@"\\?\", StringComparison.Ordinal)) {
                throw new IOException("Cannot identify reference path");
            }
            Path = nameByHandle.Substring(4);
        } catch {
            Dispose();
            throw;
        }
    }

    public byte[] Read(int limit) {
        using (FileStream stream = new FileStream(target, FileAccess.Read)) {
            if (stream.Length > limit) throw new OverflowException();
            byte[] data = new byte[limit + 1];
            int total = 0;
            while (total < data.Length) {
                int read = stream.Read(data, total, data.Length - total);
                if (read == 0) break;
                total += read;
            }
            if (total > limit) throw new OverflowException();
            Array.Resize(ref data, total);
            return data;
        }
    }

    public void Dispose() {
        foreach (SafeFileHandle handle in handles) handle.Dispose();
    }
}
'@
function Test-ReferenceWithin([string]$root, [string]$candidate, [StringComparison]$comparison) {
    return $candidate.Equals($root, $comparison) -or
        $candidate.StartsWith($root.TrimEnd([char]'\') + '\', $comparison)
}
$request = $env:OUR_FUTURE_REFERENCE_REQUEST | ConvertFrom-Json
$pin = $null
try {
    $pin = New-Object HubReferencePin($request.path, ($request.operation -eq 'read'))
    $actual = $pin.Path
    $kind = if ($pin.IsDirectory) { 'directory' } else { 'file' }
    if ($request.kind -and $kind -ne $request.kind) { exit 11 }
    if ($request.scope) {
        $root = $request.scope
        $same = $actual.Equals($root, [StringComparison]::Ordinal)
        $inside = $actual.StartsWith($root.TrimEnd([char]'\') + '\', [StringComparison]::Ordinal)
        if (($request.scopeKind -eq 'file' -and -not $same) -or
            ($request.scopeKind -eq 'directory' -and -not ($same -or $inside))) { exit 10 }
    }
    foreach ($blocked in $request.blockedPaths) {
        if ((Test-ReferenceWithin $blocked $actual OrdinalIgnoreCase) -or
            ($request.operation -eq 'list' -and (Test-ReferenceWithin $actual $blocked OrdinalIgnoreCase))) { exit 13 }
    }
    $result = @{ path = $actual; kind = $kind }
    if ($request.operation -eq 'list') {
        $names = New-Object 'System.Collections.Generic.List[string]'
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($actual)) {
            $names.Add([IO.Path]::GetFileName($entry))
            if ($names.Count -gt $request.limit) { break }
        }
        $result.names = $names.ToArray()
    }
    if ($request.operation -eq 'read') {
        $result.base64 = [Convert]::ToBase64String($pin.Read($request.limit))
    }
    $result | ConvertTo-Json -Compress
} catch {
    if ($_.Exception.GetBaseException() -is [OverflowException]) { exit 12 }
    exit 11
} finally {
    if ($pin -ne $null) { $pin.Dispose() }
}
`, 'utf16le').toString('base64');

async function windowsReference(path, { kind, operation, grant, limit, blockedPaths } = {}) {
  const executable = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const { stdout } = await runExecutable(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_REFERENCE], {
      env: { ...process.env, OUR_FUTURE_REFERENCE_REQUEST: JSON.stringify({
        path, kind, operation, scope: grant?.path, scopeKind: grant?.kind, limit, blockedPaths,
      }) },
      windowsHide: true, maxBuffer: 2 * MAX_BYTES, timeout: 15_000,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === 10) throw outside();
    if (error.code === 12) throw tooLarge();
    if (error.code === 13) throw blocked();
    throw unavailable();
  }
}

async function openPosixComponent(path, kind) {
  const entry = await lstat(path, { bigint: true });
  const actualKind = entry.isDirectory() ? 'directory' : entry.isFile() && entry.nlink === 1n ? 'file' : null;
  if (!actualKind || (kind && kind !== actualKind)) throw unavailable();
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (actualKind === 'directory' ? constants.O_DIRECTORY : 0);
  const handle = await open(path, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== entry.dev || opened.ino !== entry.ino ||
        (actualKind === 'file' && opened.nlink !== 1n)) throw unavailable();
    return { handle, kind: actualKind };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function posixPin(path, kind) {
  const { root } = parse(path);
  const names = path.slice(root.length).split(sep).filter(Boolean);
  let current = await openPosixComponent(root, 'directory');
  try {
    for (const [index, name] of names.entries()) {
      const previous = current;
      current = await openPosixComponent(join('/proc/self/fd', String(previous.handle.fd), name),
        index === names.length - 1 ? kind : 'directory');
      await previous.handle.close();
    }
    if (kind && current.kind !== kind) throw unavailable();
    return current;
  } catch (error) {
    await current.handle.close();
    throw error;
  }
}

async function referenceOperation(value, { kind, operation, grant, limit, blockedPaths = [] } = {}) {
  const path = normalizeReferencePath(value);
  if (grant && !referencePathAllows(grant, operation, path)) throw outside();
  try {
    if (WINDOWS) {
      const result = await windowsReference(path, { kind, operation, grant, limit, blockedPaths });
      if (grant && !scopeAllows(grant, operation, result.path, true)) throw outside();
      return result;
    }
    if (blockedPaths.some(root => within(root, path) || (operation === 'list' && within(path, root)))) throw blocked();
    const { handle, kind: actualKind } = await posixPin(path, kind);
    try {
      if (!operation) return { path, kind: actualKind };
      if (operation === 'read') {
        if ((await handle.stat()).size > limit) throw tooLarge();
        const data = Buffer.alloc(limit + 1);
        let total = 0;
        while (total < data.length) {
          const { bytesRead } = await handle.read(data, total, data.length - total, total);
          if (!bytesRead) break;
          total += bytesRead;
        }
        if (total > limit) throw tooLarge();
        return { path, bytes: data.subarray(0, total) };
      }
      const names = [];
      const directory = await opendir(`/proc/self/fd/${handle.fd}`);
      for await (const entry of directory) {
        names.push(entry.name);
        if (names.length > limit) break;
      }
      return { path, names };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof HubError) throw error;
    throw unavailable();
  }
}

export async function resolveReferencePath(value, { kind } = {}) {
  const result = await referenceOperation(value, { kind });
  return { path: result.path, kind: result.kind };
}

export async function listReferenceNames(grant, targetPath, { blockedPaths } = {}) {
  if (!grant) throw outside();
  const { path, names } = await referenceOperation(targetPath, {
    kind: 'directory', operation: 'list', grant, limit: MAX_NAMES, blockedPaths,
  });
  return { path, names: names.slice(0, MAX_NAMES).sort(), truncated: names.length > MAX_NAMES };
}

export async function readWorkspaceAsset(directory, target, blockedPaths) {
  const result = await referenceOperation(target, { kind: 'file', operation: 'read',
    grant: { path: directory, kind: 'directory', operation: 'read' }, limit: MAX_BYTES, blockedPaths });
  return result.bytes ?? Buffer.from(result.base64, 'base64');
}

export async function readReferenceContent(grant, targetPath, { blockedPaths } = {}) {
  if (!grant) throw outside();
  const { path, bytes, base64 } = await referenceOperation(targetPath, {
    kind: 'file', operation: 'read', grant, limit: MAX_BYTES, blockedPaths,
  });
  const data = bytes ?? Buffer.from(base64, 'base64');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const extension = extname(path).toLowerCase();
  if (extension === '.pdf') {
    const { content, ...extraction } = await readPdf(data);
    return { path, mediaType: mediaTypes.get(extension), contentEncoding: content === undefined ? 'base64' : 'utf8',
      content: content ?? data.toString('base64'), size: data.length, sha256, extraction };
  }
  let content = null;
  if (!binaryExtensions.has(extension) && !data.includes(0)) {
    try { content = utf8.decode(data); } catch { /* Binary reference. */ }
  }
  const mediaType = mediaTypes.get(extension) ?? (content === null ? 'application/octet-stream' : 'text/plain');
  return { path, mediaType, contentEncoding: content === null ? 'base64' : 'utf8',
    content: content ?? data.toString('base64'), size: data.length, sha256 };
}
