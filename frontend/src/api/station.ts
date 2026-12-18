import type { AssistantMemberId, WorkBuddyMember, RunnerModelCapabilities } from '../types/hub';
import { isAssistantMemberId } from '../constants/members';

export const phases = ['running','queued','waiting','review','failed','completed'] as const;
export type StationState = typeof phases[number];
export type Counts = Record<StationState, number>;
export type StationScope = 'project' | 'all';
export interface TokenSummary {
  entries:number; measured:number; partial:number; estimated:number; missing:number;
  totalTokens:number|null; estimatedTokens:number|null;
  inputTokens?:number|null; outputTokens?:number|null; cachedInputTokens?:number|null;
  reasoningTokens?:number|null; estimatedInput?:number|null; estimatedOutput?:number|null;
}
export interface JobUsage {
  kind:'reported'|'estimated'|'partial'|'pending'|'unknown'; transport:string|null; runs:number;
  totalTokens?:number; inputTokens?:number|null; outputTokens?:number|null;
  cachedInputTokens?:number|null; reasoningTokens?:number|null;
  calls?:number|null; reportedRuns?:number; sources?:string[]; model?:string|null;
}
export type UsageWindow='day'|'week'|'all';
export type ModelUsage={ model:string|null } & Record<UsageWindow,TokenSummary>;
export interface StationJob {
  id: string; projectId: string; project: string; taskId?: string; title: string;
  member: AssistantMemberId; state: StationState; label: string;
  createdAt: string; updatedAt: string; startedAt?: string | null; endedAt?: string | null;
  role?: string | null; purpose: string; step?: string | null; version?: string;
  attempts?: number; automatic: boolean; blocked?: number;
  blockers?: {member:AssistantMemberId;role:string|null;state:StationState;label:string;attempts:number}[];
  requestedModel: string | null; effectiveModel: string | null; modelSource: string;
  runId?: string | null; batchId?: string | null; receipt?: string | null;
  usage?:JobUsage;
}
export interface DesktopInfo {
  installed: boolean; running: boolean; managed: boolean; verified: boolean | null; paired: number;
  bridge: boolean; autoConnect: boolean; autoLaunch: boolean; pairing: string | null; enrollment: string | null;
  cachedModels?:RunnerModelCapabilities|null;
  probe: {at:string; count:number; current?:string; note?:string} | null;
}
export interface StationSummary {
  id: string; counts: Counts; lastAt:string | null; model: string | null;
  usage?:TokenSummary;
}
export interface StationProvider extends StationSummary {
  id: AssistantMemberId; state:string; channel:string; detail:string; selectedHere:boolean;
  link:string | null; runnable:boolean | null; desktop?:DesktopInfo; canOpen:boolean;
  jobs: StationJob[]; totals:Counts;
  usageByModel?:ModelUsage[];
}
export interface RelayState {
  configured:boolean; online:boolean; received?:number; port?:number; reason?:string;
  providers?: StationSummary[];
}
export interface StationSnapshot {
  geminiSlot?:'edge'|'chrome';
  edition:string; profile:string; at:string; projectId:string | null; scope:StationScope;
  providers:StationProvider[]; relay:RelayState;
  meter?:'ready'|'preparing'|'unavailable';
}
export type StationAction = {action:'auto';member:WorkBuddyMember;enabled:boolean}
  | {action:'launch';member:AssistantMemberId} | {action:'relay_start'|'relay_open'};
export interface StationApi {
  read(projectId: string | null, scope:StationScope, refresh:boolean, signal?:AbortSignal):Promise<StationSnapshot>;
  action(body:StationAction,signal?:AbortSignal):Promise<{opened?:boolean; running?:boolean; online?:boolean}>;
}
export function readStation(value:unknown, projectId:string|null, scope:StationScope) {
  const data=value as StationSnapshot;
  if (!data || data.projectId!==projectId || data.scope!==(projectId?scope:'all') || !data.relay ||
    !Array.isArray(data.providers) || new Set(data.providers.map(p=>p.id)).size!==data.providers.length ||
    !data.providers.every(row=>isAssistantMemberId(row.id) && phases.every(k=>Number.isSafeInteger(row.counts?.[k]) &&
      row.counts[k]>=0 && Number.isSafeInteger(row.totals?.[k])) &&
      Array.isArray(row.jobs) && row.jobs.every(job=>job.member===row.id && phases.includes(job.state) &&
        (job.blockers===undefined || Array.isArray(job.blockers) && job.blockers.every(dep=>
          isAssistantMemberId(dep.member) && phases.includes(dep.state) && Number.isSafeInteger(dep.attempts))) &&
        (data.scope==='all' || job.projectId===projectId)))) {
    throw new Error('中转站返回的数据与当前项目不一致，请刷新。');
  }
  return data;
}
