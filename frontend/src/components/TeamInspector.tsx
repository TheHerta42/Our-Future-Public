import { useEffect, useState } from 'react';
import { ChevronDown, CircleAlert, FileText, FolderOpen, RefreshCw, ShieldCheck } from 'lucide-react';
import { getMemberProfile } from '../constants/members';
import type { TeamItem, TeamMember, TeamPanelProps, TeamReadiness, TeamTurn } from '../types/team';
import { traceRows } from './TeamPlan';

interface Result { scope: string; view?: TeamReadiness; problem?: string }

// Only inspect the selected assistants. Never authorize, start or rebind a project here.
export function useTeamCheck(ui: TeamPanelProps, members: TeamMember[], readOnly: TeamMember[]) {
  const { check, projectDirectory, task: { projectId, taskId, currentVersion } } = ui;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<Result>();
  const list = [...new Set(members)].sort().join(',');
  const enabled = !!list && !!check && !ui.demo;
  const scope = JSON.stringify([projectId, taskId, currentVersion, projectDirectory, list, retry]);
  useEffect(() => {
    if (!enabled || !check) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void check(projectId, taskId, list.split(',') as TeamMember[], controller.signal).then(view => {
        if (controller.signal.aborted) return;
        const problem = view.inputVersion !== currentVersion ? '事项已更新，请刷新后再核对分工。'
          : projectDirectory && view.directory !== projectDirectory ? '项目目录已变更，请重新核对关联后再发送。' : '';
        setResult({ scope, view, problem });
      }, cause => {
        if (!controller.signal.aborted) setResult({ scope, problem: cause instanceof Error ? cause.message : '未能核对助手，请重试。' });
      });
    }, 100);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [enabled, check, list, scope, projectId, taskId, currentVersion]);
  const active = enabled && result?.scope === scope ? result : undefined;
  const checks = active?.view?.checks ?? [];
  const failed = checks.filter(row => !row.ready || (readOnly.includes(row.member) && !row.supportsReadOnly));
  const pending = enabled && !active;
  const problem = active?.problem || failed.map(row => getMemberProfile(row.member).name + ' · ' +
    (row.detail || (!row.supportsReadOnly ? '不支持只读协作，请更换助手。' : '请检查项目关联。'))).join(' ');
  return {
    enabled, pending, problem, retry: () => setRetry(n => n + 1), checks,
    directory: active?.view?.directory,
    blocked: (targets: TeamMember[]) => enabled && (pending || !!active?.problem ||
      targets.some(id => failed.some(row => row.member === id) || !checks.some(row => row.member === id))),
  };
}

export function TeamInspector({ path, status, onConnect, readOnly, discussion }: {
  discussion?: boolean;
  path?: string; status: ReturnType<typeof useTeamCheck>; onConnect?: () => void; readOnly: boolean;
}) {
  const { enabled, pending, problem, directory, checks } = status;
  const project = path || directory;
  const count = checks.filter(row => row.ready).length;
  if (!project && !enabled) return null;
  return <div className="team-inspection">
    <div className="team-directory">
      <FolderOpen size={15} aria-hidden />
      <span>当前项目</span>
      <bdi dir="ltr" title={project || undefined}>{project || '未绑定目录'}</bdi>
      {enabled && <button type="button" className={'team-check' + (problem ? ' has-issue' : '')}
        aria-label="重新检查项目关联" onClick={status.retry} disabled={pending}
        title={checks.map(row => getMemberProfile(row.member).name + ' · ' + (row.ready ? '检查通过' : row.detail)).join('\n') || '重新检查项目关联'}>
        {problem ? <CircleAlert size={14} /> : <ShieldCheck size={14} />}
        <span>{pending ? '正在核对' : problem ? '待核对' : count + ' 位助手已就绪'}{!problem && !pending && readOnly && (discussion ? ' · 讨论只读' : ' · 只读')}</span>
        <RefreshCw size={12} className={pending ? 'is-checking' : ''} />
      </button>}
    </div>
    {problem && <div className="team-check-error" role="status">
      <span>{problem}</span>
      {onConnect && <button type="button" onClick={onConnect} className="team-text">检查关联</button>}
    </div>}
  </div>;
}

export function TeamTraceDetails({ item }: { item: TeamItem | TeamTurn }) {
  const rows = traceRows(item);
  if (!rows.length) return null;
  return <details className="team-trace">
    <summary><ChevronDown size={14} />执行记录
      {item.claimCount !== undefined && <span>领取 {item.claimCount} 次</span>}
      {item.receiptId && <span>已有回执</span>}
    </summary>
    <dl>{rows.map(([title, value]) => <div key={title}><dt>{title}</dt><dd>{value.endsWith('Z') && /时间|领取/.test(title)
      ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : value}</dd></div>)}</dl>
  </details>;
}

export function TeamEvidence({ item, onOpen }: { item: TeamItem; onOpen?: TeamPanelProps['onOpenEvidence'] }) {
  if (!item.evidenceIds?.length) return null;
  return <div className="team-evidence">
    {item.evidenceIds.map((id,index) => {
      const ref = item.evidence?.find(record => record.id === id);
      return <div key={id}>
      {onOpen && ref?.accessStatus === 'authorized' ? <button type="button" title={ref.name} className="subtle-button"
        onClick={() => onOpen(ref)}><FileText size={14} />查看证据 {index + 1}</button> : <span>证据编号</span>}
      <code>{id}</code>
    </div>; })}
  </div>;
}
