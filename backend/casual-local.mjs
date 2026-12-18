import { report } from '../relay-kit/meter.mjs';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGeminiChatResponder, publicHistory } from './casual-runner.mjs';
import { studioVoice } from './personas.mjs';
import { AUTH_FAILURE, codexStderrLimit } from './runtime/codex-runner.mjs';
import { codexClientEnvironment, codexHomeEnvironment } from './runtime/codex-project.mjs';
import { createDeepseekRunner } from './runtime/deepseek-runner.mjs';

function failed(code) {
  return Object.assign(new Error('Chat turn failed'), { code });
}

function localResponder(member, note, scratch, send) {
  return {
    member, note,
    async respond({ message, history, signal, onUsage, delegation }) {
      signal.throwIfAborted();
      await mkdir(scratch, { recursive: true });
      const workDir = await mkdtemp(join(scratch, 'chat-' + member + '-'));
      try {
        await mkdir(join(workDir, '.git'));
        signal.throwIfAborted();
        const prompt = studioVoice(member) +
          '\n你在工作台的日常群聊里。只回复用户这一次说的话。历史消息只用于理解语境。' +
          '不调用工具，不读写文件，不启动任务，不代替别人发言。直接给出聊天正文。\n' +
          (delegation ? '本轮协作规则 ' + JSON.stringify(delegation) + '\n' : '') +
          JSON.stringify({ 之前的公开聊天: publicHistory(history), 这次用户说: message.text });
        return await send({ workDir, prompt, signal, onUsage });
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 4 });
      }
    },
  };
}

// A disposable text turn gets no Hub credential, project directory, inherited
// tools or previous Codex session. The prompt goes over stdin only.
export function createCodexChatResponder({ executable, desktop } = {}, { scratch = tmpdir(), spawnProcess = spawn } = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable) ||
      !statSync(executable, { throwIfNoEntry: false })?.isFile()) throw failed('provider_not_configured');
  return localResponder('codex', '本机 Codex 账号，使用客户端默认模型。发送时确认登录状态。', scratch,
    async ({ workDir, prompt, signal, onUsage }) => {
      const args = ['--ask-for-approval', 'never', 'exec', '--json', '--ephemeral', '--sandbox', 'read-only',
        '--skip-git-repo-check', '--ignore-user-config',
        ...['shell_tool', 'unified_exec', 'skill_mcp_dependency_install', 'apps', 'plugins', 'hooks', 'multi_agent',
          'image_generation', 'view_image', 'goals', 'memories', 'default_mode_request_user_input'].flatMap(name => ['--disable', name]),
        '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '--color', 'never', '--cd', workDir, '-'];
      const env = codexHomeEnvironment(codexClientEnvironment(), desktop?.codexHome);
      const child = spawnProcess(executable, args, { cwd: workDir, windowsHide: true, env, stdio: ['pipe','pipe','pipe'] });
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let answer = '';
      let complete = false, usage;
      let problem;
      let diagnostic;
      let force;
      const stop = code => {
        if (problem) return;
        problem = code;
        child.kill();
        force = setTimeout(() => child.kill('SIGKILL'), 750);
        force.unref();
      };
      const cancel = () => stop('provider_cancelled');
      const detect = text => {
        if (AUTH_FAILURE.test(text)) diagnostic = 'provider_authentication_required';
        else diagnostic ??= codexStderrLimit(text);
      };
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', detect);
      child.once('error', () => { problem ??= 'provider_connection_lost'; });
      child.stdin.on('error', () => stop('provider_connection_lost'));
      lines.on('line', line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.type === 'error' || event?.type === 'turn.failed') {
          detect('error: ' + (event.error?.message ?? event.message ?? ''));
          if (event.type === 'turn.failed') stop('provider_turn_incomplete');
        }
        if (event?.type === 'turn.completed') { complete = true; usage=report(event.usage,'codex.exec'); }
        if (!['item.started', 'item.completed'].includes(event?.type)) return;
        const item = event.item;
        // The CLI also emits non-terminal warnings as completed error items
        // (for example, cached model metadata missing on a new machine).
        if (item?.type === 'error') return detect('error: ' + (item.message ?? ''));
        if (!['agent_message','reasoning','context_compaction'].includes(item?.type)) {
          stop('chat_capability_requested');
        } else if (item.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
          answer = item.text.trim();
        }
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (signal.aborted) cancel();
        else child.stdin.end(prompt);
        const exit = await closed;
        if (problem || exit !== 0 || !complete) throw failed(diagnostic ?? problem ?? 'provider_turn_incomplete');
        if (!answer) throw failed('chat_reply_empty');
        if (answer.length > 16000) throw failed('chat_reply_too_long');
        if (usage?.totalTokens>0) onUsage?.(usage);
        return answer;
      } finally {
        clearTimeout(force);
        signal.removeEventListener('abort', cancel);
        lines.close();
      }
    });
}

// Discovery is local and lazy: constructing responders never probes a login,
// opens a browser or sends a prompt. Only configured clients are considered.
export function localChatResponders(config = {}, env = process.env, { scratch = tmpdir() } = {}) {
  const responders = [];
  const add = factory => {
    try { responders.push(factory()); }
    catch { /* An absent client is visible as unavailable in chat capabilities. */ }
  };
  if (config.codex) add(() => createCodexChatResponder(config.codex, { scratch }));
  if (config.antigravity || env.OUR_FUTURE_AGY_PATH) {
    const options = config.antigravity ?? {};
    add(() => createGeminiChatResponder({
      ...env,
      OUR_FUTURE_AGY_PATH: options.executable ?? env.OUR_FUTURE_AGY_PATH,
      OUR_FUTURE_AGY_PROFILE: options.profile ?? env.OUR_FUTURE_AGY_PROFILE,
      OUR_FUTURE_AGY_APP_DATA_DIR: options.appDataDir ?? env.OUR_FUTURE_AGY_APP_DATA_DIR,
    }, { scratch }));
  }
  if (config.deepseek) add(() => {
    const { executable, dshHome } = config.deepseek;
    const client = createDeepseekRunner({ executable, dshHome });
    return localResponder('deepseek', '本机 DeepSeek 账号，使用客户端默认模型。发送时确认登录状态。', scratch,
      async request => {
        const result = await client.chat(request);
        if (result.state !== 'finished') throw failed(result.reason);
        if (result.tokenReport) request.onUsage?.(result.tokenReport);
        return result.text;
      });
  });
  return responders;
}
