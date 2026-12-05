// The full-screen /focus page (next-phases M2.2), its own entry point: it never
// imports main.js. Two modes, picked by the URL hash:
//
//   Three (default)  the top three of the focus order, one size, each with its
//                    own done ring (like the 3 Things Pebble app's buttons).
//                    Press and hold it: the ring charges, floods green, the
//                    task is saved as done, fades, and the next one slides in.
//                    A quick tap only shows a hint. "N in queue" sits in the
//                    controls.
//   List (#list)     every ranked task with its list and board. Drag a row by
//                    its grip (mouse or touch), or Alt+↑/↓, to reorder; that
//                    saves placements (focusOrder). Reset clears them.
//
// The order itself comes from the server (focus.js), so the page, the task API
// and the digest never disagree. No polling: it refetches when the window
// becomes visible again and from the refresh control.

import { connectionEpoch, readJSON, setOnline } from './connection.js';
import { attachFocusDrag } from './focusdrag.js';
import { focusHolds, renderFocusRings, ringKey } from './focusrings.js';
import { dueLabel, isFixed, placementAfterDrop } from './focusorder.js';

const HOLD_MS = 900; // the ring's charge; focus.css reads it as --hold
const TAP_MS = 300; // let go sooner than this and it was a tap: show the hint
const CHEER_MS = 700; // green flood, check and pulse (focus.css .task.charged)
const FADE_MS = 450; // focus.css .task.done
const ORDER_REJECTED = "Couldn't save the new order. Try again.";
const DONE_REJECTED = "Couldn't mark it done. Try again.";

const TAB =
  '<svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><circle class="track" cx="50" cy="50" r="46" /><circle class="charge" cx="50" cy="50" r="46" pathLength="100" /></svg>' +
  '<svg class="check" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5 10-11" pathLength="1" /></svg>';

const $ = sel => document.querySelector(sel);
const threeEl = $('#three');
const listEl = $('#list');
const emptyEl = $('#empty');
const doneErrorsEl = $('#done-errors');
const resetBtn = $('#reset');
const queueEl = $('#queue');

let tasks = [];
let tasksTruncated = false;
let failedLoad = null;
let orderRefreshFailed = false;
let listRequest = 0;
let lastListSuccess = 0;
let appliedListRequest = 0;
const saving = new Map();
const holds = focusHolds({
  holdMs: HOLD_MS,
  tapMs: TAP_MS,
  onFinish: finish,
  onEnd: refreshAfterOverlappingWrites,
  canFinish: id => !saving.has(id),
});
const doneFailures = new Map();
let writingDone = 0;
const orderWrites = new Set();
let orderBatch = 0;
let committedOrder = { committedAt: 0, batch: 0 };
let acceptedOrderBatch = 0;
let rejectedOrder = { batch: -1, request: 0 };
let recoveringOrder = null;
let reconcileOrder = false;
let reconciliationRequest = 0;
let deferredList = null;
let deferredRingOrder = false;

const mode = () => (location.hash === '#list' ? 'list' : 'three');
const hasUnconfirmedOrder = () => [...orderWrites].some(write => !write.committedAt);
const busyForReconciliation = () => saving.size || hasUnconfirmedOrder() || holds.size() || isDragging();
const orderCovered = write => write.committedAt > 0 && write.committedAt <= appliedListRequest;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function renderMessage() {
  let text = tasks.length ? '' : 'Nothing to do. New tasks from the board show up here.';
  if (failedLoad) text = "Can't reach the board. Use refresh to try again.";
  if (orderRefreshFailed) text = "Couldn't refresh the saved order. Use Refresh to try again.";
  if (rejectedOrder.batch >= 0) text = failedLoad || orderRefreshFailed ? `${ORDER_REJECTED} ${text}` : ORDER_REJECTED;
  emptyEl.textContent = text;
  emptyEl.hidden = !text;
  document.body.toggleAttribute('data-focus-load-failed', failedLoad || orderRefreshFailed);
}

function showOrderRejection(batch) {
  if (batch < Math.max(acceptedOrderBatch, rejectedOrder.batch)) return;
  rejectedOrder = { batch, request: listRequest };
  renderMessage();
}

function showOrderRefreshFailure() {
  orderRefreshFailed = true;
  renderMessage();
}

function currentDoneRow(row) {
  const matches = tasks.filter(task => task.id === row.id);
  const exact = matches.find(task => task.listId === row.listId);
  if (exact) return exact;
  const moves = matches.filter(
    task => Number.isFinite(task.movedAt) && task.movedAt > (row.movedAt ?? 0) && task.createdAt === row.createdAt
  );
  const direct = moves.filter(task => task.movedFrom === row.listId);
  if (direct.length === 1) return direct[0];
  // When only the most recent hop is known, keep the warning named, not on a guessed row.
  if (tasksTruncated || moves.length) return row;
}

