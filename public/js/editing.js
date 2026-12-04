'use strict';

import { state, elMap } from './state.js';
import { api } from './api.js';
import { adoptTaskMetadata, createSaveQueue } from './savequeue.js';
import { toast, hexColor } from './util.js';
import { render, renderCrumbs, refreshItem } from './cards.js';
import { closePalette, closeCtx } from './menus.js';
import { updateSelectionChrome } from './boardchrome.js';
import { reloadView } from './nav.js';
import { startRich, stopRich } from './rich.js';
import { applyFilter } from './labels.js';
import { postSelection } from './embed.js';
import { revealEditing } from './viewport.js';

// Selection, inline-edit mode, debounced saves, and deletion.

function paintSelection() {
  for (const [id, el] of elMap) el.classList.toggle('selected', state.selection.has(id));
}

// Replace the selection. `primary` (default: the last id) is what rename and
// the board chrome act on.
export function selectIds(ids, primary = ids[ids.length - 1] ?? null) {
  if (state.editingId && !(ids.length === 1 && ids[0] === state.editingId)) exitEdit();
  state.selection = new Set(ids);
  state.selectedId = primary;
  paintSelection();
  applyFilter(); // a selected card stays in view (e.g. one just made while filtering)
  closePalette();
  closeCtx();
  updateSelectionChrome();
  postSelection(state.selection);
}

export function select(id) {
  if (state.selectedId === id && state.selection.size === (id ? 1 : 0)) return;
  selectIds(id ? [id] : []);
}

// Shift-click: add a card to the selection, or take it out.
export function toggleSelect(id) {
  const ids = [...state.selection];
  if (state.selection.has(id)) selectIds(ids.filter(x => x !== id));
  else selectIds([...ids, id]);
}

// Selected cards, minus any inside a column that is itself selected (the
// column carries them along).
export function selectedItems() {
  const items = state.view.items.filter(i => state.selection.has(i.id));
  return items.filter(i => !i.parentItemId || !state.selection.has(i.parentItemId));
}

export function deselect() {
  select(null);
  if (state.editingId) exitEdit();
}

export function enterEdit(el) {
  if (state.editingId && state.editingId !== el.dataset.id) exitEdit();
  state.editingId = el.dataset.id;
  el.classList.add('editing');
  el.querySelectorAll('[data-edit]').forEach(f => {
    f.readOnly = false;
    f.tabIndex = 0;
  });
  const it = state.view.items.find(i => i.id === el.dataset.id);
  el.querySelectorAll('[data-rich]').forEach(f => startRich(f, it));
  revealEditing();
}

export function exitEdit() {
  if (!state.editingId) return;
  const el = elMap.get(state.editingId);
  const it = state.view.items.find(i => i.id === state.editingId);
  if (el) {
    el.querySelectorAll('[data-rich]').forEach(f => stopRich(f, it));
    el.classList.remove('editing');
    el.querySelectorAll('[data-edit]').forEach(f => {
      f.readOnly = true;
      f.tabIndex = -1;
      f.blur();
    });
  }
  state.editingId = null;
  // A new note that holds nothing but a hex code becomes a colour swatch (only a
  // new one: an existing note reading '#decade' or '#c0ffee' stays a note).
  const hex = it && it._fresh && it.type === 'note' && hexColor(it.data.text);
  if (it) delete it._fresh;
  if (hex) {
    // One PATCH carries any queued body edit too, so a later flush can't undo the hex.
    const typed = it.data.text;
    const queued = saves.take(it.id);
    it.type = 'swatch';
    Object.assign(it.data, { hex, text: hex });
    refreshItem(it);
    api.patch(it.id, { type: 'swatch', data: { ...queued, hex, text: hex } }).then(saved => {
      if (saved) return;
      // The server still has a note: keep it one (the conversion isn't retried) and
      // put the taken fields back as an ordinary edit, so the typed text still saves.
      it.type = 'note';
      delete it.data.hex;
      it.data.text = typed;
      if (queued) saveData(it, { ...queued, text: typed, doc: it.data.doc });
      refreshItem(it);
    });
  }
}

export function renameSelected() {
  if (!state.selectedId) return;
  const el = elMap.get(state.selectedId);
  if (!el || !el.querySelector('[data-edit]')) return;
  enterEdit(el);
  // focus synchronously so keystrokes right after the rename shortcut land in
  // the field instead of falling through to the document
  const f = el.querySelector('[data-edit]');
  if (f) {
    f.focus();
    if (f.select) f.select();
  }
}

