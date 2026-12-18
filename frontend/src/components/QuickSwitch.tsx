import { useEffect, useId, useRef, useState } from 'react';
import { Folder, MessageSquare, Search, X } from 'lucide-react';
import { getTaskStatusLabel } from '../constants/members';
import type { ProjectSummary, TaskSummary } from '../types/hub';

export function QuickSwitch({ projects, tasks, selectProject, selectTask, close }: {
  projects: ProjectSummary[]; tasks: TaskSummary[]; selectProject: (id: string) => void;
  selectTask: (id: string) => void; close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const token = query.trim().toLocaleLowerCase();
  const rows = [
    ...tasks.map(task => ({ project: false, title: task.title, meta: getTaskStatusLabel(task), key: task.taskId,
      text: [task.title,task.taskId,task.goal].join(' '), select: () => selectTask(task.taskId) })),
    ...projects.map(project => ({ project: true, title: project.title, meta: project.projectId, key: project.projectId,
      text: [project.title,project.projectId,...(project.tags ?? [])].join(' '), select: () => selectProject(project.projectId) })),
  ].filter(entry => entry.text.toLocaleLowerCase().includes(token));
  const current = Math.min(index, rows.length - 1);
  useEffect(() => {
    const node = dialog.current;
    if (node?.showModal) node.showModal();
    else node?.setAttribute('open', '');
    node?.querySelector('input')?.focus();
    return () => node?.close?.();
  }, []);
  useEffect(() => { document.getElementById(id + current)?.scrollIntoView?.({ block: 'nearest' }); }, [current, id]);
  return <dialog ref={dialog} className="quick-switch" aria-modal="true" aria-label="快速切换"
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="switch-inner">
      <label><Search size={17} /><input role="combobox" aria-label="搜索项目和当前项目事项"
        placeholder="搜索项目或当前项目里的事项" autoComplete="off" value={query}
        aria-controls={id} aria-expanded="true" aria-activedescendant={current >= 0 ? id + current : undefined}
        onChange={e => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') { e.preventDefault(); close(); }
          if (!rows.length) return;
          if (e.key === 'Enter') { e.preventDefault(); rows[current].select(); close(); }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault(); setIndex((current + rows.length + (e.key === 'ArrowDown' ? 1 : -1)) % rows.length);
          }
        }} /><button type="button" onClick={close} aria-label="关闭快速切换"><X size={16}/></button></label>
      <div className="switch-list" id={id} role="listbox" aria-label="匹配的项目与事项">
        {rows.map((item, i) => <button key={String(item.project) + item.key} type="button" tabIndex={-1}
          role="option" id={id + i} aria-selected={i === current} onClick={() => { item.select(); close(); }}>
          {item.project ? <Folder size={16} /> : <MessageSquare size={16} />}
          <span>{item.title}</span><small>{item.meta}</small>
        </button>)}
        {!rows.length && <p>没有找到，试试项目名、事项名或目标里的词。</p>}
      </div>
      <footer>↑ ↓ 选择　 回车打开　 Esc 取消</footer>
    </div>
  </dialog>;
}
