import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

export function directoryKey(path) {
  return process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path);
}

export async function openDirectoryGrants(file) {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  const text = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const stored = text === null ? { version: 1, directories: [] } : JSON.parse(text.replace(/^\uFEFF/, ''));
  if (stored?.version !== 1 || !Array.isArray(stored.directories) ||
    stored.directories.some(directory => typeof directory !== 'string' || !isAbsolute(directory))) {
    throw new TypeError('Invalid native project directory grants');
  }
  const directories = new Map(stored.directories.map(directory => [directoryKey(directory), directory]));
  let pending = Promise.resolve();

  return {
    has: key => directories.has(key),
    add(directory, signal) {
      const current = pending.then(async () => {
        signal?.throwIfAborted();
        const key = directoryKey(directory);
        if (directories.has(key)) return false;
        const next = { version: 1, directories: [...directories.values(), directory] };
        const temporary = join(dirname(path), `.our-future-grants-${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true, signal });
          signal?.throwIfAborted();
          await rename(temporary, path);
          directories.set(key, directory);
          return true;
        } finally {
          await rm(temporary, { force: true }).catch(() => {});
        }
      });
      pending = current.catch(() => {});
      return current;
    },
  };
}
