export type GeminiSlot = 'edge' | 'chrome';
export const geminiAccounts = { edge: '账号一 · Edge', chrome: '账号二 · Chrome' };
export interface GeminiJob {
  geminiTaskId: string;
  slot: GeminiSlot;
  status: string;
  submittedAt: string;
  summary?: string;
  files?: {path: string}[];
  error?: string;
}
export interface GeminiAssistantApi {
  currentSlot?(signal:AbortSignal): Promise<GeminiSlot>;
  list(project: string, task: string, signal: AbortSignal): Promise<GeminiJob[]>;
  assign(project: string, task: string, body: {requestId: string; prompt: string; slot: GeminiSlot;
    projectFiles: string[]; writeFiles: string[]; expectedVersion: string; expectedDirectory?:string}): Promise<string>;
}
export function readGeminiJobs(raw: unknown): GeminiJob[] {
  if (!Array.isArray(raw) || !raw.every(row => row && typeof row.geminiTaskId === 'string' &&
    (row.slot === 'edge' || row.slot === 'chrome') && typeof row.status === 'string' && typeof row.submittedAt === 'string' &&
    (row.summary === undefined || typeof row.summary === 'string') && (row.error === undefined || typeof row.error === 'string') &&
    (row.files === undefined || (Array.isArray(row.files) && row.files.every((file: {path?: unknown} | null) => typeof file?.path === 'string'))))) {
    throw new Error('Gemini的交办记录格式无效。');
  }
  return raw;
}
