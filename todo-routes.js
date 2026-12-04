'use strict';

// To-do reads for the board's own screens: every list for Quick notes and the
// focus order for the /focus page. Unauthenticated like the other board routes;
// the task API (tasks-api.js) serves the same lists and order behind its token.

const express = require('express');

const { stmt, rootCanvasId, rowToItem } = require('./db');
const { focusView, markDone, setPlacements, parseLimit, LIMIT_MAX } = require('./focus');
const { normMove } = require('./tasklist');

const router = express.Router();

// ---- Quick notes -----------------------------------------------------------
// Every `todo` card in the tree is a Quick-notes list, wherever it sits on the
// board. The mobile Quick-notes screens read them all in one go instead of
// walking canvases; writes go back through the normal PATCH /api/item route.
router.get('/api/todos', (req, res) => {
  const lists = stmt.todoItems
    .all()
    .map(rowToItem)
    .map(it => {
      const canvas = stmt.getCanvas.get(it.canvasId);
      return {
        id: it.id,
        canvasId: it.canvasId,
        canvasTitle: canvas ? canvas.title : '',
        title: it.data.title || 'To-do',
        color: it.color || null,
        tags: Array.isArray(it.data.tags) ? it.data.tags : [],
        tasks: Array.isArray(it.data.tasks)
          ? it.data.tasks.map(task => ({ ...task, moved: normMove(task.moved) }))
          : [],
        createdAt: it.createdAt,
      };
    });
  res.json({ rootCanvasId: rootCanvasId(), lists });
});

router.get('/api/focus', (req, res) => {
  const limit = parseLimit(req.query.limit);
  if (limit === null) return res.status(400).json({ error: `limit must be 1 to ${LIMIT_MAX} or all` });
  res.json(focusView({ limit }));
});
router.post('/api/focus/:taskId/done', (req, res) => {
  if (!markDone(req.params.taskId)) return res.status(404).json({ error: 'no open task with that id' });
  res.json({ ok: true });
});
// Body `{ ids }`: the placed tasks, top first; `[]` clears every placement.
router.put('/api/focus/order', (req, res) => {
  const ids = req.body && req.body.ids;
  const ok =
    Array.isArray(ids) &&
    ids.length <= LIMIT_MAX &&
    ids.every(x => typeof x === 'string' && x) &&
    new Set(ids).size === ids.length;
  if (!ok) return res.status(400).json({ error: `ids must be up to ${LIMIT_MAX} distinct task ids` });
  setPlacements(ids);
  res.json(focusView({ limit: LIMIT_MAX }));
});

module.exports = router;
