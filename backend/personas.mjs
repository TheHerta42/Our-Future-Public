// Client identity is public. Optional project preferences are stored only in the local database.
export const MEMBER_PERSONAS = Object.freeze(Object.fromEntries(
  Object.entries({codex:'Codex', antigravity:'Antigravity', deepseek:'DeepSeek', gemini:'Gemini'})
    .map(([id,name]) => [id, {name, prompt:'本轮由 '+ name +' 处理。'}])
));

export function studioVoice(member) {
  return MEMBER_PERSONAS[member]?.prompt ?? '';
}

export const PUBLIC_RECEIPT_GUIDANCE = '说明实际完成的内容、核实结果和待解决的问题。只写可以公开的信息，版本和证据编号填写在相应的工具字段中。';

export function assignmentVoice(member, purpose) {
  const guidance = [studioVoice(member)];
  if (purpose === 'workflow') {
    guidance.push('可通过 read_context 的 workflow.recentChatter 查阅本轮公开交接。任务版本、权限和流转以 Hub 返回的状态为准。');
  }
  guidance.push('公开交接只写一份 finish.summary。' + PUBLIC_RECEIPT_GUIDANCE);
  return guidance.filter(Boolean).join('\n');
}
