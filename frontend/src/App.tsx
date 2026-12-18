import { useCallback, useEffect, useRef, useState } from 'react';
import type { HubDataAdapter, RecordManagement } from './api/hubAdapter';
import { ErrorBoundary } from './components/ErrorBoundary';
import { EvidenceModal } from './components/EvidenceModal';
import { MessageDetailModal } from './components/MessageDetailModal';
import { ProjectSidebar } from './components/ProjectSidebar';
import { RecordManagementDialog, type ManagementView } from './components/RecordManagementDialog';
import { RightInspectorDrawer } from './components/RightInspectorDrawer';
import { TimelinePanel } from './components/TimelinePanel';
import { TeamDialog } from './components/TeamDialog';
import { messageWithoutAddress } from './components/InlineComposer';
import { QuickSwitch } from './components/QuickSwitch';
import { AssistantCards } from './components/AssistantCards';
import { StationPanel } from './components/StationPanel';
import { DelegationPreview, DelegationMailbox } from './components/DelegationMailbox';
import { useDelegations } from './hooks/useDelegations';
import { TopBar } from './components/TopBar';
import { WorkflowModal } from './components/WorkflowModal';
import { WORKBUDDY_MEMBERS } from './constants/members';
import { useConsoleState } from './hooks/useConsoleState';
import type {
  AssistantMemberId,
  DataSourceMode,
  EvidenceRef,
  MemberId,
  PublicTimelineEvent,
  WorkBuddyMember,
} from './types/hub';

export interface AppProps {
  adapterOverride?: HubDataAdapter;
  initialHubUrl?: string;
  initialSourceMode?: DataSourceMode;
  disableAutoHubProbe?: boolean;
  disablePersistence?: boolean;
}

