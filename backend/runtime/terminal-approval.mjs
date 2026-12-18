import { createInterface } from 'node:readline/promises'
import { stdin, stderr } from 'node:process'

const denialText = Object.freeze({
  interactive_disabled: '未启用终端审批',
  terminal_unavailable: '当前输入或错误输出已重定向，无法使用交互审批',
  option_missing: '本次请求未提供可用的仅允许一次选项',
  option_ambiguous: '本次请求提供了多个单次选项，无法确定其范围',
  operation_unidentified: '本次请求没有可核对的工具名称或操作说明',
  outside_session: '请求来自当前交办以外的会话',
  unsafe_tool: '本次请求涉及终端、文件变更或模式切换，无法确认是 Hub 工具',
  user_declined: '未收到明确同意',
  cancelled: '本轮审批已中止',
  approval_prompt_failed: '终端未能完成确认',
  non_permission_request: '本次请求需要由提供方自行处理登录或其他输入',
})

export function writeTerminalApprovalDecision({ outcome, reason, hubTool }, output = stderr) {
  const tool = hubTool ? `（our-future-hub/${hubTool}）` : ''
  const label = outcome === 'approved' ? '已允许这一次'
    : Object.hasOwn(denialText, reason) ? denialText[reason] : '本次请求已取消'
  output.write(`Antigravity 审批${tool}：${label}。\n`)
}

export function createTerminalApproval({ input = stdin, output = stderr } = {}) {
  if (!input.isTTY || !output.isTTY) return undefined
  return async ({ title, name, kind, reason, option, signal, onPromptShown }) => {
    if (signal?.aborted) return false
    const prompt = new AbortController()
    const stop = () => prompt.abort()
    signal?.addEventListener('abort', stop, { once: true })
    const readline = createInterface({ input, output, historySize: 0 })
    readline.once('close', stop)
    try {
      output.write('\nAntigravity 请求执行一次工具调用。\n')
      if (name) output.write(`工具：${name}\n`)
      if (kind) output.write(`类别：${kind}\n`)
      if (title) output.write(`助手提供的操作说明：${title}\n`)
      if (reason) output.write(`助手提供的原因：${reason}\n`)
      output.write(`本次选项：${option || '仅允许这一次'}\n`)
      output.write('核账只需使用 our-future-hub 的领取、读取和回执工具。请核对上面的操作。\n')
      const question = readline.question('允许这一次？[y/N] ', { signal: prompt.signal })
      onPromptShown?.()
      const answer = await question
      return /^y(?:es)?$/i.test(answer.trim())
    } catch (error) {
      if (prompt.signal.aborted || error?.code === 'ERR_USE_AFTER_CLOSE') return false
      throw error
    } finally {
      readline.removeListener('close', stop)
      readline.close()
      signal?.removeEventListener('abort', stop)
    }
  }
}
