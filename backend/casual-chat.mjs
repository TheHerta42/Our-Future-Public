import { randomUUID } from 'node:crypto';
import { ASSISTANTS, HubError } from './store.mjs';

const schema = `
  CREATE TABLE IF NOT EXISTS chat_messages (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'claimed', 'replied', 'failed')),
    claim_version INTEGER NOT NULL DEFAULT 0,
    claimed_by TEXT,
    claim_token TEXT,
    reply_body TEXT,
    replied_at TEXT,
    failure_reason TEXT,
    CHECK (
      (status = 'open' AND claimed_by IS NULL)
      OR (status <> 'open' AND claimed_by IS NOT NULL)
    ),
    CHECK ((status = 'claimed') = (claim_token IS NOT NULL)),
    CHECK ((status = 'replied') = (reply_body IS NOT NULL)),
    CHECK ((status = 'replied') = (replied_at IS NOT NULL)),
    CHECK ((status = 'failed') = (failure_reason IS NOT NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS chat_project_seq ON chat_messages(project_id, seq);
  CREATE INDEX IF NOT EXISTS chat_open_seq ON chat_messages(opened_at, seq) WHERE status = 'open';
`;

function publicMessage(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    text: row.body,
    createdAt: row.created_at,
    openedAt: row.opened_at,
    status: row.status,
    claimVersion: row.claim_version,
    claimedBy: row.claimed_by,
    failureReason: row.failure_reason,
    reply: row.reply_body === null ? null : {
      text: row.reply_body,
      member: row.claimed_by,
      createdAt: row.replied_at,
    },
  };
}

function textField(value, limit = 16000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new HubError(400, 'INVALID_CHAT_TEXT', `请输入 1 到 ${limit} 个字符。`);
  }
  return value;
}

function requireMember(actor) {
  if (!ASSISTANTS.includes(actor)) throw new HubError(403, 'CHAT_MEMBER_REQUIRED', '只有助手可以接话。');
}

export class CasualChat {
  constructor(store) {
    this.store = store;
    this.db = store.db;
    this.db.exec(schema);
  }

  row(projectId, messageId) {
    if (typeof messageId !== 'string') throw new HubError(400, 'INVALID_CHAT_ID', '缺少消息标记。');
    const row = this.db.prepare('SELECT * FROM chat_messages WHERE project_id = ? AND id = ?').get(projectId, messageId);
    if (!row) throw new HubError(404, 'CHAT_NOT_FOUND', '找不到这条聊天消息。');
    return row;
  }

  list(projectId, actor = 'user', { before = null } = {}) {
    this.store.requireProject(projectId, actor);
    const boundary = before === null ? Number.MAX_SAFE_INTEGER : this.row(projectId, before).seq;
    const rows = this.db.prepare(`
      SELECT * FROM chat_messages WHERE project_id = ? AND seq < ? ORDER BY seq DESC LIMIT 101
    `).all(projectId, boundary);
    const hasMore = rows.length > 100;
    const messages = rows.slice(0, 100).reverse().map(publicMessage);
    return { messages, nextBefore: hasMore ? messages[0].id : null };
  }

  contextBefore(projectId, messageId, actor) {
    this.store.requireProject(projectId, actor);
    const { seq } = this.row(projectId, messageId);
    return this.db.prepare(`
      SELECT * FROM chat_messages WHERE project_id = ? AND seq < ? ORDER BY seq DESC LIMIT 12
    `).all(projectId, seq).reverse().map(publicMessage);
  }

  nextOpen(member) {
    requireMember(member);
    const row = this.db.prepare(`
      SELECT c.* FROM chat_messages c JOIN project_members p ON p.project_id = c.project_id
      JOIN projects project ON project.project_id = c.project_id
      WHERE c.status = 'open' AND project.archived_at IS NULL AND p.member_id = ? ORDER BY c.opened_at, c.seq LIMIT 1
    `).get(member);
    return row ? publicMessage(row) : null;
  }

