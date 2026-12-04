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
let reloadSeq = 0;
let appliedReloadSeq = 0;
let navTarget = null; // the board being opened, which may not be state.view yet
export async function openCanvas(id, { replace = false } = {}) {
  const seq = ++navSeq;
  navTarget = id;
  const hashAtStart = location.hash;
  const view = await api.canvas(id, { deferCache: true });
  if (seq !== navSeq) return;
  // The URL moved to another board meanwhile (its hashchange event is still
  // queued): that navigation wins, so don't overwrite its hash with ours.
  if (location.hash !== hashAtStart && location.hash.slice(1) !== id) return;
  const prevId = state.view.canvas?.id;
  state.view = view;
  if (state.view.error) {
    if (id !== state.rootCanvasId) return openCanvas(state.rootCanvasId, { replace: true });
    toast('Board not found');
    return;
  }
  acceptCachedRead(view);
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
  const nav = navSeq;
  const hash = location.hash;
  const seq = ++reloadSeq;
  const v = await api.canvas(id, { deferCache: true });
  if (v.error || seq < appliedReloadSeq || nav !== navSeq || hash !== location.hash || state.view.canvas?.id !== id)
    return;
  appliedReloadSeq = seq;
  acceptCachedRead(v);
  state.view = v;
  render();
  updateSelectionChrome();
}

export function initNav() {
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    // Compare with the pending target, not state.view: a fast second Back can land on
    // the board still shown while the first Back's fetch is in flight.
    if (id && id !== navTarget) openCanvas(id);
  });
}
