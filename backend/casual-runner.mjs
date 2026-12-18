import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAcpRunner } from './runtime/acp-runner.mjs';
import { resolveAntigravityConfig } from './runtime/index.mjs';
import { MEMBER_PERSONAS, studioVoice } from './personas.mjs';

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
${studioVoice('antigravity')}
你在 Our Future 的日常群聊里和用户说话。直接回答这次轮到你的那一句。
对话记录仅供理解语境。只输出自己的聊天正文，使用用户的语言和自然的口吻。
不发起任务、调用工具或代替其他成员发言。
`;

// Keep recent conversation within a fixed budget even when users paste long messages.
export function publicHistory(messages) {
  let remaining = 12000;
  const selected = [];
  for (const message of messages.slice(-12).reverse()) {
    if (remaining < 512) break;
    const budget = Math.min(remaining, 3000);
    const clip = (text, size) => text.length <= size ? text : text.slice(0, size - 1) + '…';
    const text = clip(message.text, message.reply ? Math.floor(budget / 2) : budget);
    const reply = message.reply && clip(message.reply.text, budget - text.length);
    selected.push({ 用户: text, ...(reply && { [MEMBER_PERSONAS[message.reply.member].name]: reply }) });
    remaining -= text.length + (reply?.length ?? 0);
  }
  return selected.reverse();
}

export function createGeminiChatResponder(env = process.env,
  { userDefaults = false, createRunner = createAcpRunner, scratch = tmpdir() } = {}) {
  const config = resolveAntigravityConfig(env, { userDefaults });
  // Use the same official sign-in configuration as the login launcher. Only this
  // narrow workspace is given to the agent, never the operator's project folder.
  const args = ['acp', '--disable-telemetry', ...config.configurationArgs, '--agent', agentName, '--sandbox'];
  const acp = createRunner({ executable: config.executable, args });
  return {
    member: 'antigravity',
    note: '反重力本机账号，使用客户端默认模型。发送时确认登录状态。',
    async respond({ message, history, signal, onUsage, delegation }) {
      signal.throwIfAborted();
      await mkdir(scratch, { recursive: true });
      const workDir = await mkdtemp(join(scratch, 'our-future-chat-'));
      try {
        const agents = join(workDir, '.agents', 'agents');
        // Antigravity discovers workspace customizations up to the repository
        // boundary. Keep discovery local even if the temp directory has parents.
        await mkdir(join(workDir, '.git'));
        await mkdir(agents, { recursive: true });
        await writeFile(join(agents, agentName + '.md'), agentDefinition, { flag: 'wx' });
        const prompt = '只回复下面这条用户消息。\n' +
          (delegation ? '本轮协作规则 ' + JSON.stringify(delegation) + '\n' : '') +
          JSON.stringify({ 之前的公开聊天: publicHistory(history), 这次用户说: message.text });
        const result = await acp.chat({ workDir, prompt, signal });
        if (result.state !== 'finished') throw Object.assign(new Error('Chat turn failed'), { code: result.reason });
        if (result.tokenReport) onUsage?.(result.tokenReport);
        return result.text;
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 4 });
      }
    },
  };
}

function failureMessage(code, member) {
  const name = MEMBER_PERSONAS[member].name;
  switch (code) {
    case 'provider_authentication_required': return `${name}需要登录。请在本机客户端登录，然后重新接话。`;
    case 'provider_quota_exhausted': return `${name}的额度已用尽，可以换一位助手接话。`;
    case 'provider_rate_limited': return `${name}的服务暂时限流，请稍后重试或改派。`;
    case 'provider_scope_unverified': return `${name}的纯聊天环境未就绪，未发送正文。请检查客户端版本或换一位助手。`;
    case 'provider_timeout': return '等待回复超时，可重新接话或换一位助手。';
    case 'provider_cancelled': return '这次回复已中断，可重新接话。';
    case 'chat_reply_empty': return '助手结束了这一轮，但没有返回聊天正文。';
    case 'chat_reply_too_long': return '助手返回的正文超出了单条消息的长度限制。';
    case 'chat_capability_requested': return '助手尝试调用聊天以外的工具，这次接话已结束。';
    default: return `${name}未能完成回复，请检查本机客户端、登录状态和网络后重试。`;
  }
}

export function startCasualWorker(chat, input, { reportError = console.error, recordTokens, graceMs = 2000, timeoutMs = 120000 } = {}) {
  const responders = Array.isArray(input) ? input : [input];
  if (responders.some(responder => !Object.hasOwn(MEMBER_PERSONAS, responder.member) || typeof responder.respond !== 'function')) {
    throw new TypeError('Chat responder must name a supported assistant and implement respond.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new TypeError('Invalid chat timeout');
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw new TypeError('Invalid chat grace period');
  let closing = false;
  const shutdown = new AbortController();
  let pending = false;
  let draining = null;
  let active = null;
  const lost = error => ['CHAT_CLAIM_LOST', 'PROJECT_ARCHIVED', 'PROJECT_NOT_FOUND', 'FORBIDDEN'].includes(error?.code);

  async function drain() {
    while (!closing) {
      // Serialize public turns so a fast follow-up can see the previous answer.
      const next = responders.map(responder => ({ responder, candidate: chat.nextOpen(responder.member) }))
        .filter(item => item.candidate).sort((a, b) => a.candidate.openedAt.localeCompare(b.candidate.openedAt))[0];
      if (!next) return;
      const { candidate, responder } = next;
      const { member } = responder;
      // An already connected member can accept before the automatic responder
      // starts. Re-read afterwards: the observed message may already be taken.
      const waitMs = Date.parse(candidate.openedAt) + (candidate.recipient ? 0 : graceMs) - Date.now();
      if (waitMs > 0) {
        try { await delay(Math.min(graceMs, waitMs), undefined, { signal: shutdown.signal }); }
        catch (error) { if (!closing) throw error; }
        continue;
      }
      const { projectId, id: messageId } = candidate;
      const grant = chat.claim(projectId, member, { messageId, requestId: randomUUID() }, { automatic: true });
      if (!grant.acquired) continue;
      const { claimToken, message } = grant;
      const controller = new AbortController();
      active = { member, projectId, messageId, claimToken, controller };
      const deadline = setTimeout(() => controller.abort('provider_timeout'), timeoutMs);
      const interrupted = new Promise((_, reject) => controller.signal.addEventListener('abort',
        () => reject(controller.signal.reason), { once: true }));
      try {
        const delegation=chat.store?.delegation?.context(messageId,projectId,null,member);
        const history = delegation && delegation.role!=='lead' ? [] :
          chat.contextBefore(projectId, messageId, member).filter(entry => entry.reply);
        let usage;
        const text = await Promise.race([interrupted, responder.respond({ message, history, signal: controller.signal,
          delegation,
          onUsage:value=>{usage=value;} })]);
        controller.signal.throwIfAborted();
        if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('Empty reply'), { code: 'chat_reply_empty' });
        if (text.length > 16000) throw Object.assign(new Error('Long reply'), { code: 'chat_reply_too_long' });
        chat.reply(projectId, member, { messageId, claimToken, text, requestId: randomUUID() });
        // Only the published response owns this count. Metrics must never fail a reply.
        try { recordTokens?.(messageId,usage,'chat'); } catch {}
      } catch (error) {
        try {
          const reason = failureMessage(controller.signal.aborted
            ? controller.signal.reason === 'provider_timeout' ? 'provider_timeout' : 'provider_cancelled'
            : error?.code, member);
          chat.fail(projectId, member, { messageId, claimToken, reason });
        } catch (failure) {
          if (!lost(failure)) throw failure;
        }
      } finally {
        clearTimeout(deadline);
        active = null;
      }
    }
  }

  function wake() {
    if (closing) return;
    if (active) {
      const { member, projectId, messageId, claimToken, controller } = active;
      try { chat.activeClaim(projectId, member, messageId, claimToken); }
      catch (error) {
        if (!lost(error)) throw error;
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
