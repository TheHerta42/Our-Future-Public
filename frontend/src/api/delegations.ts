import type {WorkBuddyReadback} from './workBuddyTask';
import type { AssistantMemberId as Member, ReasoningLevel } from '../types/hub';

export type Difficulty = 'light'|'normal'|'hard';
export const tierName: Record<Difficulty,string>={light:'轻量',normal:'常规',hard:'复杂'};
export interface TierPreset { model:string|null; effort:ReasoningLevel|null }
export interface AssistantCard {
  role:string; skills:string; avoid:string; style:string; invite:boolean; maxDifficulty:Difficulty;
  tiers:Partial<Record<Difficulty,TierPreset>>;
}
export interface CardRecord { member:Member; revision:number; card:AssistantCard; defaults:AssistantCard }
export interface CardApi {
  list(signal?:AbortSignal):Promise<CardRecord[]>;
  save(input:Omit<CardRecord,'defaults'>):Promise<CardRecord>;
}
export function readCard(raw:unknown):CardRecord {
  const item=raw as CardRecord;
  if (!item?.member || !item.card?.role || !item.card.tiers || !item.defaults || !Number.isInteger(item.revision))
    throw new Error('人物卡格式有误。');
  return item;
}
export type EngineChoice=TierPreset & {
  reportedModel?:string;
  difficulty:Difficulty;modelSource:'client'|'task'|'message'|'card';effortSource:'client'|'task'|'message'|'card'|'auto';
};
export type Management = 'free'|'central'|'authorized'|'autonomous';
export type Authority = 'text'|'read'|'edit'|'work';
export interface DelegationOptions {
  delegationMode?: 'auto'|'ask'|'solo';
  management?: Management;
  delegationBudget?: number;
  delegationScope?: Authority;
  delegationMembers?: Member[];
  dualCloud?: boolean;
  duties?: Partial<Record<Member,string>>;
  difficulty?: Partial<Record<Member,Difficulty>>;
}

export type DelegationAction = 'approve'|'adjust'|'reject'|'revoke'|'resume'|'read'|'showDesktop';
export interface DelegationDecision {
  action: DelegationAction;
  requestId: string;
  id: string;
  projectId: string;
  handoffId?: string;
  instruction?: string;
  scope?: Authority;
}
export interface Assignment {
  id?:string;desktopState?:string;desktopAt?:string;desktopNote?:string;recovered?:boolean;
  member: Member;
  slot?: 'edge'|'chrome';
  instruction: string;
  scope: Authority;
  status: string;
  answer?: string;
  outcome?: string;
  repliedAt?: string;
  partial?: string;
  child?: string;
  choice?: EngineChoice;
  difficulty?: Difficulty;
  grant?: { approver:string; issued:string; consumed?:string; revoked?:string };
}
export interface Delegation {
  direct?:boolean; compareBy?:Member|null; files?:string[];
  takeover?:boolean; continuation?:string; nextInstruction?:string; finalChoice?:EngineChoice;
  selected?:Partial<Record<Member,{model:string|null;effort:ReasoningLevel|null}>>;
  id:string; root:string; parent?:string; depth:number;
  lead:Member; manager:Member; project:string; projectId:string; taskId:string|null; title:string;
  reason:string; note?:string; state:string; reviewer:'user'|'auto'|'budget'|'lead';
  question?:string;sent?:string;approvedAt?:string;
  approved:boolean; approvedBy?:Member|'user'; reviewNote?:string; reviewStatus?:string;
  awaitingDecision?:boolean; handoverFiles?:string[];
  summary?:string; summaryId?:string; summaryStatus?:string; unread:boolean; created:string; updated:string;
  management:Management; ceiling:Authority; budget:number; used:number; reserved:number;
  assignments: Assignment[]; originalPlan?: Assignment[]; canResume:boolean;
}

export interface GeminiSavedReply {
  proof:string;expires:number;receivedAt:string;slot:'edge'|'chrome';
  earlierAttempt:boolean;layoutRepaired:boolean;summary:string;body:string;
}
export type GeminiReadback=(project:string,task:string,handoff:string,
  input:{action:'preview'}|{action:'confirm';proof:string;expires:number;requestId:string})=>Promise<GeminiSavedReply|{recovered:true}>;
export interface DelegationApi {
  confirmCloudStop?:(project:string,task:string,handoff:string,runId:string,slot:'edge'|'chrome')=>Promise<void>;
  cloudPreview?:(project:string,task:string,handoff:string)=>Promise<string>;
  geminiReadback?:GeminiReadback;
  readback?:WorkBuddyReadback;
  cards?: CardApi;
  list(signal?:AbortSignal):Promise<Delegation[]>;
  decide(input:DelegationDecision):Promise<unknown>;
}
export const scopeLabel: Record<Authority,string>={text:'仅文字',read:'只读分析',edit:'项目文件',work:'原事项范围'};
export const modeLabel: Record<Management,string>={free:'自由模式',central:'集中管理',authorized:'授权协作',autonomous:'自主管理'};
export const trustedManager = (m:Member)=>m==='codex' || m==='antigravity';
export const activeCase = (s:string)=>!['rejected','revoked','expired','completed','partial'].includes(s);
export const stateLabel:Record<string,string>={
  partial:'未完整交付',leased:'等待客户端',sending:'正在发送',awaiting_reply:'已发出，等回复',needs_review:'待核对会话',
  running:'执行中',pending:'待你确认',reviewing:'总调度人审批中',summarizing:'正在汇总',completed:'已完成',rejected:'已驳回',
  expired:'事项已换版',revoked:'已收回',attention:'需要处理',blocked:'调度受阻',queued:'排队中',open:'等待接话',claimed:'执行中',
  waiting_session:'等会话空闲',reconciling:'待核对投递',waiting_approval:'操作待批准',budget_paused:'达到事项上限',
  failed:'未完成',cancelled:'已取消',superseded:'已替换',paused:'已暂停',pause_requested:'暂停中',
  awaiting_user:'等你确认协作',collaborating:'等待协助',waiting_rebind:'等待重新关联',starting:'启动中'
};
export function readDelegations(response:unknown):Delegation[] {
  const items=(response as {items?:unknown})?.items;
  if (!Array.isArray(items) || items.some(item=>!item?.id || !item?.projectId || !item?.state ||
      !Array.isArray(item.assignments))) throw new Error('调度通知格式有误。');
  return items;
}
