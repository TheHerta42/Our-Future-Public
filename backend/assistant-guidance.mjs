export const PUBLIC_RECEIPT_GUIDANCE = '在 finish.summary 中说明实际完成的工作、核实结果以及需要处理的问题。版本和证据编号填写在对应的工具字段中。';

export function assignmentGuidance(purpose) {
  if (purpose === 'workflow') {
    return '可通过 read_context 的 workflow.recentChatter 查阅本轮公开交接。任务版本、权限和流转以 Hub 返回的状态为准。\n' + PUBLIC_RECEIPT_GUIDANCE;
  }
  return PUBLIC_RECEIPT_GUIDANCE;
}
