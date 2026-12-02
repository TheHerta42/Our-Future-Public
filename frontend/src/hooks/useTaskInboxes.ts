import { useEffect, useMemo, useState } from 'react';
import type { HubDataAdapter } from '../api/hubAdapter';
import type { InboxEntrySummary, MemberId, ProjectSummary } from '../types/hub';

interface InboxScope {
  adapter: HubDataAdapter;
  projectId: string;
  taskId: string;
}

interface Mailbox {
  entries: InboxEntrySummary[] | null;
  error: string | null;
}

const emptyMailbox: Mailbox = { entries: [], error: null };
const pendingMailbox: Mailbox = { entries: null, error: null };

function useMailbox(scope: InboxScope | null, member: MemberId, enabled: boolean, refresh: number): Mailbox {
  const [snapshot, setSnapshot] = useState<(Mailbox & { scope: InboxScope }) | null>(null);

  useEffect(() => {
    if (!scope || !enabled) {
      setSnapshot(null);
      return;
    }
    const requestScope = scope;
    const { adapter, projectId, taskId } = requestScope;
    const controller = new AbortController();
    const options = { taskId, signal: controller.signal };

    async function load() {
      try {
        const list = member === 'user'
          ? await adapter.listOperatorInbox?.(projectId, options) ?? []
          : await adapter.listMemberInbox(projectId, member, options);
        if (controller.signal.aborted) return;
        const entries = list.filter(entry =>
          entry.projectId === projectId && entry.taskId === taskId && entry.recipient === member,
        ).sort((a, b) => a.sequence - b.sequence);
        setSnapshot({ scope: requestScope, entries, error: null });
      } catch (error) {
        if (controller.signal.aborted) return;
        setSnapshot({
          scope: requestScope,
          entries: null,
          error: error instanceof Error ? error.message : '读取事项收件箱失败。',
        });
      }
    }

    void load();
    return () => controller.abort();
  }, [scope, member, enabled, refresh]);

  if (!scope || !enabled) return emptyMailbox;
  return snapshot?.scope === scope ? snapshot : pendingMailbox;
}

export function useTaskInboxes(
  adapter: HubDataAdapter, project: ProjectSummary | null, taskId: string | null, refresh: number,
) {
  const projectId = project?.projectId;
  const scope = useMemo(() => projectId && taskId ? { adapter, projectId, taskId } : null, [adapter, projectId, taskId]);
  const user = useMailbox(scope, 'user', true, refresh);
  const codex = useMailbox(scope, 'codex', Boolean(project?.activeMembers.includes('codex')), refresh);
  const antigravity = useMailbox(scope, 'antigravity', Boolean(project?.activeMembers.includes('antigravity')), refresh);
  const deepseek = useMailbox(scope, 'deepseek', Boolean(project?.activeMembers.includes('deepseek')), refresh);

  const counts = {
    user: user.entries?.length ?? null,
    codex: codex.entries?.length ?? null,
    antigravity: antigravity.entries?.length ?? null,
    deepseek: deepseek.entries?.length ?? null,
  };
  const values = Object.values(counts);
  const total = values.every(value => value !== null) ? values.reduce((sum, count) => sum + count, 0) : null;
  return { mailboxes: { user, codex, antigravity, deepseek }, counts, total };
}