function showList(view, request, { batch, reconciling = false }) {
  if (!Array.isArray(view?.tasks)) throw new Error('Focus is unavailable');
  if (request < lastListSuccess || (reconciling && request !== reconciliationRequest)) return;
  if (reconciling && busyForReconciliation()) {
    deferredList = { view, request, batch };
    return;
  }
  lastListSuccess = request;
  if (request >= reconciliationRequest) reconciliationRequest = 0;
  if (!reconciliationRequest) deferredList = null;
  tasks = view.tasks;
  tasksTruncated = view.counts?.open > tasks.length;
  for (const [id, row] of saving) {
    if (row) saving.set(id, currentDoneRow(row) ?? row);
  }
  const failed = [...doneFailures.values()];
  doneFailures.clear();
  for (const { row, request: rejectedAt } of failed) {
    const task = currentDoneRow(row) ?? (request <= rejectedAt ? row : null);
    if (task) doneFailures.set(ringKey(task), { row: task, request: rejectedAt });
  }
  appliedListRequest = request;
  for (const write of orderWrites) if (orderCovered(write)) orderWrites.delete(write);
  if (recoveringOrder && orderCovered(recoveringOrder)) recoveringOrder = null;
  if (orderCovered(committedOrder)) orderRefreshFailed = false;
  if (request > (failedLoad ?? 0)) failedLoad = 0;
  acceptedOrderBatch = Math.max(acceptedOrderBatch, batch);
  // Genuine rejections still outlive reads started before the feedback.
  if (batch > rejectedOrder.batch || (!reconciling && request > rejectedOrder.request)) rejectedOrder.batch = -1;
  render();
}

const hasOrderRecovery = () => reconcileOrder || reconciliationRequest || recoveringOrder;

async function load({ reconciling = false, manual = false, visibility = false } = {}) {
  if (holds.size() || saving.size) return;
  const request = ++listRequest;
  // A read can supersede the body of an order already confirmed at its headers.
  const batch = reconciling ? orderBatch : committedOrder.batch;
  const recovering = hasOrderRecovery();
  const preserveList = recovering || committedOrder.committedAt > appliedListRequest;
  const orderedVisibility = visibility && !recovering && (!preserveList || !committedOrder.unordered);
  if (reconciling) reconciliationRequest = request;
  try {
    showList(await readJSON('/api/focus?limit=all', { requireOk: true }), request, { batch, reconciling });
  } catch {
    const visibilityRetry = orderedVisibility && !hasOrderRecovery() && request >= committedOrder.committedAt;
    const cutoff = manual || visibilityRetry ? appliedListRequest : lastListSuccess;
    if (request < cutoff || (reconciling && request !== reconciliationRequest)) return;
    const recoveryNeedsSnapshot = reconciling && (recoveringOrder || committedOrder.committedAt < lastListSuccess);
    if (request >= lastListSuccess && committedOrder.committedAt > appliedListRequest) {
      if (committedOrder.unordered || recoveryNeedsSnapshot) showOrderRefreshFailure();
    }
    if (reconciling) {
      reconciliationRequest = 0;
      recoveringOrder = null;
      return;
    }
    if (!manual && !visibilityRetry && failedLoad === 0 && (preserveList || writingDone)) return;
    failedLoad = Math.max(request, failedLoad ?? 0);
    return tasks.length ? renderMessage() : render();
  }
}

function markOverlappingOrders() {
  for (const write of orderWrites) if (!write.committedAt) write.unordered = true;
}

function refreshAfterOverlappingWrites() {
  if (deferredRingOrder && !saving.size) render();
  if (busyForReconciliation()) return;
  const needsRecovery = reconciliationRequest ? reconciliationRequest < lastListSuccess : recoveringOrder;
  if (reconcileOrder || needsRecovery) {
    reconcileOrder = false;
    deferredList = null;
    void load({ reconciling: true });
  } else if (deferredList) {
    const { view, request, batch } = deferredList;
    deferredList = null;
    showList(view, request, { batch, reconciling: true });
  }
}

