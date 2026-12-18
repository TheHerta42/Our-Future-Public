import { useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronUp, Copy, MessagesSquare, RefreshCw } from 'lucide-react';
import type { HubDataAdapter } from '../api/hubAdapter';
import { ALL_ASSISTANTS, getMemberProfile, WORKFLOW_STAGES } from '../constants/members';
import type { TaskSessionReference } from '../types/hub';
import { MemberBadge } from './MemberBadge';
import './TaskSessions.css';

function sessionLabel(record: TaskSessionReference) {
  const stages = WORKFLOW_STAGES.filter(({ id }) => record.stages?.includes(id)).map(({ label }) => label);
  const title = record.roleName ? (record.coordinator ? '汇总 · ' : '') + record.roleName : stages.join(' / ') || '日常与共享';
  return title + ((record.generation ?? 1) > 1 ? ' · 续 ' + record.generation : '');
}

interface TaskSessionsProps {
  projectId: string;
  taskId: string;
  load: NonNullable<HubDataAdapter['getTaskSessions']>;
}

type SessionQuery =
  | { state: 'loading' }
  | { state: 'ready'; records: TaskSessionReference[] }
  | { state: 'error'; message: string };

export function TaskSessions({ projectId, taskId, load }: TaskSessionsProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState<SessionQuery>({ state: 'loading' });
  const [notice, setNotice] = useState('');
  const records = query.state === 'ready' ? query.records : [];
  const history = records.filter(row => row.currentRound === false);
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setQuery({ state: 'loading' });
    void load(projectId, taskId, { signal: controller.signal }).then(
      records => {
        if (!controller.signal.aborted) setQuery({ state: 'ready', records });
      },
      error => {
        if (!controller.signal.aborted) setQuery({ state: 'error',
          message: error instanceof Error ? error.message : '无法读取事项会话，请刷新后重试。' });
      },
    );
    return () => controller.abort();
  }, [open, projectId, taskId, load, revision]);

  const toggle = () => {
    if (!open) setQuery({ state: 'loading' });
    setNotice('');
    setShowHistory(false);
    setOpen(!open);
  };

  const copySessionId = async (record: TaskSessionReference) => {
    try {
      await navigator.clipboard.writeText(record.sessionId);
      setNotice(`${getMemberProfile(record.member).name}${record.stages?.length || record.roleName ? '·' + sessionLabel(record) : ''}的会话编号已复制`);
    } catch {
      setNotice('复制失败，可选中会话编号手动复制。');
    }
  };

  return (
    <section className="task-session-panel" aria-label="事项会话">
      <div className="task-session-toolbar">
        <button type="button" className="desk-inline-link" aria-expanded={open} aria-controls={panelId} onClick={toggle}>
          <MessagesSquare size={13} aria-hidden="true" />
          事项会话
          {open ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        </button>
        {open && (
          <button type="button" className="desk-inline-link" disabled={query.state === 'loading'}
            onClick={() => { setNotice(''); setRevision(value => value + 1); }}>
            <RefreshCw size={12} aria-hidden="true" />
            刷新会话
          </button>
        )}
      </div>
      <div id={panelId} hidden={!open}>
        {open && query.state === 'loading' && <div className="task-session-note" role="status">正在核对事项会话…</div>}
        {open && query.state === 'error' && <div className="task-session-note" role="alert">{query.message}</div>}
        {open && query.state === 'ready' && (
          <div className="task-session-scroll">
          <ul className="task-session-list">
            {ALL_ASSISTANTS.flatMap(member => {
              const matches = records.filter(item => item.member === member && (showHistory || item.currentRound !== false));
              const rows = matches.length ? matches : [undefined];
              return rows.map(record => (
                <li key={record?.sessionId ?? member} className="task-session-row">
                  <MemberBadge memberId={member} size="sm" showEngine />
                  {record ? (
                    <>
                      <span className="task-session-identity">
                        <strong className="task-session-role">
                          {record.currentRound === false && '历史 · '}{sessionLabel(record)}
                        </strong>
                        {record.contextPercent !== undefined &&
                          <span className="task-session-pressure" title="上次收到的客户端上下文占用读数">
                            上次占用 {record.contextPercent}%
                          </span>}
                        <code title={record.sessionId}>{record.sessionId}</code>
                        <time className="task-session-note" dateTime={record.createdAt}>
                          {new Date(record.createdAt).toLocaleString('zh-CN', { hour12: false })}
                        </time>
                        {!record.workspaceMatches && <span className="task-session-note">会话目录与当前项目不一致</span>}
                      </span>
                      <button type="button" className="desk-inline-link"
                        aria-label={`复制${getMemberProfile(member).name}${record.stages?.length || record.roleName ? '·' + sessionLabel(record) : ''}的会话编号`}
                        onClick={() => void copySessionId(record)}>
                        <Copy size={13} aria-hidden="true" />
                        复制编号
                      </button>
                    </>
                  ) : <span className="task-session-note">暂无已确认会话</span>}
                </li>
              ));
            })}
          </ul>
          {history.length > 0 && (
            <button type="button" className="desk-inline-link" aria-expanded={showHistory}
              onClick={() => setShowHistory(value => !value)}>
              {showHistory ? '收起历史会话' : `查看历史会话（${history.length}）`}
            </button>
          )}
          </div>
        )}
        {open && notice && <div className="task-session-note" role="status">{notice}</div>}
      </div>
    </section>
  );
}
