import type { TaskSummary } from '../types/hub';

export type TeamLink = { projectId: string; taskId: string; currentVersion: string; batchId?: string };

function localPage(href: string) {
  try {
    const url = new URL(href);
    if (url.protocol === 'http:' && ['127.0.0.1','localhost'].includes(url.hostname) && !url.username && !url.password) return url;
  } catch { /* Invalid navigation hints should not prevent startup. */ }
}

export function teamLink(href: string, task: Pick<TaskSummary,'projectId'|'taskId'|'currentVersion'>, batchId?: string) {
  const base = localPage(href);
  if (!base) return;
  const link = new URL('/?source=hub', base.origin);
  link.hash = new URLSearchParams({team:'1', project:task.projectId, task:task.taskId, version:task.currentVersion,
    ...(batchId && {batch:batchId})}).toString();
  return readTeamLink(link.href) ? link.href : undefined;
}

// The fragment is a local navigation hint, with no endpoint or action parameters.
export function readTeamLink(href: string): TeamLink | undefined {
  const url = localPage(href);
  if (!url || url.pathname !== '/' || url.search !== '?source=hub') return;
  const args = new URLSearchParams(url.hash.slice(1));
  const names = ['team','project','task','version','batch'];
  if (args.get('team') !== '1' || [...args.keys()].some(key => !names.includes(key) || args.getAll(key).length !== 1)) return;
  const projectId = args.get('project'), taskId = args.get('task'), currentVersion = args.get('version'), batchId = args.get('batch');
  if (!projectId || !taskId || !currentVersion || [projectId,taskId,currentVersion].some(value=> !/^[a-zA-Z0-9_.-]{1,128}$/.test(value))) return;
  if (batchId !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(batchId)) return;
  return {projectId,taskId,currentVersion,...(batchId && {batchId})};
}
