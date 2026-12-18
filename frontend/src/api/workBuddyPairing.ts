import type { WorkBuddyMember } from '../types/hub';

export function matchesWorkBuddyMember(raw: unknown, member: WorkBuddyMember) {
  if (!raw || typeof raw !== 'object') return false;
  const actual = (raw as { member?: unknown }).member;
  return actual === member || (actual === undefined && member === 'workbuddy');
}

export interface WorkBuddyWorkflowCapability {
  canAssignWorkflow?: boolean;
  workflowUnavailableReason?: string;
}

export function readWorkflowCapability(data: WorkBuddyWorkflowCapability, paired: boolean): WorkBuddyWorkflowCapability {
  return {
    canAssignWorkflow: paired && data.canAssignWorkflow === true,
    ...(typeof data.workflowUnavailableReason === 'string' && { workflowUnavailableReason: data.workflowUnavailableReason }),
  };
}

export type WorkBuddyState = WorkBuddyWorkflowCapability & ({ available: false; reason?: 'bridge_unavailable' } | {
  available: true;
  enabled: boolean;
  state: 'disabled' | 'pending' | 'paired';
  localDeviceAvailable?: boolean;
  managedHere?: boolean;
  localVerified?: boolean;
  deviceFingerprint?: string | null;
  expiresAt?: string | null;
});

export interface WorkBuddyInvitation {
  origin: string;
  hubFingerprint: string;
  projectId: string;
  pairingCode: string;
  deviceFingerprint: string;
  expiresAt: string;
}

export interface WorkBuddyPairingApi {
  status(projectId: string, signal?: AbortSignal): Promise<WorkBuddyState>;
  connectLocal?(projectId: string, signal?: AbortSignal): Promise<WorkBuddyState>;
  rebindLocal?(projectId: string, expectedDevice: string, signal?: AbortSignal): Promise<WorkBuddyState>;
  invite(projectId: string, deviceCertificate: string, signal?: AbortSignal): Promise<WorkBuddyInvitation>;
  revoke(projectId: string, signal?: AbortSignal): Promise<WorkBuddyState>;
}

const fingerprint = /^(?:[\da-f]{64}|(?:[\da-f]{2}:){31}[\da-f]{2})$/i;

export function readWorkBuddyState(raw: unknown, member: WorkBuddyMember = 'workbuddy'): WorkBuddyState {
  if (!matchesWorkBuddyMember(raw, member)) throw new Error('Hub 配对状态的 WorkBuddy 版本不符。');
  const data = raw as WorkBuddyState | null;
  if (data?.available === false) return { available: false, ...readWorkflowCapability(data, false),
    ...(data.reason === 'bridge_unavailable' && { reason: data.reason }) };
  if (data?.available !== true || data.enabled !== (data.state !== 'disabled') ||
      !['disabled', 'pending', 'paired'].includes(data.state) ||
      (data.enabled && !fingerprint.test(data.deviceFingerprint ?? '')) ||
      (data.state === 'pending' && !Number.isFinite(Date.parse(data.expiresAt ?? ''))))
    throw new Error('Hub 返回的 WorkBuddy 配对状态无效。');
  return { available: true, enabled: data.enabled, state: data.state, ...readWorkflowCapability(data, data.state === 'paired' && data.localVerified !== false),
    ...(typeof data.localVerified === 'boolean' && { localVerified: data.localVerified }),
    ...(data.localDeviceAvailable === true && { localDeviceAvailable: true }),
    ...(data.managedHere === true && data.state === 'paired' && { managedHere: true }),
    deviceFingerprint: data.deviceFingerprint, expiresAt: data.expiresAt };
}

export function readWorkBuddyInvitation(raw: unknown, projectId: string, member: WorkBuddyMember = 'workbuddy'): WorkBuddyInvitation {
  if (!matchesWorkBuddyMember(raw, member)) throw new Error('Hub 配对邀请的 WorkBuddy 版本不符。');
  const data = raw as WorkBuddyInvitation | null;
  if (data?.projectId !== projectId || typeof data.origin !== 'string' ||
      !/^https:\/\/127\.0\.0\.1(?::\d{1,5})?$/.test(data.origin) ||
      !fingerprint.test(data.hubFingerprint ?? '') || !fingerprint.test(data.deviceFingerprint ?? '') ||
      typeof data.pairingCode !== 'string' || !data.pairingCode.trim() ||
      !Number.isFinite(Date.parse(data.expiresAt ?? ''))) {
    throw new Error('未收到本项目有效的 WorkBuddy 配对邀请。');
  }
  return data;
}
