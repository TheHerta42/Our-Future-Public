import { HubError } from './store.mjs';

const PAGE_SIZE = 50;
const HEARTBEAT_MS = 15_000;

function requestCursor(req) {
  const raw = req.headers['last-event-id'] || new URL(req.url, 'http://localhost').searchParams.get('after');
  if (raw === null) return undefined;
  const cursor = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(cursor)) {
    throw new HubError(400, 'INVALID_EVENT_CURSOR', 'Use a valid timeline event ID');
  }
  return cursor;
}

export function streamTimeline(req, res, store, projectId, taskId, signal, authorize = () => true) {
  const cursor = requestCursor(req) ?? 0;
  store.requireTask(projectId, taskId, 'user');
  return streamFrames(res, { cursor, type: 'timeline', signal, authorize,
    subscribe: listener => store.subscribeTimeline(projectId, taskId, listener),
    read: after => store.timeline(projectId, taskId, 'user', { after, limit: PAGE_SIZE }),
  });
}

export function streamOperatorNotices(req, res, store, signal, authorize = () => true) {
  const previous = requestCursor(req);
  return streamFrames(res, {
    cursor: previous ?? store.latestTimelineEventId(), baseline: previous === undefined,
    type: 'operator-notice', signal, authorize,
    subscribe: listener => store.subscribeOperatorNotices(listener),
    read: after => store.operatorNotices(after, PAGE_SIZE),
  });
}

function streamFrames(res, { cursor, baseline = false, type, signal, authorize, subscribe, read }) {
  if (signal.aborted) throw new HubError(503, 'HUB_CLOSING', 'Hub is shutting down');

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
  });
  res.flushHeaders();

  let disposed = false;
  let backpressured = false;
  let scheduled = false;
  const unsubscribe = subscribe(schedule);
  const heartbeat = setInterval(() => {
    if (!authorize()) return end();
    if (!backpressured) write(': heartbeat\n\n');
  }, HEARTBEAT_MS);

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    clearInterval(heartbeat);
    res.off('drain', drain);
    signal.removeEventListener('abort', end);
  }

  function end() {
    dispose();
    res.end();
  }

  function write(frame) {
    backpressured = !res.write(frame);
    if (backpressured) res.once('drain', drain);
  }

  function drain() {
    backpressured = false;
    schedule();
  }

  function schedule() {
    if (disposed || scheduled || backpressured) return;
    scheduled = true;
    setImmediate(pump);
  }

  function pump() {
    scheduled = false;
    if (disposed || backpressured) return;
    try {
      if (!authorize()) return end();
      const events = read(cursor);
      for (const event of events) {
        cursor = Number(event.eventId);
        write(`id: ${event.eventId}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
        if (backpressured) return;
      }
      if (events.length === PAGE_SIZE) schedule();
    } catch (error) {
      dispose();
      res.destroy(error);
    }
  }

  res.once('close', dispose);
  signal.addEventListener('abort', end, { once: true });
  if (baseline) write(`id: ${cursor}\nevent: cursor\ndata: {}\n\n`);
  schedule();
}
