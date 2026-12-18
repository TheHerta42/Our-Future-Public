import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const version = /^[a-f0-9]{16}$/i;
const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

// The desktop updater rotates the hashed directory. Recover only an official,
// signed sibling of a missing desktop binary. Never execute a PATH lookup,
// a staging build, a redirected path or an ambiguous replacement.
async function signedByOpenAI(file) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return false;
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    '$ErrorActionPreference="Stop"',
    '$s=Get-AuthenticodeSignature -LiteralPath $env:OUR_FUTURE_VERIFY_FILE',
    '$name=$s.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)',
    'if($s.Status -eq "Valid" -and $name -in @("OpenAI OpCo, LLC","OpenAI, L.L.C.","OpenAI, Inc.")){Write-Output "VALID"}',
  ].join(';');
  const { stdout } = await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, timeout: 10000, maxBuffer: 8192,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
      PSModulePath: join(dirname(shell), 'Modules'), OUR_FUTURE_VERIFY_FILE: file },
  });
  return stdout.trim() === 'VALID';
}

export async function resolveDesktopExecutable(configured, {
  local = process.platform === 'win32' && process.env.LOCALAPPDATA, verify = signedByOpenAI,
} = {}) {
  if (typeof configured !== 'string' || !isAbsolute(configured) || !local || !isAbsolute(local) ||
      basename(configured).toLowerCase() !== 'codex.exe' || !version.test(basename(dirname(configured)))) return configured;
  const root = join(local, 'OpenAI', 'Codex', 'bin');
  if (!same(dirname(dirname(configured)), root)) return configured;
  try { await lstat(configured); return configured; }
  catch (error) { if (error.code !== 'ENOENT') return configured; }
  return await findSignedDesktop({ local, verify }) ?? configured;
}

export async function findSignedDesktop({
  local = process.platform === 'win32' && process.env.LOCALAPPDATA, verify = signedByOpenAI,
} = {}) {
  if (!local || !isAbsolute(local)) return;
  const root = join(local, 'OpenAI', 'Codex', 'bin');
  try {
    if (!same(await realpath(root), root)) return;
    const candidates = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !version.test(entry.name)) continue;
      const file = join(root, entry.name, 'codex.exe');
      const info = await lstat(file).catch(() => null);
      if (info?.isFile() && same(await realpath(file), file)) candidates.push(file);
    }
    if (candidates.length === 1 && await verify(candidates[0])) return candidates[0];
  } catch { /* A missing or unverifiable application stays disconnected. */ }
}

export async function resolveInstalledClients(config) {
  if (!config?.codex?.desktop) return config;
  const executable = await resolveDesktopExecutable(config.codex.executable);
  return executable === config.codex.executable ? config :
    { ...config, codex: { ...config.codex, executable, recoveredInstallation: true } };
}
