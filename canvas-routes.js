'use strict';

// Canvases and the items on them: read and edit a canvas, create, edit,
// copy and move items, and search board titles and card text.

const express = require('express');
const { isDeepStrictEqual } = require('node:util');

const {
  db,
  stmt,
  id,
  rootCanvasId,
  rowToItem,
  saveItem,
  canvasLinkId,
  breadcrumb,
  itemsForCanvas,
  RICH_TYPES,
  toRich,
} = require('./db');
const { copyItemDeep, moveItemDeep } = require('./copymove');
const {
  taskAuth,
  filingLog: {
    filingLogId,
    filingLogRevision,
    filingLogState,
    filingLogTarget,
    canAppendFilingLog,
    canCreateFilingLog,
    canMoveFilingLog,
    recordFilingLog,
  } = {},
} = require('./tasks-api');
const tasklist = require('./tasklist');

const BOARD_ICONS = [
  'layout-grid',
  'book-open',
  'monitor',
  'clock',
  'heart',
  'house',
  'lightbulb',
  'palette',
  'briefcase',
  'sparkles',
  'glasses',
  'landmark',
  'compass',
  'camera',
  'music',
  'pen-tool',
  'layers',
  'folder',
  'star',
  'zap',
  'globe',
  'cpu',
  'leaf',
  'target',
];
const randomBoardIcon = () => BOARD_ICONS[Math.floor(Math.random() * BOARD_ICONS.length)];

const router = express.Router();
const filingLogUnavailable = res => res.status(503).json({ error: 'filing log is unavailable' });
const filingLogAuth = (req, res, next) => {
  const read = req.method === 'GET' || req.method === 'HEAD';
  const requested = read ? req.query.filingLog === 'true' : req.body?.filingLog === true;
  if (!requested) return next();
  return filingLogRevision ? taskAuth(req, res, next) : filingLogUnavailable(res);
};

// A card may only sit inside a live column on its own canvas, and columns
// never nest (two columns parenting each other would both vanish).
function badParent(parentItemId, canvasId, selfId, selfType) {
  if (parentItemId == null) return false;
  if (selfType === 'column') return true;
  const p = stmt.getItem.get(parentItemId);
  return !p || p.type !== 'column' || p.canvasId !== canvasId || p.id === selfId;
}

function shortcutTarget(data) {
  const targetCanvasId = canvasLinkId(data, 'targetCanvasId');
  return targetCanvasId && stmt.getCanvas.get(targetCanvasId);
}

function itemLinkError(it, data) {
  if (!data || typeof data !== 'object') return null;
  if (Object.hasOwn(data, 'childCanvasId') && !isDeepStrictEqual(data.childCanvasId, it.data?.childCanvasId)) {
    return 'bad childCanvasId';
  }
  if (it.type === 'shortcut' && Object.hasOwn(data, 'targetCanvasId') && !shortcutTarget(data)) {
    return 'bad targetCanvasId';
  }
  return null;
}

