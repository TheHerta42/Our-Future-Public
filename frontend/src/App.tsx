import { useCallback, useEffect, useRef, useState } from 'react';
import type { HubDataAdapter, RecordManagement } from './api/hubAdapter';
import { ErrorBoundary } from './components/ErrorBoundary';
import { EvidenceModal } from './components/EvidenceModal';
import { MessageDetailModal } from './components/MessageDetailModal';
import { ProjectSidebar } from './components/ProjectSidebar';
import { RecordManagementDialog, type ManagementView } from './components/RecordManagementDialog';
import { RightInspectorDrawer } from './components/RightInspectorDrawer';
import { TimelinePanel } from './components/TimelinePanel';
import { TopBar } from './components/TopBar';
import { WorkflowModal } from './components/WorkflowModal';
import { useConsoleState } from './hooks/useConsoleState';
import type {
  EvidenceRef,
  MemberId,
  PublicTimelineEvent,
} from './types/hub';

export interface AppProps {
  adapterOverride?: HubDataAdapter;
  initialHubUrl?: string;
  disablePersistence?: boolean;
}

function ConsoleApp(props: AppProps) {
  const state = useConsoleState(props);
  const { closeEvidenceViewer } = state;
  const workflowScope = JSON.stringify([state.sourceMode, state.hubUrl, state.selectedProject?.projectId,
    state.selectedTask?.taskId, state.selectedTask?.currentVersion, state.workflowInfo?.workflowId]);
  const [workflowSetup, setWorkflowSetup] = useState<{ scope: string; mode: 'arm' | 'edit' | 'rerun' } | null>(null);
  useEffect(() => setWorkflowSetup(null), [workflowScope]);
  const workflowModalOpen = Boolean(workflowSetup?.scope === workflowScope && state.canConfigureWorkflow);
  const openWorkflowSetup = (rerun = false) => setWorkflowSetup({ scope: workflowScope,
    mode: rerun ? 'rerun' : state.armedOptions ? 'edit' : 'arm' });
  const [managementSelection, setManagementSelection] = useState<{
    view: ManagementView;
    scope: RecordManagement;
  } | null>(null);
  const managementView = managementSelection && managementSelection.scope === state.recordManagement
    ? managementSelection.view : null;
  const openManagement = (view: ManagementView) => {
    if (state.recordManagement) setManagementSelection({ view, scope: state.recordManagement });
  };
  const [messageModal, setMessageModal] = useState<{
    event: PublicTimelineEvent;
    jumpTargetMember: MemberId | null;
  } | null>(null);

  const projectReturnFocusRef = useRef<HTMLElement | null>(null);
  const rightDrawerReturnFocusRef = useRef<HTMLElement | null>(null);
  const evidenceReturnFocusRef = useRef<HTMLElement | null>(null);
  const messageModalReturnFocusRef = useRef<HTMLElement | null>(null);

  const handleToggleProjectDrawer = useCallback(() => {
    if (state.projectDrawerOpen) {
      state.setProjectDrawerOpen(false);
      const target = projectReturnFocusRef.current;
      if (target && document.contains(target)) {
        target.focus();
      }
      return;
    }
    if (document.activeElement instanceof HTMLElement) {
      projectReturnFocusRef.current = document.activeElement;
    }
    state.setProjectDrawerOpen(true);
  }, [state]);

  const handleCloseProjectDrawer = useCallback(() => {
    state.setProjectDrawerOpen(false);
    const target = projectReturnFocusRef.current;
    if (target && document.contains(target)) {
      target.focus();
    }
  }, [state]);

  const handleOpenOverview = useCallback(() => {
    if (state.rightDrawerOpen && state.rightDrawerTab === 'overview') {
      state.setRightDrawerOpen(false);
      const target = rightDrawerReturnFocusRef.current;
      if (target && document.contains(target)) {
        target.focus();
      }
      return;
    }
    if (!state.rightDrawerOpen && document.activeElement instanceof HTMLElement) {
      rightDrawerReturnFocusRef.current = document.activeElement;
    }
    state.openOverviewPanel();
  }, [state]);

  const handleOpenInbox = useCallback(
    (member: MemberId, handoffId?: string) => {
      if (
        !handoffId &&
        state.rightDrawerOpen &&
        state.rightDrawerTab === 'inbox'
      ) {
        state.setRightDrawerOpen(false);
        const target = rightDrawerReturnFocusRef.current;
        if (target && document.contains(target)) {
          target.focus();
        }
        return;
      }
      if (
        !state.rightDrawerOpen &&
        document.activeElement instanceof HTMLElement
      ) {
        rightDrawerReturnFocusRef.current = document.activeElement;
      }
      state.openMemberInboxForHandoff(member, handoffId);
    },
    [state],
  );

  const handleCloseRightDrawer = useCallback(() => {
    state.setRightDrawerOpen(false);
    const target = rightDrawerReturnFocusRef.current;
    if (target && document.contains(target)) {
      target.focus();
    }
  }, [state]);

  const handleOpenEvidence = useCallback(
    (evidenceRef: EvidenceRef) => {
      if (document.activeElement instanceof HTMLElement) {
        evidenceReturnFocusRef.current = document.activeElement;
      }
      state.openEvidenceRef(evidenceRef);
    },
    [state],
  );

  function openWorkflowDecision(receiptId?: string) {
    state.setRightDrawerOpen(false);
    if (!receiptId) state.switchWorkflowView(false);
    requestAnimationFrame(() => {
      if (receiptId) {
        const row = document.getElementById(`handoff-decision-${receiptId}`);
        if (row instanceof HTMLDetailsElement) {
          row.open = true;
          row.querySelector('textarea')?.focus();
        }
      } else {
        document.getElementById('workflow-decision-controls')?.focus();
      }
    });
  }

  function openTaskDisclosure(id: 'task-default-models' | 'task-execution-permissions') {
    if (!state.rightDrawerOpen && document.activeElement instanceof HTMLElement) {
      rightDrawerReturnFocusRef.current = document.activeElement;
    }
    state.openOverviewPanel();
    requestAnimationFrame(() => {
      const disclosure = document.getElementById(id);
      if (disclosure instanceof HTMLDetailsElement) {
        disclosure.open = true;
        disclosure.querySelector('summary')?.focus();
      }
    });
  }

  const handleCloseEvidence = useCallback(() => {
    closeEvidenceViewer();
    const target = evidenceReturnFocusRef.current;
    if (target && document.contains(target)) {
      target.focus();
    }
  }, [closeEvidenceViewer]);

  const handleOpenMessageModal = useCallback(
    (
      event: PublicTimelineEvent,
      jumpTargetMember: MemberId | null,
    ) => {
      if (document.activeElement instanceof HTMLElement) {
        messageModalReturnFocusRef.current = document.activeElement;
      }
      setMessageModal({ event, jumpTargetMember });
    },
    [],
  );

  const handleCloseMessageModal = useCallback(() => {
    setMessageModal(null);
    const target = messageModalReturnFocusRef.current;
    if (target && document.contains(target)) {
      target.focus();
    }
  }, []);

  return (
    <div className="arch-shell">
      <TopBar
        hubUrl={state.hubUrl}
        health={state.health}
        memberConnections={state.memberConnections}
        project={state.selectedProject}
        task={state.selectedTask}
        projectDrawerOpen={state.projectDrawerOpen}
        rightDrawerOpen={state.rightDrawerOpen}
        rightDrawerTab={state.rightDrawerTab}
        totalInboxCount={state.totalInboxCount}
        pendingApprovals={state.pendingApprovals}
        approvalAttention={state.approvalAttention}
        approvalsError={state.approvalsError}
        onRefreshApprovals={state.refreshApprovals}
        onDecideWorkbenchApproval={state.decideWorkbenchApproval}
        onToggleProjectDrawer={handleToggleProjectDrawer}
        onToggleOverviewDrawer={handleOpenOverview}
        onToggleInboxDrawer={() => handleOpenInbox(state.inboxMember)}
        onRefresh={state.refreshAll}
        onSwitchSource={state.switchDataSource}
      />

      <div className="ide-workspace-body">
        <ProjectSidebar
          isOpen={state.projectDrawerOpen}
          sidebarWidth={state.sidebarWidth}
          onResizeSidebar={state.setSidebarWidth}
          isModalBlockingEscape={
            state.evidenceViewer.isOpen ||
            Boolean(messageModal) ||
            state.rightDrawerOpen ||
            workflowModalOpen ||
            Boolean(managementView)
          }
          onClose={handleCloseProjectDrawer}
          projects={state.projects}
          projectsLoading={state.projectsLoading}
          projectsError={state.projectsError}
          selectedProjectId={state.selectedProjectId}
          onSelectProject={state.selectProject}
          tasks={state.tasks}
          tasksLoading={state.tasksLoading}
          tasksError={state.tasksError}
          selectedTaskId={state.selectedTaskId}
          onSelectTask={state.selectTask}
          workspaces={state.workspaces}
          workspacesLoading={state.workspacesLoading}
          workspacesError={state.workspacesError}
          onRefreshWorkspaces={state.refreshWorkspaces}
          onCreateWorkspace={state.createWorkspace}
          onRenameWorkspace={state.renameWorkspace}
          canCreateProject={state.canCreateProject}
          canCreateTask={state.canCreateTask}
          canEditProjectTags={state.canEditProjectTags}
          onCreateProject={state.createProject}
          onCreateTask={state.createTask}
          getProjectModelCapabilities={state.getProjectModelCapabilities}
          executionPermissionsApi={state.executionPermissionsApi}
          onUpdateProjectTags={state.updateProjectTags}
          onManageProject={state.recordManagement ? (project) => openManagement({ kind: 'project', project }) : undefined}
          onOpenArchive={state.recordManagement ? () => openManagement({ kind: 'archive', project: state.selectedProject }) : undefined}
          onPickDirectory={state.pickProjectDirectory}
          projectConnections={state.projectConnections}
          projectConnectionsError={state.projectConnectionsError}
          onRefreshProjectConnections={state.refreshProjectConnections}
          onUpdateProjectConnection={state.updateProjectConnection}
          onAuthorizeProjectDirectory={state.authorizeProjectDirectory}
        />

        <TimelinePanel
          noProjects={!state.projectsLoading && !state.projectsError && state.projects.length === 0}
          sourceMode={state.sourceMode}
          health={state.health}
          project={state.selectedProject}
          projectDirectory={state.projectConnections?.directory ?? null}
          task={state.selectedTask}
          tasksLoading={state.tasksLoading}
          awaitingNativeClaim={state.awaitingNativeClaim}
          timeline={state.timeline}
          timelineLoading={state.timelineLoading}
          timelineError={state.timelineError}
          getTaskSessions={state.getTaskSessions}
          getWorkflowModels={state.getProjectModelCapabilities}
          workflowInfo={state.workflowInfo}
          selectedHandoffId={state.selectedHandoffId}
          composerState={state.composerState}
          onUpdateDraft={state.updateDraft}
          onUpdateCaptureToGoal={state.updateCaptureToGoal}
          onUpdateModelChoice={state.updateModelChoice}
          modelCapabilities={state.modelCapabilities}
          modelCapabilitiesLoading={state.modelCapabilitiesLoading}
          onSendMessage={state.sendGroupMessage}
          onQuickDispatch={state.canQuickDispatch ? state.sendGroupMessage : undefined}
          runnableMembers={state.projectConnections?.apps.filter(app => app.runnable).map(app => app.member)}
          onControlTask={state.controlTask}
          onOpenWorkflowModal={() => openWorkflowSetup()}
          workflowArmed={Boolean(state.armedOptions)}
          canConfigureWorkflow={state.canConfigureWorkflow}
          workflowDailyView={state.workflowDailyView}
          onDisarmWorkflow={state.disarmWorkflow}
          onSwitchWorkflowView={state.switchWorkflowView}
          onInterruptWorkflow={state.interruptActiveWorkflow}
          onSaveInterruptSupplement={state.saveInterruptSupplement}
          onResumeWorkflow={state.resumeInterruptedWorkflow}
          onRerunWorkflow={() => openWorkflowSetup(true)}
          workflowLaunchError={state.workflowLaunchError}
          onRetryWorkflowLaunch={state.retryWorkflowLaunch}
          requirement={state.requirement}
          onOpenMessageModal={handleOpenMessageModal}
          onRefresh={state.refreshAll}
          onOpenOverview={handleOpenOverview}
          onOpenTaskModels={state.updateTaskMemberModel ? () => openTaskDisclosure('task-default-models') : undefined}
          onOpenTaskExecutionPermissions={state.executionPermissionsApi ? () => openTaskDisclosure('task-execution-permissions') : undefined}
          onUpdateTaskMemberModel={state.updateTaskMemberModel}
          onManageTask={state.recordManagement && state.selectedProject?.revision !== undefined
            ? (task) => openManagement({ kind: 'task', task }) : undefined}
          onEditGoal={state.recordManagement && state.selectedProject?.revision !== undefined
            ? (task) => openManagement({ kind: 'goal', task }) : undefined}
          onOpenProjectDrawer={handleToggleProjectDrawer}
          onOpenInbox={handleOpenInbox}
          onOpenEvidence={handleOpenEvidence}
        />
      </div>

      <RightInspectorDrawer
        projectDirectory={state.projectConnections?.directory}
        isOpen={state.rightDrawerOpen}
        activeTab={state.rightDrawerTab}
        onSelectTab={state.setRightDrawerTab}
        isModalBlockingEscape={
          state.evidenceViewer.isOpen ||
          Boolean(messageModal) ||
            workflowModalOpen ||
            Boolean(managementView)
        }
        onClose={handleCloseRightDrawer}
        project={state.selectedProject}
        task={state.selectedTask}
        workflowInfo={state.workflowInfo}
        onOpenWorkflowDecision={openWorkflowDecision}
        getProjectModelCapabilities={state.getProjectModelCapabilities}
        onUpdateTaskMemberModel={state.updateTaskMemberModel}
        executionPermissionsApi={state.executionPermissionsApi}
        executionPermissionsRefreshKey={state.executionPermissionsRefreshKey}
        onControlTask={state.controlTask}
        tasks={state.tasks}
        onSelectTask={state.selectTask}
        activeMember={state.inboxMember}
        onSelectMember={state.selectInboxMember}
        entries={state.inboxEntries}
        inboxCountsByMember={state.inboxCountsByMember}
        totalInboxCount={state.totalInboxCount}
        loading={state.inboxLoading}
        error={state.inboxError}
        selectedHandoffId={state.selectedHandoffId}
        detail={state.handoffDetail}
        detailLoading={state.detailLoading}
        detailError={state.detailError}
        onToggleHandoff={state.toggleInboxHandoff}
        onOpenEvidence={handleOpenEvidence}
        onRefresh={state.refreshAll}
        executionRuns={state.executionRuns}
        executionRunsLoading={state.executionRunsLoading}
        executionRunsError={state.executionRunsError}
        requirement={state.requirement}
        onUpdateRequirementDraft={state.updateRequirementDraft}
        onConfirmRequirement={state.confirmActiveRequirement}
        onRequestRequirementTidy={state.requestRequirementTidy}
        onAdoptLateRequirement={state.adoptLateRequirement}
      />

      {workflowModalOpen && workflowSetup && state.selectedTask && <WorkflowModal
        mode={workflowSetup.mode}
        initialOptions={workflowSetup.mode === 'edit' ? state.armedOptions : state.workflowInfo
          ? { roles: state.workflowInfo.roles, autoFinalize: state.workflowInfo.autoFinalizeEnabled } : undefined}
        task={state.selectedTask}
        projectMembers={state.selectedProject?.activeMembers}
        runnableMembers={state.projectConnections?.apps.filter(app => app.runnable).map(app => app.member)}
        onClose={() => setWorkflowSetup(null)}
        onConfirm={(opts) => {
          if (workflowSetup.mode === 'rerun') return state.rerunInterruptedWorkflow(opts);
          state.armWorkflowForActiveTask(opts);
        }}
      />}

      {managementView && state.recordManagement && (
        <RecordManagementDialog view={managementView} management={state.recordManagement} onClose={() => setManagementSelection(null)} />
      )}

      <MessageDetailModal
        event={messageModal?.event ?? null}
        jumpTargetMember={messageModal?.jumpTargetMember ?? null}
        onClose={handleCloseMessageModal}
        onOpenInbox={handleOpenInbox}
      />

      <EvidenceModal
        viewer={state.evidenceViewer}
        onClose={handleCloseEvidence}
        onRetry={state.openEvidenceRef}
      />
    </div>
  );
}

export function App(props: AppProps = {}) {
  return (
    <ErrorBoundary>
      <ConsoleApp {...props} />
    </ErrorBoundary>
  );
}

export default App;
