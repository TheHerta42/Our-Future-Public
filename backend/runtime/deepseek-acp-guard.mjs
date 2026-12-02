import { HUB_PERMISSION_TOOLS, HUB_RECEIPT_TOOLS, NATIVE_TOOL_DENIAL, nativeToolLabel } from './deepseek-native-plugin/hub-tool-names.js';

export const name = 'our-future-acp-guard';
export const inject = ['tools'];

export function apply(ctx) {
  const server = process.env.OUR_FUTURE_ACP_GUARD_SERVER;
  if (!/^our-future-hub-[a-f\d]{16}$/.test(server ?? '')) throw new Error('The active Hub server name is required');
  const operations = new Set([...HUB_RECEIPT_TOOLS, ...HUB_PERMISSION_TOOLS, 'control']);
  const tools = new Set([...operations].map(tool => `mcp__${server}__${tool}`));
  const reported = new Set();
  // ACP mounts its MCP servers in the agent's own scope. Hide inherited tools
  // (including the desktop Hub) before the model chooses its next call.
  ctx.on('agent/created', async ({ agent }) => {
    await agent.ctx.plugin({ inject: ['tools'], apply(local) { local.tools.restrict({ allow: [] }); } });
  });
  ctx.tools.guard(({ name }) => {
    if (tools.has(name)) return;
    const previous = typeof name === 'string' && /^mcp__our-future-hub(?:-[a-f\d]{16})?__([a-z_]+)$/.exec(name);
    if (previous && operations.has(previous[1])) {
      return `此工具名属于其他连接。请用本轮工具 mcp__${server}__${previous[1]}，沿用本次交办的参数。`;
    }
    const label = nativeToolLabel(name);
    if (!reported.has(label) && reported.size < 32) {
      reported.add(label);
      process.stderr.write(`our-future-acp-tool-blocked:${server}:${label}\n`);
    }
    return NATIVE_TOOL_DENIAL;
  });
  process.stderr.write(`our-future-acp-guard-ready:${server}\n`);
}
