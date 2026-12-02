import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { directoryKey, openDirectoryGrants } from './deepseek-native-plugin/directory-grants.js';

export function createProjectDirectoryGrants(file) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new TypeError('Expected an absolute directory grant file');
  let store;
  function open() {
    store ??= lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }).then(info => {
      if (info && !info.isFile()) throw new TypeError('Expected a regular directory grant file');
      return openDirectoryGrants(file);
    }).catch(error => {
      store = undefined;
      throw error;
    });
    return store;
  }

  async function checkDirectory(workspaceDir) {
    if (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir)) return null;
    const directory = await realpath(workspaceDir).then(async path => (await stat(path)).isDirectory() ? path : null).catch(() => null);
    if (!directory || directoryKey(workspaceDir) !== directoryKey(directory)) return null;

    const stateDirectory = await realpath(dirname(file));
    const pathToGrantFile = relative(directory, join(stateDirectory, basename(file)));
    // A project must never contain the file that authorizes native launches.
    if (pathToGrantFile !== '..' && !pathToGrantFile.startsWith(`..${sep}`) && !isAbsolute(pathToGrantFile)) return null;
    return directory;
  }

  return {
    async has({ workspaceDir, signal }) {
      signal?.throwIfAborted();
      const directory = await checkDirectory(workspaceDir);
      return directory !== null && (await open()).has(directoryKey(directory));
    },
    async grant({ workspaceDir, signal }) {
      signal?.throwIfAborted();
      const directory = await checkDirectory(workspaceDir);
      if (!directory) return { state: 'blocked', detail: '目录已变更，或包含 Hub 授权文件。请重新选择项目目录。' };
      await (await open()).add(directory, signal);
      return { state: 'granted', directory };
    },
  };
}
