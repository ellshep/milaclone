'use strict';

// Machine-client task API: create, list and update to-do tasks over HTTP with a
// bearer token, for integrations such as the voice-note pipeline and Alexa.
//
// There is no tasks table. A task is an entry in `items.data.tasks` of a `todo`
// card, the same lists the canvas and Quick notes edit. Tasks created here land
// in an "Inbox" todo card on Home (made on first use, its id kept in
// meta.inboxItemId) unless the request names another list. Both clients merge
// task arrays three-way (tasklist.js merge), so tasks appended here survive
// an edit made from a stale copy, and the extra fields below are passed through.

const crypto = require('crypto');
const express = require('express');
const {
  db,
  stmt,
  id,
  rootCanvasId,
  rowToItem,
  saveItem,
  breadcrumb,
  canvasLinkId,
  inboxCard,
  INBOX_KEY,
} = require('./db');
const { STATUSES, normTask, isBlank, isOpen, newTask, moveTask, setStatus, applyRanks } = require('./tasklist');
const { focusView, digestView, parseLimit, inTemplates, hasLabel, LIMIT_MAX } = require('./focus');
const {
  BadRequest,
  bad,
  MOVE_REASON_MAX,
  cleanTitle,
  cleanNotes,
  cleanTags,
  cleanDue,
  cleanBool,
  starFrom,
  cleanSource,
  cleanImportId,
  cleanRanks,
  cleanMoves,
} = require('./tasks-input');

const router = express.Router();

