import { useEffect, useMemo, useState } from 'react';
import type { WorkBuddyTask, WorkBuddyTaskApi } from '../api/workBuddyTask';

export function useWorkBuddyTask(api: WorkBuddyTaskApi | undefined, projectId: string | null, taskId: string | null, refresh: number) {
  const scope = useMemo(() => api && projectId && taskId ? { api, projectId, taskId } : null, [api, projectId, taskId]);
  const [result, setResult] = useState<{ scope: typeof scope; value: WorkBuddyTask } | null>(null);
  useEffect(() => {
    if (!scope) return;
    const current = scope;
    let controller: AbortController | undefined;
    let timer: number | undefined;
    let retryMs = 3000;
    function reload() {
      window.clearTimeout(timer);
      controller?.abort();
      const request = new AbortController();
      controller = request;
      current.api.load(current.projectId, current.taskId, request.signal).then(value => {
        if (request.signal.aborted) return;
        retryMs = 3000;
        setResult({ scope: current, value });
        if (value.deliveries.some(row => ['queued', 'leased', 'sending', 'awaiting_reply'].includes(row.state))) {
          timer = window.setTimeout(reload, 3000);
        }
      }).catch((error: unknown) => {
        if (request.signal.aborted) return;
        setResult(null);
        const status = (error as { status?: number } | null)?.status;
        if (status && status >= 400 && status < 500) return;
        timer = window.setTimeout(reload, retryMs);
        retryMs = Math.min(retryMs * 2, 60000);
      });
    }
    reload();
    window.addEventListener('focus', reload);
    window.addEventListener('workbuddy-pairing-changed', reload);
    return () => {
      controller?.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus', reload);
      window.removeEventListener('workbuddy-pairing-changed', reload);
    };
  }, [scope, refresh]);
  return scope && result?.scope === scope ? result.value : null;
}
