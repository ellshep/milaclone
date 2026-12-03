'use strict';

import { state } from './state.js';
import { api } from './api.js';
import { isLocked, toast, clipMarker } from './util.js';
import { refreshItem } from './cards.js';
import { selectIds, selectedItems, flushAllSaves } from './editing.js';
import { closeCtx } from './menus.js';
import { reloadView } from './nav.js';

// Copy / cut / paste / duplicate and position locking for the selected card.
// The clipboard holds the selected cards' ids; the server does the deep copy (a
// column's cards, a board's whole nested tree) or, for cut, the move — nothing
// is deleted, so a cut that is never pasted loses nothing.

// `viaEvent`: a keyboard copy already put the marker on the system clipboard.
// The context menu has no copy event, so it writes it here; until that write is
// known to have landed (it can't on plain-http LAN, where navigator.clipboard is
// missing) cmd+V pastes these cards rather than whatever text the clipboard holds.
export function copySelected(cut, viaEvent = false) {
  // ponytail: a line copies with its cards (db.js), not alone — a lone copy would sit on the original
  const ids = selectedItems()
    .filter(i => i.type !== 'line')
    .map(i => i.id);
  if (!ids.length) return;
  const clip = { ids, cut: !!cut, unsynced: !viaEvent };
  state.clipboard = clip;
  if (!viaEvent && navigator.clipboard) {
    navigator.clipboard.writeText(clipMarker(ids, cut)).then(
      () => (clip.unsynced = false),
      () => {}
    );
  }
  const what = ids.length === 1 ? '' : ` ${ids.length} cards`;
  toast((cut ? 'Cut' : 'Copied') + what);
  closeCtx();
}

// Copy (or move, for cut) the cards to this board (or `canvasId`) in one request,
// so lines between them come along, keeping their layout relative to the first
// one, which lands at (x, y). Cards from another board, whose positions we don't
// have here, cascade instead. A failed write places nothing.
async function placeAll(ids, cut, x, y, canvasId = state.view.canvas.id) {
  await flushAllSaves(false); // the server copies what it has: send edits still in the 400 ms debounce
  const src = ids.map(id => state.view.items.find(i => i.id === id));
  const anchor = src.find(s => s && !s.parentItemId);
  const items = ids.map((id, n) => {
    const s = src[n];
    const free = s && anchor && !s.parentItemId;
    const off = free ? { dx: s.x - anchor.x, dy: s.y - anchor.y } : { dx: (n + 1) * 24, dy: (n + 1) * 24 };
    return { id, x: Math.round(x + off.dx), y: Math.round(y + off.dy) };
  });
  const res = await (cut ? api.moveItems : api.copyItems)({ canvasId, items });
  const placed = res ? res.items.map(it => it.id) : []; // api already reported a failure
  if (!placed.length) return null;
  await reloadView();
  selectIds(canvasId === state.view.canvas.id ? placed : []);
  closeCtx();
  return placed;
}

// Moves cards up to a board above this one in the breadcrumb (the parent by
// default), landing beside the board card they came out of there.
export async function sendUp(ids, crumb = state.view.breadcrumb.at(-2)) {
  const path = state.view.breadcrumb;
  const at = path.findIndex(c => c.id === crumb?.id);
  if (at < 0 || at === path.length - 1 || !ids.length) return;
  const target = await api.canvas(crumb.id);
  const via = (target.items || []).find(i => i.data.childCanvasId === path[at + 1].id && !i.parentItemId);
  const x = via ? via.x + (via.w || 152) + 40 : 80;
  const y = via ? via.y : 80;
  movedTo(await placeAll(ids, true, x, y, crumb.id), crumb.title);
}

// Moves cards into a board card on this board, to the right of what's already in it.
export async function sendInto(ids, board) {
  const target = await api.canvas(board.data.childCanvasId);
  const free = (target.items || []).filter(i => !i.parentItemId && i.type !== 'line');
  const x = free.length ? Math.max(...free.map(i => i.x + (i.w || 240))) + 40 : 80;
  const y = free.length ? Math.min(...free.map(i => i.y)) : 80;
  movedTo(await placeAll(ids, true, x, y, board.data.childCanvasId), board._childTitle || 'the board');
}

function movedTo(placed, title) {
  if (placed) toast(`Moved ${placed.length === 1 ? '' : placed.length + ' cards '}to ${title}`);
}

export async function pasteClipboard(wx, wy) {
  if (!state.clipboard) return;
  const sel = state.selectedId ? state.view.items.find(i => i.id === state.selectedId) : null;
  const x = wx != null ? wx : ((sel && sel.x) || 80) + 24;
  const y = wy != null ? wy : ((sel && sel.y) || 80) + 24;
  const { ids, cut } = state.clipboard;
  if (await placeAll(ids, cut, x, y)) {
    if (cut) state.clipboard = null; // cut cards move once
    toast('Pasted');
  }
}

export async function duplicateSelected() {
  const items = selectedItems().filter(i => i.type !== 'line');
  if (!items.length) return;
  // A card inside a column is duplicated onto the canvas next to its column.
  const first = items[0];
  const col = first.parentItemId && state.view.items.find(x => x.id === first.parentItemId);
  const at = col || first;
  await placeAll(
    items.map(i => i.id),
    false,
    (at.x || 0) + 28,
    (at.y || 0) + 28
  );
}

// Locks (or unlocks) the whole selection, following the primary card's state.
export async function toggleLock() {
  const primary = state.view.items.find(x => x.id === state.selectedId);
  if (!primary) return;
  const locked = !isLocked(primary);
  const items = selectedItems();
  for (const it of items) {
    it.data = Object.assign({}, it.data, { locked });
    refreshItem(it);
  }
  await Promise.all(items.map(it => api.patch(it.id, { data: { locked } })));
  toast(locked ? 'Position locked' : 'Position unlocked');
  closeCtx();
}