// Edits are debounced per item and every field changed in the window goes out
// together (savequeue.js has the protocol: retries, task-list bases, merging).
const items = new Map(); // id -> the card object last edited, for retries and refreshes
const saves = createSaveQueue({
  send: (id, body, keepalive) => api.patch(id, body, { keepalive, queued: true }),
  delay: 400,
  current: (id, key) => items.get(id)?.data[key],
  onSaved(id, saved, patch) {
    const it = items.get(id);
    if (!it) return;
    if (it.type === 'board' && patch.title != null) renderCrumbs();
    // A pinned comment's thread comes back merged with other devices' replies.
    if (patch.entries && Array.isArray(saved.data.entries) && !saves.pending(id)) {
      Object.assign(it.data, { entries: saved.data.entries, text: saved.data.text });
      refreshItem(it);
    }
    // Another device changed this list meanwhile: show the merged result
    // (unless more local edits are already queued; they'll merge on their save).
    if (!patch.tasks || !Array.isArray(saved.data.tasks)) return;
    if (adoptTaskMetadata(it.data.tasks, saved.data.tasks)) return true;
    if (saves.pending(id)) return;
    it.data.tasks = saved.data.tasks;
    refreshItem(it);
  },
});

export function saveData(it, patch) {
  Object.assign(it.data, patch);
  if (it.type === 'board' && patch.title != null) it._childTitle = patch.title;
  if (it.type === 'board' && patch.icon != null) it._childIcon = patch.icon;
  items.set(it.id, it);
  saves.edit(it.id, patch);
}

// Remember the task list as the server sent this card, once per card object
// (a re-render of the same card keeps the base; a reload brings a new object).
const tracked = new WeakSet();
export function trackTasks(it) {
  if (it.type !== 'todo' || tracked.has(it)) return;
  tracked.add(it);
  saves.track(it.id, it.data.tasks);
}

// Edits that haven't reached the server yet (queued, in flight, or failed and
// waiting to retry): while there are any, don't replace the view with the server's copy.
export const hasPendingSaves = () => saves.pending();

// keepalive (64 KB body cap) is only needed while the page is going away.
export function flushAllSaves(keepalive = true) {
  return saves.flush(undefined, { keepalive });
}
// Send queued edits before the tab is closed, reloaded or backgrounded.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushAllSaves();
});
window.addEventListener('pagehide', flushAllSaves);
window.addEventListener('online', () => flushAllSaves(false));

// Deleting moves items to the server-side trash; Undo (toast or cmd+Z)
// restores them with everything that was inside them. Each undo entry is the
// list of ids one delete action trashed. A card whose delete failed (null) stays;
// one the server refused (false: already gone there) leaves the view without Undo.
const trashed = [];
async function deleteItems(ids) {
  if (!ids.length) return;
  await Promise.all(ids.map(id => saves.flush(id))); // keep last-second edits so Undo brings them back too
  const results = await Promise.all(ids.map(id => api.remove(id)));
  const entry = ids.filter((_, i) => results[i]);
  const gone = new Set(ids.filter((_, i) => results[i] !== null));
  if (!gone.size) return;
  if (entry.length) trashed.push(entry);
  state.view.items = state.view.items.filter(x => !gone.has(x.id) && !gone.has(x.parentItemId));
  state.selection = new Set([...state.selection].filter(id => !gone.has(id)));
  if (gone.has(state.selectedId)) state.selectedId = [...state.selection].pop() ?? null;
  closeCtx();
  render();
  updateSelectionChrome();
  postSelection(state.selection);
  if (!entry.length) return;
  const msg = entry.length === 1 ? 'Moved to trash' : `Moved ${entry.length} cards to trash`;
  toast(msg, { label: 'Undo', fn: () => undoDelete(entry) });
}
export const deleteItem = id => deleteItems([id]);
export const deleteSelection = () => deleteItems(selectedItems().map(i => i.id));

// The Trash sheet restored or purged it: cmd+Z must not try again. No id = all.
export function forgetUndo(id) {
  if (id === undefined) trashed.length = 0;
  for (const entry of trashed) if (entry.includes(id)) entry.splice(entry.indexOf(id), 1);
  // an emptied entry would make the next cmd+Z a no-op (a stale toast Undo still finds nothing to do)
  for (let i = trashed.length - 1; i >= 0; i--) if (!trashed[i].length) trashed.splice(i, 1);
}

export async function undoDelete(entry = trashed[trashed.length - 1]) {
  const i = trashed.indexOf(entry);
  if (i === -1) return; // already undone
  trashed.splice(i, 1);
  if (!entry.length) return; // everything in it was restored or purged from the Trash sheet
  const restored = await Promise.all(entry.map(id => api.restore(id)));
  if (restored.some(Boolean)) {
    await reloadView();
    toast('Restored');
  }
}
