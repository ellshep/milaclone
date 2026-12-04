'use strict';

// "Delete" moves an item and its whole subtree to the trash (rows are tagged,
// never removed); these routes trash, restore, list and empty it.

const express = require('express');
const fs = require('fs');
const path = require('path');

const { db, stmt, rowToItem, boardItemOut, trashItemDeep, restoreItem, emptyTrash } = require('./db');
const { UPLOAD_DIR } = require('./file-routes');

const router = express.Router();

router.delete('/api/item/:id', (req, res) => {
  if (!stmt.getItem.get(req.params.id)) return res.status(404).json({ error: 'not found' });
  db.transaction(() => trashItemDeep(req.params.id))();
  res.json({ ok: true });
});

router.post('/api/item/:id/restore', (req, res) => {
  const row = stmt.anyItem.get(req.params.id);
  if (row && row.trashedBy === row.id && !stmt.getCanvas.get(row.canvasId)) {
    return res.status(409).json({ error: 'its board is in the trash — restore that first' });
  }
  const restored = db.transaction(() => restoreItem(req.params.id))();
  if (!restored) return res.status(404).json({ error: 'not in trash' });
  res.json(boardItemOut(rowToItem(stmt.getItem.get(req.params.id))));
});

// ---- Trash -----------------------------------------------------------------
// One entry per delete (the item the user deleted, not everything inside it).
const trashTitle = (row, data) => {
  if (row.type === 'board' || row.type === 'shortcut') {
    const cid = row.type === 'board' ? data.childCanvasId : data.targetCanvasId;
    const c = cid && stmt.anyCanvas.get(cid);
    return (row.type === 'shortcut' ? 'Shortcut to ' : '') + ((c && c.title) || 'Board');
  }
  const t = data.title || data.name || data.body || data.text || data.url || '';
  return String(t).split('\n')[0].trim().slice(0, 80);
};

router.get('/api/trash', (req, res) => {
  const items = stmt.trashRoots.all().map(row => {
    const data = row.data ? JSON.parse(row.data) : {};
    const canvas = stmt.anyCanvas.get(row.canvasId);
    return {
      id: row.id,
      type: row.type,
      title: trashTitle(row, data),
      canvasId: row.canvasId,
      canvasTitle: canvas ? canvas.title : '',
      restorable: !!canvas && canvas.trashedBy == null,
      trashedAt: row.trashedAt,
    };
  });
  res.json({ items });
});

router.delete('/api/trash', (req, res) => {
  const { items, orphanSrcs } = db.transaction(emptyTrash)();
  let files = 0;
  for (const src of orphanSrcs) {
    if (!String(src).startsWith('/uploads/')) continue;
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(src)));
      files++;
    } catch {
      /* already gone */
    }
  }
  res.json({ items, files });
});

module.exports = router;