// A pinned comment's thread (#182): the union by entry id of what is stored and
// what the client last saw plus its reply, ordered by `at`, so two devices
// replying at once both keep theirs. `text` follows the merged entries.
function mergeEntries(stored, mine) {
  const byId = new Map();
  for (const e of [...(Array.isArray(stored) ? stored : []), ...mine]) {
    if (e && e.id && !byId.has(e.id)) byId.set(e.id, e);
  }
  const entries = [...byId.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
  return { entries, text: entries.map(e => e.text).join('\n') };
}

// ---- Canvas ----------------------------------------------------------------
// A board card shows its child canvas's title, colour, icon, card count and
// whether agents may read it (`agentAccess`, off by default: docs/agent-addon.md A3).
function childFields(it) {
  const child = stmt.getCanvas.get(it.data.childCanvasId);
  return {
    _childTitle: child ? child.title : 'Board',
    _childCount: stmt.childCount.get(it.data.childCanvasId).c,
    _childColor: child ? child.color : 'slate',
    _childIcon: child ? child.icon || 'layout-grid' : 'layout-grid',
    _childAgentAccess: !!(child && child.agentAccess),
  };
}
const canvasOut = c => Object.assign({}, c, { agentAccess: !!c.agentAccess });

router.get('/api/root', filingLogAuth, (req, res) => {
  const root = rootCanvasId();
  res.json(req.query.filingLog === 'true' ? filingLogState(root) : { rootCanvasId: root });
});

router.get('/api/canvas/:id', filingLogAuth, (req, res) => {
  const canvas = stmt.getCanvas.get(req.params.id);
  if (!canvas) return res.status(404).json({ error: 'not found' });
  const logId = req.query.filingLog === 'true' ? filingLogId() : undefined;
  const items = itemsForCanvas(canvas.id).map(it => {
    if (it.id === logId && it.type === 'document') return { ...it, filingLogRevision: filingLogRevision(it.data) };
    if (it.type === 'board' && it.data && it.data.childCanvasId) return Object.assign({}, it, childFields(it));
    // A shortcut shows its target board, or null once that board is trashed.
    if (it.type === 'shortcut') {
      const t = shortcutTarget(it.data);
      return Object.assign({}, it, {
        _target: t ? { title: t.title, color: t.color, icon: t.icon || 'layout-grid' } : null,
      });
    }
    return it;
  });
  res.json({ canvas: canvasOut(canvas), items, breadcrumb: breadcrumb(canvas.id) });
});

router.patch('/api/canvas/:id', (req, res) => {
  const canvas = stmt.getCanvas.get(req.params.id);
  if (!canvas) return res.status(404).json({ error: 'not found' });
  const { title, color, icon, agentAccess } = req.body || {};
  if (typeof title === 'string') canvas.title = title.slice(0, 200);
  if (typeof color === 'string') canvas.color = color;
  if (typeof icon === 'string') canvas.icon = icon;
  if (typeof agentAccess === 'boolean') canvas.agentAccess = agentAccess ? 1 : 0;
  stmt.updateCanvas.run(canvas);
  res.json(canvasOut(canvas));
});

// ---- Items -----------------------------------------------------------------
const invalidTaskStatus = tasks => tasks.some(t => 'status' in t && !tasklist.STATUSES.includes(t.status));
const badTaskStatus = res => res.status(400).json({ error: 'status must be open, done or stale' });

router.post('/api/item', filingLogAuth, (req, res) => {
  const b = req.body || {};
  const canvas = stmt.getCanvas.get(b.canvasId);
  if (!canvas) return res.status(400).json({ error: 'bad canvasId' });
  const filingLog = b.filingLog === true;
  if (!filingLog && b.type === 'document' && b.data?.filingLog === true) {
    return res.status(400).json({ error: 'filing log creation requires the filing log request flag' });
  }
  const logToMove = filingLog && b.type === 'board' ? b.filingLogItemId : undefined;
  if (
    filingLog &&
    (b.type === 'board'
      ? b.canvasId !== rootCanvasId() || b.data?.title !== 'Logs'
      : b.type !== 'document' || !b.data || typeof b.data !== 'object' || Array.isArray(b.data))
  ) {
    return res.status(400).json({ error: 'invalid filing log item' });
  }
  if (badParent(b.parentItemId, b.canvasId, null, b.type || 'note')) {
    return res.status(400).json({ error: 'bad parentItemId' });
  }
  if (b.type === 'shortcut' && !shortcutTarget(b.data)) {
    return res.status(400).json({ error: 'bad targetCanvasId' });
  }

  const item = {
    id: id('i_'),
    canvasId: b.canvasId,
    parentItemId: b.parentItemId || null,
    type: b.type || 'note',
    x: Math.round(b.x ?? 60),
    y: Math.round(b.y ?? 60),
    w: Math.round(b.w || 240),
    h: b.h != null ? Math.round(b.h) : null,
    z: Math.max(0, stmt.maxZ.get().m || 0) + 1,
    color: b.color || null,
    data: b.data || {},
    createdAt: Date.now(),
  };
  if (filingLog && item.type === 'document') item.data.filingLog = true;
  else if (typeof item.data === 'object') delete item.data.filingLog;
  if (RICH_TYPES.has(item.type)) item.data = toRich(item.data);
  if (Array.isArray(item.data.tasks)) {
    const tasks = tasklist.withIds(item.data.tasks, () => id('t_'));
    if (item.type === 'todo' && invalidTaskStatus(tasks)) return badTaskStatus(res);
    item.data.tasks = item.type === 'todo' ? tasklist.stampStatus(tasks.map(tasklist.upgradeTask), [], null) : tasks;
  }

  const created = db.transaction(() => {
    let dedicated;
    if (filingLog) {
      const target = item.type === 'board' ? null : canvas.id;
      const choice = filingLogTarget();
      const sourceOk =
        logToMove === undefined ? canCreateFilingLog() : typeof logToMove === 'string' && canMoveFilingLog(logToMove);
      if (target !== choice.id || !sourceOk) return false;
      dedicated = choice.dedicated;
    }
    // A board item owns a freshly created child canvas.
    if (item.type === 'board') {
      const childId = id('c_');
      const icon = (item.data && item.data.icon) || randomBoardIcon();
      const child = {
        id: childId,
        title: item.data.title || 'Untitled board',
        parentCanvasId: item.canvasId,
        color: item.color || 'slate',
        icon,
        createdAt: Date.now(),
      };
      stmt.insertCanvas.run(child);
      item.data = { childCanvasId: childId };
      if (filingLog) {
        stmt.updateCanvas.run({ ...child, agentAccess: 1 });
        if (logToMove !== undefined && !moveItemDeep([{ id: logToMove, x: 60, y: 60 }], childId)) {
          throw new Error('filing log cannot be moved');
        }
        recordFilingLog(childId, logToMove, dedicated);
      }
    } else if (filingLog) {
      recordFilingLog(canvas.id, item.id);
    }
    stmt.insertItem.run(Object.assign({}, item, { data: JSON.stringify(item.data) }));
    return true;
  })();
  if (!created) return res.status(409).json({ error: 'filing log source or destination changed' });

  if (item.type === 'board' && item.data.childCanvasId) Object.assign(item, childFields(item));

  res.json(item);
});

router.patch('/api/item/:id', filingLogAuth, (req, res) => {
  const row = stmt.getItem.get(req.params.id);
  if (!row) return res.status(404).json({ error: 'not found' });
  const it = rowToItem(row);
  const b = req.body || {};
  const filingLog = b.filingLog === true;
  const linkError = itemLinkError(it, b.data);
  if (linkError) return res.status(400).json({ error: linkError });
  const { title, icon } = b.data || {};
  // Clients can echo null title or icon during a move. Null color clears the color.
  const editsTitleOrIcon = title != null || icon != null;
  let childCanvas;
  if (it.type === 'board' && (b.color !== undefined || editsTitleOrIcon)) {
    const childCanvasId = canvasLinkId(it.data, 'childCanvasId');
    childCanvas = childCanvasId && stmt.getCanvas.get(childCanvasId);
    if (!childCanvas) return res.status(400).json({ error: 'bad childCanvasId' });
  }
  for (const k of ['x', 'y', 'w', 'h', 'z']) {
    if (b[k] != null) it[k] = Math.round(b[k]);
  }
  if (b.color !== undefined) it.color = b.color;
  // The one type change: a note whose text is a hex colour becomes a swatch.
  if (b.type === 'swatch' && it.type === 'note') it.type = 'swatch';
  if (b.parentItemId !== undefined) it.parentItemId = b.parentItemId;
  // Checked only when the parent changes, so an old row with an odd parent can
  // still be edited. Moving to another canvas is POST /move, never PATCH.
  if (b.parentItemId !== undefined && badParent(it.parentItemId, it.canvasId, it.id, it.type)) {
    return res.status(400).json({ error: 'bad parentItemId' });
  }
  if (b.data && typeof b.data === 'object') {
    delete b.data.filingLog;
    const stored = it.data.tasks;
    const storedEntries = it.data.entries;
    const { childCanvasId: ignoredChild, __proto__: ignoredProto, ...changes } = b.data; // oxlint-disable-line no-unused-vars -- never merge structural keys
    it.data = { ...it.data, ...changes };
    if (Array.isArray(b.data.entries)) Object.assign(it.data, mergeEntries(storedEntries, b.data.entries));
    if (Array.isArray(b.data.tasks)) {
      const todo = it.type === 'todo';
      const mine = tasklist.withIds(b.data.tasks, () => id('t_'));
      if (todo && invalidTaskStatus(mine)) return badTaskStatus(res);
      const tasks =
        Array.isArray(b.baseTasks) && Array.isArray(stored) ? tasklist.merge(b.baseTasks, stored, mine, todo) : mine;
      it.data.tasks = todo ? tasklist.stampStatus(tasks, Array.isArray(stored) ? stored : [], Date.now()) : tasks;
    }
  }

  // A client from before rich text may still send title/body: rebuild the body
  // from them so the edit isn't stored somewhere nothing renders.
  if (RICH_TYPES.has(it.type) && b.data && (b.data.title != null || b.data.body != null)) {
    const { doc, text, ...rest } = it.data; // oxlint-disable-line no-unused-vars -- dropped on purpose
    it.data = toRich(rest);
  }

  const saved = db.transaction(() => {
    if (filingLog && !canAppendFilingLog(it, b.filingLogRevision)) return false;
    if (childCanvas) {
      if (b.color !== undefined) childCanvas.color = b.color;
      if (title != null) childCanvas.title = String(title).slice(0, 200);
      if (icon != null) childCanvas.icon = String(icon);
      if (editsTitleOrIcon) {
        delete it.data.title;
        delete it.data.icon;
      }
      stmt.updateCanvas.run(childCanvas);
    }
    saveItem(it);
    if (filingLog) recordFilingLog(it.canvasId, it.id);
    return true;
  })();
  if (!saved) return res.status(409).json({ error: 'filing log source or destination changed' });

  res.json(it);
});

// Bulk position update (used after multi-select drags / reflows)
router.patch('/api/items', (req, res) => {
  const updates = (req.body && req.body.updates) || [];
  for (const u of updates) {
    if (u.parentItemId === undefined && !u.data) continue;
    const row = stmt.getItem.get(u.id);
    if (!row) continue;
    if (u.parentItemId !== undefined && badParent(u.parentItemId, row.canvasId, row.id, row.type)) {
      return res.status(400).json({ error: 'bad parentItemId', id: u.id });
    }
    // This route still only saves positions and parents, but refuses invalid links.
    const linkError = u.data && itemLinkError(rowToItem(row), u.data);
    if (linkError) return res.status(400).json({ error: linkError, id: u.id });
  }
  db.transaction(() => {
    for (const u of updates) {
      const row = stmt.getItem.get(u.id);
      if (!row) continue;
      const it = rowToItem(row);
      for (const k of ['x', 'y', 'w', 'h', 'z']) if (u[k] != null) it[k] = Math.round(u[k]);
      if (u.parentItemId !== undefined) it.parentItemId = u.parentItemId;
      saveItem(it);
    }
  })();
  res.json({ ok: true });
});

// Copy (deep: column cards, nested boards and everything on them) or move an
// item to { canvasId, x, y }. The MCP add-on and templates use these; the board's
// paste, cut/paste and duplicate send all their cards at once to /api/items/*.
function placeTarget(req, res) {
  const b = req.body || {};
  if (!stmt.getItem.get(req.params.id)) {
    res.status(404).json({ error: 'not found' });
    return null;
  }
  if (!stmt.getCanvas.get(b.canvasId)) {
    res.status(400).json({ error: 'bad canvasId' });
    return null;
  }
  return { canvasId: b.canvasId, list: [{ id: req.params.id, x: Math.round(b.x || 0), y: Math.round(b.y || 0) }] };
}

router.post('/api/item/:id/copy', (req, res) => {
  const t = placeTarget(req, res);
  if (!t) return;
  const [newId] = db.transaction(() => copyItemDeep(t.list, t.canvasId))();
  res.json(rowToItem(stmt.getItem.get(newId)));
});

router.post('/api/item/:id/move', filingLogAuth, (req, res) => {
  const t = placeTarget(req, res);
  if (!t) return;
  const filingLog = req.body?.filingLog === true;
  const itemId = req.params.id;
  const ok = db.transaction(() => {
    if (filingLog && (t.canvasId !== filingLogTarget().id || !canMoveFilingLog(itemId))) return null;
    const moved = moveItemDeep(t.list, t.canvasId);
    if (moved && filingLog) recordFilingLog(t.canvasId, itemId);
    return moved;
  })();
  if (ok === null) return res.status(409).json({ error: 'filing log cannot be moved' });
  if (!ok) return res.status(400).json({ error: 'cannot move a board inside itself' });
  const item = rowToItem(stmt.getItem.get(itemId));
  res.json(filingLog ? { ...item, filingLogRevision: filingLogRevision(item.data) } : item);
});

// Copy or move several cards in one transaction: { canvasId, items: [{ id, x, y }] }.
// Lines between them come along only this way (db.js). Replies { items } in
// request order: the moved items, or the root of each copy.
function batchTarget(req, res) {
  const b = req.body || {};
  const fail = (status, error) => void res.status(status).json({ error });
  if (typeof b.canvasId !== 'string' || !stmt.getCanvas.get(b.canvasId)) return fail(400, 'bad canvasId');
  if (!Array.isArray(b.items) || !b.items.length) return fail(400, 'items must be a non-empty array');
  if (!b.items.every(e => typeof e?.id === 'string' && stmt.getItem.get(e.id))) return fail(404, 'not found');
  return {
    canvasId: b.canvasId,
    list: b.items.map(e => ({ id: e.id, x: Math.round(+e.x || 0), y: Math.round(+e.y || 0) })),
  };
}
// null for a listed line left behind because one of its cards wasn't copied.
const itemsReply = (res, ids) => res.json({ items: ids.map(i => stmt.getItem.get(i)).map(r => r && rowToItem(r)) });

router.post('/api/items/copy', (req, res) => {
  const t = batchTarget(req, res);
  if (t) itemsReply(res, db.transaction(() => copyItemDeep(t.list, t.canvasId))());
});

router.post('/api/items/move', (req, res) => {
  const t = batchTarget(req, res);
  if (!t) return;
  if (!db.transaction(() => moveItemDeep(t.list, t.canvasId))())
    return res.status(400).json({ error: 'cannot move a board inside itself' });
  itemsReply(
    res,
    t.list.map(e => e.id)
  );
});

// ---- Search ----------------------------------------------------------------
// Board titles and card text: rich bodies (`data.text`), titles, link URLs, file
// names and to-do tasks. Trashed rows are tagged, so `trashedBy IS NULL` skips
// them and everything inside a trashed board.
const searchItems = db.prepare(`
  SELECT id, canvasId, type, data FROM items
  WHERE trashedBy IS NULL AND type != 'board' AND (
    json_extract(data, '$.text') LIKE @q ESCAPE '\\' OR json_extract(data, '$.title') LIKE @q ESCAPE '\\'
    OR json_extract(data, '$.url') LIKE @q ESCAPE '\\' OR json_extract(data, '$.name') LIKE @q ESCAPE '\\'
    OR json_extract(data, '$.caption') LIKE @q ESCAPE '\\'
    OR EXISTS (SELECT 1 FROM json_each(items.data, '$.tasks') WHERE json_extract(value, '$.text') LIKE @q ESCAPE '\\')
  ) ORDER BY createdAt DESC LIMIT 50`);
const searchBoards = db.prepare(
  `SELECT id, title FROM canvases WHERE trashedBy IS NULL AND title LIKE @q ESCAPE '\\' ORDER BY createdAt DESC LIMIT 25`
);

// The first line of the card that contains the query (or its first line).
function snippet(data, q) {
  const lines = [data.title, data.text, data.caption, data.name, data.url, ...(data.tasks || []).map(t => t.text)]
    .filter(Boolean)
    .flatMap(s => String(s).split('\n'))
    .map(l => l.trim())
    .filter(Boolean);
  const hit = lines.find(l => l.toLowerCase().includes(q.toLowerCase())) || lines[0] || '';
  return hit.slice(0, 140);
}

router.get('/api/search', (req, res) => {
  const q = String(req.query.q || '')
    .trim()
    .slice(0, 100);
  if (!q) return res.json({ results: [] });
  const like = { q: '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%' };
  const trails = new Map(); // many results share a board
  const trail = id =>
    trails.get(id) ||
    trails
      .set(
        id,
        breadcrumb(id).map(c => c.title)
      )
      .get(id);
  const boards = searchBoards
    .all(like)
    .map(c => ({ kind: 'board', canvasId: c.id, title: c.title, path: trail(c.id) }));
  const cards = searchItems.all(like).map(r => ({
    kind: 'item',
    id: r.id,
    canvasId: r.canvasId,
    type: r.type,
    title: snippet(JSON.parse(r.data || '{}'), q),
    path: trail(r.canvasId),
  }));
  res.json({ results: [...boards, ...cards] });
});

module.exports = router;
