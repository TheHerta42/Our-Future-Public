export const HUB_RECEIPT_TOOLS = Object.freeze([
  'claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'checkpoint', 'finish',
]);

export const HUB_REFERENCE_TOOLS = Object.freeze(['list_reference_files', 'read_reference_file']);
export const HUB_PROJECT_TOOLS = Object.freeze(['read_project_file', 'apply_project_patch', 'run_project_test']);
export const HUB_LOCAL_ACTION_TOOLS = Object.freeze(['run_terminal_command', 'inspect_browser_page', 'write_external_file']);
export const HUB_PERMISSION_TOOLS = Object.freeze([...HUB_REFERENCE_TOOLS, ...HUB_PROJECT_TOOLS, ...HUB_LOCAL_ACTION_TOOLS, 'report_tool_block']);
export const HUB_PERMISSION_TOOL_TIMEOUT_MS = 180_000;

export function permissionToolsFor() {
  return HUB_PERMISSION_TOOLS;
}

export const NATIVE_TOOL_DENIAL = '本轮请使用 Our Future 工作区工具。需要终端时直接调用 run_terminal_command；检查本地网页时直接调用 inspect_browser_page。沿用当前 projectId、handoffId、claimId 并填写独立 requestId。如果工作台无法执行所需操作，请通过 report_tool_block 上报具体工具名和原因。';

export const nativeToolLabel = name => typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(name) ? name : 'native_tool';
