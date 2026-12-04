'use strict';

// The auto-save protocol, shared by the canvas (editing.js) and Quick notes
// (quicknotes.js). Each surface makes its own queue and keeps its own base, so
// edits to the same list from both in one tab merge on the server instead of
// one replacing the other in a shared queue.
//
// For each item: fields edited inside the debounce window go out together as
// one PATCH; a to-do edit carries `baseTasks`, the list as this surface last
// got it from the server, so the server can merge three ways; after a to-do
// save the server's list becomes the new base (or, while more edits are
// pending and the surface keeps its own copy, the list that save sent). A save
// that may work later goes back in the queue and is retried with backoff,
// sending each field's *current* value at that moment (never the failed one, so
// a retry can't undo a newer edit), unless the surface no longer holds the item
// (Quick notes drops a list as it deletes it): then the failed value, which no
// newer edit can have replaced, goes out with its base. After `retryDelay`
// gives up (null) the edit stays queued for the next edit or flush. A rejected
// save is not retried. An item counts as pending from its first edit until a
// save lands or is rejected, including while in flight. A flush also waits for
// the item's saves already in flight, so a caller that deletes the item or
// closes the surface acts only after its last save has landed.
//
// The server is reached through `send(id, body, keepalive)`, which resolves to
// the saved item, `null` (failed, worth retrying) or `false` (rejected): the
// app passes `api.patch`, tests pass an in-memory stand-in.

const clone = v => JSON.parse(JSON.stringify(v));
// Server-owned fields don't affect the display. Include the retired move keys
// so a reply can drop them from a task loaded from the offline cache.
const moveMetadata = ['moved', 'movedFrom', 'movedAt', 'movedBy', 'moveReason'];
const taskMetadata = ['statusAt', 'statusReason', ...moveMetadata];
const forSave = tasks =>
  tasks.map(task => {
    const fields = { ...task };
    for (const key of moveMetadata) delete fields[key];
    return fields;
  });
const taskFields = task =>
  Object.keys(task)
    .filter(key => !taskMetadata.includes(key))
    .sort()
    .map(key => [key, task[key]]);

export function adoptTaskMetadata(tasks, saved) {
  if (
    tasks.length !== saved.length ||
    tasks.some((task, i) => JSON.stringify(taskFields(task)) !== JSON.stringify(taskFields(saved[i])))
  ) {
    return false;
  }
  for (const [i, task] of tasks.entries()) {
    for (const key of taskMetadata) {
      if (key in saved[i]) task[key] = saved[i][key];
      else delete task[key];
    }
  }
  return true;
}

// Six tries, 2 s doubling to 60 s (about two minutes), then stop. The app
// passes api.js retryDelay, which is the same and also tells the user.
const defaultRetryDelay = n => (n <= 6 ? Math.min(60000, 1000 * 2 ** n) : null);

export function createSaveQueue({ send, delay, current, onSaved = () => {}, retryDelay = defaultRetryDelay }) {
  const pending = new Map(); // id -> fields waiting to go out
  const timers = new Map();
  const retries = new Map();
  const bases = new Map(); // id -> task list as last received
  const stale = new Map(); // id -> fields whose failed value must be re-read before sending
  const inflight = new Map(); // id -> saves sent and not yet answered
  const running = new Map(); // id -> saves started and not yet finished, answer handled

  const isPending = id => pending.has(id) || inflight.has(id);

  function refreshStale(id, patch) {
    for (const k of stale.get(id) || []) {
      const value = current(id, k);
      if (value !== undefined) patch[k] = value;
    }
    stale.delete(id);
  }

  function schedule(id, ms) {
    clearTimeout(timers.get(id));
    timers.set(
      id,
      setTimeout(() => flushOne(id), ms)
    );
  }

  // Start a save of the item's queued fields, if any. Resolves once every save
  // of the item started so far has finished, a debounced one included.
  function flushOne(id, keepalive = false) {
    if (pending.has(id)) {
      const saves = running.get(id) || new Set();
      const save = sendOne(id, keepalive).finally(() => {
        saves.delete(save);
        if (!saves.size) running.delete(id);
      });
      running.set(id, saves.add(save));
    }
    return Promise.all(running.get(id) || []);
  }

  function requeue(id, patch) {
    const newer = pending.has(id); // a newer edit keeps its own, sooner debounce
    const p = pending.get(id) || {};
    const keys = stale.get(id) || new Set();
    for (const k of Object.keys(patch)) if (!(k in p)) keys.add(k);
    pending.set(id, Object.assign({}, patch, p));
    stale.set(id, keys);
    const n = (retries.get(id) || 0) + 1;
    retries.set(id, n);
    const wait = retryDelay(n);
    if (!newer && wait !== null) schedule(id, wait);
  }

  async function sendOne(id, keepalive) {
    const patch = pending.get(id);
    pending.delete(id);
    clearTimeout(timers.get(id));
    timers.delete(id);
    refreshStale(id, patch);
    const body = { data: patch };
    // Move history belongs to the server; don't spend the keepalive budget on it.
    if (patch.tasks) {
      body.data = { ...patch, tasks: forSave(patch.tasks) };
      body.baseTasks = forSave(bases.get(id) || []);
    }
    const sentTasks = patch.tasks && clone(patch.tasks); // surfaces edit the list in place after this
    inflight.set(id, (inflight.get(id) || 0) + 1);
    let saved;
    try {
      saved = await send(id, body, keepalive);
    } finally {
      if (inflight.get(id) > 1) inflight.set(id, inflight.get(id) - 1);
      else inflight.delete(id);
    }
    if (saved === null) return requeue(id, patch);
    retries.delete(id);
    if (!saved) return;
    // The base is the list the surface's copy grew from. Only a to-do save moves it
    // (a title or label save must not make a stale list look like deletions): to
    // the merged list if the surface adopts it, or the list this save sent
    // while more edits are pending and the surface keeps its own copy.
    const adopted = onSaved(id, saved, patch) === true;
    if (patch.tasks && Array.isArray(saved.data?.tasks)) {
      bases.set(id, adopted || !isPending(id) ? clone(saved.data.tasks) : sentTasks);
    }
  }

  return {
    // Queue fields for an item and restart its debounce.
    edit(id, patch) {
      pending.set(id, Object.assign(pending.get(id) || {}, patch));
      schedule(id, delay);
    },
    // Remember an item's task list as the server sent it.
    track(id, tasks) {
      bases.set(id, clone(tasks || []));
    },
    // Send queued edits now and wait for them and any save already in flight:
    // one item, or every item when `id` is omitted.
    flush(id, { keepalive = false } = {}) {
      const ids = id === undefined ? [...new Set([...pending.keys(), ...running.keys()])] : [id];
      return Promise.all(ids.map(i => flushOne(i, keepalive)));
    },
    // Send an item's queued edits and wait for its saves: true once all landed.
    async landed(id) {
      await this.flush(id);
      return !isPending(id);
    },
    // Take an item's queued fields out of the queue, e.g. to send them in a
    // request of the caller's own.
    take(id) {
      clearTimeout(timers.get(id));
      timers.delete(id);
      const patch = pending.get(id);
      refreshStale(id, patch);
      pending.delete(id);
      return patch;
    },
    // Whether edits haven't landed yet (queued, retrying or in flight): for one
    // item, or any. While true, don't replace the surface's copy with the server's.
    pending(id) {
      if (id === undefined) return pending.size > 0 || inflight.size > 0;
      return isPending(id);
    },
  };
}
