'use strict';

import { state } from './state.js';
import { api } from './api.js';
import { toast } from './util.js';
import { loadCam, applyCam } from './viewport.js';
import { render, renderCrumbs } from './cards.js';
import { selectIds } from './editing.js';
import { closeCtx } from './menus.js';
import { updateMobileChrome } from './mobile.js';
import { updateSelectionChrome } from './boardchrome.js';
import { resetFilter } from './labels.js';
import { acceptCachedRead, isCachedRead } from './connection.js';

// Board navigation: openCanvas is the single primitive for showing a board,
// reloadView re-fetches the one on screen. Kept out of main.js so the modules
// that navigate can be imported (and unit-tested) without booting the app.

// Each board visit is a history entry, so browser Back/Forward walk between
// boards. `replace` is for the initial load and fallbacks that shouldn't add one.
// A later call wins: fast Back presses can overlap, and a stale fetch finishing
// last must not push its board back over the newer one.
let navSeq = 0;
let requestSeq = 0;
let appliedSeq = 0;
let liveSeq = 0;
let displayedMissingSeq = 0;
let navTarget = null;
const pendingOpens = new Map();
let missingOpen = null;

function isBoardSnapshot(id, view) {
  return (
    view?.canvas &&
    view.canvas.id === id &&
    Array.isArray(view.items) &&
    Array.isArray(view.breadcrumb) &&
    !view.error &&
    !view.errorStatus
  );
}

async function readSnapshot(id, seq) {
  const view = await api.canvas(id, { deferCache: true, includeErrorStatus: true }).catch(() => null);
  if (id === state.view.canvas?.id) {
    if (view?.errorStatus === 404 && !isStaleMissing(id, seq)) displayedMissingSeq = Math.max(displayedMissingSeq, seq);
    else if (isBoardSnapshot(id, view) && !isCachedRead(view)) liveSeq = Math.max(liveSeq, seq);
  }
  return view;
}

function isStaleMissing(id, seq) {
  return id === state.view.canvas?.id && seq < liveSeq;
}

function considerSnapshot(id, seq, view) {
  const missing = eligibleMissingOpen(id)?.seq ?? 0;
  const displayCutoff = id === state.view.canvas?.id ? displayedMissingSeq : 0;
  return (
    isBoardSnapshot(id, view) &&
    seq > Math.max(missing, displayCutoff) &&
    (!isCachedRead(view) || (!missing && displayCutoff <= liveSeq))
  );
}

function applySnapshot(id, seq, view) {
  const sameBoard = id === state.view.canvas?.id;
  const cached = isCachedRead(view);
  if (sameBoard && seq < appliedSeq && (!displayedMissingSeq || cached)) return false;
  if (!sameBoard) liveSeq = cached ? 0 : seq;
  appliedSeq = seq;
  displayedMissingSeq = 0;
  state.view = view;
  acceptCachedRead(view);
  return true;
}

function matchesOpenHash(id, hash) {
  return location.hash === hash || location.hash.slice(1) === id;
}

function eligibleMissingOpen(id) {
  if (
    id === navTarget &&
    missingOpen &&
    matchesOpenHash(id, missingOpen.hash) &&
    !isStaleMissing(id, missingOpen.seq)
  ) {
    return missingOpen;
  }
}

export async function openCanvas(id, { replace = false, fallback } = {}) {
  const seq = ++requestSeq;
  if (id !== navTarget) {
    navTarget = id;
    navSeq = seq;
    pendingOpens.clear();
    missingOpen = null;
  }
  const nav = navSeq;
  const intent = { hash: location.hash, replace };
  const open = { intent, fallback };
  if (!fallback) {
    for (const pending of pendingOpens.values()) {
      if (pending.fallback && matchesOpenHash(id, pending.intent.hash)) pending.intent = intent;
    }
  }
  pendingOpens.set(seq, open);
  const view = await readSnapshot(id, seq);
  if (nav !== navSeq) return;
  pendingOpens.delete(seq);
  if (fallback && open.intent === intent && location.hash.slice(1) !== id && isStaleMissing(fallback.id, fallback.seq))
    return;
  // The URL moved to another board meanwhile (its hashchange event is still
  // queued): that navigation wins, so don't overwrite its hash with ours.
  const { hash, replace: replaceEntry } = open.intent;
  const matchesHash = matchesOpenHash(id, hash);
  const usable = matchesHash && considerSnapshot(id, seq, view);
  if (matchesHash && view?.errorStatus === 404 && (!missingOpen || seq > missingOpen.seq))
    missingOpen = { seq, hash, view };
  if (
    missingOpen &&
    ![...pendingOpens].some(
      ([openSeq, pending]) => openSeq > missingOpen.seq && matchesOpenHash(id, pending.intent.hash)
    )
  ) {
    const missing = eligibleMissingOpen(id);
    missingOpen = null;
    if (!usable && missing) {
      if (id !== state.rootCanvasId)
        return openCanvas(state.rootCanvasId, { replace: true, fallback: { id, seq: missing.seq } });
      navSeq = requestSeq;
      pendingOpens.clear();
      if (!state.view.canvas) state.view = missing.view;
      toast('Board not found');
      return;
    }
  }
  if (!usable) return;
  const prevId = state.view.canvas?.id;
  if (applySnapshot(id, seq, view)) {
    if (prevId !== id) resetFilter(); // a filter belongs to its board
    state.cam = loadCam(id);
    selectIds([]);
    state.editingId = null;
    closeCtx();
    renderCrumbs();
    updateMobileChrome();
    updateSelectionChrome();
    render();
    applyCam();
  }
  const i = (history.state?.i ?? 0) + (replaceEntry ? 0 : 1);
  if (location.hash.slice(1) !== id) history[replaceEntry ? 'replaceState' : 'pushState']({ i }, '', '#' + id);
}

// Re-fetch the current board after a server-side change (paste, restore) without
// moving the camera.
export async function reloadView() {
  const id = state.view.canvas.id;
  const hash = location.hash;
  const seq = ++requestSeq;
  const view = await readSnapshot(id, seq);
  if (hash !== location.hash || state.view.canvas?.id !== id) return;
  if (!considerSnapshot(id, seq, view) || !applySnapshot(id, seq, view)) return;
  render();
  updateSelectionChrome();
}

export function initNav() {
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (id && (id !== navTarget || (pendingOpens.size === 0 && id !== state.view.canvas?.id))) openCanvas(id);
  });
}
