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
let loadFailed = null;
let listRequest = 0;
let lastListSuccess = 0;
let appliedListRequest = 0;
const holds = new Map(); // task id → { at, timer } while its ring is held down
const doneFailures = new Map();
let saving = 0; // Done saves in flight. Refetches wait while this or `holds` is non-empty.
let writingDone = 0;
const orderWrites = new Set();
let orderBatch = 0;
let committedOrder = { committedAt: 0, batch: 0 };
let acceptedOrderBatch = 0;
let rejectedOrder = { batch: -1, request: 0, committedAt: 0 };
let recoveringOrder = null;
let reconcileOrder = false;
let reconciliationRequest = 0;
let deferredList = null;

const mode = () => (location.hash === '#list' ? 'list' : 'three');
const hasUnconfirmedOrder = () => [...orderWrites].some(write => !write.committedAt);
const busyForReconciliation = () => saving || hasUnconfirmedOrder() || holds.size || isDragging();
const orderCovered = write => write.committedAt > 0 && write.committedAt <= appliedListRequest;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function renderMessage() {
  let text = tasks.length ? '' : 'Nothing to do. New tasks from the board show up here.';
  if (loadFailed) text = "Can't reach the board. Use refresh to try again.";
  if (rejectedOrder.batch >= 0) text = ORDER_REJECTED;
  emptyEl.textContent = text;
  emptyEl.hidden = !text;
}

function showOrderRejection({ batch, committedAt }) {
  if (batch < Math.max(acceptedOrderBatch, rejectedOrder.batch)) return;
  rejectedOrder = { batch, request: listRequest, committedAt };
  renderMessage();
}

function showList(view, request, { batch, reconciling = false }) {
  if (request < lastListSuccess || (reconciling && request !== reconciliationRequest)) return;
  if (!Array.isArray(view?.tasks)) throw new Error('Focus is unavailable');
  if (reconciling && busyForReconciliation()) {
    deferredList = { view, request, batch };
    return;
  }
  lastListSuccess = request;
  if (request >= reconciliationRequest) reconciliationRequest = 0;
  if (!reconciliationRequest) deferredList = null;
  tasks = view.tasks;
  tasksTruncated = view.counts?.open > tasks.length;
  if (!tasksTruncated) {
    for (const id of doneFailures.keys()) if (!tasks.some(task => task.id === id)) doneFailures.delete(id);
  }
  appliedListRequest = request;
  for (const write of orderWrites) if (orderCovered(write)) orderWrites.delete(write);
  if (recoveringOrder && orderCovered(recoveringOrder)) recoveringOrder = null;
  loadFailed = false;
  acceptedOrderBatch = Math.max(acceptedOrderBatch, batch);
  // An applied snapshot can confirm a write whose body could not be read.
  // Genuine rejections still outlive reads started before the feedback.
  if (orderCovered(rejectedOrder) || batch > rejectedOrder.batch || (!reconciling && request > rejectedOrder.request)) {
    rejectedOrder.batch = -1;
  }
  render();
}

async function load({ reconciling = false } = {}) {
  if (holds.size || saving) return;
  const request = ++listRequest;
  // A read can supersede the body of an order already confirmed at its headers.
  const batch = reconciling ? orderBatch : committedOrder.batch;
  const preserveList = reconcileOrder || reconciliationRequest !== 0 || committedOrder.committedAt > appliedListRequest;
  if (reconciling) reconciliationRequest = request;
  try {
    showList(await readJSON('/api/focus?limit=all', { requireOk: true }), request, { batch, reconciling });
  } catch {
    if (request < lastListSuccess) return;
    if (reconciling) {
      if (request === reconciliationRequest) {
        reconciliationRequest = 0;
        if (recoveringOrder) showOrderRejection(recoveringOrder);
        recoveringOrder = null;
      }
      return;
    }
    if (loadFailed === false && (preserveList || writingDone)) return;
    tasks = [];
    loadFailed = true;
    render();
  }
}

function markOverlappingOrders() {
  reconcileOrder = true;
  for (const write of orderWrites) if (!write.committedAt) write.unordered = true;
}

