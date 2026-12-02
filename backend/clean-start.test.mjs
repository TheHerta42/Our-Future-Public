import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startHub } from './server.mjs';

test('a new database stays empty across two launches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'our-future-clean-start-'));
  const filename = join(directory, 'hub.sqlite');
  try {
    for (let launch = 0; launch < 2; launch++) {
      const operatorToken = randomUUID();
      const hub = await startHub({ filename, operatorToken, port: 0 });
      try {
        for (const resource of ['projects', 'workspaces']) {
          const response = await fetch(hub.origin + '/api/v1/' + resource, {
            headers: { Authorization: 'Bearer ' + operatorToken },
          });
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), []);
        }
        for (const table of ['tasks', 'project_app_connections', 'chat_messages', 'evidence', 'handoffs', 'execution_task_sessions']) {
          assert.equal(hub.store.db.prepare('SELECT count(*) AS total FROM ' + table).get().total, 0, table);
        }
      } finally {
        await hub.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
