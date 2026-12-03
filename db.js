'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { STATUSES, withIds, copyTasks } = require('./tasklist');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'board.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Storage: a SQLite database queried directly on every request.
// ---------------------------------------------------------------------------
const id = (p = '') => p + crypto.randomBytes(9).toString('base64url');

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS canvases (
    id TEXT PRIMARY KEY, title TEXT, parentCanvasId TEXT, color TEXT, createdAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, canvasId TEXT NOT NULL, parentItemId TEXT, type TEXT,
    x INTEGER, y INTEGER, w INTEGER, h INTEGER, z INTEGER, color TEXT,
    data TEXT, createdAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE INDEX IF NOT EXISTS idx_items_canvas ON items(canvasId);
  CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parentItemId);
`);

// Additive columns for existing DBs. `trashedBy` holds the id of the item whose
// deletion trashed the row, so restoring that item brings back exactly its subtree.
const colsOf = t =>
  db
    .prepare(`PRAGMA table_info(${t})`)
    .all()
    .map(c => c.name);
if (!colsOf('canvases').includes('icon')) db.exec('ALTER TABLE canvases ADD COLUMN icon TEXT');
// 1 = agents may read the board (docs/agent-addon.md A3); NULL/0 = blocked, the default.
if (!colsOf('canvases').includes('agentAccess')) db.exec('ALTER TABLE canvases ADD COLUMN agentAccess INTEGER');
for (const t of ['canvases', 'items']) {
  if (!colsOf(t).includes('trashedBy')) db.exec(`ALTER TABLE ${t} ADD COLUMN trashedBy TEXT`);
  if (!colsOf(t).includes('trashedAt')) db.exec(`ALTER TABLE ${t} ADD COLUMN trashedAt INTEGER`);
}

// Prepared statements (created once, reused per request). Every read skips
// trashed rows, so a trashed item or canvas looks deleted to the rest of the app.
const LIVE = 'trashedBy IS NULL';
const stmt = {
  getMeta: db.prepare(`SELECT value FROM meta WHERE key = ?`),
  setMeta: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
                       ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  getCanvas: db.prepare(`SELECT * FROM canvases WHERE id = ? AND ${LIVE}`),
  insertCanvas: db.prepare(`INSERT INTO canvases (id, title, parentCanvasId, color, icon, createdAt)
                            VALUES (@id, @title, @parentCanvasId, @color, @icon, @createdAt)`),
  updateCanvas: db.prepare(
    `UPDATE canvases SET title = @title, color = @color, icon = @icon, agentAccess = @agentAccess WHERE id = @id`
  ),
  setCanvasParent: db.prepare(`UPDATE canvases SET parentCanvasId = ? WHERE id = ?`),
  trashCanvas: db.prepare(`UPDATE canvases SET trashedBy = ?, trashedAt = ? WHERE id = ?`),
  getItem: db.prepare(`SELECT * FROM items WHERE id = ? AND ${LIVE}`),
  itemsForCanvas: db.prepare(
    `SELECT * FROM items WHERE canvasId = ? AND ${LIVE} ORDER BY COALESCE(z, 0), createdAt, id`
  ),
  itemsByParent: db.prepare(`SELECT * FROM items WHERE parentItemId = ? AND ${LIVE}`),
  // Live lines with an end, and pinned comments with their anchor, on any of the ids (a JSON array).
  attachedTo: db.prepare(`SELECT * FROM items WHERE type IN ('line', 'comment') AND ${LIVE}
                       AND (json_extract(data, '$.from.id') IN (SELECT value FROM json_each(@ids))
                         OR json_extract(data, '$.to.id') IN (SELECT value FROM json_each(@ids))
                         OR json_extract(data, '$.anchor.id') IN (SELECT value FROM json_each(@ids)))`),
  todoItems: db.prepare(`SELECT * FROM items WHERE type = 'todo' AND ${LIVE} ORDER BY createdAt, id`),
  itemsByCanvas: db.prepare(`SELECT * FROM items WHERE canvasId = ? AND ${LIVE}`),
  maxZ: db.prepare(`SELECT MAX(z) AS m FROM items`),
  childCount: db.prepare(`SELECT COUNT(*) AS c FROM items WHERE canvasId = ? AND parentItemId IS NULL AND ${LIVE}`),
  insertItem: db.prepare(`INSERT INTO items (id, canvasId, parentItemId, type, x, y, w, h, z, color, data, createdAt)
                          VALUES (@id, @canvasId, @parentItemId, @type, @x, @y, @w, @h, @z, @color, @data, @createdAt)`),
  updateItem:
    db.prepare(`UPDATE items SET canvasId=@canvasId, parentItemId=@parentItemId, type=@type, x=@x, y=@y, w=@w, h=@h,
                          z=@z, color=@color, data=@data WHERE id=@id`),
  trashItem: db.prepare(`UPDATE items SET trashedBy = ?, trashedAt = ? WHERE id = ?`),
  restoreItems: db.prepare(`UPDATE items SET trashedBy = NULL, trashedAt = NULL WHERE trashedBy = ?`),
  restoreCanvases: db.prepare(`UPDATE canvases SET trashedBy = NULL, trashedAt = NULL WHERE trashedBy = ?`),
  // Trash: rows a delete started from (trashedBy = own id), newest first.
  trashRoots: db.prepare(`SELECT * FROM items WHERE trashedBy = id ORDER BY trashedAt DESC, id`),
  anyItem: db.prepare(`SELECT * FROM items WHERE id = ?`),
  trashedAttached: db.prepare(`SELECT * FROM items WHERE type IN ('line', 'comment') AND trashedBy = ?`),
  anyCanvas: db.prepare(`SELECT * FROM canvases WHERE id = ?`),
  freeFromColumn: db.prepare(`UPDATE items SET parentItemId = NULL, x = ?, y = ? WHERE id = ?`),
  trashedSrcs: db.prepare(
    `SELECT DISTINCT json_extract(data, '$.src') AS src FROM items WHERE trashedBy IS NOT NULL
       AND json_extract(data, '$.src') IS NOT NULL`
  ),
  srcInUse: db.prepare(`SELECT 1 FROM items WHERE json_extract(data, '$.src') = ? LIMIT 1`),
  purgeItems: db.prepare(`DELETE FROM items WHERE trashedBy IS NOT NULL`),
  purgeCanvases: db.prepare(`DELETE FROM canvases WHERE trashedBy IS NOT NULL`),
};

// Seed a root 'Home' canvas on first run.
if (!stmt.getMeta.get('rootCanvasId')) {
  const rootId = id('c_');
  db.transaction(() => {
    stmt.insertCanvas.run({
      id: rootId,
      title: 'Home',
      parentCanvasId: null,
      color: 'slate',
      icon: null,
      createdAt: Date.now(),
    });
    stmt.setMeta.run('rootCanvasId', rootId);
  })();
}
function rootCanvasId() {
  return stmt.getMeta.get('rootCanvasId')?.value;
}

process.on('SIGINT', () => {
  db.close();
  process.exit(0);
});
process.on('SIGTERM', () => {
  db.close();
  process.exit(0);
});

// ---------------------------------------------------------------------------
// Mapping helpers: rows <-> API objects. `data` is stored as a JSON string but
// the API (and the frontend) always work with it as an object.
// ---------------------------------------------------------------------------
function rowToItem(row) {
  const data = row.data ? JSON.parse(row.data) : {};
  if (row.type === 'todo' && Array.isArray(data?.tasks)) {
    for (const task of data.tasks) {
      if (task && typeof task === 'object' && 'status' in task && !STATUSES.includes(task.status)) {
        task.status = 'open';
      }
    }
  }
  return { ...row, data };
}

// The write half of `rowToItem`: stores an item whose `data` is an object.
// Every write of an existing item row goes through here.
function saveItem(it) {
  stmt.updateItem.run({
    id: it.id,
    canvasId: it.canvasId,
    parentItemId: it.parentItemId ?? null,
    type: it.type,
    x: it.x,
    y: it.y,
    w: it.w,
    h: it.h ?? null,
    z: it.z,
    color: it.color ?? null,
    data: JSON.stringify(it.data),
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function breadcrumb(canvasId) {
  const trail = [];
  let cur = stmt.getCanvas.get(canvasId);
  let guard = 0;
  while (cur && guard++ < 100) {
    trail.unshift({ id: cur.id, title: cur.title });
    cur = cur.parentCanvasId ? stmt.getCanvas.get(cur.parentCanvasId) : null;
  }
  return trail;
}

function itemsForCanvas(canvasId) {
  return stmt.itemsForCanvas.all(canvasId).map(rowToItem);
}

// Collect an item's whole live subtree: the item, cards parented to it (column
// contents), and for boards every nested canvas and the items on it. Nothing is
// written here, so callers can copy a board into its own subtree without the copy
// feeding back into the walk.
function collectSubtree(itemId) {
  const items = [],
    canvases = [],
    seen = new Set();
  const addItem = row => {
    if (!row || seen.has(row.id)) return;
    seen.add(row.id);
    items.push(row);
    for (const k of stmt.itemsByParent.all(row.id)) addItem(k);
    const data = row.data ? JSON.parse(row.data) : {};
    if (row.type === 'board' && data.childCanvasId) addCanvas(data.childCanvasId);
  };
  const addCanvas = cid => {
    const c = stmt.getCanvas.get(cid);
    if (!c || seen.has(cid)) return;
    seen.add(cid);
    canvases.push(c);
    for (const r of stmt.itemsByCanvas.all(cid)) if (!r.parentItemId) addItem(r);
  };
  addItem(stmt.getItem.get(itemId));
  // Lines and pinned comments attached to any of these cards belong to the subtree
  // too, so they're trashed, restored, purged and copied with their cards instead
  // of lingering unseen.
  const ids = JSON.stringify(items.map(r => r.id));
  for (const r of stmt.attachedTo.all({ ids })) addItem(r);
  return { items, canvases };
}

// The ends that attach an item to cards: a line's two, a pinned comment's anchor
// (both `{ id }` or a free `{ x, y }`).
const ENDS = ['from', 'to', 'anchor'];

// A copied or moved line or pin keeps only ends inside the subtree: one still
// attached to a card left behind would point across boards (and never draw).
const strandedLine = (r, inside) => {
  if (r.type !== 'line' && r.type !== 'comment') return false;
  const d = r.data ? JSON.parse(r.data) : {};
  return ENDS.some(k => d[k] && d[k].id && !inside.has(d[k].id));
};

// Where a card sits on its board: its own spot, or its column's if it's in one.
// `rowOf` finds a parent row; a card whose column is gone keeps its own spot.
const cardSpot = (r, rowOf) => {
  while (r.parentItemId) {
    const p = rowOf(r.parentItemId);
    if (!p) break;
    r = p;
  }
  return { x: r.x, y: r.y };
};

// Turns each attached end for which `away(cardId)` holds into a free point at
// `spot(cardId)`: the client can't draw an end whose card isn't on the line's
// board, so the line would turn invisible and unselectable.
function freeLineEnds(r, away, spot) {
  const data = JSON.parse(r.data);
  const ends = ENDS.filter(k => data[k]?.id && away(data[k].id));
  for (const k of ends) data[k] = spot(data[k].id);
  if (ends.length) saveItem({ ...r, data });
}

// Move an item and its subtree to the trash. Rows are tagged with the item's id
// so `restoreItem` brings back exactly this deletion. Run inside a transaction.
function trashItemDeep(itemId) {
  const { items, canvases } = collectSubtree(itemId);
  const now = Date.now();
  for (const r of items) stmt.trashItem.run(itemId, now, r.id);
  for (const c of canvases) stmt.trashCanvas.run(itemId, now, c.id);
}

// Brings back exactly the rows one delete trashed. A card whose column was
// deleted separately comes back loose where that column stood (its own x/y
// only ordered it inside the column). A line whose other card was moved to
// another board meanwhile comes back with that end free at the card's spot
// (its old spot on this board isn't kept).
function restoreItem(itemId) {
  const lines = stmt.trashedAttached.all(itemId);
  const n = stmt.restoreItems.run(itemId).changes + stmt.restoreCanvases.run(itemId).changes;
  const live = id => stmt.getItem.get(id);
  // An end on a card still in the trash stays attached: restoring that card draws it again.
  for (const r of lines) {
    const elsewhere = cardId => {
      const card = live(cardId);
      return !!card && card.canvasId !== r.canvasId;
    };
    freeLineEnds(r, elsewhere, cardId => cardSpot(live(cardId), live));
  }
  const row = stmt.getItem.get(itemId);
  if (row && row.parentItemId && !stmt.getItem.get(row.parentItemId)) {
    const col = stmt.anyItem.get(row.parentItemId);
    stmt.freeFromColumn.run(col ? col.x : row.x, col ? col.y : row.y, itemId);
  }
  return n;
}

// Hard-delete everything in the trash. Returns the upload srcs no surviving item
// references, for the caller to unlink. Run inside a transaction.
function emptyTrash() {
  const srcs = stmt.trashedSrcs.all().map(r => r.src);
  const items = stmt.purgeItems.run().changes;
  stmt.purgeCanvases.run();
  return { items, orphanSrcs: srcs.filter(src => !stmt.srcInUse.get(src)) };
}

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
    if (Array.isArray(data.tasks)) data.tasks = copyTasks(data.tasks, () => id('t_'));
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

// ---------------------------------------------------------------------------
// Rich text: notes and comments keep one body, `data.doc` (TipTap JSON) plus
// `data.text` (its plain text, for search, the trash list and other readers).
// Plain-text writes (`title` / `body`, from older clients, the importer or a
// paste) are converted here, and old rows once at boot.
// ---------------------------------------------------------------------------
const RICH_TYPES = new Set(['note', 'comment']);
const para = line => (line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' });

const docText = n =>
  n.type === 'text' ? n.text || '' : (n.content || []).map(docText).join(n.type === 'doc' ? '\n' : '');

function toRich(data) {
  if (data.anchor) return data; // a pinned comment keeps plain-text entries (#181)
  if (data.doc) return typeof data.text === 'string' ? data : { ...data, text: docText(data.doc).trim() };
  const { title, body, ...rest } = data;
  const text = String(body ?? rest.text ?? '');
  const content = [];
  if (title) content.push({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: String(title) }] });
  if (text || !content.length) content.push(...text.split('\n').map(para));
  return { ...rest, doc: { type: 'doc', content }, text: [title, text].filter(Boolean).join('\n') };
}

// A boot migration: rewrites each row's data with `fix` in one transaction, after
// a backup copy of the database (board.pre-<name>-<time>.db). Returns the backup
// path, or null when there are no rows (nothing to do, no backup).
function migrateRows(name, rows, fix) {
  if (!rows.length) return null;
  const backup = path.join(DATA_DIR, `board.pre-${name}-${Date.now()}.db`);
  db.prepare('VACUUM INTO ?').run(backup); // consistent snapshot, synchronous (unlike db.backup())
  const update = db.prepare('UPDATE items SET data = ? WHERE id = ?');
  db.transaction(() => {
    for (const r of rows) update.run(JSON.stringify(fix(JSON.parse(r.data || '{}'))), r.id);
  })();
  return backup;
}

// Converts every note/comment still on title + body (trashed ones too).
function migrateRichText() {
  const rows = db
    .prepare(
      `SELECT id, data FROM items WHERE type IN ('note', 'comment') AND json_extract(data, '$.doc') IS NULL
         AND json_extract(data, '$.anchor') IS NULL`
    )
    .all();
  return migrateRows('richtext', rows, toRich);
}
migrateRichText();

// Tasks from before `status` (focus-redesign F1): a truthy `done` becomes
// `status: "done"` with `statusAt` null (when it was done is unknown), any other
// `status: "open"`; `done` and `stale` are dropped. Every to-do card, trashed
// ones too.
function migrateTaskStatus() {
  const rows = db
    .prepare(
      `SELECT id, data FROM items WHERE type = 'todo' AND json_type(data, '$.tasks') = 'array'
        AND EXISTS (SELECT 1 FROM json_each(items.data, '$.tasks') AS t WHERE t.type = 'object'
          AND (json_type(t.value, '$.done') IS NOT NULL OR json_type(t.value, '$.stale') IS NOT NULL))`
    )
    .all();
  return migrateRows('status', rows, data => ({
    ...data,
    tasks: data.tasks.map(t => {
      if (!t || typeof t !== 'object' || Array.isArray(t) || !('done' in t || 'stale' in t)) return t;
      const out = { ...t, status: t.done ? 'done' : 'open' };
      delete out.done;
      delete out.stale;
      if (t.done) out.statusAt = null;
      return out;
    }),
  }));
}
migrateTaskStatus();

// Older rows (imports, early canvas cards, copied cards) can hold tasks with no
// id, or an id another task also has, in the same list or another card. The
// merge, PATCH /api/tasks/:id and /focus can't address those. Give them fresh
// ids at boot: the oldest card keeps an id it shares. Writes and copies keep ids
// unique from then on (canvas-routes.js, copyItemDeep).
function migrateTaskIds() {
  const update = db.prepare('UPDATE items SET data = ? WHERE id = ?');
  const seen = new Set();
  let fixed = 0;
  db.transaction(() => {
    for (const r of db.prepare("SELECT id, data FROM items WHERE type = 'todo' ORDER BY createdAt, rowid").all()) {
      const data = JSON.parse(r.data || '{}');
      if (!Array.isArray(data.tasks)) continue;
      const tasks = withIds(data.tasks, () => id('t_'), seen);
      if (tasks === data.tasks) continue;
      update.run(JSON.stringify({ ...data, tasks }), r.id);
      fixed++;
    }
  })();
  return fixed;
}
migrateTaskIds();

const INBOX_KEY = 'inboxItemId'; // meta key: the task API's Inbox card

// The Inbox card, made on Home if it doesn't exist or was trashed. Call inside
// a transaction.
function inboxCard() {
  const known = stmt.getMeta.get(INBOX_KEY)?.value;
  const row = known && stmt.getItem.get(known);
  if (row && row.type === 'todo') return rowToItem(row);
  const card = {
    id: id('i_'),
    canvasId: rootCanvasId(),
    parentItemId: null,
    type: 'todo',
    x: 60,
    y: 60,
    w: 240,
    h: null,
    z: Math.max(0, stmt.maxZ.get().m || 0) + 1,
    color: null,
    data: { title: 'Inbox', tasks: [] },
    createdAt: Date.now(),
  };
  stmt.insertItem.run(Object.assign({}, card, { data: JSON.stringify(card.data) }));
  stmt.setMeta.run(INBOX_KEY, card.id);
  return card;
}

module.exports = {
  INBOX_KEY,
  inboxCard,
  DB_FILE,
  RICH_TYPES,
  toRich,
  migrateRichText,
  migrateTaskStatus,
  migrateTaskIds,
  db,
  stmt,
  id,
  rootCanvasId,
  rowToItem,
  saveItem,
  breadcrumb,
  itemsForCanvas,
  trashItemDeep,
  restoreItem,
  emptyTrash,
  copyItemDeep,
  moveItemDeep,
};
