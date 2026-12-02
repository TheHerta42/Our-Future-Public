import { statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { createAcpRunner } from './acp-runner.mjs'
import { ASSIGNMENT_TIMEOUT_MS } from './assignment-timeout.mjs'
import { createTerminalApproval, writeTerminalApprovalDecision } from './terminal-approval.mjs'

function isFile(path) { return statSync(path, { throwIfNoEntry: false })?.isFile() === true }
function isDirectory(path) { return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true }

function installedCli(env) {
  const filename = process.platform === 'win32' ? 'agy.exe' : 'agy'
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, filename)
    if (isFile(candidate)) return candidate
  }
}

export function resolveAntigravityConfig(env = process.env, { userDefaults = false } = {}) {
  if (userDefaults && (env.OUR_FUTURE_AGY_PROFILE || env.OUR_FUTURE_AGY_APP_DATA_DIR)) {
    throw new Error('User-default mode conflicts with OUR_FUTURE_AGY_PROFILE or OUR_FUTURE_AGY_APP_DATA_DIR. Clear those overrides first.')
  }
  const executable = env.OUR_FUTURE_AGY_PATH ?? installedCli(env)
  if (!executable || !isAbsolute(executable) || !isFile(executable)) {
    throw new Error('OUR_FUTURE_AGY_PATH must identify an existing absolute Antigravity CLI path')
  }
  const profile = env.OUR_FUTURE_AGY_PROFILE || undefined
  const appDataDir = env.OUR_FUTURE_AGY_APP_DATA_DIR ?? (profile ? 'antigravity-acp' : undefined)
  if (profile && (!isAbsolute(profile) || !isDirectory(profile))) {
    throw new Error('OUR_FUTURE_AGY_PROFILE must identify the existing absolute Antigravity profile path')
  }
  if (appDataDir !== undefined && !/^[\w-]+$/.test(appDataDir)) {
    throw new Error('OUR_FUTURE_AGY_APP_DATA_DIR must be a directory name within the Antigravity profile')
  }
  const configurationArgs = [...(profile ? ['--gemini-dir', profile] : []),
    ...(appDataDir ? ['--app-data-dir', appDataDir] : [])]
  return {
    executable, profile, configurationArgs,
    profileMode: configurationArgs.length ? 'configured-directory' : 'user-defaults',
    acpArgs: ['acp', '--disable-telemetry', ...configurationArgs,
      ...(configurationArgs.length ? ['--include-default-customizations=false'] : [])],
  }
}

export async function requireAntigravityAuthentication(runner, onLoginRequired) {
  let check = await runner.checkAuthentication()
  if (check.status === 'login_required' && onLoginRequired && await onLoginRequired()) {
    check = await runner.checkAuthentication()
  }
  if (check.status === 'ready') return
  if (check.status === 'login_required') {
    throw Object.assign(new Error('Sign in to the configured Antigravity client before running assignments.'),
      { code: 'provider_authentication_required' })
  }
  throw Object.assign(new Error(`Antigravity readiness could not be verified (${check.code ?? 'unknown'}).`),
    { code: 'provider_readiness_unavailable' })
}

export function createRuntimeFromEnvironment(env = process.env, { interactiveApproval = false, userDefaults = false } = {}) {
  if (env.OUR_FUTURE_RUNTIME !== 'acp') {
    throw new Error('Live runs require OUR_FUTURE_RUNTIME=acp')
  }
  const config = resolveAntigravityConfig(env, { userDefaults })

  const requestTerminal = interactiveApproval && env.OUR_FUTURE_INTERACTIVE_APPROVAL === '1'
  const requestApproval = requestTerminal ? createTerminalApproval() : undefined
  const approvalMode = requestTerminal && !requestApproval ? 'terminal_unavailable' : undefined
  return createAcpRunner({ executable: config.executable, requestApproval, approvalMode,
    onConsentDecision: requestTerminal ? writeTerminalApprovalDecision : undefined, args: config.acpArgs,
    assignmentTimeoutMs: ASSIGNMENT_TIMEOUT_MS })
}
