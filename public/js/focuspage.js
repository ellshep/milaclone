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
import { dueLabel, isFixed, placementAfterDrop } from './focusorder.js';

const HOLD_MS = 900; // the ring's charge; focus.css reads it as --hold
const TAP_MS = 300; // let go sooner than this and it was a tap: show the hint
const CHEER_MS = 700; // green flood, check and pulse (focus.css .task.charged)
const FADE_MS = 450; // focus.css .task.done
const ORDER_REJECTED = "Couldn't save the new order. Try again.";

const TAB =
  '<svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><circle class="track" cx="50" cy="50" r="46" /><circle class="charge" cx="50" cy="50" r="46" pathLength="100" /></svg>' +
  '<svg class="check" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5l5 5 10-11" pathLength="1" /></svg>';

const $ = sel => document.querySelector(sel);
const threeEl = $('#three');
const listEl = $('#list');
const emptyEl = $('#empty');
const resetBtn = $('#reset');
const queueEl = $('#queue');

let tasks = [];
let loadFailed = null;
let listRequest = 0;
let lastListSuccess = 0;
let appliedListRequest = 0;
const holds = new Map(); // task id → { at, timer } while its ring is held down
let saving = 0; // Done saves in flight. Refetches wait while this or `holds` is non-empty.
let writingDone = 0;
const orderWrites = new Set();
let orderBatch = 0;
let committedOrder = { request: 0, batch: 0 };
let acceptedOrderBatch = 0;
let rejectedOrder = { batch: -1, request: 0 };
let reconcileOrder = false;
let reconciliationRequest = 0;
let deferredList = null;

const mode = () => (location.hash === '#list' ? 'list' : 'three');
const busyForReconciliation = () => saving || orderWrites.size || holds.size || drag;
const orderCovered = write => write.committedAt > 0 && write.committedAt <= appliedListRequest;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

function showMessage(text) {
  emptyEl.textContent = text;
  emptyEl.hidden = !text;
}

function showList(view, request, { batch, reconciling = false }) {
  if (request < lastListSuccess || (reconciling && request !== reconciliationRequest)) return;
  if (!Array.isArray(view?.tasks)) throw new Error('Focus is unavailable');
  lastListSuccess = request;
  if (reconciling && busyForReconciliation()) {
    deferredList = { view, request, batch };
    return;
  }
  if (request >= reconciliationRequest) {
    reconciliationRequest = 0;
    deferredList = null;
  }
  tasks = view.tasks;
  appliedListRequest = request;
  loadFailed = false;
  acceptedOrderBatch = Math.max(acceptedOrderBatch, batch);
  // An earlier Refresh can update the rows without dismissing newer feedback.
  if (batch > rejectedOrder.batch || (!reconciling && request > rejectedOrder.request)) rejectedOrder.batch = -1;
  render({ preserveActions: reconciling, orderRejected: rejectedOrder.batch >= acceptedOrderBatch });
}

async function load({ reconciling = false } = {}) {
  if (holds.size || saving) return;
  const request = ++listRequest;
  // A read can supersede the body of an order already confirmed at its headers.
  const batch = reconciling ? orderBatch : committedOrder.batch;
  const preserveList =
    reconcileOrder ||
    reconciliationRequest !== 0 ||
    committedOrder.request > appliedListRequest ||
    [...orderWrites].some(write => write.committedAt);
  if (reconciling) reconciliationRequest = request;
  try {
    showList(await readJSON('/api/focus?limit=all', { requireOk: true }), request, { batch, reconciling });
  } catch {
    if (request < lastListSuccess) return;
    if (reconciling && request === reconciliationRequest) reconciliationRequest = 0;
    if (reconciling) return;
    if (loadFailed === false && (preserveList || writingDone)) return;
    tasks = [];
    loadFailed = true;
    render();
  }
}

function markOverlappingOrders() {
  reconcileOrder = true;
  for (const write of orderWrites) {
    if (write.committedAt) orderWrites.delete(write);
  }
}

function refreshAfterOverlappingWrites() {
  if (busyForReconciliation()) return;
  if (reconcileOrder || (reconciliationRequest && reconciliationRequest < lastListSuccess)) {
    reconcileOrder = false;
    deferredList = null;
    void load({ reconciling: true });
  } else if (deferredList) {
    const { view, request, batch } = deferredList;
    deferredList = null;
    showList(view, request, { batch, reconciling: true });
  }
}

function render({ preserveActions = false, orderRejected = false } = {}) {
  const m = mode();
  const focused = preserveActions && document.activeElement.closest('#list .row, #three .task');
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
  if (orderRejected) showMessage(ORDER_REJECTED);
  else if (loadFailed) showMessage("Can't reach the board. Use refresh to try again.");
  else showMessage(tasks.length ? '' : 'Nothing to do. New tasks from the board show up here.');
  if (m === 'three') renderThree(preserveActions);
  else renderList();
  if (focused) {
    const rows = m === 'three' ? threeEl : listEl;
    const row = rows.querySelector(`[data-id="${CSS.escape(focused.dataset.id)}"]`);
    (m === 'three' ? row?.querySelector('.tab') : row)?.focus({ preventScroll: true });
  }
}

// ---- Three ---------------------------------------------------------------------