  post(projectId, { requestId, text }) {
    textField(text);
    const { id } = this.store.operation(projectId, 'user', requestId, 'chat_post', { text }, () => {
      this.store.requireProject(projectId, 'user', { active: true });
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO chat_messages (id, project_id, body, created_at, opened_at, status) VALUES (?, ?, ?, ?, ?, 'open')
      `).run(id, projectId, text, now, now);
      return { id };
    });
    return publicMessage(this.row(projectId, id));
  }

  claim(projectId, actor, { messageId, requestId }) {
    requireMember(actor);
    const grant = this.store.operation(projectId, actor, requestId, 'chat_claim', { messageId }, () => {
      const row = this.row(projectId, messageId);
      if (row.status !== 'open') return { acquired: false };
      const claimToken = randomUUID();
      this.db.prepare(`
        UPDATE chat_messages SET status = 'claimed', claim_version = claim_version + 1,
          claimed_by = ?, claim_token = ? WHERE seq = ? AND status = 'open'
      `).run(actor, claimToken, row.seq);
      return { acquired: true, claimToken };
    });
    // A request retried after a reply or manual reopen must never revive its original grant.
    const row = this.row(projectId, messageId);
    const message = publicMessage(row);
    if (!grant.acquired || row.status !== 'claimed' || row.claim_token !== grant.claimToken) {
      return { acquired: false, message };
    }
    return { acquired: true, claimToken: grant.claimToken, message };
  }

  activeClaim(projectId, actor, messageId, claimToken) {
    this.store.requireProject(projectId, actor);
    const row = this.row(projectId, messageId);
    if (row.status !== 'claimed' || row.claimed_by !== actor || row.claim_token !== claimToken) {
      throw new HubError(409, 'CHAT_CLAIM_LOST', '这句话已经由其他接话记录处理。', publicMessage(row));
    }
    return row;
  }

  reply(projectId, actor, { requestId, messageId, claimToken, text }) {
    requireMember(actor);
    textField(text);
    this.store.operation(projectId, actor, requestId, 'chat_reply', { messageId, claimToken, text }, () => {
      const row = this.activeClaim(projectId, actor, messageId, claimToken);
      this.db.prepare(`
        UPDATE chat_messages SET status = 'replied', claim_token = NULL, reply_body = ?, replied_at = ?
        WHERE seq = ?
      `).run(text, new Date().toISOString(), row.seq);
      return { id: messageId };
    });
    return publicMessage(this.row(projectId, messageId));
  }

  fail(projectId, actor, { messageId, claimToken, reason }) {
    requireMember(actor);
    textField(reason, 400);
    return this.store.transaction(() => {
      const row = this.activeClaim(projectId, actor, messageId, claimToken);
      this.db.prepare(`
        UPDATE chat_messages SET status = 'failed', claim_token = NULL, failure_reason = ? WHERE seq = ?
      `).run(reason, row.seq);
      return publicMessage(this.row(projectId, messageId));
    });
  }

  reopen(projectId, { messageId, requestId, claimVersion }) {
    if (!Number.isSafeInteger(claimVersion) || claimVersion < 1) {
      throw new HubError(400, 'INVALID_CLAIM_VERSION', '请刷新后重试。');
    }
    this.store.operation(projectId, 'user', requestId, 'chat_reopen', { messageId, claimVersion }, () => {
      this.store.requireProject(projectId, 'user', { active: true });
      const row = this.row(projectId, messageId);
      if (!['claimed', 'failed'].includes(row.status) || row.claim_version !== claimVersion) {
        throw new HubError(409, 'CHAT_STATE_CHANGED', '这句话的状态已变更，请刷新。', publicMessage(row));
      }
      this.db.prepare(`
        UPDATE chat_messages SET status = 'open', opened_at = ?, claim_token = NULL, claimed_by = NULL, failure_reason = NULL
        WHERE seq = ?
      `).run(new Date().toISOString(), row.seq);
      return { id: messageId };
    });
    return publicMessage(this.row(projectId, messageId));
  }
}