// ---- Auth --------------------------------------------------------------------
// Read on every request so an unset token always disables the API rather than
// leaving it open. Compared in constant time.
function auth(req, res, next) {
  const expected = process.env.TASK_API_TOKEN || '';
  if (!expected) return res.status(503).json({ error: 'task API disabled: TASK_API_TOKEN is not set' });
  const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const given = Buffer.from(m ? m[1].trim() : '');
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

const filingLogKey = 'filingLogItemId';
const filingBoardKey = 'filingLogCanvasId';
const dedicatedFilingBoardKey = 'dedicatedFilingLogCanvasId';
const filingBoardId = () => stmt.getMeta.get(filingBoardKey)?.value;
const filingLogId = () => stmt.getMeta.get(filingLogKey)?.value;
const trackedFilingLog = db.prepare("SELECT id, canvasId, trashedBy FROM items WHERE id = ? AND type = 'document'");
const legacyFilingLog = db.prepare(`
  SELECT id, canvasId, trashedBy FROM items WHERE canvasId = ? AND type = 'document'
    AND json_type(data, '$.filingLog') = 'true' ORDER BY createdAt, id LIMIT 1
`);
const boardCardsByAge = db.prepare(`
  SELECT * FROM items WHERE canvasId = ? AND type = 'board' AND trashedBy IS NULL ORDER BY createdAt, id
`);

function filingLogTarget(root = rootCanvasId()) {
  const board = stmt.getCanvas.get(filingBoardId() ?? null);
  if (
    board &&
    (!board.agentAccess ||
      (board.title === 'Logs' &&
        board.parentCanvasId === root &&
        board.id === stmt.getMeta.get(dedicatedFilingBoardKey)?.value))
  ) {
    return { id: board.id };
  }
  for (const row of boardCardsByAge.all(root)) {
    const child = stmt.getCanvas.get(canvasLinkId(rowToItem(row).data, 'childCanvasId'));
    if (child?.title === 'Logs' && child.parentCanvasId === root) {
      return child.agentAccess ? { id: child.id } : { id: null, dedicated: true };
    }
  }
  return { id: null, dedicated: false };
}

function filingLogSource(root, trackedId) {
  return trackedId ? trackedFilingLog.get(trackedId) : legacyFilingLog.get(root);
}

function canMoveFilingLog(itemId) {
  const root = rootCanvasId();
  const tracked = filingLogId();
  const item = filingLogSource(root, tracked);
  if (!item || item.id !== itemId || item.trashedBy !== null) return false;
  return (
    item.canvasId === root || (item.canvasId === filingBoardId() && stmt.getCanvas.get(item.canvasId)?.agentAccess)
  );
}

function validCreate(body) {
  if (body.type === 'board') return body.canvasId === rootCanvasId() && body.data?.title === 'Logs';
  return body.type === 'document' && body.data && typeof body.data === 'object' && !Array.isArray(body.data);
}

// The caller checks this in the same transaction that inserts the board or card.
function createTarget(item, logToMove) {
  const target = filingLogTarget();
  if (target.id !== (item.type === 'board' ? null : item.canvasId)) return null;
  const sourceOk =
    logToMove === undefined
      ? !filingLogSource(rootCanvasId(), filingLogId())
      : typeof logToMove === 'string' && canMoveFilingLog(logToMove);
  return sourceOk ? target : null;
}

function filingLogRevision(data) {
  const { doc, text } = data ?? {};
  return crypto.createHash('sha256').update(JSON.stringify({ doc, text })).digest('hex');
}

function canAppendFilingLog(item, revision) {
  if (item.id !== filingLogId() || item.canvasId !== filingLogTarget().id) return false;
  const canonical = stmt.getItem.get(item.id);
  return canonical?.canvasId === item.canvasId && revision === filingLogRevision(rowToItem(canonical).data);
}

function recordFilingLog(canvasId, itemId, dedicated) {
  stmt.setMeta.run(filingBoardKey, canvasId);
  if (itemId !== undefined) stmt.setMeta.run(filingLogKey, itemId);
  if (dedicated) stmt.setMeta.run(dedicatedFilingBoardKey, canvasId);
}

function filingLogState(root) {
  const item = filingLogSource(root, filingLogId());
  return {
    rootCanvasId: root,
    filingLogTarget: filingLogTarget(root).id,
    filingLog: item?.trashedBy === null ? { id: item.id, canvasId: item.canvasId } : null,
    filingLogInTrash: item != null && item.trashedBy !== null,
  };
}

// ---- Lists -------------------------------------------------------------------
// A live to-do card outside Templates, or a 400.
function targetList(cards, listId) {
  const dest = cards.find(c => c.id === listId);
  if (!dest || inTemplates(breadcrumb(dest.canvasId))) bad('listId is not a to-do list');
  return dest;
}

const normTitle = s =>
  String(s || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

const todoCards = () => stmt.todoItems.all().map(rowToItem);
const tasksOf = card => (Array.isArray(card.data.tasks) ? card.data.tasks : []);

const listView = (task, card) => {
  const { status, statusAt } = normTask(task);
  return Object.assign({}, task, { status, statusAt, listId: card.id, listTitle: card.data.title || 'To-do' });
};

function findTask(taskId) {
  for (const card of todoCards()) {
    const task = tasksOf(card).find(t => t.id === taskId);
    if (task) return { card, task };
  }
  return null;
}

function log(event, fields) {
  console.log(JSON.stringify(Object.assign({ event, at: new Date().toISOString() }, fields)));
}

// Converts a thrown BadRequest into a 400; anything else is a real error.
const handle = fn => (req, res, next) => {
  try {
    fn(req, res);
  } catch (e) {
    if (e instanceof BadRequest) return res.status(400).json({ error: e.message });
    next(e);
  }
};

// ---- Routes ------------------------------------------------------------------
router.use('/api/tasks', auth);

router.post(
  '/api/tasks',
  handle((req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const text = cleanTitle(b.title);
    const note = cleanNotes(b.notes);
    const tags = cleanTags(b.tags);
    const due = cleanDue(b.dueDate);
    const starred = starFrom(b) || false;
    const source = cleanSource(b.source);
    const importId = cleanImportId(b.importId);
    if (b.dedupe !== undefined) cleanBool(b.dedupe, 'dedupe');
    if (b.listId != null && typeof b.listId !== 'string') bad('listId must be a string');

    const result = db.transaction(() => {
      const cards = todoCards();
      if (importId) {
        for (const card of cards) {
          const hit = tasksOf(card).find(t => t.importId === importId);
          if (hit) return { status: 200, body: { task: listView(hit, card), created: false } };
        }
      }
      let card;
      if (b.listId) {
        card = cards.find(c => c.id === b.listId);
        if (!card) bad('listId is not a to-do list');
      } else {
        card = inboxCard();
      }
      if (b.dedupe) {
        const key = normTitle(text);
        const hit = tasksOf(card).find(t => isOpen(t) && normTitle(t.text) === key);
        if (hit) return { status: 200, body: { task: listView(hit, card), created: false, duplicate: true } };
      }
      const task = newTask(
        {
          text,
          starred,
          due,
          tags,
          note,
          source,
          pinned: false,
          rankScore: null,
          rankReason: null,
          rankedAt: null,
          importId,
        },
        id('t_')
      );
      card.data.tasks = tasksOf(card).concat([task]);
      saveItem(card);
      return { status: 201, body: { task: listView(task, card), created: true } };
    })();

    const t = result.body.task;
    log(result.body.created ? 'task.create' : 'task.skip', {
      source,
      taskId: t.id,
      listId: t.listId,
      reason: result.body.created ? undefined : result.body.duplicate ? 'duplicate' : 'importId',
    });
    res.status(result.status).json(result.body);
  })
);

router.get(
  '/api/tasks',
  handle((req, res) => {
    if (req.query.view !== undefined) {
      if (req.query.view === 'digest') return res.json(digestView());
      if (req.query.view !== 'focus') bad('view must be focus or digest');
      const limit = parseLimit(req.query.limit);
      if (limit === null) bad(`limit must be 1 to ${LIMIT_MAX} or all`);
      return res.json(focusView({ limit }));
    }
    const status = req.query.status || 'open';
    if (status !== 'all' && !STATUSES.includes(status)) bad('status must be open, done, stale or all');
    const keep = t => status === 'all' || normTask(t).status === status;
    const tasks = [];
    for (const card of todoCards()) {
      for (const t of tasksOf(card)) if (!isBlank(t) && keep(t)) tasks.push(listView(t, card));
    }
    // Due date first (undated last), then oldest first.
    tasks.sort(
      (a, b) =>
        (a.due ? 0 : 1) - (b.due ? 0 : 1) ||
        (a.due && b.due ? a.due.localeCompare(b.due) : 0) ||
        (a.createdAt || 0) - (b.createdAt || 0)
    );
    res.json({ tasks });
  })
);

// The to-do lists carrying a label (Filing, for voice capture: M3.2), live and
// outside Templates, each with its board's title.
router.get(
  '/api/tasks/lists',
  handle((req, res) => {
    const label = req.query.label;
    if (typeof label !== 'string' || !label.trim()) bad('label is required');
    const lists = [];
    for (const card of todoCards()) {
      if (!hasLabel(card, label)) continue;
      const trail = breadcrumb(card.canvasId);
      if (inTemplates(trail)) continue;
      lists.push({ id: card.id, title: card.data.title || 'To-do', boardTitle: trail.at(-1)?.title || 'Board' });
    }
    res.json({ lists });
  })
);

// The text of the note on Home whose first line is "Focus priorities" (the
// oldest, if there are several), for the nightly ranking; null when none.
router.get('/api/tasks/priorities', (req, res) => {
  const note = stmt.itemsByCanvas
    .all(rootCanvasId())
    .map(rowToItem)
    .filter(
      it =>
        it.type === 'note' &&
        typeof it.data.text === 'string' &&
        /^focus priorities:?$/i.test(it.data.text.split('\n')[0].trim())
    )
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
  res.json({ text: note ? note.data.text : null });
});

// The nightly ranking's write, in one transaction so it lands whole or not at
// all. Listed tasks get their score, reason and nudge; every other task loses
// its nudge. Placed tasks and ids no list has are skipped and returned. Then the
// moves are filed; a move to a list that isn't one refuses the whole write. A
// move whose task has since left the Inbox, or was last moved by anyone but the
// ranker, is skipped with its reason: the read it was planned on is stale.
router.put(
  '/api/tasks/rank',
  handle((req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const ranks = cleanRanks(b.ranks);
    const moves = cleanMoves(b.moves);
    const now = Date.now();
    const { written, moved, movesSkipped } = db.transaction(() => {
      const out = new Set();
      for (const card of todoCards()) {
        const r = applyRanks(tasksOf(card), ranks, now);
        if (r.changed) saveItem(card);
        for (const taskId of r.written) out.add(taskId);
      }
      const cards = todoCards();
      for (const m of moves) targetList(cards, m.listId); // every target checked before anything moves
      let filed = 0;
      const missed = [];
      const inbox = stmt.getMeta.get(INBOX_KEY)?.value;
      for (const m of moves) {
        const dest = targetList(cards, m.listId);
        const card = cards.find(c => tasksOf(c).some(t => t.id === m.id));
        const task = card && tasksOf(card).find(t => t.id === m.id);
        const why = !card
          ? 'no list has it any more'
          : card.id !== inbox
            ? 'it left the Inbox before the move'
            : task.movedBy && task.movedBy !== 'ranker'
              ? `it was moved back by ${task.movedBy}`
              : card === dest
                ? 'it is in that list already'
                : null;
        if (why) {
          missed.push({ id: m.id, reason: why });
          continue;
        }
        moveTask(card, dest, task, 'ranker', m.reason, now);
        saveItem(card);
        saveItem(dest);
        filed++;
        log('task.move', { taskId: m.id, from: card.id, listId: dest.id, by: 'ranker' });
      }
      return { written: out, moved: filed, movesSkipped: missed };
    })();
    const skipped = [...ranks.keys()].filter(taskId => !written.has(taskId));
    log('task.rank', { ranked: written.size, skipped: skipped.length, moved });
    res.json({ ranked: written.size, skipped, moved, movesSkipped });
  })
);

router.patch(
  '/api/tasks/:id',
  handle((req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = {};
    if (b.title !== undefined) patch.text = cleanTitle(b.title);
    if (b.notes !== undefined) patch.note = cleanNotes(b.notes);
    if (b.tags !== undefined) patch.tags = cleanTags(b.tags);
    if (b.dueDate !== undefined) patch.due = cleanDue(b.dueDate);
    // `status` sets the task's state; `done: true|false` is shorthand for done|open.
    let status;
    if (b.status !== undefined) {
      if (!STATUSES.includes(b.status)) bad('status must be open, done or stale');
      status = b.status;
    } else if (b.done !== undefined) status = cleanBool(b.done, 'done') ? 'done' : 'open';
    if (b.pinned !== undefined) patch.pinned = cleanBool(b.pinned, 'pinned');
    const star = starFrom(b);
    if (star !== undefined) patch.starred = star;
    // A move (M3.1): `movedBy` names the client, like `source` on create.
    let move = null;
    if (b.listId !== undefined) {
      if (typeof b.listId !== 'string') bad('listId must be a string');
      if (b.moveReason != null && (typeof b.moveReason !== 'string' || b.moveReason.length > MOVE_REASON_MAX)) {
        bad(`moveReason must be a string up to ${MOVE_REASON_MAX} characters`);
      }
      move = { listId: b.listId, movedBy: cleanSource(b.movedBy, 'movedBy'), moveReason: b.moveReason?.trim() || null };
    }
    if (!Object.keys(patch).length && !status && !move) bad('nothing to update');

    const out = db.transaction(() => {
      let dest = null;
      if (move) dest = targetList(todoCards(), move.listId);
      const found = findTask(req.params.id);
      if (!found) return null;
      const { card, task } = found;
      Object.assign(task, patch);
      if (status) setStatus(task, status, Date.now());
      if (!dest || dest.id === card.id) {
        saveItem(card);
        return { task: listView(task, card) };
      }
      moveTask(card, dest, task, move.movedBy, move.moveReason);
      saveItem(card);
      saveItem(dest);
      return { task: listView(task, dest), moved: true };
    })();
    if (!out) return res.status(404).json({ error: 'not found' });
    const t = out.task;
    if (out.moved) log('task.move', { taskId: t.id, from: t.movedFrom, listId: t.listId, by: t.movedBy });
    const fields = Object.keys(patch).concat(status ? ['status'] : []);
    if (fields.length) log('task.update', { taskId: t.id, listId: t.listId, fields });
    res.json({ task: t });
  })
);

module.exports = router;
module.exports.taskAuth = auth;
module.exports.filingLog = {
  filingLogId,
  filingLogRevision,
  filingLogState,
  filingLogTarget,
  canAppendFilingLog,
  validCreate,
  createTarget,
  canMoveFilingLog,
  recordFilingLog,
};
