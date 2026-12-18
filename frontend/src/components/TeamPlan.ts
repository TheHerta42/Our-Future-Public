import { getMemberProfile } from '../constants/members';
import { isMemberEffort } from '../types/hub';
import type { TeamBatch, TeamMember, TeamPlan, TeamRole, TeamTrace, TeamTurn } from '../types/team';

export const TEAM_MEMBERS: TeamMember[] = ['codex', 'antigravity', 'deepseek', 'gemini'];

export function leadRole(member: TeamMember): TeamRole {
  return {
    id: 'team-lead', name: '总策划', member,
    duty: '核对各岗交付与共同目标，梳理冲突和遗漏。汇总为一份可采用的方案，标明仍需决定的问题、下一步和验收条件。',
  };
}

export function festivalPlan(member: TeamMember): TeamPlan {
  return {
    brief: '为社区文化节规划一场互动展览。让首次到访的观众可以挑选路线、收集线索并收到一张纪念卡。',
    parallelism: 4,
    roles: [
      { id: 'festival-world', name: '场地规划', member,
        duty: '安排入口、三个展点和出口。交付动线表，说明无障碍路线和下雨时的备选位置。' },
      { id: 'festival-story', name: '内容策划', member,
        duty: '为三个展点各写一段介绍和一个提问，附上适合不同年龄读者的提示。' },
      { id: 'festival-rules', name: '互动设计', member,
        duty: '规划收集和兑换规则。举例说明漏掉一个展点的观众怎样继续完成路线。' },
      { id: 'festival-system', name: '技术支持', member,
        duty: '给出最少需要的设备和物料清单，说明离线操作方案并拟一份当天检查表。' },
    ],
    coordinator: leadRole(member),
  };
}

export function sampleReviewPlan(member: TeamMember): TeamPlan {
  return {
    readOnly: true,
    brief: '为一个简单的清单应用做首用评审。用户能否顺利新建、勾选并撤销一项待办？只根据已有说明和界面材料给出文字建议，缺少资料要标出。不要运行命令或修改文件。',
    parallelism: 2,
    roles: [
      { id: 'sample-flow', name: '流程核对', member,
        duty: '列出新增、完成和撤销的步骤与预期结果，找一个容易误操作的环节。' },
      { id: 'sample-guidance', name: '新手引导', member,
        duty: '分别为清单为空、保存成功和操作撤销拟一句简短提示，写明出现位置和时机。' },
    ],
    coordinator: {
      id: 'sample-review', name: '总策划', member,
      duty: '将提示语与操作流程逐步对照，整合成一页建议。列出两条可复查的验收步骤并注明尚未实测的内容。只交文字。',
    },
  };
}

export function blankPlan(member: TeamMember): TeamPlan {
  return { brief: '', roles: [{ id: crypto.randomUUID(), name: '', member, duty: '' }], parallelism: 2 };
}

export function allRoles(plan: TeamPlan) {
  return plan.coordinator ? [...plan.roles, plan.coordinator] : plan.roles;
}

export function cleanPlan(plan: TeamPlan): TeamPlan {
  const clean = ({ id, name, member, duty, model, effort }: TeamRole): TeamRole => ({
    id, member, name: name.trim(), duty: duty.trim(),
    ...(model && { model }), ...(isMemberEffort(member, effort) && { effort }),
  });
  return { brief: plan.brief.trim(), parallelism: plan.parallelism, ...(plan.readOnly && { readOnly: true }),
    roles: plan.roles.map(clean), coordinator: plan.coordinator ? clean(plan.coordinator) : null };
}

export function checkRoles(plan: TeamPlan, available: TeamMember[]) {
  const seen = new Set<string>();
  for (const [index, role] of allRoles(plan).entries()) {
    const title = role.name.trim();
    const error = (message: string) => ({ role, message });
    if (!title) return error(role === plan.coordinator ? '请填写汇总岗位名称。' : '请填写第 ' + (index + 1) + ' 个岗位的名称。');
    if (seen.has(title)) return error('「' + title + '」已存在，请给不同岗位使用不同名称。');
    seen.add(title);
    if (!role.duty.trim()) return error('请填写「' + title + '」的岗位职责。');
    if (role.member === 'antigravity' && role !== plan.coordinator) return error('本机Antigravity仅可担任汇总岗位。');
    if (role.member === 'antigravity' && plan.readOnly) return error('请为只读汇总选择支持只读模式的助手。');
    if (!available.includes(role.member)) return error(getMemberProfile(role.member).name + '未加入当前项目，请为「' + title + '」重新选择助手。');
  }
}

