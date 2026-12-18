import { useRef, useState } from 'react';
import { HubAdapterError } from '../api/hubAdapter';
import { getMemberProfile } from '../constants/members';
import type { WorkbenchApproval, WorkbenchApprovalDecision } from '../types/hub';

interface WorkbenchApprovalsPanelProps {
  approvals: WorkbenchApproval[];
  error: string | null;
  onRefresh: () => void;
  onDecide: (id: string, decision: WorkbenchApprovalDecision) => Promise<void>;
}

function wasUnconfirmed(error: unknown) {
  return error instanceof HubAdapterError &&
    (error.code === 'DISCONNECTED' || error.code === 'INVALID_RESPONSE' || (error.status ?? 0) >= 500);
}

interface ApprovalFailure {
  id: string;
  title: string;
  decision: WorkbenchApprovalDecision;
  message: string;
  retryable: boolean;
}

function approvalTitle(approval: WorkbenchApproval) {
  const actions = {
    list: '列出文件名', read: '读取内容', project_write: '修改项目文件',
    test: '运行测试', executor_handoff: '接手执行权限',
    terminal_command: '运行终端命令', browser_page: '在浏览器中查看网页', external_write: '写入工作区外的文件',
  };
  return approval.action ? actions[approval.action] : approval.title || approval.tool || '此项权限';
}

export function WorkbenchApprovalsPanel({ approvals, error, onRefresh, onDecide }: WorkbenchApprovalsPanelProps) {
  const busyRef = useRef(new Set<string>());
  const [busy, setBusy] = useState<string[]>([]);
  const [failures, setFailures] = useState<ApprovalFailure[]>([]);
  const [notice, setNotice] = useState('');

  async function decide(id: string, title: string, decision: WorkbenchApprovalDecision) {
    if (busyRef.current.has(id)) return;
    busyRef.current.add(id);
    setBusy([...busyRef.current]);
    setFailures(previous => previous.filter(failure => failure.id !== id));
    setNotice('');
    try {
      try { await onDecide(id, decision); } catch (cause) {
        if (!wasUnconfirmed(cause)) throw cause;
        await onDecide(id, decision);
      }
      const label = decision === 'allow_task' ? '已保存事项授权' : decision === 'allow_once' ? '已仅允许本次' : '已拒绝';
      setNotice(`${label} ${title}`);
    } catch (cause) {
      const retryable = wasUnconfirmed(cause);
      const message = retryable ? '暂未确认审批结果。' : cause instanceof Error ? cause.message : '暂时无法提交审批。';
      setFailures(previous => [...previous, { id, title, decision, message, retryable }]);
    } finally {
      busyRef.current.delete(id);
      setBusy([...busyRef.current]);
    }
  }

  return (
    <section className="arch-popover approvals-popover" id="workbench-approvals" aria-label="待处理权限审批">
      <div className="popover-title">待处理权限审批</div>
      {error && <p className="inline-alert inline-alert-error" role="alert">{error}{' '}
        <button type="button" className="subtle-button" onClick={onRefresh}>重新读取审批</button>
      </p>}
      {notice && <p className="popover-hint" role="status">{notice}</p>}
      {failures.map(({ id, title, message, decision, retryable }) => (
        <p className="inline-alert inline-alert-error" role="alert" key={id}>{title}。{message}{' '}
          {retryable && <button type="button" className="subtle-button" disabled={busy.includes(id)}
            onClick={() => void decide(id, title, decision)}>重新确认原决定</button>}
        </p>
      ))}
      {approvals.length === 0 && !error && <p className="popover-hint">暂无待处理审批。</p>}
      <ul className="approval-list">
        {approvals.map((approval) => {
          const title = approvalTitle(approval);
          const member = approval.member === 'gemini-edge' ? 'Gemini · 账号一' :
            approval.member === 'gemini-chrome' ? 'Gemini · 账号二' : getMemberProfile(approval.member).name;
          const singleOperation = approval.action === 'terminal_command' || approval.action === 'browser_page' || approval.action === 'external_write';
          const disabled = !!error || busy.includes(approval.id) || failures.some(failure => failure.id === approval.id && failure.retryable);
          return <li key={approval.id}>
            <strong>{approval.action ? `${member}想${title}` : `${member} · ${title}`}</strong>
            <p>{approval.projectTitle || approval.projectId} / {approval.taskTitle || approval.taskId}</p>
            {approval.scope && (singleOperation
              ? <pre className={`approval-operation${approval.action === 'external_write' ? ' approval-file-change' : ''}`}
                {...(approval.action === 'external_write' && { tabIndex: 0, role: 'region', 'aria-label': '外部文件路径、原 SHA256 和完整改动' })}>
                <code>{approval.scope}</code></pre>
              : <p className="approval-scope">范围 <code>{approval.scope}</code></p>)}
            {!approval.action && approval.tool && approval.tool !== approval.title && <p>工具 {approval.tool}</p>}
            {!approval.action && approval.option && <p>申请 {approval.option}</p>}
            {approval.reason && <p>{approval.reason}</p>}
            <p>截止 <time dateTime={approval.expiresAt}>{new Date(approval.expiresAt).toLocaleTimeString('zh-CN', { hour12: false })}</time></p>
            <div className="approval-actions">
              <button type="button" className="ink-button" disabled={disabled}
                onClick={() => void decide(approval.id, title, 'allow_once')}>{approval.action ? '仅允许一次' : '仅允许本次'}</button>
              {approval.rememberable && !singleOperation && <button type="button" className="subtle-button" disabled={disabled}
                onClick={() => void decide(approval.id, title, 'allow_task')}>本事项内记住</button>}
              <button type="button" className="subtle-button" disabled={disabled}
                onClick={() => void decide(approval.id, title, 'deny')}>拒绝</button>
            </div>
          </li>;
        })}
      </ul>
    </section>
  );
}
