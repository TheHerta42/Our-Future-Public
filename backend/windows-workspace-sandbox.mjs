import { win32 as path } from 'node:path';

function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// A deny on a data directory already covers its files, including live WAL and
// SQLite handles. Avoid asking Windows to individually reapply ACLs to each one.
export function sandboxFilesystemGrants(grants) {
  const allowed = grants.filter(([, access]) => access !== 'deny');
  const denied = grants.filter(([, access]) => access === 'deny').map(([directory]) => path.normalize(directory));
  const roots = [];
  for (const candidate of denied.sort((a, b) => a.length - b.length)) {
    if (!roots.some(parent => within(parent, candidate))) roots.push(candidate);
  }
  for (const [directory] of allowed) {
    if (!directory.startsWith(':') && roots.some(parent => within(parent, directory))) {
      throw new Error('授权目录位于沙箱保护范围内。');
    }
  }
  return [...allowed, ...roots.map(parent => [parent, 'deny'])];
}

// Apply an entire TOML filesystem table at once. The CLI's dotted override syntax
// would split a Windows filename containing a dot into multiple configuration keys.
export function windowsSandboxArgs(profile, grants, command) {
  const filesystem = sandboxFilesystemGrants(grants).map(([location, access]) => JSON.stringify(location) + '=' + JSON.stringify(access)).join(',');
  return ['-c', 'windows.sandbox="elevated"', '-c', 'features.prefer_mxc=true',
    '-c', 'permissions.' + profile + '={network={enabled=false},filesystem={' + filesystem + '}}',
    'sandbox', '-P', profile, '--', ...command];
}
