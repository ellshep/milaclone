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
import { acceptCachedRead } from './connection.js';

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
let navTarget = null;
let pendingOpens = 0;

function readSnapshot(id) {
  return api.canvas(id, { deferCache: true, includeErrorStatus: true }).catch(() => null);
}

function isStaleSnapshot(id, seq) {
  return id === state.view.canvas?.id && seq < appliedSeq;
}

function applySnapshot(id, seq, view) {
  if (!view?.canvas || view.error || view.errorStatus) return false;
  if (isStaleSnapshot(id, seq)) return false;
  appliedSeq = seq;
  state.view = view;
  acceptCachedRead(view);
  return true;
}

export async function openCanvas(id, { replace = false } = {}) {
  const seq = ++requestSeq;
  if (id !== navTarget) {
    navTarget = id;
    navSeq = seq;
    pendingOpens = 0;
  }
  const nav = navSeq;
  const hashAtStart = location.hash;
  pendingOpens++;
  const view = await readSnapshot(id);
  if (nav !== navSeq) return;
  pendingOpens--;
  // The URL moved to another board meanwhile (its hashchange event is still
  // queued): that navigation wins, so don't overwrite its hash with ours.
  if (location.hash !== hashAtStart && location.hash.slice(1) !== id) return;
  const prevId = state.view.canvas?.id;
  if (view?.errorStatus === 404) {
    if (isStaleSnapshot(id, seq)) return;
    if (id !== state.rootCanvasId) return openCanvas(state.rootCanvasId, { replace: true });
    if (!state.view.canvas) state.view = view;
    toast('Board not found');
    return;
  }
  if (!applySnapshot(id, seq, view)) return;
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
  const i = (history.state?.i ?? 0) + (replace ? 0 : 1);
  if (location.hash.slice(1) !== id) history[replace ? 'replaceState' : 'pushState']({ i }, '', '#' + id);
}

// Re-fetch the current board after a server-side change (paste, restore) without
// moving the camera.
export async function reloadView() {
  const id = state.view.canvas.id;
  const hash = location.hash;
  const seq = ++requestSeq;
  const view = await readSnapshot(id);
  if (hash !== location.hash || state.view.canvas?.id !== id) return;
  if (!applySnapshot(id, seq, view)) return;
  render();
  updateSelectionChrome();
}

export function initNav() {
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (id && (id !== navTarget || (pendingOpens === 0 && id !== state.view.canvas?.id))) openCanvas(id);
  });
}
