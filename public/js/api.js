'use strict';

import { toast } from './util.js';
import { connectionEpoch, readJSON, setOffline, setOnline } from './connection.js';

const json = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// Writes must never fail silently: a failed save says so instead of pretending
// the edit landed. Resolves to the server's item; null when it may work if
// retried (offline, timeout, rate limit, server error); false when the server
// rejected it (any other 4xx, e.g. the card was deleted elsewhere).
const RETRYABLE = new Set([408, 429]);
async function write(url, init, { queued = false } = {}) {
  const epoch = connectionEpoch();
  try {
    const r = await fetch(url, init);
    if (r.ok) {
      const cutoff = connectionEpoch();
      const result = await r.json();
      setOnline(epoch, cutoff);
      return result;
    }
    if (r.status < 500 && !RETRYABLE.has(r.status)) {
      toast('Could not save — the server rejected the change');
      return false;
    }
  } catch {
    /* unreachable or invalid response: reported below */
  }
  setOffline(epoch);
  if (!queued) toast('Could not confirm the change was saved');
  return null;
}

export const retryDelay = n => (n <= 6 ? Math.min(60000, 1000 * 2 ** n) : null);

// Browsers refuse keepalive requests once the bodies in flight together pass
// 64 KB (in bytes), so a save asks for keepalive only while it fits under that;
// a big one goes out as a normal request.
const KEEPALIVE_MAX = 60000;
const utf8 = new TextEncoder();
let keepaliveBytes = 0;

function normalizeReadTasks(data) {
  if (!Array.isArray(data.tasks)) return;
  data.tasks = data.tasks.map(task => {
    if (!task || typeof task !== 'object') return task;
    if (!('done' in task || 'stale' in task)) {
      return 'status' in task && !['open', 'done', 'stale'].includes(task.status) ? { ...task, status: 'open' } : task;
    }
    const out = { ...task, status: task.done ? 'done' : 'open' };
    delete out.done;
    delete out.stale;
    if (task.done) out.statusAt = null;
    return out;
  });
}

// Thin wrappers over the JSON endpoints exposed by the Node backend.
export const api = {
  root() {
    return readJSON('/api/root');
  },
  async canvas(id, options) {
    const view = await readJSON('/api/canvas/' + id, options);
    for (const item of view.items || []) if (item.type === 'todo') normalizeReadTasks(item.data);
    return view;
  },
  // Never throws: a failed search just shows no results.
  async search(q) {
    try {
      return (await readJSON('/api/search?q=' + encodeURIComponent(q))).results || [];
    } catch {
      return [];
    }
  },
  async todos() {
    const view = await readJSON('/api/todos', { requireOk: true, deferCache: true });
    if (!Array.isArray(view?.lists)) return null;
    for (const list of view.lists) normalizeReadTasks(list);
    return view;
  },
  patchCanvas(id, body) {
    return write('/api/canvas/' + id, json('PATCH', body));
  },
  create(body) {
    return write('/api/item', json('POST', body));
  },
  // `keepalive` lets a save started while the page is closing still reach the server.
  patch(id, body, keepalive) {
    const options = { queued: keepalive !== undefined };
    const init = json('PATCH', body);
    const size = keepalive ? utf8.encode(init.body).length : 0;
    init.keepalive = !!keepalive && keepaliveBytes + size < KEEPALIVE_MAX;
    if (!init.keepalive) return write('/api/item/' + id, init, options);
    keepaliveBytes += size;
    return write('/api/item/' + id, init, options).finally(() => (keepaliveBytes -= size));
  },
  patchMany(updates) {
    return write('/api/items', json('PATCH', { updates }));
  },
  remove(id) {
    return write('/api/item/' + id, { method: 'DELETE' });
  },
  restore(id) {
    return write('/api/item/' + id + '/restore', { method: 'POST' });
  },
  copy(id, to) {
    return write('/api/item/' + id + '/copy', json('POST', to));
  },
  // Several cards in one request ({ canvasId, items: [{ id, x, y }] }), so lines
  // between them travel too. Resolves { items } in request order.
  copyItems(body) {
    return write('/api/items/copy', json('POST', body));
  },
  moveItems(body) {
    return write('/api/items/move', json('POST', body));
  },
  // null when the server can't be reached or errors.
  async trash() {
    try {
      return await readJSON('/api/trash', { requireOk: true, deferCache: true });
    } catch {
      return null;
    }
  },
  emptyTrash() {
    return write('/api/trash', { method: 'DELETE' });
  },
  async upload(file) {
    const fd = new FormData();
    fd.append('file', file);
    const epoch = connectionEpoch();
    const r = await fetch('/api/upload', { method: 'POST', body: fd });
    const cutoff = connectionEpoch();
    const result = await r.json();
    if (r.ok) setOnline(epoch, cutoff);
    return result;
  },
};
