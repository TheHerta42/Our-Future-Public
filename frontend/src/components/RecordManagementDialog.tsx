import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArchiveRestore, BookMarked, ChevronRight, FolderKanban, Layers, Target, X } from 'lucide-react';
import type { RosterApi } from '../types/team';
import './RecordManagementDialog.css';
import { ProjectExclusions } from './ProjectExclusions';
import { StaffingLibrary } from './StaffingLibrary';
import type { RecordManagement } from '../api/hubAdapter';
import type { ProjectSummary, TaskSummary } from '../types/hub';

export type ManagementView =
  | { kind: 'project'; project: ProjectSummary }
  | { kind: 'task'; task: TaskSummary }
  | { kind: 'goal'; task: TaskSummary }
  | { kind: 'archive'; project: ProjectSummary | null };

interface RecordManagementDialogProps {
  rosters?:RosterApi;
  view: ManagementView;
  management: RecordManagement;
  onClose: () => void;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled])';

export function RecordManagementDialog({ view, management, rosters, onClose }: RecordManagementDialogProps) {
  const [library,setLibrary]=useState(false);
  const heading = view.kind === 'project' ? '管理项目'
    : view.kind === 'task' ? '管理事项'
    : view.kind === 'goal' ? (view.task.goal ? '编辑事项目标' : '添加事项目标') : '已删除';
  const itemName = view.kind === 'project' ? view.project.title : view.kind === 'archive' ? '' : view.task.title;
  const [title, setTitle] = useState(itemName);
  const [excluded,setExcluded]=useState(view.kind==='project'?view.project.excludedMembers ?? []:[]);
  const [description, setDescription] = useState(view.kind === 'project' ? view.project.description : '');
  const [goal, setGoal] = useState(view.kind === 'goal' ? view.task.goal : '');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [projectError, setProjectError] = useState(false);
  const [taskError, setTaskError] = useState(false);
  const [loading, setLoading] = useState(view.kind === 'archive');
  const [refresh, setRefresh] = useState(0);
  const frame = useRef<HTMLDivElement>(null);

  const archivedProjectId = view.kind === 'archive' ? view.project?.projectId : undefined;
  useEffect(() => {
    const returnFocus = document.activeElement;
    (frame.current?.querySelector<HTMLElement>('[data-initial-focus]') ?? frame.current)?.focus();
    return () => {
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
    };
  }, []);

  useEffect(() => {
    if (confirming) frame.current?.querySelector<HTMLElement>('[data-confirm-back]')?.focus();
  }, [confirming]);

  useEffect(() => {
    if (view.kind !== 'archive') return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setLoading(true);
    void Promise.allSettled([
      management.listArchivedProjects(options),
      archivedProjectId ? management.listArchivedTasks(archivedProjectId, options) : Promise.resolve([]),
    ]).then(([projectList, taskList]) => {
      if (controller.signal.aborted) return;
      setProjectError(projectList.status === 'rejected');
      setTaskError(taskList.status === 'rejected');
      if (projectList.status === 'fulfilled') setProjects(projectList.value);
      if (taskList.status === 'fulfilled') setTasks(taskList.value);
      setLoading(false);
    });
    return () => controller.abort();
  }, [view.kind, archivedProjectId, management, refresh]);

  const close = () => {
    if (!busy) onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key !== 'Tab') return;
    const fields = Array.from(frame.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    const edge = event.shiftKey ? fields[0] : fields.at(-1);
    if (!edge || document.activeElement === edge || document.activeElement === frame.current) {
      event.preventDefault();
      (event.shiftKey ? fields.at(-1) : fields[0])?.focus();
    }
  };

  async function submit(action: () => Promise<unknown>, closeAfter = true) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      if (closeAfter) onClose();
      else setRefresh((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存未完成，请重试。');
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (view.kind === 'project' && title.trim()) {
      void submit(() => management.editProject(view.project, { title: title.trim(), description: description.trim(),
        ...(excluded.length || view.project.excludedMembers?.length ? {excludedMembers:excluded}:{} ) }));
    } else if (view.kind === 'task' && title.trim()) {
      void submit(() => management.editTask(view.task, title.trim()));
    } else if (view.kind === 'goal' && goal.trim()) {
      void submit(() => management.setGoal(view.task, goal.trim()));
    }
  }

  const remove = () => {
    if (view.kind === 'project') void submit(() => management.setProjectArchived(view.project, true));
    else if (view.kind === 'task') void submit(() => management.setTaskArchived(view.task, true));
    else if (view.kind === 'goal') void submit(() => management.setGoal(view.task, null));
  };

  const removeLabel = view.kind === 'project' ? '删除项目' : view.kind === 'task' ? '删除事项' : '删除目标';
  const canRemove = view.kind === 'project' ? view.project.projectId !== 'our-future-daily'
    : view.kind !== 'archive' && (view.kind === 'task' || Boolean(view.task.goal));
  const HeadingIcon=view.kind==='archive'?ArchiveRestore:view.kind==='project'?FolderKanban:view.kind==='goal'?Target:Layers;
  const errorNotice = error && <p className="inline-alert inline-alert-error" role="alert">{error}</p>;

  return (
    <div className="modal-backdrop record-management-shade" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <div className="arch-modal record-management-dialog" role="dialog" aria-modal="true" aria-busy={busy}
        aria-labelledby="record-management-heading" ref={frame} tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="modal-header">
          <div className="modal-title-group">
            <span className="record-glyph"><HeadingIcon size={20} aria-hidden="true"/></span>
            <div>
              <h3 id="record-management-heading">{heading}</h3>
              {itemName && <span className="modal-subtitle">{itemName}</span>}
            </div>
          </div>
          <button type="button" className="icon-button" aria-label="关闭管理窗口" onClick={close} disabled={busy}
            data-initial-focus={view.kind === 'archive' || undefined}><X size={18} aria-hidden="true" /></button>
        </div>

        {view.kind === 'archive' ? (
          <div className="modal-body record-archive">
            {errorNotice}
            {loading ? <p role="status">正在读取已删除的项目和事项…</p> : (
              <>
                <section aria-label="已删除项目">
                  <h4>已删除项目</h4>
                  {projectError ? <p role="alert">已删除项目读取失败。</p> : projects.length === 0 ? <p>没有已删除的项目。</p> : (
                    <ul>
                      {projects.map((project) => <li key={project.projectId}>
                        <div><strong>{project.title}</strong>{project.description && <p>{project.description}</p>}</div>
                        <button type="button" className="subtle-button" aria-label={`恢复项目 ${project.title}`}
                          disabled={busy || project.revision === undefined}
                          onClick={() => void submit(() => management.setProjectArchived(project, false), false)}>恢复</button>
                      </li>)}
                    </ul>
                  )}
                </section>
                {view.project && <section aria-label="当前项目的已删除事项">
                  <h4>已删除事项 <span>{view.project.title}</span></h4>
                  {taskError ? <p role="alert">已删除事项读取失败。</p> : tasks.length === 0 ? <p>这个项目没有已删除的事项。</p> : (
                    <ul>
                      {tasks.map((task) => <li key={task.taskId}>
                        <strong>{task.title}</strong>
                        <button type="button" className="subtle-button" aria-label={`恢复事项 ${task.title}`}
                          disabled={busy || task.revision === undefined}
                          onClick={() => void submit(() => management.setTaskArchived(task, false), false)}>恢复</button>
                      </li>)}
                    </ul>
                  )}
                </section>}
                {(projectError || taskError) && <button type="button" className="subtle-button" disabled={busy}
                  onClick={() => setRefresh((value) => value + 1)}>重新读取</button>}
              </>
            )}
          </div>
        ) : confirming ? (
          <div className="modal-body record-confirm" role="group" aria-label={`确认${removeLabel}`}>
            <strong>{view.kind === 'goal' ? '删除这个事项的目标？' : `${removeLabel}「${itemName}」？`}</strong>
            <p>{view.kind === 'goal' ? '清除后可以在此事项添加新目标。'
              : view.kind === 'project' ? '这个项目及其事项会从当前列表移除。恢复项目后可以继续查看旗下事项和会话。'
                : '此事项将从当前列表移除，可以在「已删除」恢复。'}</p>
            {errorNotice}
            <div className="modal-footer-actions">
              <button type="button" className="subtle-button" disabled={busy} data-confirm-back
                onClick={() => { setConfirming(false); setError(null); }}>返回</button>
              <button type="button" className="subtle-button record-danger" disabled={busy} onClick={remove}>确认{removeLabel}</button>
            </div>
          </div>
        ) : (
          <form className="modal-body record-edit" onSubmit={save}>
            {errorNotice}
            {view.kind === 'goal' ? (
              <label>事项目标<textarea value={goal} onChange={(event) => setGoal(event.target.value)} rows={5}
                maxLength={16000} disabled={busy} required data-initial-focus /></label>
            ) : (
              <label>{view.kind === 'project' ? '项目名称' : '事项名称'}<input value={title}
                onChange={(event) => setTitle(event.target.value)} maxLength={200} disabled={busy} required data-initial-focus /></label>
            )}
            {view.kind === 'project' && <label>项目说明<textarea value={description}
              onChange={(event) => setDescription(event.target.value)} rows={4} maxLength={2000} disabled={busy} /></label>}
            {view.kind==='project' && view.project.projectId!=='our-future-daily' && management.setTaskSolo &&
              <ProjectExclusions value={excluded} change={setExcluded} disabled={busy}/>}
            {view.kind==='project' && rosters && <button type="button" className="staff-open" disabled={busy} aria-label="管理岗位方案"
              onClick={()=>setLibrary(true)}><BookMarked size={17}/><span>岗位方案</span><small>预设本项目的常用岗位</small><ChevronRight size={15}/></button>}
            <div className="modal-footer-actions record-edit-actions">
              {canRemove && <button type="button" className="subtle-button record-danger"
                disabled={busy} onClick={() => { setError(null); setConfirming(true); }}>{removeLabel}</button>}
              <button type="button" className="subtle-button" disabled={busy} onClick={close}>取消</button>
              <button type="submit" className="ink-button" disabled={busy || !(view.kind === 'goal' ? goal.trim() : title.trim())}>
                {busy ? '正在保存…' : view.kind === 'goal' ? '保存目标' : '保存修改'}
              </button>
            </div>
          </form>
        )}
      </div>
      {library && view.kind==='project' && rosters && <StaffingLibrary key={view.project.projectId}
        projectId={view.project.projectId} members={view.project.activeMembers}
        api={rosters} subtitle={view.project.title+' · 本项目的所有事项都可以使用'} onClose={()=>setLibrary(false)}/>}
    </div>
  );
}