function refreshAfterOverlappingWrites() {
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
  const interruptedDrag = cancelDrag();
  const interruptedHold = holds.size > 0;
  for (const li of threeEl.children) clearHold(li);
  document.body.dataset.mode = m;
  for (const b of document.querySelectorAll('[data-mode-link]')) {
    b.setAttribute('aria-current', String(b.dataset.modeLink === m));
  }
  threeEl.hidden = m !== 'three';
  listEl.hidden = m !== 'list';
  resetBtn.hidden = true;
  const queued = tasks.length - 3;
  queueEl.textContent = `${queued} in queue`;
  queueEl.hidden = m !== 'three' || queued < 1;
  document.body.toggleAttribute('data-focus-load-failed', loadFailed);
  renderMessage();
  renderDoneFailures();
  if (m === 'three') renderThree();
  else renderList();
  if (focused) {
    const rows = m === 'three' ? threeEl : listEl;
    const row = rows.querySelector(`[data-id="${CSS.escape(focused.dataset.id)}"]`);
    (m === 'three' ? row?.querySelector('.tab') : row)?.focus({ preventScroll: true });
  }
  if (interruptedDrag || interruptedHold) refreshAfterOverlappingWrites();
}

// ---- Three ---------------------------------------------------------------------

function renderDoneFailures() {
  const shown = mode() === 'three' ? tasks.slice(0, 3) : [];
  doneErrorsEl.textContent = [...doneFailures]
    .filter(([id]) => !shown.some(task => task.id === id))
    .map(([, title]) => `${title} — ${DONE_REJECTED}`)
    .join(' ');
  doneErrorsEl.hidden = !doneErrorsEl.textContent;
}

function meta(task) {
  if (doneFailures.has(task.id)) return el('p', 'meta due overdue', DONE_REJECTED);
  const p = el('p', 'meta');
  const due = dueLabel(task);
  if (due) p.append(el('span', 'due ' + task.tier, due));
  if (task.rankReason) p.append(el('span', 'reason', task.rankReason));
  return p;
}

function buildTask(task) {
  const li = el('li', 'task');
  li.dataset.id = task.id;
  li.style.setProperty('--hold', `${HOLD_MS}ms`);
  const body = el('div', 'body');
  body.append(el('p', 'title', task.text), meta(task));
  const tab = el('button', 'tab');
  tab.type = 'button';
  tab.innerHTML = TAB;
  tab.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    tab.setPointerCapture(e.pointerId);
    startHold(li);
  });
  tab.addEventListener('pointerup', () => stopHold(li));
  tab.addEventListener('pointercancel', () => stopHold(li));
  tab.addEventListener('keydown', e => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (!e.repeat) startHold(li);
  });
  tab.addEventListener('keyup', e => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    stopHold(li);
  });
  tab.addEventListener('blur', () => stopHold(li));
  tab.addEventListener('contextmenu', e => e.preventDefault()); // a long press is ours
  // Screen readers activate with a click that no pointer or key made (detail 0):
  // there's no way to hold, so finish at once.
  tab.addEventListener('click', e => {
    if (e.detail === 0 && !holds.has(li.dataset.id)) finish(li);
  });
  const hint = el('span', 'hint', 'Hold to finish');
  hint.setAttribute('aria-hidden', 'true');
  const act = el('div', 'act');
  act.append(tab, hint);
  li.append(body, act);
  return li;
}

// Keyed by task id, so tasks that stay keep their place and state while a new
// one slides in.
function renderThree() {
  const keep = new Map([...threeEl.children].map(li => [li.dataset.id, li]));
  const next = tasks.slice(0, 3).map(task => {
    let li = keep.get(task.id);
    if (li) {
      li.querySelector('.title').textContent = task.text;
      li.querySelector('.meta').replaceWith(meta(task));
    } else {
      li = buildTask(task);
      if (threeEl.children.length) li.classList.add('enter');
    }
    li.querySelector('.tab').setAttribute('aria-label', `Hold to finish: ${task.text}`);
    return li;
  });
  threeEl.replaceChildren(...next);
}

function startHold(li) {
  const id = li.dataset.id;
  if (holds.has(id) || li.classList.contains('charged')) return;
  li.classList.remove('hinting');
  li.classList.add('holding');
  const timer = setTimeout(() => finish(li), HOLD_MS);
  holds.set(id, { at: performance.now(), timer });
}

function clearHold(li) {
  const hold = holds.get(li.dataset.id);
  if (!hold) return;
  clearTimeout(hold.timer);
  holds.delete(li.dataset.id);
  li.classList.remove('holding');
  return hold;
}

