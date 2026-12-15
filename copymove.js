'use strict';

// Copy and move cards between boards, deep: a column's cards, a board's nested
// boards and everything on them, and the lines and pins attached to them. A
// line travels only when every card it is attached to is in the same call.

const { stmt, id, rowToItem, saveItem, collectSubtree, ENDS, strandedLine, cardSpot, freeLineEnds } = require('./db');
const { copyTasks } = require('./tasklist');

// The subtrees of several cards (`list`: [{ id, x, y }]) as one. A listed card
// inside another listed card's subtree (a card in a listed column) travels with
// it, so `roots` holds only the top cards, by id. A line attached to two of the
// cards is counted once.
function collectMany(list) {
  const trees = new Map(list.map(e => [e.id, collectSubtree(e.id)]));
  const inOther = e => [...trees].some(([k, t]) => k !== e.id && t.items.some(r => r.id === e.id));
  const roots = new Map(list.filter(e => !inOther(e)).map(e => [e.id, e]));
  const all = [...roots.keys()].map(k => trees.get(k));
  const uniq = rows => [...new Map(rows.map(r => [r.id, r])).values()];
  return { roots, items: uniq(all.flatMap(t => t.items)), canvases: uniq(all.flatMap(t => t.canvases)) };
}

// Deep-copy cards (`list`: [{ id, x, y }], and their subtrees) onto `canvasId`,
// each top card at its (x, y). A line is copied when all its cards are, with its
// ends on the copies. Returns the copy of each listed card's id, in list order.
// Run inside a transaction.
function copyItemDeep(list, canvasId) {
  const { roots, items, canvases } = collectMany(list);
  const map = new Map();
  for (const r of items) map.set(r.id, id('i_'));
  for (const c of canvases) map.set(c.id, id('c_'));
  const now = Date.now();
  for (const c of canvases) {
    stmt.insertCanvas.run({
      ...c,
      id: map.get(c.id),
      parentCanvasId: map.get(c.parentCanvasId) || canvasId,
      createdAt: now,
    });
  }
  let z = Math.max(0, stmt.maxZ.get().m || 0);
  for (const r of items) {
    const root = roots.get(r.id);
    if (!root && strandedLine(r, map)) continue;
    const data = r.data ? JSON.parse(r.data) : {};
    if (data.childCanvasId) data.childCanvasId = map.get(data.childCanvasId);
    // A pin copied without its card is pinned to the board where the copy lands.
    if (root && data.anchor) data.anchor = { x: root.x, y: root.y };
    if (Array.isArray(data.tasks)) data.tasks = copyTasks(data.tasks, () => id('t_'), r.type === 'todo');
    // A shortcut to a board copied alongside it opens the copy, not the original.
    if (map.has(data.targetCanvasId)) data.targetCanvasId = map.get(data.targetCanvasId);
    for (const end of ENDS.map(k => data[k])) if (end && map.has(end.id)) end.id = map.get(end.id);
    stmt.insertItem.run({
      ...r,
      id: map.get(r.id),
      canvasId: map.get(r.canvasId) || canvasId,
      parentItemId: root ? null : map.get(r.parentItemId) || null,
      x: root ? root.x : r.x,
      y: root ? root.y : r.y,
      z: root ? ++z : r.z,
      data: JSON.stringify(data),
      createdAt: now,
    });
  }
  return list.map(e => map.get(e.id));
}

// Move cards (`list`: [{ id, x, y }], and the cards inside them) onto another
// canvas, each top card at its (x, y). A line moves, still attached, when all
// its cards move. Returns false, writing nothing, if that would put a board
// inside itself. Run inside a transaction.
function moveItemDeep(list, canvasId) {
  const { roots, items, canvases } = collectMany(list);
  if (canvases.some(c => c.id === canvasId)) return false;
  const nested = new Set(canvases.map(c => c.id));
  const before = new Map(items.map(r => [r.id, r])); // rows as they were, before this loop updates them
  const oldPos = cardId => cardSpot(before.get(cardId), pid => before.get(pid) || stmt.getItem.get(pid));
  for (const r of items) {
    if (nested.has(r.canvasId)) continue; // lives on a nested canvas: unchanged
    const root = roots.get(r.id);
    if (!root && strandedLine(r, before)) {
      // Stays with its other card; its end on a moved card becomes a free point where that card sat.
      freeLineEnds(r, cardId => before.has(cardId), oldPos);
      continue;
    }
    const it = rowToItem(r);
    if (root)
      Object.assign(it, { x: root.x, y: root.y, parentItemId: null, z: Math.max(0, stmt.maxZ.get().m || 0) + 1 });
    if (root && it.data.anchor) it.data.anchor = { x: root.x, y: root.y }; // a pin moved alone stays where it lands
    it.canvasId = canvasId;
    saveItem(it);
    if (it.type === 'board' && it.data.childCanvasId) stmt.setCanvasParent.run(canvasId, it.data.childCanvasId);
  }
  return true;
}

module.exports = { copyItemDeep, moveItemDeep };
