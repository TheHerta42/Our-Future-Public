// Shared local station primitives. No credentials or task content are stored here.
export const edition = '3.1.0';
export const desktopProviders = Object.freeze({ 'workbuddy-cn': 'workbuddy', 'workbuddy-ai': 'workbuddy-intl' });
export function laneFor(id) {
  return Object.hasOwn(desktopProviders, id) || id === 'workbuddy' || id === 'workbuddy-intl'
    ? 'workbuddy-desktop' : id;
}

// Cache only results from the current generation. Opening two model pickers at once
// must not open two processes or menus. A caller abort never cancels another caller.
export function createConnectionPool({ ttl = 4_000, clock = Date.now, capacity = 128 } = {}) {
  const slots = new Map(), lanes = new Map();
  function invalidate(key) {
    if (key === undefined) slots.clear();
    else slots.delete(key);
  }
  function read(key, load, { refresh = false, lifetime = ttl, lane, cache = () => true } = {}) {
    const prev = slots.get(key);
    if (prev?.pending) return prev.pending;
    if (!refresh && prev?.expires > clock()) return Promise.resolve(prev.value);
    const entry = {};
    const previous = lane && lanes.get(lane);
    const job = Promise.resolve(previous).then(() => load());
    if (lane) {
      const settled = job.catch(() => {}).finally(() => {
        if (lanes.get(lane) === settled) lanes.delete(lane);
      });
      lanes.set(lane, settled);
    }
    slots.set(key, entry);
    entry.pending = job.then(value => {
      if (slots.get(key) === entry && lifetime > 0 && cache(value)) {
        slots.set(key, { value, expires: clock() + lifetime });
        for (const [id, row] of slots) {
          if (slots.size <= capacity) break;
          if (!row.pending) slots.delete(id);
        }
      }
      return value;
    }).finally(() => { if (slots.get(key) === entry) slots.delete(key); });
    return entry.pending;
  }
  return { read, invalidate };
}

// A prepare operation may open a known client. It cannot send a task, choose an
// account, sign in or grant project permissions. Status reads never call open().
export function createConnectionManager({ inspect, open, ttl, clock } = {}) {
  const status = createConnectionPool({ttl, clock});
  const actions = createConnectionPool({ttl:0});
  const check = (id, options) => status.read(id, () => inspect(id), options);
  async function prepare(id, { isReady = result => result?.available === true, force = false } = {}) {
    return actions.read(id, async () => {
      const before = await check(id, {refresh:true});
      if (!force && isReady(before)) return { ...before, opened:false };
      const result = await open(id, before);
      status.invalidate(id);
      const after = await check(id, {refresh:true});
      return { ...after, opened: result?.opened === true || result?.launched === true };
    }, {lane: laneFor(id)});
  }
  return { check, prepare, invalidate:status.invalidate };
}

export function safeModelLabel(value) {
  if (typeof value !== 'string' || value.length > 140 || !value.trim()) return null;
  if (value.startsWith('[')) {
    try {
      const pair = JSON.parse(value);
      // Desktop providers may encode their internal account/profile identifier
      // in the first element. Only the model label may leave the service.
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
          typeof pair[1] !== 'string') return null;
      value = pair[1];
    } catch { return null; }
  }
  if (/^(?:sk[-_]|bearer |eyJ)|[\w-]{42,}/i.test(value)) return null;
  return /^[\p{L}\p{N}][\p{L}\p{N}_.+/ :()（）·\-]{0,95}$/u.test(value) ? value : null;
}

export function emptyCounts() {
  return {running:0, queued:0, waiting:0, review:0, failed:0, completed:0};
}
export function summarizeJobs(rows) {
  const totals = emptyCounts();
  for (const row of rows) if (Object.hasOwn(totals, row.state)) totals[row.state]++;
  return totals;
}
