import { HubError } from './store.mjs';

const PAGE_SIZE = 50;
const HEARTBEAT_MS = 15_000;

// A browser limits simultaneous HTTP/1 connections to this origin. Each old
// console keeps two SSE streams open, so three tabs could block even /health.
// Reserve space for ordinary requests. Only subscriptions rotate, never jobs.
// Both event endpoints resume using the last acknowledged event id.
const browserStreams = new WeakMap();
const MAX_BROWSER_STREAMS = 4;
function reserveBrowserStream(req, signal, end) {
  if (req.httpVersionMajor !== 1 || !req.headers['sec-fetch-mode']) return () => {};
  let clients = browserStreams.get(signal);
  if (!clients) browserStreams.set(signal, clients = new Map());
  const key = JSON.stringify([req.socket.remoteAddress, req.headers['user-agent']]);
  let streams = clients.get(key);
  if (!streams) clients.set(key, streams = new Set());
  if (streams.size >= MAX_BROWSER_STREAMS) streams.values().next().value();
  streams.add(end);
  return () => {
    streams.delete(end);
    if (!streams.size) clients.delete(key);
  };
}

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
  return streamFrames(req, res, { cursor, type: 'timeline', signal, authorize,
    subscribe: listener => store.subscribeTimeline(projectId, taskId, listener),
    read: after => store.timeline(projectId, taskId, 'user', { after, limit: PAGE_SIZE }),
  });
}

export function streamOperatorNotices(req, res, store, signal, authorize = () => true) {
  const previous = requestCursor(req);
  return streamFrames(req, res, {
    cursor: previous ?? store.latestTimelineEventId(), baseline: previous === undefined,
    type: 'operator-notice', signal, authorize,
    subscribe: listener => store.subscribeOperatorNotices(listener),
    read: after => store.operatorNotices(after, PAGE_SIZE),
  });
}

function streamFrames(req, res, { cursor, baseline = false, type, signal, authorize, subscribe, read }) {
  if (signal.aborted) throw new HubError(503, 'HUB_CLOSING', 'Hub is shutting down');

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
  });
  res.flushHeaders();

  const release = reserveBrowserStream(req, signal, end);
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
    release();
    unsubscribe();
    clearInterval(heartbeat);
    res.off('drain', drain);
    signal.removeEventListener('abort', end);
  }

  function end() {
    if (disposed) return;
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
