import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAcpRunner } from './runtime/acp-runner.mjs';
import { resolveAntigravityConfig } from './runtime/index.mjs';
import { ASSISTANT_NAMES } from './store.mjs';

const agentName = 'our-future-chat';
const agentDefinition = `---
name: our-future-chat
description: Responds to one public message in the Our Future casual chat.
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
mcpServers: []
inheritMcp: false
commandExecutionPolicy: "off"
---
请用用户的语言直接回答本次消息。对话记录仅供理解语境，只输出聊天正文。
不发起任务、调用工具或代替其他成员发言。
`;

// Keep recent conversation within a fixed budget even when users paste long messages.
function publicHistory(messages) {
  let remaining = 12000;
  const selected = [];
  for (const message of messages.slice(-12).reverse()) {
    if (remaining < 512) break;
    const budget = Math.min(remaining, 3000);
    const clip = (text, size) => text.length <= size ? text : text.slice(0, size - 1) + '…';
    const text = clip(message.text, message.reply ? Math.floor(budget / 2) : budget);
    const reply = message.reply && clip(message.reply.text, budget - text.length);
    selected.push({ 用户: text, ...(reply && { [ASSISTANT_NAMES[message.reply.member]]: reply }) });
    remaining -= text.length + (reply?.length ?? 0);
  }
  return selected.reverse();
}

export function createGeminiChatResponder(env = process.env, { userDefaults = false, createRunner = createAcpRunner } = {}) {
  const config = resolveAntigravityConfig(env, { userDefaults });
  // Use the same official sign-in configuration as the login launcher. Only this
  // narrow workspace is given to the agent, never the operator's project folder.
  const args = ['acp', '--disable-telemetry', ...config.configurationArgs, '--agent', agentName, '--sandbox'];
  const acp = createRunner({ executable: config.executable, args });
  return {
    member: 'antigravity',
    async respond({ message, history, signal }) {
      signal.throwIfAborted();
      const workDir = await mkdtemp(join(tmpdir(), 'our-future-chat-'));
      try {
        const agents = join(workDir, '.agents', 'agents');
        // Antigravity discovers workspace customizations up to the repository
        // boundary. Keep discovery local even if the temp directory has parents.
        await mkdir(join(workDir, '.git'));
        await mkdir(agents, { recursive: true });
        await writeFile(join(agents, agentName + '.md'), agentDefinition, { flag: 'wx' });
        const prompt = '请回复这位用户的最新消息。\n' +
          JSON.stringify({ 之前的公开聊天: publicHistory(history), 这次用户说: message.text });
        const result = await acp.chat({ workDir, prompt, signal });
        if (result.state !== 'finished') throw Object.assign(new Error('Chat turn failed'), { code: result.reason });
        return result.text;
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 4 });
      }
    },
  };
}

function failureMessage(code) {
  switch (code) {
    case 'provider_authentication_required': return '请在本机完成 Antigravity 登录，然后重新开放这条消息。';
    case 'provider_timeout': return '等待回复超时了。';
    case 'provider_cancelled': return '这次回复已中断。';
    case 'chat_reply_empty': return '助手结束了这一轮，但没有返回聊天正文。';
    case 'chat_reply_too_long': return '助手返回的正文超出了单条消息的长度限制。';
    case 'chat_capability_requested': return '助手尝试调用聊天以外的工具，这次接话已结束。';
    default: return '助手未能完成这次回复。';
  }
}

export function startCasualWorker(chat, responder, { reportError = console.error, graceMs = 2000 } = {}) {
  const { member } = responder;
  if (!Object.hasOwn(ASSISTANT_NAMES, member) || typeof responder.respond !== 'function') {
    throw new TypeError('Chat responder must name a supported assistant and implement respond.');
  }
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new TypeError('Invalid chat grace period');
  let closing = false;
  const shutdown = new AbortController();
  let pending = false;
  let draining = null;
  let active = null;

  async function drain() {
    while (!closing) {
      const candidate = chat.nextOpen(member);
      if (!candidate) return;
      // An already connected member can accept before the automatic responder
      // starts. Re-read afterwards: the observed message may already be taken.
      const waitMs = Date.parse(candidate.openedAt) + graceMs - Date.now();
      if (waitMs > 0) {
        try { await delay(Math.min(graceMs, waitMs), undefined, { signal: shutdown.signal }); }
        catch (error) { if (!closing) throw error; }
        continue;
      }
      const { projectId, id: messageId } = candidate;
      const grant = chat.claim(projectId, member, { messageId, requestId: randomUUID() });
      if (!grant.acquired) continue;
      const { claimToken, message } = grant;
      const controller = new AbortController();
      active = { projectId, messageId, claimToken, controller };
      try {
        const history = chat.contextBefore(projectId, messageId, member);
        const text = await responder.respond({ message, history, signal: controller.signal });
        controller.signal.throwIfAborted();
        chat.reply(projectId, member, { messageId, claimToken, text, requestId: randomUUID() });
      } catch (error) {
        try {
          const reason = failureMessage(controller.signal.aborted ? 'provider_cancelled' : error.code);
          chat.fail(projectId, member, { messageId, claimToken, reason });
        } catch (failure) {
          if (failure.code !== 'CHAT_CLAIM_LOST') throw failure;
        }
      } finally {
        active = null;
      }
    }
  }

  function wake() {
    if (closing) return;
    if (active) {
      const { projectId, messageId, claimToken, controller } = active;
      try { chat.activeClaim(projectId, member, messageId, claimToken); }
      catch (error) {
        if (error.code !== 'CHAT_CLAIM_LOST') throw error;
        controller.abort();
      }
    }
    pending = true;
    if (draining) return;
    draining = Promise.resolve().then(async () => {
      while (pending && !closing) {
        pending = false;
        await drain();
      }
    }).catch(reportError).finally(() => {
      draining = null;
      if (pending && !closing) wake();
    });
  }
  wake();
  return {
    wake,
    async close() {
      closing = true;
      shutdown.abort();
      active?.controller.abort();
      await draining;
    },
  };
}
