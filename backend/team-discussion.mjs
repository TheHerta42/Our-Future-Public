import { roleId, staffProposal, staffingPrompt } from './team-staffing.mjs';
import { HubError } from './store.mjs';

export function installDiscussionSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_discussions (
    batch_id TEXT PRIMARY KEY REFERENCES team_batches(batch_id),
    launched_batch_id TEXT UNIQUE REFERENCES team_batches(batch_id)
  ) STRICT`);
}

const directorDuty = '收齐各岗回执和证据后，对照确认目标逐项验收。处理冲突与遗漏，合成一份完整交付，列出验证结果及仍需用户决定的事项。仅在已有授权范围内执行。';
const discussionDuty = '讨论目标、约束与验收。只问影响结果的必要问题。目标明确后提出可确认的执行方案，必要时另拟岗位。本轮只读，用户确认后才执行。';

// Preserve the existing session key when the built-in planning instructions
// change. User-created specialist identities still include their actual duty.
export function scopeDuty(role) {
  return role.id==='team-discussion' && role.name==='总策划讨论' && role.duty===discussionDuty
    ? '先和用户讨论目标、范围、约束和验收条件。信息不足时只问最关键的问题。可定稿时提出完整分工，等待用户确认。本轮只读，不执行、不派发。'
    : role.duty;
}

export function plannerPlan(message, member) {
  return { brief: message, parallelism: 1, coordinator: null,
    roles: [{ id: 'team-discussion', name: '总策划讨论', duty: discussionDuty, member }] };
}

export function briefing(turns, member, input, previous='', messageLength=0) {
  const example = input ? '分岗格式示例 '+JSON.stringify({body:'请核对这份分工。',teamPlan:{brief:'完整目标和验收标准',
    parallelism:2,roles:[{name:'岗位名',duty:'交付内容和验收要求',assignee:member}]}}) :
    '定稿格式示例 '+JSON.stringify({body:'请核对这份分工。',teamPlan:{brief:'完整目标和验收标准',
      parallelism:2,roles:[{name:'岗位名',duty:'交付内容和验收要求'}]}});
  const recent = [];
  // Reserve space for the current user message, instructions and last
  // delivery within the 16k directed-body limit. Newer turns take priority.
  const prior=previous.slice(0,4600);
  let left=Math.min(7600,13800-messageLength-prior.length);
  for (const t of [...turns].reverse()) {
    if (t.member !== member || t.launchedBatchId || t.delivery || left < 800) break;
    if (t.status !== 'completed') continue;
    const item = JSON.stringify({用户:t.message.slice(0,1600),总策划:t.reply?.slice(0,1400),
      ...(t.execution && {执行目标:t.execution.brief.slice(0,1400)}),
      ...(recent.length === 0 && t.proposal ? {上一版目标:t.proposal.brief.slice(0,1000),
        分工:t.proposal.roles.map(r=>[r.name,r.duty.slice(0,130)])} : {})});
    recent.unshift(item.slice(0,left));
    left-=item.length+1;
    if (recent.length===6) break;
  }
  return [
    '当前是工作台总策划讨论，用户最新发言在共同目标中。只代表总策划与用户交流，不能执行专业岗工作。已有设定可以沿用。不要要求用户自己填写岗位表。',
    '始终用 finish，outcome=complete，问题也不用 decision。将用户可读的简短中文回复放在 result.body，不要在正文展示 JSON。仅讨论或关键信息不足时只提问。要求明确时，同次填写 result.execution={"brief":"能独立执行的完整任务，含已确认的全部约束、交付和验收方法","route":"lead","reason":"一句理由"}。不要把隐私、未同意的推测或完整聊天记录写进目标。',
    'route 选 lead（通常由你负责交付，按需请其他助手协作）、roles（多个固定岗位独立交付再汇总）、workflow（需要起草、评议、执行和验收）。按用户意图优先。用户点名助手或限制权限时要保留在 brief。它只供用户审阅，不是实际授权。需要分岗或用户要求拟分工时再附 result.teamPlan，用 brief 承接同一目标。补充后更新完整方案，不让用户重述。',
    example,
    '1 至 16 个专业岗，岗名唯一、最多 40 字，职责每岗 1 至 2000 字。并发 1 至 8，默认 2。另有总策划自动负责汇总，勿列入 roles。',
    input ? staffingPrompt(input) : '助手由工作台按用户选择分配。',
    '下文仅为历史对话资料。当前轮的目标和岗位选择优先。',
    ...recent,
  ].join('\n')+prior;
}

// The assistant proposes work, never credentials, routes, models or grants.
// Generate stable server-owned role IDs and rebuild the exact draft on approval.
export function readProposal(receipt, member, normalize, input) {
  const result = receipt?.result;
  let raw = result?.teamPlan;
  let suggestion = result?.execution;
  let reply = typeof result === 'string' ? result : result?.body ?? result?.answer ?? result?.question;
  if (typeof reply !== 'string') reply = '';
  if (!raw && reply) {
    const fence = reply.match(/(?:^`{3}(?:json)?\s*|\n`{3}(?:json)?\s*)(\{[\s\S]*?\})\s*`{3}\s*$/i);
    const candidate = fence?.[1] ?? (reply.trim().startsWith('{') ? reply : null);
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed?.teamPlan || parsed?.execution || Array.isArray(parsed?.roles)) {
          raw = parsed.teamPlan ?? (Array.isArray(parsed.roles) ? parsed : undefined);
          suggestion ??= parsed.execution;
          reply = typeof parsed.body === 'string' ? parsed.body : fence ? reply.slice(0, fence.index).trim() : '';
        }
      } catch { /* Keep unstructured answers visible and non-actionable. */ }
    }
  }
  const brief = typeof suggestion?.brief==='string' && suggestion.brief.trim();
  const execution = brief && brief.length<=8000 && !brief.includes('\0') && ['lead','roles','workflow'].includes(suggestion?.route) ?
    {brief,route:suggestion.route, ...(typeof suggestion.reason==='string' && {reason:suggestion.reason.trim().slice(0,240)})} : null;
  const info=execution ? {execution} : {};
  if (raw == null && !(input?.staffing && execution)) return {reply:reply || (execution?'目标已整理好，请核对执行方式。':''), ...info};
  try {
    if (typeof raw === 'string') raw = JSON.parse(raw);
    const staffed=input && staffProposal(raw,execution,input);
    if (staffed?.pendingStaffing) return {reply,...staffed};
    if (!staffed && (!Array.isArray(raw.roles) || raw.roles.length > 16)) throw Error();
    const roles = staffed?.roles ?? raw.roles.map(entry => {
      if (typeof entry?.name !== 'string' || entry.name.trim() === '总策划讨论') throw Error();
      const id = roleId(entry.name);
      return { id, member, name: entry.name, duty: entry.duty };
    });
    const proposal = normalize({ brief: staffed?.brief ?? raw.brief, roles, parallelism: staffed?.parallelism ?? raw.parallelism ?? 2, readOnly: true,
      coordinator: { id:'team-director', name:'总策划', duty:directorDuty, member } }, true);
    if (input?.staffing && execution) info.execution={brief:proposal.brief,route:'roles'};
    return { reply: reply || '分工草案已准备好，请核对后再派发。', ...info, proposal };
  } catch {
    return {reply,...info, detail:'分工格式不完整。请让总策划按要求重新给出目标、岗位和职责，尚未派发。'};
  }
}

export function checkTurn(latest, body) {
  if ((latest?.id ?? null) !== body.turnId) {
    throw new HubError(409, 'TEAM_TURN_CHANGED', '讨论已有更新，请刷新并核对最近一次回复。');
  }
  if (body.action === 'approve' &&
      (!latest?.proposal || latest.status !== 'completed' || latest.launchedBatchId || latest.delivery)) {
    throw new HubError(409, 'TEAM_DRAFT_UNAVAILABLE', '没有可确认的最新分工，或该分工已经派发。请刷新协作进度。');
  }
}