function ConsoleApp(props: AppProps) {
  const state = useConsoleState(props);
  const { closeEvidenceViewer } = state;
  const [mailId,setMailId]=useState<string|null>(()=>window.location.hash==='#delegations'?'':null);
  const inboxOpen=state.rightDrawerOpen && state.rightDrawerTab==='inbox' && state.inboxMember==='user';
  const mail=useDelegations(state.delegations,state.inboxRefresh,inboxOpen || mailId!==null,state.createRequestId,state.onTeamChanged);
  const operatorCount=mail.count ? (state.inboxCountsByMember.user ?? 0)+mail.count : state.inboxCountsByMember.user;
  useEffect(()=>{
    const handle=()=>{if(window.location.hash==='#delegations') setMailId('');};
    window.addEventListener('hashchange',handle);
    return ()=>window.removeEventListener('hashchange',handle);
  },[]);
  function closeDelegations() {
    if (window.location.hash==='#delegations') window.history.replaceState(null,'',window.location.pathname+window.location.search);
    setMailId(null);
  }
  const [cardMember,showCard]=useState<AssistantMemberId>();
  const [stationOpen, setStationOpen] = useState(false);
  useEffect(() => {
    if (!state.station) { setStationOpen(false); return; }
    function keyboard(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey || event.key.toLowerCase()!=='j' ||
          event.isComposing || event.repeat || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setStationOpen(true);
    }
    window.addEventListener('keydown',keyboard);
    return () => window.removeEventListener('keydown',keyboard);
  },[state.station]);
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || event.isComposing ||
          event.altKey || event.shiftKey || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setSwitching(true);
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, []);
  const [assistantConnectionRequest, setAssistantConnectionRequest] = useState<{ member: WorkBuddyMember }>();
  const workflowScope = JSON.stringify([state.sourceMode, state.hubUrl, state.selectedProject?.projectId,
    state.selectedTask?.taskId, state.selectedTask?.currentVersion, state.workflowInfo?.workflowId]);
  const [workflowSetup, setWorkflowSetup] = useState<{ scope: string; mode: 'arm' | 'edit' | 'rerun' } | null>(null);
  useEffect(() => setWorkflowSetup(null), [workflowScope]);
  const workflowModalOpen = Boolean(workflowSetup?.scope === workflowScope && state.canConfigureWorkflow);
  const teamScope = JSON.stringify([state.sourceMode, state.hubUrl, state.selectedProject?.projectId,
    state.selectedTask?.taskId, state.selectedTask?.currentVersion]);
  const [teamOpenFor, setTeamOpenFor] = useState<string>();
  const [newTeamScope,setNewTeamScope] = useState<string>();
  const [workflowDraftFor, setWorkflowDraftFor] = useState<string>();
  useEffect(() => {
    if (workflowDraftFor !== teamScope || !state.canConfigureWorkflow) return;
    setWorkflowSetup({scope:workflowScope, mode:'arm'});
    setWorkflowDraftFor(undefined);
  }, [workflowDraftFor, teamScope, workflowScope, state.canConfigureWorkflow]);
  const [connectionJump, setConnectionJump] = useState(0);
  const [createJump, setCreateJump] = useState<{ kind:'task'|'project' }>();
  const hasTask = !!state.selectedTask;
  // undefined is reserved for manual or legacy Hubs. A live Hub with
  // unresolved connections must not briefly offer every assistant.
  const runnableMembers = state.projectConnectionsError ? [] :
    state.projectConnections?.manualDispatch ? undefined :
      state.projectConnections?.apps.filter(app => app.runnable).map(app => app.member) ??
        (state.workspaces !== undefined ? [] : undefined);
  useEffect(() => {
    if (!hasTask) return;
    function openTeam(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k'
          || event.isComposing || event.repeat || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      setTeamOpenFor(teamScope);
    }
    window.addEventListener('keydown', openTeam);
    return () => window.removeEventListener('keydown', openTeam);
  }, [teamScope, hasTask]);
  const [linkedBatch, setLinkedBatch] = useState<string>();
  const usedLink = useRef(false);
  const clearTeamLink = useCallback(() => {
    if (!usedLink.current || !state.linkedTeam) return;
    const url = new URL(window.location.href);
    if (url.search !== '?source=hub' || !url.hash.startsWith('#team=1&')) return;
    url.search = '';
    url.hash = '';
    window.history.replaceState(window.history.state, '', url);
  }, [state.linkedTeam]);
  const closeTeam = useCallback(() => {
    clearTeamLink();
    setTeamOpenFor(undefined);
    setLinkedBatch(undefined);
  }, [clearTeamLink]);
  useEffect(() => {
    closeTeam();
    const go = state.linkedTeam;
    if (!go || usedLink.current || state.sourceMode !== 'hub' || state.hubUrl ||
        state.selectedProject?.projectId !== go.projectId || state.selectedTask?.taskId !== go.taskId ||
        state.selectedTask.currentVersion !== go.currentVersion) return;
    usedLink.current = true;
    setLinkedBatch(go.batchId);
    setTeamOpenFor(teamScope);
  }, [teamScope, state.linkedTeam, closeTeam]);
  useEffect(()=>{
    if (newTeamScope!==teamScope) return;
    setTeamOpenFor(teamScope);
    setNewTeamScope(undefined);
  },[newTeamScope,teamScope]);
  const teamOpen = teamOpenFor === teamScope;
  const activeWorkflow = state.workflowInfo
    ? !['completed', 'cancelled'].includes(state.workflowInfo.status) : state.selectedTask?.mode === 'workflow';
  const teamBlocked = activeWorkflow || state.armedOptions
    ? '请先结束当前六步工作流或取消待触发设置，也可新建日常事项来开展专业协作。'
    : state.selectedTask?.archivedAt || ['paused','pausing','needs_check'].includes(state.selectedTask?.status ?? '')
      || state.selectedTask?.pendingHandoffDecisions?.length
      ? '请先恢复事项或处理待核对的交办，再启动专业协作。' : undefined;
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
        state.inboxMember === member &&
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
      {switching && <QuickSwitch projects={state.projects} tasks={state.tasks}
        selectProject={state.selectProject} selectTask={state.selectTask} close={() => {
          setSwitching(false);
          if (window.matchMedia?.('(max-width: 960px)').matches) state.setProjectDrawerOpen(false);
        }}/>}
      {stationOpen && state.station && <StationPanel key={JSON.stringify([state.hubUrl,state.selectedProjectId,state.selectedTaskId])}
        onCards={state.delegations?.cards?showCard:undefined} api={state.station} project={state.selectedProject} task={state.selectedTask}
        pairing={{workbuddy:state.workBuddyPairing,'workbuddy-intl':state.workBuddyIntlPairing}}
        gemini={state.geminiAccounts} load={state.getProjectModelCapabilities} save={state.updateTaskMemberModel}
        changed={state.onTeamChanged} close={()=>setStationOpen(false)}
        connections={()=>{setStationOpen(false);state.setProjectDrawerOpen(true);
          state.refreshProjectConnections?.();setConnectionJump(n=>n+1);}}
        navigate={(project,task)=>{
          setStationOpen(false);state.selectProject(project);state.selectTask(task);state.setProjectDrawerOpen(false);
        }}/>}
      {cardMember && state.delegations?.cards && <AssistantCards key={JSON.stringify([state.hubUrl,state.selectedProjectId])}
        api={state.delegations.cards} initial={cardMember} task={state.selectedTask} close={()=>showCard(undefined)}
        load={state.selectedProject?state.getProjectModelCapabilities:undefined}/>}
      {state.delegations && mailId!==null && <DelegationMailbox key={state.hubUrl} mail={mail} initial={mailId} onClose={closeDelegations}/>}
      <TopBar
        onStation={state.station ? () => setStationOpen(true) : undefined}
        onSwitchLocation={() => setSwitching(true)}
        sourceMode={state.sourceMode}
        hubUrl={state.hubUrl}
        health={state.health}
        memberConnections={state.memberConnections}
        connectionRequest={assistantConnectionRequest}
        bridgePairingApis={{ workbuddy: state.workBuddyPairing, 'workbuddy-intl': state.workBuddyIntlPairing }}
        geminiAccountsApi={state.geminiAccounts}
        project={state.selectedProject}
        task={state.selectedTask}
        projectDrawerOpen={state.projectDrawerOpen}
        rightDrawerOpen={state.rightDrawerOpen}
        rightDrawerTab={state.rightDrawerTab}
        operatorInboxCount={operatorCount}
        operatorInboxOpen={state.rightDrawerOpen && state.rightDrawerTab === 'inbox' && state.inboxMember === 'user'}
        demoDelayMs={state.demoDelayMs}
        demoDisconnected={state.demoDisconnected}
        pendingApprovals={state.pendingApprovals}
        approvalAttention={state.approvalAttention}
        approvalsError={state.approvalsError}
        onRefreshApprovals={state.refreshApprovals}
        onDecideWorkbenchApproval={state.decideWorkbenchApproval}
        onToggleProjectDrawer={handleToggleProjectDrawer}
        onToggleOverviewDrawer={handleOpenOverview}
        onToggleInboxDrawer={() => handleOpenInbox('user')}
        onRefresh={state.refreshAll}
        onSwitchSource={state.switchDataSource}
        onChangeDelayMs={state.setDemoDelayMs}
        onChangeDisconnected={state.setDemoDisconnected}
      />

      <div className="ide-workspace-body">
        <ProjectSidebar
          connectionJump={connectionJump}
          createJump={createJump}
          isOpen={state.projectDrawerOpen}
          sidebarWidth={state.sidebarWidth}
          onResizeSidebar={state.setSidebarWidth}
          isModalBlockingEscape={
            mailId!==null || state.evidenceViewer.isOpen ||
            Boolean(messageModal) ||
            state.rightDrawerOpen ||
            teamOpen ||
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
          memberConnections={state.memberConnections}
          supportsExclusions={!!state.recordManagement?.setTaskSolo}
          canCreateTask={state.canCreateTask}
          canEditProjectTags={state.canEditProjectTags}
          onCreateProject={state.createProject}
          onCreateTask={state.createTask}
          onCreateAddressedTask={request => state.createTask(request, true)}
          onCreatedForTeam={state.team ? created => setNewTeamScope(JSON.stringify([state.sourceMode,state.hubUrl,created.projectId,
            created.taskId,created.currentVersion])) : undefined}
          onCreatedForWorkflow={created => setWorkflowDraftFor(JSON.stringify([state.sourceMode,state.hubUrl,created.projectId,
            created.taskId,created.currentVersion]))}
          getProjectModelCapabilities={state.getProjectModelCapabilities}
          executionPermissionsApi={state.executionPermissionsApi}
          onUpdateProjectTags={state.updateProjectTags}
          onManageProject={state.recordManagement ? (project) => openManagement({ kind: 'project', project }) : undefined}
          onOpenArchive={state.recordManagement ? () => openManagement({ kind: 'archive', project: state.selectedProject }) : undefined}
          onPickDirectory={state.pickProjectDirectory}
          projectConnections={state.projectConnections}
          workBuddyPairing={state.workBuddyPairing}
          workBuddyIntlPairing={state.workBuddyIntlPairing}
          projectConnectionsError={state.projectConnectionsError}
          onRefreshProjectConnections={state.refreshProjectConnections}
          onConnectProjectDirectory={state.connectProjectDirectory}
          onUpdateProjectConnection={state.updateProjectConnection}
          onAuthorizeProjectDirectory={state.authorizeProjectDirectory}
        />

        <TimelinePanel
          onStartNew={state.selectedProject ? (state.canCreateTask ? ()=>{
            state.setProjectDrawerOpen(true);setCreateJump({kind:'task'});
          } : undefined) : (state.canCreateProject ? ()=>{
            state.setProjectDrawerOpen(true);setCreateJump({kind:'project'});
          } : undefined)}
          onBrowseModels={state.station ? ()=>setStationOpen(true) : undefined}
          geminiAssistant={state.geminiAssistant}
          onPickReference={state.executionPermissionsApi?.pickReference}
          onUpdateAttachments={state.updateAttachments}
          modelFocus={state.modelFocus}
          onModelFocus={state.setModelFocus}
          supportsParallel={state.supportsParallelDispatch}
          bridgeTasks={state.bridgeTasks}
          bridgeTaskApis={state.bridgeTaskApis}
          onOpenAssistantConnections={member => setAssistantConnectionRequest({ member })}
          onOpenProjectLinks={() => {
            state.setProjectDrawerOpen(true);state.refreshProjectConnections();setConnectionJump(n => n+1);
          }}
          sourceMode={state.sourceMode}
          demoLedgerStage={state.demoLedgerStage}
          onChangeLedgerStage={state.setDemoLedgerStage}
          onAdvanceDemoWorkflow={state.advanceDemoWorkflow}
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
          draftRecovery={state.draftRecovery} onAcceptRecovery={state.acceptRecovery}
          onUpdateDraft={state.updateDraft} onTogglePin={state.togglePin}
          onUpdateCaptureToGoal={state.updateCaptureToGoal}
          onUpdateModelChoice={state.updateModelChoice}
          modelCapabilities={state.modelCapabilities}
          modelCapabilitiesLoading={state.modelCapabilitiesLoading}
          modelCapabilitiesError={state.modelCapabilitiesError}
          onRefreshDispatchModels={state.refreshDispatchModels}
          onCards={state.delegations?.cards?showCard:undefined}
          supportsDelegation={!!state.delegations}
          geminiReadback={state.delegations?.geminiReadback}
          cloudPreview={state.delegations?.cloudPreview}
          confirmCloudStop={state.delegations?.confirmCloudStop}
          readReceipt={state.readReceipt}
          saveSolo={state.saveSolo}
          directBatches={mail.items}
          onOpenBatch={state.delegations ? id=>setMailId(id) : undefined}
          onSendMessage={state.sendGroupMessage}
          onQuickDispatch={state.canQuickDispatch ? state.sendGroupMessage : undefined}
          runnableMembers={runnableMembers}
          onControlTask={state.controlTask}
          onOpenWorkflowModal={() => openWorkflowSetup()}
          onOpenTeam={() => setTeamOpenFor(teamScope)}
          workflowArmed={Boolean(state.armedOptions)}
          armedWorkBuddyBlocked={state.armedWorkBuddyBlocked}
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
          onSwitchToDemo={() => state.switchDataSource('demo')}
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
        delegationPreview={state.delegations && <DelegationPreview mail={mail} onOpen={id=>setMailId(id ?? '')}/>}
        projectDirectory={state.projectConnections?.directory}
        isOpen={state.rightDrawerOpen}
        activeTab={state.rightDrawerTab}
        onSelectTab={state.setRightDrawerTab}
        isModalBlockingEscape={
          state.evidenceViewer.isOpen ||
          Boolean(messageModal) ||
            teamOpen ||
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
        textReassignmentMembers={WORKBUDDY_MEMBERS.filter(member => state.bridgeTasks[member]?.canAssignWorkflow)}
        executionPermissionsRefreshKey={state.executionPermissionsRefreshKey}
        onControlTask={state.controlTask}
        tasks={state.tasks}
        onSelectTask={state.selectTask}
        activeMember={state.inboxMember}
        inboxJump={state.inboxJumpRefresh}
        onSelectMember={state.selectInboxMember}
        entries={state.inboxEntries}
        inboxCountsByMember={{...state.inboxCountsByMember,user:operatorCount}}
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

      {teamOpen && state.selectedTask && <TeamDialog key={teamScope}
        task={state.selectedTask}
        bridges={state.bridgeTasks}
        projectDraft={!state.composerState.sending && !state.composerState.uncertain && !state.composerState.pendingRequest
          ? messageWithoutAddress(state.composerState.draft).trim() : undefined}
        onWorkflowProgress={()=>{state.switchWorkflowView(false);closeTeam();}}
        onOpenDelegation={state.delegations ? id => { mail.refresh(); setMailId(id); } : undefined}
        linkBase={state.sourceMode === 'hub' && !state.hubUrl ? window.location.href : undefined}
        initialBatchId={linkedBatch}
        members={state.selectedProject?.activeMembers}
        runnableMembers={runnableMembers}
        projectDirectory={state.projectConnections?.directory ?? (state.sourceMode === 'demo' ? state.selectedProject?.workspaceLabel : undefined)}
        onOpenEvidence={handleOpenEvidence}
        onCheckConnections={state.projectConnections ? () => {
          closeTeam();
          state.setProjectDrawerOpen(true);
          state.refreshProjectConnections();
          setConnectionJump(n => n + 1);
        } : undefined}
        api={state.team}
        loadModels={state.getProjectModelCapabilities}
        launchBlocked={teamBlocked}
        createRequestId={state.createRequestId}
        onClose={closeTeam}
        onChanged={state.onTeamChanged}
      />}

      {workflowModalOpen && workflowSetup && state.selectedTask && <WorkflowModal
        mode={workflowSetup.mode}
        bridges={state.bridgeTasks}
        getProjectModelCapabilities={state.getProjectModelCapabilities}
        initialOptions={workflowSetup.mode === 'edit' ? state.armedOptions : state.workflowInfo
          ? { roles: state.workflowInfo.roles, autoFinalize: state.workflowInfo.autoFinalizeEnabled,
            sessionPolicy: state.workflowInfo.sessionPolicy, sessionGroups: state.workflowInfo.sessionGroups,
            stageModels: state.workflowInfo.stageModels, stageEfforts: state.workflowInfo.stageEfforts } : undefined}
        task={state.selectedTask}
        projectMembers={state.selectedProject?.activeMembers}
        runnableMembers={runnableMembers}
        onClose={() => setWorkflowSetup(null)}
        onConfirm={(opts) => {
          if (workflowSetup.mode === 'rerun') return state.rerunInterruptedWorkflow(opts);
          state.armWorkflowForActiveTask(opts);
        }}
      />}

      {managementView && state.recordManagement && (
        <RecordManagementDialog view={managementView} management={state.recordManagement} rosters={state.team?.rosters} onClose={() => setManagementSelection(null)} />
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