function render() {
  const m = mode();
  const focused = document.activeElement.closest(m === 'three' ? '#three .task' : '#list .row');
  // Replacing or hiding the captured grip ends the drag without dropping it.
  const interruptedDrag = m === 'three' ? cancelDrag() : renderList();
  const held = holds.size();
  if (m !== 'three') for (const li of threeEl.children) holds.clear(li);
  document.body.dataset.mode = m;
  for (const b of document.querySelectorAll('[data-mode-link]')) {
    b.setAttribute('aria-current', String(b.dataset.modeLink === m));
  }
  threeEl.hidden = m !== 'three';
  listEl.hidden = m !== 'list';
  resetBtn.hidden = m !== 'list' || !tasks.some(task => task.tier === 'placed');
  const queued = tasks.length - 3;
  queueEl.textContent = `${queued} in queue`;
  queueEl.hidden = m !== 'three' || queued < 1;
  renderMessage();
  renderDoneFailures();
  deferredRingOrder =
    m === 'three'
      ? renderFocusRings(threeEl, tasks.slice(0, 3), { buildTask, meta, isHeld: holds.has, clearHold: holds.clear })
      : false;
  if (m === 'list' && focused && !focused.isConnected) {
    listEl.querySelector(`[data-key="${CSS.escape(focused.dataset.key)}"]`)?.focus({ preventScroll: true });
  } else if (m === 'three' && focused?.isConnected) focused.querySelector('.tab').focus({ preventScroll: true });
  if (interruptedDrag || holds.size() < held) refreshAfterOverlappingWrites();
}

// ---- Three ---------------------------------------------------------------------

function renderDoneFailures() {
  const shown = mode() === 'three' ? tasks.slice(0, 3).map(ringKey) : [];
  doneErrorsEl.textContent = [...doneFailures]
    .filter(([key]) => !shown.includes(key))
    .map(([, { row }]) => `${row.text} — ${DONE_REJECTED}`)
    .join(' ');
  doneErrorsEl.hidden = !doneErrorsEl.textContent;
}

function meta(task) {
  if (doneFailures.has(ringKey(task))) return el('p', 'meta due overdue', DONE_REJECTED);
  const p = el('p', 'meta');
  const due = dueLabel(task);
  if (due) p.append(el('span', 'due ' + task.tier, due));
  if (task.rankReason) p.append(el('span', 'reason', task.rankReason));
  return p;
}

function buildTask(task) {
  const li = el('li', 'task');
  li.dataset.id = task.id;
  li.dataset.key = ringKey(task);
  li.style.setProperty('--hold', `${HOLD_MS}ms`);
  const body = el('div', 'body');
  body.append(el('p', 'title', task.text), meta(task));
  const tab = el('button', 'tab');
  tab.type = 'button';
  tab.innerHTML = TAB;
  holds.bind(li, tab);
  const hint = el('span', 'hint', 'Hold to finish');
  hint.setAttribute('aria-hidden', 'true');
  const act = el('div', 'act');
  act.append(tab, hint);
  li.append(body, act);
  return li;
}

const pause = ms => new Promise(r => setTimeout(r, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms));

async function finish(li) {
  const { id, key } = li.dataset;
  holds.clear(li);
  li.classList.remove('hinting');
  li.classList.add('charged');
  navigator.vibrate?.(20);
  saving.set(
    id,
    tasks.find(task => ringKey(task) === key)
  );
  if (orderWrites.size) {
    reconcileOrder = true;
    markOverlappingOrders();
  }
  writingDone++;
  const cheer = pause(CHEER_MS);
  const epoch = connectionEpoch();
  const response = await fetch(`/api/focus/${encodeURIComponent(id)}/done`, { method: 'POST' }).catch(() => null);
  writingDone--;
  const ok = response?.ok;
  if (ok) {
    const cutoff = connectionEpoch();
    lastListSuccess = ++listRequest;
    void response
      .json()
      .then(() => setOnline(epoch, cutoff))
      .catch(() => {});
  }
  await cheer;
  if (ok) {
    li.classList.add('done');
    await pause(FADE_MS);
  }
  const row = saving.get(id);
  saving.delete(id);
  if (!ok) {
    li.classList.remove('charged');
    const failed = row && (currentDoneRow(row) ?? row);
    if (failed) {
      const failedKey = ringKey(failed);
      doneFailures.set(failedKey, { row: failed, request: listRequest });
      threeEl.querySelector(`[data-key="${CSS.escape(failedKey)}"] .meta`)?.replaceWith(meta(failed));
    }
    renderDoneFailures();
  } else {
    for (const [key, { row }] of doneFailures) if (row.id === id) doneFailures.delete(key);
    tasks = tasks.filter(t => t.id !== id);
    render();
  }
  refreshAfterOverlappingWrites();
}

// ---- List ----------------------------------------------------------------------

