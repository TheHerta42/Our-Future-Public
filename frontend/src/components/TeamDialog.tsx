import { useCallback, useEffect, useRef, useState } from 'react';
import type { TeamApi } from '../api/team';
import type { TeamAction, TeamPanelProps, TeamPlan, TeamView, TeamPlanningAction } from '../types/team';
import { TeamPanel } from './TeamPanel';
import { deliveryEnded } from '../types/team';

type DialogProps = Pick<TeamPanelProps, 'task' | 'onClose' | 'members' | 'runnableMembers' | 'loadModels' | 'launchBlocked' | 'projectDirectory' | 'onOpenEvidence' | 'onCheckConnections' | 'linkBase' | 'initialBatchId' | 'bridges' | 'onOpenDelegation' | 'projectDraft' | 'onWorkflowProgress'> & {
  api?: TeamApi;
  createRequestId: () => string;
  onChanged: () => void;
};

function message(error: unknown) {
  return error instanceof Error ? error.message : '无法连接本机工作台，请稍后重试。';
}

/** The parent keys this dialog by connection, project, task and input version. */
export function TeamDialog({ api, createRequestId, onChanged, ...props }: DialogProps) {
  const { projectId, taskId, currentVersion } = props.task;
  const [data, setData] = useState<TeamView | undefined>(api ? undefined : { plan: null, batches: [] });
  const [loadError, setLoadError] = useState<string>();
  const [submitError, setSubmitError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const reading = useRef<AbortController | null>(null);
  const writing = useRef<AbortController | null>(null);
  const pending = useRef<{ signature: string; requestId: string } | null>(null);
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!data) return;
    const turn = data.turns?.at(-1);
    const batch = data.batches[0];
    const status = JSON.stringify([turn?.id, turn?.status, turn?.delivery?.status, turn?.delivery?.received,
      turn?.delivery?.step, batch?.id, batch?.status, batch?.items.map(item => item.receiptId)]);
    if (lastStatus.current !== undefined && status !== lastStatus.current) onChanged();
    lastStatus.current = status;
  }, [data, onChanged]);
  const refresh = useCallback(async () => {
    if (!api || writing.current || reading.current) return;
    const controller = new AbortController();
    reading.current = controller;
    try {
      const view = await api.load(projectId, taskId, controller.signal);
      if (!controller.signal.aborted) {
        setData(view);
        setLoadError(undefined);
      }
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(message(error));
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, [api, projectId, taskId]);

  useEffect(() => {
    void refresh();
    return () => {
      reading.current?.abort();
      reading.current = null;
      writing.current?.abort();
      writing.current = null;
    };
  }, [refresh]);

  const pendingBatch = data?.batches.find(batch => batch.inputVersion === currentVersion
    && (batch.status === 'active' || batch.status === 'attention'));
  const latest = data?.turns?.at(-1);
  const waiting = latest && (!['completed','cancelled','superseded','failed'].includes(latest.status) ||
    (latest.delivery && !deliveryEnded(latest.delivery)));
  const interval = pendingBatch || waiting ? 2500 : 12000;
  const ready = !!data;
  useEffect(() => {
    if (!api || !ready) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, interval);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, api, ready, interval]);

  useEffect(() => {
    if (ready) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [props.onClose, ready]);

  const launchBlocked = props.launchBlocked ?? (pendingBatch
    ? '此事项已有未结束的专业协作，请先查看本轮进度。' : undefined);

  function submit(action: TeamAction, plan: TeamPlan, roleIds?: string[], turnId?: string, directory?: string | null) {
    return write({action, plan, ...(action === 'launch' && roleIds && {roleIds}), ...(turnId && {turnId})}, directory);
  }

  async function write(command: TeamPlanningAction | {action: TeamAction; plan: TeamPlan; roleIds?: string[]; turnId?: string}, directory?: string | null) {
    if (!api || writing.current) throw new Error('当前无法提交，请稍后重试。');
    if (command.action !== 'save' && command.action !== 'closeFailed' && launchBlocked) throw new Error(launchBlocked);
    const dispatch = command.action !== 'save' && command.action !== 'closeFailed';
    if (dispatch && api.check && directory === undefined) throw new Error('请先核对当前项目关联。');
    const payload = { ...command, expectedVersion: currentVersion, ...(dispatch && directory !== undefined && {expectedDirectory: directory}) };
    const signature = JSON.stringify(payload);
    // Keep the ID when the POST succeeded locally but its acknowledgement was lost.
    if (pending.current?.signature !== signature) pending.current = { signature, requestId: createRequestId() };
    const request = { ...payload, requestId: pending.current.requestId };
    const controller = new AbortController();
    writing.current = controller;
    reading.current?.abort();
    reading.current = null;
    setBusy(true);
    setSubmitError(undefined);
    setLoadError(undefined);
    try {
      const view = await api.submit(projectId, taskId, request, controller.signal);
      if (!controller.signal.aborted) {
        pending.current = null;
        lastStatus.current = undefined;
        setData(view);
        onChanged();
      }
    } catch (error) {
      if (!controller.signal.aborted) setSubmitError(message(error).includes('请选择保存分工或发起专业协作')
        ? '本机服务还是旧版。请保存输入，等任务结束后从托盘选择「重启主服务」。此次没有派发。'
        : message(error));
      throw error;
    } finally {
      if (writing.current === controller) {
        writing.current = null;
        setBusy(false);
      }
    }
  }
  if (!data) return (
    <div className="modal-backdrop">
      <section className="arch-modal" role="dialog" aria-modal="true" aria-label="专业协作">
        <div className="modal-body">
          <strong>专业协作</strong>
          {loadError ? <p role="alert">{loadError}</p> : <p role="status">正在读取职位和交付记录…</p>}
          <div className="modal-footer-actions">
            <button type="button" className="subtle-button" onClick={props.onClose}>关闭</button>
            {loadError && <button type="button" className="ink-button" onClick={() => void refresh()}>重试加载</button>}
          </div>
        </div>
      </section>
    </div>
  );
  return <TeamPanel {...props} data={data} check={api?.check} rosters={api?.rosters} busy={busy} error={submitError ?? loadError}
    demo={!api} launchBlocked={launchBlocked} onSubmit={submit} onPlanning={write}
    onRefresh={() => { setSubmitError(undefined); void refresh(); }} />;
}
