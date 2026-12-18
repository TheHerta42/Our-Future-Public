import type { LoadModelCapabilities } from '../components/TaskModelFields';
import type { Authority, DelegationOptions, Management } from '../api/delegations';
import type { WorkBuddyWorkflowCapability } from '../api/workBuddyPairing';
import type { WorkBuddyMap, WorkflowLaunchOptions, WorkflowRoles, WorkflowStageId } from './hub';
import type { AssistantMemberId, EvidenceRef, TaskSummary, WorkBuddyMember } from './hub';

export type { LoadModelCapabilities };
export type TeamMember = Exclude<AssistantMemberId, WorkBuddyMember>;
export type TeamAction = 'save' | 'launch';
export type TeamEffort = import('./hub').ReasoningLevel;

export interface TeamRole {
  id: string;
  name: string;
  duty: string;
  member: TeamMember;
  model?: string;
  effort?: TeamEffort;
}

// These fields are deliberately independent of TeamPlan. A stored roster
// has no goal, execution authority, task reference or session identities.
export type StaffingRole = Omit<TeamRole,'id'|'member'> & {member?: TeamMember};
export interface Staffing {
  name?:string;
  roles:StaffingRole[];
  parallelism:number;
}
export interface TeamRoster extends Staffing {
  id:string;
  name:string;
  revision:number;
  changedAt:string;
}
export type RosterChange = {requestId:string} & (
  {action:'save';roster:Staffing;id?:string;revision?:number}
  | {action:'remove';id:string;revision:number}
);
export interface RosterApi {
  list:(projectId:string,signal?:AbortSignal)=>Promise<TeamRoster[]>;
  change:(projectId:string,command:RosterChange,signal?:AbortSignal)=>Promise<TeamRoster[]>;
}

export interface TeamPlan {
  readOnly?: boolean;
  brief: string;
  roles: TeamRole[];
  coordinator?: TeamRole | null;
  parallelism: number;
}

export interface TeamManualCommand {
  turnId?: string;
  expectedDirectory?: string | null;
  action: TeamAction;
  requestId: string;
  expectedVersion: string;
  plan: TeamPlan;
  roleIds?: string[];
}

export interface TeamTrace {
  claimCount?: number;
  claimedAt?: string;
  runId?: string;
  startedAt?: string;
  sessionId?: string;
  receiptId?: string;
  receivedAt?: string;
  errorCode?: string;
}

export interface TeamReadiness {
  directory: string | null;
  inputVersion: string;
  readOnlyTeam: true;
  checks: Array<{
    member: TeamMember;
    state: string;
    ready: boolean;
    supportsReadOnly: boolean;
    code?: string;
    detail?: string;
  }>;
}

export type CheckTeam = (projectId: string, taskId: string, members: TeamMember[], signal: AbortSignal) => Promise<TeamReadiness>;

export type TeamRoute = 'lead' | 'roles' | 'workflow';
export interface TeamExecution {
  brief:string;
  route:TeamRoute;
  reason?:string;
}
export interface TeamDelivery {
  solo?:boolean;
  route:'lead'|'workflow';
  brief:string;
  handoffId:string;
  createdAt:string;
  status:string;
  member?:TeamMember;
  scope?:Authority;
  management?:Management;
  step?:WorkflowStageId;
  workflowId?:string;
  delegationId?:string;
  received?:number;
  total?:number;
  result?:string;
  note?:string;
}
export type TeamLaunch =
  | {action:'entrust'; turnId:string; brief:string; options:DelegationOptions}
  | {action:'workflow'; turnId:string; brief:string; options:WorkflowLaunchOptions & {roles:WorkflowRoles;autoFinalize:boolean}};

export const deliveryEnded = (delivery?: TeamDelivery) => !!delivery &&
  ['completed','cancelled','superseded','rejected','revoked','interrupted'].includes(delivery.status);

export interface TeamTurn extends TeamTrace {
  staffing?:Staffing;
  pendingStaffing?:Staffing;
  staffingGoal?:string;
  handoffId?: string;
  id: string;
  message: string;
  member: TeamMember;
  status: string;
  reply?: string;
  proposal?: TeamPlan;
  execution?: TeamExecution;
  delivery?: TeamDelivery;
  launchedBatchId?: string;
  detail?: string;
  canClose?: boolean;
  createdAt: string;
}

export type TeamPlanningAction =
  | TeamLaunch
  | { action: 'discuss'; member: TeamMember; message: string; turnId: string | null; staffing?:Staffing|null; staffingGoal?:string }
  | { action: 'approve'; turnId: string }
  | { action: 'closeFailed'; batchId: string };

export type TeamCommand = TeamManualCommand | (TeamPlanningAction & {
  requestId: string; expectedVersion: string; expectedDirectory?: string | null; plan?: never; roleIds?: never;
});

export interface TeamItem extends TeamRole, TeamTrace {
  detail?: string;
  coordinator: boolean;
  handoffId: string;
  status: string;
  summary?: string;
  result?: string;
  evidenceIds?: string[];
  evidence?: EvidenceRef[];
}

export interface TeamBatch {
  parallelism?:number;
  readOnly?: boolean;
  canClose?: boolean;
  id: string;
  brief: string;
  createdAt: string;
  status: 'active' | 'completed' | 'attention' | 'cancelled';
  inputVersion: string;
  items: TeamItem[];
}

export interface TeamView {
  savedTurnId?: string;
  turns?: TeamTurn[];
  plan: TeamPlan | null;
  batches: TeamBatch[];
}

export interface TeamPanelProps {
  rosters?:RosterApi;
  projectDraft?: string;
  onWorkflowProgress?: () => void;
  bridges?: WorkBuddyMap<(WorkBuddyWorkflowCapability & { canDispatch?:boolean }) | null>;
  onOpenDelegation?: (id:string) => void;
  linkBase?: string;
  initialBatchId?: string;
  check?: CheckTeam;
  onOpenEvidence?: (ref: EvidenceRef) => void;
  onCheckConnections?: () => void;
  projectDirectory?: string;
  task: TaskSummary;
  data: TeamView;
  busy: boolean;
  error?: string;
  launchBlocked?: string;
  onClose: () => void;
  onSubmit: (action: TeamAction, plan: TeamPlan, roleIds?: string[], turnId?: string, directory?: string | null) => Promise<void>;
  onRefresh: () => void;
  onPlanning?: (action: TeamPlanningAction, directory?: string | null) => Promise<void>;
  loadModels?: LoadModelCapabilities;
  members?: AssistantMemberId[];
  runnableMembers?: AssistantMemberId[];
  demo: boolean;
}