export function batchTime(batch: TeamBatch) {
  const date = new Date(batch.createdAt);
  if (Number.isNaN(date.getTime())) return batch.createdAt;
  return date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export const batchLabel: Record<TeamBatch['status'], string> = {
  active: '进行中', completed: '已完成', attention: '等待处理', cancelled: '已取消',
};

export const itemLabel: Record<string, string> = {
  queued: '排队中', waiting_dependencies: '等待各岗交付', starting: '正在启动', running: '进行中',
  claimed: '进行中', waiting_approval: '等待审批', waiting_session: '等待会话释放',
  budget_paused: '已达启动上限', failed: '派发失败', needs_reply: '等你拍板', paused: '已暂停',
  pause_requested: '正在暂停', reconciling: '需核对', waiting_rebind: '等待重新关联',
  completed: '已完成', cancelled: '已取消', superseded: '已替换',
};

export function formatTeamReport(title: string, batch: TeamBatch) {
  const heading = (label: string) => label.replace(/[\r\n]+/g, ' ').replace(/[<>]/g, char => char === '<' ? '＜' : '＞');
  const sections = [
    '# ' + heading(title) + ' · 专业协作',
    '批次 ' + batch.id + (batch.readOnly ? '　·　全员只读' : ''),
    '发起时间 ' + new Date(batch.createdAt).toLocaleString('zh-CN') +
      '　·　输入版本 ' + batch.inputVersion + '　·　' + batchLabel[batch.status],
    ...(batch.status === 'completed' ? [] : ['> 当前为进度快照，部分岗位尚未完成。']),
    '## 共同目标', batch.brief,
  ];
  for (const item of [...batch.items].sort((a, b) => Number(a.coordinator) - Number(b.coordinator))) {
    sections.push('## ' + (item.coordinator ? '汇总 · ' : '') + heading(item.name),
      getMemberProfile(item.member).name + '　·　' + (itemLabel[item.status] ?? '待核对'),
      '### 职责', item.duty, '### ' + (item.coordinator ? '汇总结论' : '交付内容'));
    if (item.summary && item.summary !== item.result) sections.push(item.summary);
    if (item.result) sections.push(item.result);
    else if (!item.summary) sections.push(item.status === 'completed' ? '暂无文字回执。' : '本岗位尚未交付。');
    if (item.evidenceIds?.length) sections.push('### 证据编号', item.evidenceIds.map(id => {
      const ref = item.evidence?.find(entry => entry.id === id);
      return '- ' + id + (ref && ref.accessStatus === 'authorized' ?
        '　' + heading(ref.name) + (ref.sha256 ? '　SHA-256 ' + ref.sha256 : '') : '');
    }).join('\n'));
    const records = traceRows(item);
    if (records.length) sections.push('### 执行记录', records.map(([label, value]) => '- ' + label + '　' + value).join('\n'));
  }
  return sections.join('\n\n') + '\n';
}

export function traceRows(item: TeamTrace & {handoffId?: string}) {
  return [
    ['交办', item.handoffId], ['领取次数', item.claimCount?.toString()], ['首次领取', item.claimedAt],
    ['启动时间', item.startedAt], ['运行', item.runId], ['已核验会话', item.sessionId],
    ['回执', item.receiptId], ['交付时间', item.receivedAt], ['错误码', item.errorCode],
  ].filter((row): row is [string, string] => !!row[1]);
}

export function downloadTeamReport(title: string, batch: TeamBatch) {
  downloadText(title, '专业协作', batch.id, formatTeamReport(title, batch));
}

export function formatDiscussion(title: string, turns: TeamTurn[], batches: TeamBatch[]) {
  const sections = ['# ' + title.replace(/[\r\n<>]+/g, ' ') + ' · 讨论纪要',
    '本页已载入 ' + turns.length + ' 轮讨论。仅含已提交的消息与对应批次，证据原件请在工作台内打开。'];
  turns.forEach((turn,index) => {
    sections.push('## 第 ' + (index + 1) + ' 轮 · ' + getMemberProfile(turn.member).name,
      turn.createdAt + '　' + (itemLabel[turn.status] ?? '待核对'), '### 我的要求', turn.message);
    if (turn.staffingGoal) sections.push('### 本轮核对的目标',turn.staffingGoal);
    if (turn.staffing) sections.push('### 本轮预设岗位'+(turn.staffing.name?' · '+turn.staffing.name:''),
      ...turn.staffing.roles.map(r=>'- '+r.name+'（'+(r.member?getMemberProfile(r.member).name:'负责人安排')+'）　'+(r.duty||'由负责人补齐职责')));
    sections.push('### 总策划回复', turn.reply || turn.detail || '尚未收到回复。');
    if (turn.receiptId) sections.push('讨论回执　' + turn.receiptId);
    if (turn.delivery) {
      const d=turn.delivery;
      sections.push('### 已确认执行 · ' + (d.route==='workflow'?'六步工作流':'总策划统筹'),
        d.brief, '交办　' + d.handoffId);
      if (d.delegationId) sections.push('调度　'+d.delegationId);
      if (d.workflowId) sections.push('工作流　'+d.workflowId);
      if (d.note) sections.push(d.note);
      if (d.result) sections.push('### 执行答复',d.result);
    } else if (turn.execution && !turn.launchedBatchId) sections.push('### 建议目标', turn.execution.brief);
    if (turn.proposal) {
      const latest = turn === turns.at(-1);
      sections.push('### ' + (turn.launchedBatchId || turn.delivery ? '讨论时的分工草案' : latest ? '待确认的分工草案' : '历史分工草案'),
        turn.proposal.brief, ...allRoles(turn.proposal).map(role =>
          '- ' + role.name + '（' + getMemberProfile(role.member).name + '）　' + role.duty));
    }
    if (!turn.launchedBatchId) return;
    const batch = batches.find(entry => entry.id === turn.launchedBatchId);
    if (!batch) {
      sections.push('历史派发批次　' + turn.launchedBatchId + '（未载入明细）');
      return;
    }
    sections.push(formatTeamReport(title, batch).replace(/^(#{1,4}) /gm, '##$1 '));
  });
  return sections.join('\n\n') + '\n';
}

export function downloadDiscussion(title: string, turns: TeamTurn[], batches: TeamBatch[]) {
  const latest = turns.at(-1);
  if (latest) downloadText(title,'讨论纪要', latest.id, formatDiscussion(title, turns, batches));
}

function downloadText(title: string, kind: string, id: string, text: string) {
  const blob = new Blob(['\uFEFF', text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const cleanName = title.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_').trim().slice(0, 65) || '工作台';
  try {
    link.href = url;
    link.download = cleanName + '_' + kind + '_' + id.slice(0, 8).replace(/[^A-Za-z0-9_-]/g,'_') + '.md';
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15000);
  }
}
