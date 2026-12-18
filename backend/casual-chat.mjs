import { randomUUID } from 'node:crypto';
import { parseTextPlan } from './delegation.mjs';
import { ASSISTANTS, ASSISTANT_NAMES, DAILY_ROOM, HubError } from './store.mjs';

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
    recipient: row.recipient ?? null,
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
  constructor(store, { responders = [], manualMembers = null } = {}) {
    this.store = store;
    this.db = store.db;
    this.db.exec(schema);
    this.epoch = randomUUID();
    this.responders = new Map(responders.map(responder => [responder.member, responder]));
    this.manualMembers = new Set(manualMembers ?? ASSISTANTS);
    // Old databases contain open posts that may never have been intended for
    // automatic dispatch. Only a fresh post or explicit reopen gets this epoch.
    this.store.transaction(() => {
      const columns = new Set(this.db.prepare('PRAGMA table_info(chat_messages)').all().map(row => row.name));
      if (!columns.has('recipient')) this.db.exec('ALTER TABLE chat_messages ADD COLUMN recipient TEXT');
      if (!columns.has('automatic_epoch')) this.db.exec('ALTER TABLE chat_messages ADD COLUMN automatic_epoch TEXT');
      if (!columns.has('claimed_automatically')) this.db.exec('ALTER TABLE chat_messages ADD COLUMN claimed_automatically INTEGER NOT NULL DEFAULT 0');
      this.db.exec("CREATE INDEX IF NOT EXISTS chat_current_open ON chat_messages(automatic_epoch,opened_at,seq) WHERE status='open'");
      this.db.exec(`UPDATE chat_messages SET status='failed',claim_token=NULL,
        failure_reason='工作台在回复完成前退出，点重新接话可再试。'
        WHERE status='claimed' AND claimed_automatically=1`);
    });
  }

  ensureDailyRoom() {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE project_id=?').get(DAILY_ROOM)) {
      this.store.registerProject({ projectId: DAILY_ROOM, title: '日常群聊' });
    }
  }

  capabilities(projectId) {
    this.store.requireProject(projectId, 'user');
    const members = this.store.projectMembers(projectId).filter(m=>!this.store.isExcluded(projectId,m)).map(member => {
      const responder = this.responders.get(member);
      if (responder) return { member, mode: 'auto', note: responder.note ?? '可自动接话，发送时确认登录状态。' };
      if (this.manualMembers.has(member)) return { member, mode: 'manual', note: '仅限已连接的助手主动接话，工作台不会自动启动它。' };
      const note = member === 'gemini' ? 'Gemini的项目接单连接暂不支持纯文字聊天。'
        : '尚未接入日常聊天，请检查本机客户端和助手连接后重启工作台。';
      return { member, mode: 'unavailable', note };
    });
    return { targeting: true, members };
  }

  checkRecipient(projectId, recipient) {
    const { members } = this.capabilities(projectId);
    if (recipient !== null && !members.some(item => item.member === recipient)) {
      throw new HubError(400, 'CHAT_INVALID_RECIPIENT', '请选择本房间的助手。');
    }
    if (!members.some(item => (recipient === null || recipient === item.member) && item.mode !== 'unavailable')) {
      throw new HubError(409, 'CHAT_UNAVAILABLE', recipient
        ? `${ASSISTANT_NAMES[recipient]}暂时无法接话，请检查连接或换一位助手。`
        : '当前没有可以接话的助手，请先检查本机助手连接。');
    }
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
    const messages = rows.slice(0, 100).reverse().map(row => ({
      ...publicMessage(row),
      ...this.store.delegation?.chatTag(row.id),
      ...(row.status === 'open' && row.automatic_epoch !== this.epoch && { awaitingRetry: true }),
    }));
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
      WHERE c.status = 'open' AND project.archived_at IS NULL AND p.member_id = ?
        AND (c.recipient IS NULL OR c.recipient = p.member_id) AND c.automatic_epoch = ?
      ORDER BY c.opened_at, c.seq LIMIT 1
    `).get(member, this.epoch);
    return row ? publicMessage(row) : null;
  }

  post(projectId, { requestId, text, recipient = null, delegationMode,management,delegationBudget,delegationMembers }) {
    textField(text);
    const settings=Object.fromEntries(Object.entries({delegationMode,management,delegationBudget,delegationMembers}).filter(([,v])=>v!==undefined));
    const payload = {text,...(recipient!==null && {recipient}),...settings};
    const { id } = this.store.operation(projectId, 'user', requestId, 'chat_post', payload, () => {
      this.store.requireProject(projectId, 'user', { active: true });
      this.checkRecipient(projectId, recipient);
      const id = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO chat_messages (id, project_id, body, created_at, opened_at, recipient, automatic_epoch, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'open')
      `).run(id, projectId, text, now, now, recipient, this.epoch);
      this.store.delegation?.register(id,'chat',delegationMode,null,false,settings);
      return { id };
    });
    return publicMessage(this.row(projectId, id));
  }

  claim(projectId, actor, { messageId, requestId }, { automatic = false } = {}) {
    requireMember(actor);
    const grant = this.store.operation(projectId, actor, requestId, 'chat_claim', { messageId }, () => {
      const row = this.row(projectId, messageId);
      this.store.requireProject(projectId, actor, { active: true });
      if (this.store.isExcluded(projectId,actor) || row.status !== 'open' || (row.recipient && row.recipient !== actor) ||
          row.automatic_epoch !== this.epoch) return { acquired: false };
      const claimToken = randomUUID();
      this.db.prepare(`
        UPDATE chat_messages SET status = 'claimed', claim_version = claim_version + 1,
          claimed_by = ?, claim_token = ?, claimed_automatically = ? WHERE seq = ? AND status = 'open'
      `).run(actor, claimToken, Number(automatic), row.seq);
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
      const parsed = (this.store.delegation?.origin(messageId) || this.store.delegation?.seat(messageId)) && parseTextPlan(text);
      this.db.prepare(`
        UPDATE chat_messages SET status = 'replied', claim_token = NULL, reply_body = ?, replied_at = ?
        WHERE seq = ?
      `).run(parsed?.reply ?? text, new Date().toISOString(), row.seq);
      this.store.delegation?.onReceipt({id:messageId,project:projectId,member:actor,plan:parsed?.delegation,review:parsed?.review});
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

  reopen(projectId, { messageId, requestId, claimVersion, recipient }) {
    if (!Number.isSafeInteger(claimVersion) || claimVersion < 0) {
      throw new HubError(400, 'INVALID_CLAIM_VERSION', '请刷新后重试。');
    }
    const payload = { messageId, claimVersion, ...(recipient !== undefined && { recipient }) };
    this.store.operation(projectId, 'user', requestId, 'chat_reopen', payload, () => {
      this.store.requireProject(projectId, 'user', { active: true });
      const row = this.row(projectId, messageId);
      if (!['open', 'claimed', 'failed'].includes(row.status) || row.claim_version !== claimVersion) {
        throw new HubError(409, 'CHAT_STATE_CHANGED', '这句话的状态已变更，请刷新。', publicMessage(row));
      }
      const target = recipient === undefined ? row.recipient : recipient;
      if (this.store.delegation?.allowedSeat(messageId) && target !== row.recipient)
        throw new HubError(409,'DELEGATION_MEMBER_CHANGED','分工中的消息只能由原接单人重试。');
      this.checkRecipient(projectId, target);
      this.db.prepare(`
        UPDATE chat_messages SET status = 'open', opened_at = ?, claim_token = NULL, claimed_by = NULL, failure_reason = NULL,
          recipient = ?, automatic_epoch = ?, claimed_automatically = 0, claim_version = claim_version + (status = 'open')
        WHERE seq = ?
      `).run(new Date().toISOString(), target, this.epoch, row.seq);
      return { id: messageId };
    });
    return publicMessage(this.row(projectId, messageId));
  }
}
