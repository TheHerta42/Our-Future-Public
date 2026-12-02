import { statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createAcpRunner } from './acp-runner.mjs'
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs'

export function createDeepseekRunner({ executable, dshHome, handoffTimeout, requestApproval, approvalMode, onConsentDecision } = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable) ||
    !statSync(executable, { throwIfNoEntry: false })?.isFile() ||
    !statSync(join(dirname(executable), 'resources', 'app.asar'), { throwIfNoEntry: false })?.isFile()) {
    throw new TypeError('DeepSeek Harness requires the installed Desktop executable and its bundled command runtime')
  }
  return createAcpRunner({ executable, dshHome, launcher: 'deepseek-desktop', recipient: 'deepseek', resumeSessions: true,
    assignmentTimeoutMs: ASSIGNMENT_TIMEOUT_MS,
    handoffTimeout, requestApproval, approvalMode, onConsentDecision })
}
