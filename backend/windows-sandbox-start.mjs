import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// All workbench processes using the same Windows sandbox home share its startup state.
// Windows drops the pipe automatically when the owning process exits.
export async function acquireSandboxStart(home = join(homedir(), '.codex'), signal) {
  if (process.platform !== 'win32') return () => {};
  const canonical = await realpath(home).catch(() => resolve(home));
  const key = createHash('sha256').update(canonical.toLowerCase()).digest('hex');
  const address = '\\\\.\\pipe\\our-future-sandbox-start-' + key;
  while (true) {
    signal?.throwIfAborted();
    const waiters = new Set();
    const lock = createServer(socket => {
      waiters.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => waiters.delete(socket));
    });
    try {
      await new Promise((accept, reject) => lock.once('error', reject).listen(address, accept));
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      // An owner may finish between the bind and connect. Either close or connection failure lets us try again.
      await new Promise(done => {
        const peer = createConnection({ path: address, signal });
        peer.on('error', () => peer.destroy());
        peer.once('close', done);
      });
      continue;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lock.close();
      for (const socket of waiters) socket.destroy();
    };
    if (signal?.aborted) {
      release();
      signal.throwIfAborted();
    }
    return release;
  }
}

export async function withSandboxStart(home, signal, startedFile, launch) {
  const release = await acquireSandboxStart(home, signal);
  // The native broker can buffer stdout to the end of the command. The fixed
  // bootstrap signals readiness separately, before any user code runs.
  const timer = startedFile && setInterval(() => {
    if (existsSync(startedFile)) {
      clearInterval(timer);
      release();
    }
  }, 75);
  timer?.unref();
  try {
    signal?.throwIfAborted();
    return await launch();
  } finally {
    clearInterval(timer);
    release();
  }
}