// Let go early: the ring drains back. A tap shows "Hold to finish" for a moment.
function stopHold(li) {
  const hold = clearHold(li);
  if (!hold) return;
  if (performance.now() - hold.at < TAP_MS) {
    li.classList.add('hinting');
    setTimeout(() => li.classList.remove('hinting'), 1800);
  }
  refreshAfterOverlappingWrites();
}

const pause = ms => new Promise(r => setTimeout(r, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms));

async function finish(li) {
  const id = li.dataset.id;
  clearHold(li);
  li.classList.remove('hinting');
  li.classList.add('charged');
  navigator.vibrate?.(20);
  saving++;
  if (orderWrites.size) markOverlappingOrders();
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
  saving--;
  if (!ok) {
    li.classList.remove('charged');
    const task = tasks.find(t => t.id === id);
    if (task || loadFailed || tasksTruncated)
      doneFailures.set(id, task?.text ?? li.querySelector('.title').textContent);
    if (task) threeEl.querySelector(`[data-id="${CSS.escape(id)}"] .meta`)?.replaceWith(meta(task));
    renderDoneFailures();
  } else {
    doneFailures.delete(id);
    tasks = tasks.filter(t => t.id !== id);
    render();
  }
  refreshAfterOverlappingWrites();
}

// ---- List ----------------------------------------------------------------------

const GRIP =
  '<svg viewBox="0 0 10 16" aria-hidden="true"><g fill="currentColor"><circle cx="2" cy="2" r="1.5"/><circle cx="8" cy="2" r="1.5"/><circle cx="2" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="2" cy="14" r="1.5"/><circle cx="8" cy="14" r="1.5"/></g></svg>';

const where = task => (task.boardTitle ? `${task.listTitle} in ${task.boardTitle}` : task.listTitle);

function renderList() {
  const rows = tasks.map((task, i) => {
    const li = el('li', 'row ' + task.tier);
    li.dataset.id = task.id;
    if (i === 2) li.classList.add('cut');
    const grip = el('span', 'grip');
    if (!isFixed(task)) {
      li.classList.add('movable');
      li.tabIndex = 0;
      li.setAttribute('aria-label', `${task.text}. Drag the grip, or Alt and an arrow key, to move it.`);
      grip.innerHTML = GRIP;
    }
    const sub = el('p', 'row-meta');
    const due = dueLabel(task);
    if (due) sub.append(el('span', 'due ' + task.tier, due));
    sub.append(el('span', 'where', where(task)));
    const text = el('div', 'row-text');
    text.append(el('span', 'row-title', task.text), sub);
    li.append(grip, text);
    return li;
  });
  listEl.replaceChildren(...rows);
  resetBtn.hidden = !tasks.some(t => t.tier === 'placed');
}

async function saveOrder(ids) {
  const unconfirmed = hasUnconfirmedOrder();
  const batch = unconfirmed ? orderBatch : ++orderBatch;
  if (orderWrites.size || writingDone) markOverlappingOrders();
  const write = { batch, committedAt: 0, unordered: unconfirmed || writingDone > 0 };
  orderWrites.add(write);
  const epoch = connectionEpoch();
  let replacingRecovery = false;
  try {
    const r = await fetch('/api/focus/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (!r.ok) throw new Error(String(r.status));
    const cutoff = connectionEpoch();
    const listCutoff = ++listRequest;
    write.committedAt = listCutoff;
    committedOrder = write;
    lastListSuccess = listCutoff;
    reconcileOrder ||= recoveringOrder !== null;
    recoveringOrder = null;
    if (rejectedOrder.batch >= 0 && rejectedOrder.committedAt) {
      rejectedOrder.batch = -1;
      renderMessage();
    }
    const body = r.json().then(view => {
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
    // A read started before this rejection cannot replace its recovery read.
    if (reconcileOrder || reconciliationRequest) reconcileOrder = true;
    else await load();
    showOrderRejection(write);
    refreshAfterOverlappingWrites();
  } finally {
    if (orderWrites.delete(write)) {
      if (!write.unordered && write.committedAt === lastListSuccess) {
        if (replacingRecovery && !reconcileOrder && !reconciliationRequest && !recoveringOrder)
          showOrderRejection(write);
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

$('#refresh').addEventListener('click', load);
window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load();
});

load();
