import { HubError, normalizeMemberEfforts, validateMemberModel } from './store.mjs';
import { knownMembers } from './delegation-policy.mjs';
import { isModelId } from './model-id.mjs';
import { offersEffort } from './reasoning.mjs';

// The operator owns these preferences. They carry no app credentials, tools or
// filesystem authority. Only the short matching fields are shared with peers.
export const difficulties = ['light','normal','hard'];
const profiles = {
  codex:['制作与统筹','工程实现、架构、复杂取舍、跨领域整合、最终交付','可独立完成的小型摘录和格式整理','先判断交付目标，必要时分工。拿到结果后亲自落实并验证。','hard'],
  antigravity:['创作与审稿','剧情、文案、体验设计、审稿、发现矛盾','大量重复的数据整理','留意故事、语气和使用感受。给出具体可采用的修改。','hard'],
  deepseek:['数值与推演','数学、数值平衡、逻辑推演、算法、表格核算','需要浏览器实测或视觉判断的任务','先说假设，再给推算过程和可复核的结论。','hard'],
  gemini:['资料与研究','资料梳理、长文分析、证据归纳、独立复核','未获授权的本机操作，无法核实的来源','标明材料出处，分清已核实的事实和仍需确认的判断。','hard'],
  workbuddy:['快速整理','短文摘录、清单、格式统一、简单校对','复杂推理、直接改动本机文件','按照交付格式，直接提供可复用的文字。','light'],
  'workbuddy-intl':['双语与速读','双语摘要、翻译、术语统一、短文提取','复杂推理、直接改动本机文件','保留专名、数字和原文含义，简洁交付。','light'],
};
const own=(value,keys)=>value && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).every(k=>keys.includes(k));
const check=(ok,message)=>{if(!ok) throw new HubError(400,'INVALID_ASSISTANT_CARD',message);};

export function defaultCard(member) {
  check(knownMembers.includes(member),'未找到这位助手。');
  const [role,skills,avoid,style,maxDifficulty]=profiles[member];
  return {role,skills,avoid,style,maxDifficulty,invite:true,tiers:{}};
}

function normalize(member,value,sensitive) {
  check(own(value,['role','skills','avoid','style','maxDifficulty','invite','tiers']) &&
    typeof value.invite==='boolean' && difficulties.includes(value.maxDifficulty) && own(value.tiers,difficulties),
    '请核对人物卡字段和接单偏好。');
  const card={invite:value.invite,maxDifficulty:value.maxDifficulty,tiers:{}};
  for (const [key,n] of Object.entries({role:32,skills:160,avoid:120,style:480})) {
    const s=value[key];
    check(typeof s==='string' && s.length<=n && !s.includes('\0') && (!['role','skills'].includes(key) || s.trim()),
      '请填写定位和擅长内容，并检查各栏字数。');
    check(!sensitive(s),'人物卡会用于协作，请移除密钥或敏感内容。');
    card[key]=s.trim();
  }
  for (const [level,item] of Object.entries(value.tiers)) {
    check(own(item,['model','effort']),'模型偏好中有不支持的选项。');
    const model=validateMemberModel(member,item.model);
    const effort=normalizeMemberEfforts({[member]:item.effort ?? null})[member] ?? null;
    if (model || effort) card.tiers[level]={model,effort};
  }
  return card;
}