function meta(task) {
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
function renderThree(preserveActions) {
  const keep = new Map([...threeEl.children].map(li => [li.dataset.id, li]));
  const next = tasks.slice(0, 3).map(task => {
    let li = keep.get(task.id);
    if (li) {
      li.querySelector('.title').textContent = task.text;
      const details = li.querySelector('.meta');
      if (!preserveActions || !details.querySelector('.done-error')) details.replaceWith(meta(task));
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
  const timer = setTimeout(() => {
    holds.delete(id);
    finish(li);
  }, HOLD_MS);
  holds.set(id, { at: performance.now(), timer });
}

// Let go early: the ring drains back. A tap shows "Hold to finish" for a moment.
function stopHold(li) {
  const hold = holds.get(li.dataset.id);
  if (!hold) return;
  clearTimeout(hold.timer);
  holds.delete(li.dataset.id);
  li.classList.remove('holding');
  if (performance.now() - hold.at < TAP_MS) {
    li.classList.add('hinting');
    setTimeout(() => li.classList.remove('hinting'), 1800);
  }
  refreshAfterOverlappingWrites();
}

const pause = ms => new Promise(r => setTimeout(r, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms));

async function finish(li) {
  const id = li.dataset.id;
  li.classList.remove('holding', 'hinting');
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
    li.querySelector('.meta').replaceChildren(
      el('span', 'due overdue done-error', "Couldn't mark it done. Try again.")
    );
  } else {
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
  const batch = !orderWrites.size && !reconcileOrder ? ++orderBatch : orderBatch;
  if (orderWrites.size || writingDone) markOverlappingOrders();
  const write = { committedAt: 0 };
  orderWrites.add(write);
  const epoch = connectionEpoch();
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
    committedOrder = { request: listCutoff, batch };
    lastListSuccess = listCutoff;
    const body = r.json().then(view => {
      setOnline(epoch, cutoff);
      return view;
    });
    if (reconcileOrder) {
      void body.catch(() => {});
      return false;
    }
    const view = await body;
    if (!orderWrites.has(write)) return false;
    showList(view, listCutoff, { batch });
    return true;
  } catch {
    if (!orderWrites.delete(write)) return false;
    if (orderCovered(write)) return true;
    // A read started before this rejection cannot replace its recovery read.
    if (reconcileOrder || reconciliationRequest) reconcileOrder = true;
    else await load();
    if (!orderCovered(write) && batch >= Math.max(acceptedOrderBatch, rejectedOrder.batch)) {
      rejectedOrder = { batch, request: listRequest };
      showMessage(ORDER_REJECTED);
    }
    refreshAfterOverlappingWrites();
    return true;
  } finally {
    if (orderWrites.delete(write)) refreshAfterOverlappingWrites();
  }
}

// Dragging, with pointer events so a finger works as well as a mouse. The row
// follows the pointer; the movable row beneath it shows where it will land; near
// the top or bottom of the window the page scrolls.
const EDGE = 64;
let drag = null; // { li, id, x, y, startY, target, raf }

function clearMarks() {
  for (const n of listEl.querySelectorAll('.drop-before, .drop-after')) n.classList.remove('drop-before', 'drop-after');
}

function trackDrag() {
  const { li, x, y } = drag;
  li.style.transform = `translateY(${y + scrollY - drag.startY}px)`;
  // the dragged row ignores the pointer (focus.css .dragging), so this finds the row beneath it
  const over = document.elementFromPoint(x, y)?.closest('.row.movable');
  clearMarks();
  drag.target = null;
  if (!over || over === li || !listEl.contains(over)) return;
  const box = over.getBoundingClientRect();
  drag.target = { li: over, after: y > box.top + box.height / 2 };
  over.classList.add(drag.target.after ? 'drop-after' : 'drop-before');
}

function scrollFrame() {
  if (!drag) return;
  const { y } = drag;
  const step = y < EDGE ? -(EDGE - y) / 4 : y > innerHeight - EDGE ? (y - innerHeight + EDGE) / 4 : 0;
  if (step) {
    scrollBy(0, Math.round(step));
    trackDrag();
  }
  drag.raf = requestAnimationFrame(scrollFrame);
}

function endDrag(drop) {
  if (!drag) return;
  const { li, id, target, raf } = drag;
  cancelAnimationFrame(raf);
  drag = null;
  li.classList.remove('dragging');
  li.style.transform = '';
  clearMarks();
  if (drop && target) {
    const ids = placementAfterDrop(tasks, id, target.li.dataset.id, target.after);
    if (ids) saveOrder(ids);
  }
  refreshAfterOverlappingWrites();
}

listEl.addEventListener('pointerdown', e => {
  const grip = e.target.closest('.grip');
  const li = grip?.closest('.row.movable');
  if (!li || e.button !== 0 || drag) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  li.classList.add('dragging');
  drag = { li, id: li.dataset.id, x: e.clientX, y: e.clientY, startY: e.clientY + scrollY, target: null };
  drag.raf = requestAnimationFrame(scrollFrame);
});
listEl.addEventListener('pointermove', e => {
  if (!drag) return;
  drag.x = e.clientX;
  drag.y = e.clientY;
  trackDrag();
});
listEl.addEventListener('pointerup', () => endDrag(true));
listEl.addEventListener('pointercancel', () => endDrag(false));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') endDrag(false);
});

listEl.addEventListener('keydown', async e => {
  const li = e.target.closest('.row.movable');
  if (!li || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  e.preventDefault();
  const movable = tasks.filter(t => !isFixed(t));
  const i = movable.findIndex(t => t.id === li.dataset.id);
  const target = movable[e.key === 'ArrowUp' ? i - 1 : i + 1];
  if (!target) return;
  const ids = placementAfterDrop(tasks, li.dataset.id, target.id, e.key === 'ArrowDown');
  if (!ids) return;
  if (!(await saveOrder(ids))) return;
  listEl.querySelector(`.row[data-id="${CSS.escape(li.dataset.id)}"]`)?.focus();
});

resetBtn.addEventListener('click', () => saveOrder([]));

// ---- Controls and refetching ---------------------------------------------------

$('#refresh').addEventListener('click', load);
window.addEventListener('hashchange', render);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') load();
});

load();
