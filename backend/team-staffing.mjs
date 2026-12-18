import { randomUUID, createHash } from 'node:crypto';
import { ASSISTANTS, ASSISTANT_NAMES, HubError, validateMemberModel } from './store.mjs';
import { acceptsEffort } from './reasoning.mjs';

// Project templates are reusable. Discussion inputs are independent immutable
// copies, so a rename, delete or another browser cannot alter an approval.
export function installStaffing(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_rosters (
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    id TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
    content TEXT NOT NULL, changed_at TEXT NOT NULL,
    PRIMARY KEY(project_id,id), UNIQUE(project_id,name COLLATE NOCASE)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS team_planning_inputs (
    batch_id TEXT PRIMARY KEY REFERENCES team_discussions(batch_id),
    snapshot TEXT NOT NULL
  ) STRICT`);
}

const valid = (ok,message) => { if (!ok) throw new HubError(400,'INVALID_TEAM_ROSTER',message); };
const fields = (v,keys) => v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>keys.includes(k));
const supported = id=>ASSISTANTS.includes(id) && id!=='antigravity';
function nameOf(value,label,max) {
  valid(typeof value==='string' && value.trim() && value.trim().length<=max && !/[\p{Cc}\p{Zp}\p{Zl}]/u.test(value),
    label+'请填 1 至 '+max+' 个字，且不要换行。');
  return value.trim();
}

export function cleanStaffing(raw, members, named=false) {
  valid(fields(raw,['name','roles','parallelism']) && Array.isArray(raw.roles) && raw.roles.length>=1 && raw.roles.length<=16,
    '请安排 1 至 16 个岗位。岗位方案只保留岗位设置。');
  const name = named || raw.name!==undefined ? nameOf(raw.name,'方案名称',48) : undefined;
  valid(Number.isInteger(raw.parallelism) && raw.parallelism>=1 && raw.parallelism<=8,'请设置 1 至 8 个并行岗位。');
  const names=new Set(['总策划','总策划讨论']);
  const roles=raw.roles.map(entry=>{
    valid(fields(entry,['name','duty','member','model','effort']),'岗位中含有无关设置。请重新选择，权限和任务内容不能存入岗位方案。');
    const title=nameOf(entry.name,'岗位名称',40);
    valid(!names.has(title),'岗位名称重复或与总策划重名，请调整「'+title+'」。');
    names.add(title);
    const duty=entry.duty ?? '';
    valid(typeof duty==='string' && duty.trim().length<=2000 && !duty.includes('\0'),title+'的职责最多 2000 字。');
    const {member,effort}=entry;
    if (member!==undefined) valid(supported(member) && members.includes(member),title+'请选本项目支持只读的助手，或留给负责人安排。');
    if (entry.model!==undefined) valid(!!member && typeof entry.model==='string' && !!entry.model.trim(),'指定模型前请先选择助手。');
    if (effort!==undefined) valid(acceptsEffort(member,effort),'请为岗位选择助手支持的思考强度。');
    const model=member && validateMemberModel(member,entry.model);
    return {name:title,duty:duty.trim(),...(member && {member}),...(model && {model}),...(effort && {effort})};
  });
  return {...(name && {name}),roles,parallelism:raw.parallelism};
}

export function projectRosters(store,projectId) {
  store.requireProject(projectId,'user');
  const list=store.db.prepare(`SELECT id,name,content,revision,changed_at FROM team_rosters
    WHERE project_id=? ORDER BY changed_at DESC,rowid DESC`).all(projectId);
  return {rosters:list.map(({id,name,revision,changed_at,content})=>({id,name,revision,changedAt:changed_at,...JSON.parse(content)}))};
}

export function changeRoster(store,projectId,body) {
  valid(fields(body,['action','id','revision','roster','requestId']) && ['save','remove'].includes(body.action),'请选择保存或删除岗位方案。');
  store.operation(projectId,'user',body.requestId,'team-roster:'+body.action,body,()=>{
    store.requireProject(projectId,'user',{active:true});
    const {db}=store;
    const creating=body.action==='save' && body.id===undefined;
    valid(creating ? body.revision===undefined : (typeof body.id==='string' && body.id.length<=64 && Number.isSafeInteger(body.revision)),
      '重新打开该岗位方案，核对后再保存。');
    const id=creating ? randomUUID() : body.id;
    if (!creating) {
      const row=db.prepare('SELECT revision FROM team_rosters WHERE project_id=? AND id=?').get(projectId,id);
      if (!row || row.revision!==body.revision) throw new HubError(409,'TEAM_ROSTER_CHANGED','岗位方案已在别处修改或删除。请重新读取，或将这份改动另存为新方案。');
    }
    if (body.action==='remove') {
      valid(body.roster===undefined,'删除时不需要岗位内容。');
      db.prepare('DELETE FROM team_rosters WHERE project_id=? AND id=?').run(projectId,id);
      return {id};
    }
    const {name,...content}=cleanStaffing(body.roster,store.projectMembers(projectId),true);
    const same=db.prepare('SELECT id FROM team_rosters WHERE project_id=? AND name=? COLLATE NOCASE').get(projectId,name);
    if (same && same.id!==id) throw new HubError(409,'TEAM_ROSTER_NAME_TAKEN','本项目已有同名岗位方案。请换个名字或编辑原方案。');
    const revision=creating ? 1 : body.revision+1;
    db.prepare(`INSERT INTO team_rosters(project_id,id,name,revision,content,changed_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(project_id,id) DO UPDATE SET name=excluded.name,revision=excluded.revision,content=excluded.content,changed_at=excluded.changed_at`)
      .run(projectId,id,name,revision,JSON.stringify(content),new Date().toISOString());
    return {id,revision};
  });
  return projectRosters(store,projectId);
}

export function planningInput(store,task,body,candidates) {
  // Older clients did not opt into structured staffing suggestions.
  if (body.staffing===undefined && body.staffingGoal===undefined) return null;
  const members=store.projectMembers(task.project_id);
  const available=members.filter(id=>supported(id) && (!candidates || candidates.includes(id) || id===body.member));
  const staffing=body.staffing==null ? null : cleanStaffing(body.staffing,members);
  const goal=body.staffingGoal;
  if (goal!==undefined) valid(typeof goal==='string' && !!goal.trim() && goal.trim().length<=8000 && !goal.includes('\0'),
    '本轮目标应为 1 至 8000 字。');
  return {available,staffing,...(goal && {goal:goal.trim()})};
}

export function planningContext({staffing,available,goal}) {
  // Only user-selected duties and names reach the planner. Never expose
  // settings from unrelated project templates or authorize access here.
  return {candidates:available.map(id=>({id,name:ASSISTANT_NAMES[id]})),
    ...(goal && {goal}),...(staffing && {roles:staffing.roles.map(({name,duty,member})=>({name,duty,...(member && {member})})),
      parallelism:staffing.parallelism})};
}

export function staffingPrompt(input) {
  const candidates=input.available.map(id=>id+'（'+ASSISTANT_NAMES[id]+'）').join('、');
  return [
    '本轮由你负责统筹交付。需要按岗交付时在 teamPlan.roles 每项的 name、duty 之外，用 assignee 填一个可选助手标识。可选为'+candidates+'。不要以助手名代替职责。建议只在用户核对后生效。',
    input.goal ? '以本轮 team.staffing.goal 中用户刚核对的目标为准。' : '',
    input.staffing ? '用户已指定岗位，见 read_context.team.staffing.roles。保留全部岗位的原名、职责和指定人选。无 member 时请选人，无 duty 时请补齐职责。按共同目标给出完整 teamPlan，route 选 roles。只另提补充建议，不得增删岗位。'
      : '本轮没有预设岗位。通常用 lead 按需统筹，简单任务可以自己完成。需要各岗分别提交成果时，自己安排岗位、职责与助手，给出 teamPlan。只有用户需要多阶段验收时才用 workflow。',
  ].filter(Boolean).join('\n');
}

export function roleId(name) {
  return 'plan-'+createHash('sha256').update(name.trim()).digest('hex').slice(0,24);
}

// A proposal is not a dispatch. Only accept a structured suggestion inside
// the candidate set frozen on send. Never read models or grants from a receipt.
export function staffProposal(raw,execution,input) {
  const preset=input.staffing;
  const brief=input.goal ?? execution?.brief ?? raw?.brief;
  if (raw!=null && (!Array.isArray(raw.roles) || !raw.roles.length || raw.roles.length>16)) throw Error();
  const entries=new Map();
  for (const entry of raw?.roles ?? []) {
    const name=typeof entry?.name==='string' && entry.name.trim();
    if (!name || name.length>40 || /[\p{Cc}\p{Zp}\p{Zl}]/u.test(name) ||
      ['总策划讨论','总策划'].includes(name) || entries.has(name)) throw Error();
    entries.set(name,entry);
  }
  const roles=(preset?.roles ?? Array.from(entries.keys(),name=>({name}))).map(role=>{
    const suggested=entries.get(role.name);
    const duty=role.duty || (typeof suggested?.duty==='string' ? suggested.duty.trim() : '');
    if (duty.length>2000 || duty.includes('\0')) throw Error();
    const candidate=suggested?.assignee;
    const member=role.member ?? (input.available.includes(candidate) ? candidate : undefined);
    return {...role,duty,...(member && {member})};
  });
  const parallelism=preset?.parallelism ?? raw?.parallelism ?? 2;
  if (!roles.length || !Number.isInteger(parallelism) || parallelism<1 || parallelism>8 || typeof brief!=='string'
      || !brief.trim() || brief.trim().length>8000 || brief.includes('\0')) throw Error();
  const missing=roles.filter(role=>!role.member || !role.duty);
  if (missing.length) return {pendingStaffing:{...(preset?.name && {name:preset.name}),roles,parallelism},
    execution:{brief:brief.trim(),route:'roles'},detail:'「'+missing.map(r=>r.name).join('、')+'」还缺人选或职责。请补齐或交给负责人再安排，尚未派发。'};
  return {roles:roles.map(role=>({...role,id:roleId(role.name)})),brief:brief.trim(),parallelism};
}
