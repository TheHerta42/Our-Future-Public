import type { InboxEntrySummary } from '../types/hub';

const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parseTimestamp(value?: string) {
  if (!value) return Number.NaN;
  // Early fixtures only recorded a local clock time. Keep those values as displayed.
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  return clock ? (+clock[1] * 3600 + +clock[2] * 60 + +(clock[3] || 0)) * 1000 : Date.parse(value);
}

export function formatInboxTime(value: string) {
  if (!value || !/^\d{4}-\d\d-\d\d/.test(value)) return value;
  const time = Date.parse(value);
  return Number.isFinite(time) ? beijingTime.format(time) : value;
}

export function latestInboxFirst(a: InboxEntrySummary, b: InboxEntrySummary) {
  const arrival = (entry: InboxEntrySummary) => {
    const submitted = parseTimestamp(entry.submittedAt);
    return Number.isFinite(submitted) ? submitted : parseTimestamp(entry.createdAt);
  };
  const left = arrival(a), right = arrival(b);
  if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1;
  if (Number.isFinite(left) && left !== right) return right - left;
  // Sequence numbers are local to each assistant. Never use them across mailboxes.
  return a.handoffId < b.handoffId ? -1 : a.handoffId > b.handoffId ? 1 : 0;
}