const GRIP =
  '<svg viewBox="0 0 10 16" aria-hidden="true"><g fill="currentColor"><circle cx="2" cy="2" r="1.5"/><circle cx="8" cy="2" r="1.5"/><circle cx="2" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="2" cy="14" r="1.5"/><circle cx="8" cy="14" r="1.5"/></g></svg>';

let renderedList = '';

function renderList() {
  const presentation = tasks.map(task => ({
    id: task.id,
    listId: task.listId,
    tier: task.tier,
    text: task.text,
    due: dueLabel(task),
    where: task.boardTitle ? `${task.listTitle} in ${task.boardTitle}` : task.listTitle,
  }));
  const signature = JSON.stringify(presentation);
  if (signature === renderedList) return;
  const interruptedDrag = cancelDrag();
  const rows = presentation.map((task, i) => {
    const li = el('li', 'row ' + task.tier);
    li.dataset.id = task.id;
    li.dataset.key = ringKey(task);
    if (i === 2) li.classList.add('cut');
    const grip = el('span', 'grip');
    if (!isFixed(task)) {
      li.classList.add('movable');
      li.tabIndex = 0;
      li.setAttribute('aria-label', `${task.text}. Drag the grip, or Alt and an arrow key, to move it.`);
      grip.innerHTML = GRIP;
    }
    const sub = el('p', 'row-meta');
    if (task.due) sub.append(el('span', 'due ' + task.tier, task.due));
    sub.append(el('span', 'where', task.where));
    const text = el('div', 'row-text');
    text.append(el('span', 'row-title', task.text), sub);
    li.append(grip, text);
    return li;
  });
  listEl.replaceChildren(...rows);
  renderedList = signature;
  return interruptedDrag;
}

async function saveOrder(ids) {
  const unconfirmed = hasUnconfirmedOrder();
  const batch = unconfirmed ? orderBatch : ++orderBatch;
  const overlaps = orderWrites.size > 0 || writingDone > 0;
  if (overlaps) markOverlappingOrders();
  const write = { batch, committedAt: 0, unordered: unconfirmed || writingDone > 0 };
  orderWrites.add(write);
  const epoch = connectionEpoch();
  let replacingRecovery = false;
  let response;
  try {
    response = await fetch('/api/focus/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (!response.ok) throw new Error(String(response.status));
    const cutoff = connectionEpoch();
    const listCutoff = ++listRequest;
    write.committedAt = listCutoff;
    committedOrder = write;
    lastListSuccess = listCutoff;
    reconcileOrder ||= overlaps || write.unordered || recoveringOrder !== null;
    recoveringOrder = null;
    const body = response.json().then(view => {
      setOnline(epoch, cutoff);
      return view;
    });
    if (write.unordered) {
      void body.catch(() => {});
      return;
    }
    replacingRecovery = reconcileOrder || reconciliationRequest !== 0;
    if (replacingRecovery) refreshAfterOverlappingWrites();
    const view = await body;
    if (orderWrites.has(write)) showList(view, listCutoff, { batch });
  } catch {
    if (write.committedAt) return;
    orderWrites.delete(write);
    const status = response?.status;
    const rejected = status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (reconcileOrder || reconciliationRequest || overlaps || write.unordered)
      reconcileOrder ||= !reconciliationRequest || !rejected;
    else await load();
    showOrderRejection(batch);
    refreshAfterOverlappingWrites();
  } finally {
    if (orderWrites.delete(write)) {
      if (!write.unordered && write.committedAt === lastListSuccess) {
        if (replacingRecovery && !reconcileOrder && !reconciliationRequest && !recoveringOrder)
          showOrderRefreshFailure();
        else recoveringOrder = write;
      }
      refreshAfterOverlappingWrites();
    }
  }
}

const { isDragging, cancelDrag } = attachFocusDrag(listEl, {
  onDrop(id, targetId, after) {
    const ids = placementAfterDrop(tasks, id, targetId, after);
    if (ids) saveOrder(ids);
  },
  onEnd: refreshAfterOverlappingWrites,
});

listEl.addEventListener('keydown', e => {
  const li = e.target.closest('.row.movable');
  if (!li || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const movable = tasks.filter(t => !isFixed(t));
  const i = movable.findIndex(t => t.id === li.dataset.id);
  const target = movable[e.key === 'ArrowUp' ? i - 1 : i + 1];
  if (!target) return;
  const ids = placementAfterDrop(tasks, li.dataset.id, target.id, e.key === 'ArrowDown');
  if (ids) saveOrder(ids);
});

resetBtn.addEventListener('click', () => saveOrder([]));

// ---- Controls and refetching ---------------------------------------------------

$('#refresh').addEventListener('click', () => load({ manual: true }));
window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load({ visibility: true });
});

load();