export class AssistantCards {
  constructor(db) {
    this.db=db;
    db.exec('CREATE TABLE IF NOT EXISTS assistant_cards(member TEXT PRIMARY KEY,revision INTEGER NOT NULL,card TEXT NOT NULL) STRICT;'+
      'CREATE TABLE IF NOT EXISTS delegate_choices(handoff TEXT PRIMARY KEY,choice TEXT NOT NULL) STRICT;');
  }
  get(member) {
    const defaults=defaultCard(member);
    const row=this.db.prepare('SELECT * FROM assistant_cards WHERE member=?').get(member);
    return {member,revision:row?.revision ?? 0,card:row ? JSON.parse(row.card) : defaults,defaults};
  }
  list() { return knownMembers.map(m=>this.get(m)); }
  save(input,sensitive=()=>false) {
    check(own(input,['member','revision','card']) && knownMembers.includes(input.member) &&
      Number.isSafeInteger(input.revision) && input.revision>=0,'请选择要修改的助手和当前版本。');
    const {member,revision}=input;
    const card=normalize(member,input.card,sensitive);
    const result=revision===0
      ? this.db.prepare('INSERT OR IGNORE INTO assistant_cards VALUES(?,1,?)').run(member,JSON.stringify(card))
      : this.db.prepare('UPDATE assistant_cards SET revision=revision+1,card=? WHERE member=? AND revision=?')
        .run(JSON.stringify(card),member,revision);
    if(!result.changes) throw new HubError(409,'CARD_CHANGED','另一窗口已更新这张人物卡，请重新打开后再编辑。');
    return this.get(member);
  }
  profile(member) {
    const {role,skills,avoid,maxDifficulty,invite}=this.get(member).card;
    return invite ? {role,skills,avoid,maxDifficulty} : null;
  }
  self(member) {
    const {role,skills,avoid,style}=this.get(member).card;
    return {role,skills,avoid,style};
  }
  // A message override (including explicit client default) supersedes a task
  // preset. Never copy an effort across models or a model across cloud slots.
  choose(member,difficulty,task,explicit,otherSlot=false) {
    const card=this.get(member).card;
    const tier=card.tiers[difficulty] ?? {};
    const saved=otherSlot ? null : JSON.parse(task.member_models || '{}')[member];
    const savedEffort=otherSlot ? null : JSON.parse(task.member_efforts || '{}')[member];
    const modelLocked=explicit?.modelSet || explicit?.effortSet;
    const model=modelLocked ? explicit.model : saved ?? (savedEffort || otherSlot ? null : tier.model ?? null);
    const modelSource=explicit?.modelSet ? 'message' : saved ? 'task' : model ? 'card' : 'client';
    const useCard=!modelLocked && !otherSlot && (tier.model ?? null)===model;
    const effort=explicit?.effortSet ? explicit.effort : modelLocked ? null : savedEffort ?? (useCard?tier.effort:null) ?? null;
    const effortSource=explicit?.effortSet ? 'message' : modelLocked ? 'client' : savedEffort ? 'task' : effort ? 'card' :
      ['codex','antigravity','deepseek'].includes(member) ? 'auto' : 'client';
    return {model,modelSource,difficulty,effort,effortSource};
  }
  record(id,choice) {
    this.db.prepare('INSERT OR REPLACE INTO delegate_choices VALUES(?,?)').run(id,JSON.stringify(choice));
  }
  choice(id) {
    const row=id && this.db.prepare('SELECT choice FROM delegate_choices WHERE handoff=?').get(id);
    return row ? JSON.parse(row.choice) : null;
  }
  report(id) {
    const choice=this.choice(id);
    if (!choice) return null;
    const row=this.db.prepare(`SELECT json_extract(metadata,'$.effectiveModel') AS model,
      json_extract(metadata,'$.modelSource') AS source FROM execution_runs WHERE handoff_id=? ORDER BY rowid DESC LIMIT 1`).get(id);
    if (row?.source && row.source!=='unreported' && isModelId(row.model)) choice.reportedModel=row.model;
    return choice;
  }
  // Called at the normal provider preflight. No extra model turn, and no
  // speculative switches to premium levels that the user has not selected.
  tune(job,choice,caps) {
    if (choice?.effortSource!=='auto' || job.requestedModel!==choice.model || job.reasoningEffort) return;
    const targets={light:['low','medium'],normal:['medium'],hard:['high','medium']};
    const effort=targets[choice.difficulty].find(e=>offersEffort(caps,job.requestedModel,e));
    const result=this.db.prepare("UPDATE execution_runs SET metadata=json_patch(metadata,?) WHERE run_id=? AND handoff_id=? AND state='starting'")
      .run(JSON.stringify(effort ? {requestedReasoningEffort:effort} : {}),job.runId,job.handoffId);
    if (!result.changes) return;
    if (effort) {
      job.reasoningEffort=effort;
      this.db.prepare('UPDATE handoffs SET effort_override=? WHERE handoff_id=?').run(effort,job.handoffId);
    }
    this.record(job.handoffId,{...choice,effort:effort ?? null,effortSource:effort?'auto':'client'});
  }
}
