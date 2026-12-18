import { useEffect, useRef, useState } from 'react';
import type { HubDataAdapter } from '../api/hubAdapter';
import type { WorkbenchApproval } from '../types/hub';
import { getDesktopBridge, sendDesktopNotification } from '../utils/desktopBridge';

const isBackground = () => document.hidden || !document.hasFocus();

export function useWorkbenchNotices(adapter: HubDataAdapter, projectId: string | null, taskId: string | null,
  approvals: WorkbenchApproval[] | null, refreshOffscreenTask: () => void, subscribe = true) {
  const [unsupported, setUnsupported] = useState<HubDataAdapter | null>(null);
  const selection = useRef({ projectId, taskId });
  useEffect(() => { selection.current = { projectId, taskId }; }, [projectId, taskId]);

  useEffect(() => {
    if (!subscribe || !adapter.watchOperatorNotices) return;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = adapter.watchOperatorNotices((notice) => {
      const current = selection.current;
      if (notice.projectId === current.projectId && notice.taskId !== current.taskId && refreshTimer === undefined) {
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          if (notice.projectId === selection.current.projectId) refreshOffscreenTask();
        }, 100);
      }
      if (!getDesktopBridge()?.notify) return;
      // Older Hubs encode tool blocks as "<tool> 受阻 · <reason>" without a status field.
      const toolBlock = notice.kind === 'needs_attention' && (notice.status === 'tool_blocked' ||
        (notice.status === undefined && /^.{1,100} 受阻 · /u.test(notice.summary)));
      const viewingTask = notice.projectId === current.projectId && notice.taskId === current.taskId && !isBackground();
      if (viewingTask && (notice.kind === 'done' || toolBlock)) return;
      const needsLogin = notice.kind === 'waiting_login';
      const nextAction = needsLogin ? '等待登录。点击返回处理。' : notice.kind === 'needs_attention'
        ? '需要你确认下一步。点击查看。' : '收到工作回执，点击查看。';
      void sendDesktopNotification({
        title: needsLogin ? 'Our Future · 需要登录授权' : `Our Future · ${notice.summary}`,
        body: `事项「${notice.taskTitle}」${nextAction}`,
        projectId: notice.projectId,
        taskId: notice.taskId,
      });
    }, () => setUnsupported(adapter));
    return () => {
      clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [adapter, refreshOffscreenTask, subscribe]);

  const approvalNotices = useRef({ adapter, announced: new Map<string, number>() });
  useEffect(() => {
    if (!getDesktopBridge()?.notify || !approvals) return;
    if (approvalNotices.current.adapter !== adapter) approvalNotices.current = { adapter, announced: new Map() };
    const announce = () => {
      if (!isBackground()) return;
      const announced = approvalNotices.current.announced;
      const now = Date.now();
      for (const [id, expiresAt] of announced) {
        if (expiresAt <= now) announced.delete(id);
      }
      const pending: WorkbenchApproval[] = [];
      for (const approval of approvals) {
        const expiresAt = Date.parse(approval.expiresAt);
        if (announced.has(approval.id) || !(expiresAt > now)) continue;
        announced.set(approval.id, expiresAt);
        pending.push(approval);
      }
      const [first] = pending;
      if (!first) return;
      void sendDesktopNotification({
        title: 'Our Future · 有权限审批待处理',
        body: pending.length === 1 ? '一项协作操作正在等待确认。点击查看审批。'
          : `${pending.length} 项协作操作正在等待确认。点击查看审批。`,
        projectId: first.projectId,
        taskId: first.taskId,
        openApprovals: true,
      });
    };
    announce();
    window.addEventListener('blur', announce);
    document.addEventListener('visibilitychange', announce);
    return () => {
      window.removeEventListener('blur', announce);
      document.removeEventListener('visibilitychange', announce);
    };
  }, [adapter, approvals]);

  return Boolean(adapter.watchOperatorNotices && unsupported !== adapter);
}
