import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { directoryKey } from './deepseek-native-plugin/directory-grants.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ordinaryStops = new Set(['NO_TOOL_CALL', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED', 'USER_CANCELED', 'TERMINAL_STEP_TYPE', 'TERMINAL_CUSTOM_HOOK',
  'INJECTED_RESPONSE', 'MODEL_STOP', 'MAX_STEPS_EXCEEDED']);
const eventLimit = 1024 * 1024;

async function readPrivateJson(file) {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.size > 16384 || directoryKey(await realpath(file)) !== directoryKey(file)) return null;
  return JSON.parse(await readFile(file, 'utf8'));
}

export function antigravityPromptSha256(text) {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n'), 'utf8').digest('hex');
}

// The runner supplies a private, per-dispatch scope. The event supplies no output paths.
export async function recordAntigravityStop(scopeFile, event) {
  if (typeof scopeFile !== 'string' || !isAbsolute(scopeFile) || event?.hookEventName !== 'Stop' ||
      event.fullyIdle !== true || typeof event.conversationId !== 'string' || !uuid.test(event.conversationId) ||
      !Array.isArray(event.workspacePaths) || event.workspacePaths.length !== 1 ||
      typeof event.workspacePaths[0] !== 'string' || !isAbsolute(event.workspacePaths[0]) ||
      typeof event.lastUserInput !== 'string' || !event.lastUserInput || event.lastUserInput.length > eventLimit) return false;
  const termination = typeof event.terminationReason === 'string' ? event.terminationReason.toUpperCase() : '';
  if (termination !== 'ERROR' && !ordinaryStops.has(termination)) return false;
  try {
    const scope = await readPrivateJson(scopeFile);
    if (typeof scope?.runId !== 'string' || !uuid.test(scope.runId) ||
        typeof scope.workspaceDir !== 'string' || !isAbsolute(scope.workspaceDir) ||
        directoryKey(scope.workspaceDir) !== directoryKey(event.workspacePaths[0]) ||
        directoryKey(await realpath(scope.workspaceDir)) !== directoryKey(scope.workspaceDir) ||
        scope.promptSha256 !== antigravityPromptSha256(event.lastUserInput) ||
        (scope.resumeSessionId != null && (typeof scope.resumeSessionId !== 'string' ||
          scope.resumeSessionId.toLowerCase() !== event.conversationId.toLowerCase()))) return false;

    const signal = { runId: scope.runId, conversationId: event.conversationId.toLowerCase(),
      reason: termination === 'ERROR' ? 'native_agent_terminated' : 'native_turn_ended_without_receipt' };
    const parent = dirname(scopeFile);
    const target = join(parent, 'antigravity-stop-' + signal.conversationId + '.json');
    const stage = join(parent, '.antigravity-stop-' + randomUUID() + '.tmp');
    await writeFile(stage, JSON.stringify(signal), { flag: 'wx', mode: 0o600 });
    try {
      // Exclusive link publishes a complete record. Competing hooks cannot replace the first one.
      await link(stage, target);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') return false;
      const saved = await readPrivateJson(target);
      return saved?.runId === signal.runId && saved.conversationId === signal.conversationId && saved.reason === signal.reason;
    } finally {
      await unlink(stage);
    }
  } catch {
    return false;
  }
}

export async function runStopHook(scopeFile, input = process.stdin, output = process.stdout) {
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > eventLimit) return;
      chunks.push(bytes);
    }
    await recordAntigravityStop(scopeFile, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    // The reporting hook never changes the provider's stop decision.
  } finally {
    output.write('{"decision":"stop"}\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runStopHook(process.argv[2]);
}
