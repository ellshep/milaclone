'use strict';

// Batch copy and move (#168): POST /api/items/copy and /api/items/move place
// several cards in one transaction, and a line travels with its cards only when
// every card it is attached to is in the same request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// db.js opens the database on require, so DATA_DIR must point at a temp dir first.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'board-copymove-'));
process.env.DATA_DIR = TMP;
const TOKEN = 'copy-move-test-token';
process.env.TASK_API_TOKEN = TOKEN;

const express = require('express');
const { db, stmt } = require('../db');
const app = express();
app.use(require('../routes'));

let base;
let server;
test.before(async () => {
  await new Promise(r => {
    server = app.listen(0, '127.0.0.1', r);
  });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => {
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const get = p => fetch(base + p).then(async r => ({ status: r.status, body: await r.json() }));
const post = (p, b) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(b),
  }).then(async r => ({ status: r.status, body: await r.json() }));

const newBoard = async () => {
  const root = (await get('/api/root')).body.rootCanvasId;
  return (await post('/api/item', { canvasId: root, type: 'board' })).body;
};
const add = async (canvasId, body) => (await post('/api/item', { canvasId, ...body })).body;
const items = async canvasId => (await get('/api/canvas/' + canvasId)).body.items;
const lineOn = async (canvasId, id) => (await items(canvasId)).find(i => i.id === id);

// Two cards on a fresh board joined by a line, and an empty second board.
async function pair() {
  const c = (await newBoard()).data.childCanvasId;
  const other = (await newBoard()).data.childCanvasId;
  const a = await add(c, { type: 'note', x: 100, y: 50 });
  const b = await add(c, { type: 'note', x: 400, y: 50 });
  const line = await add(c, { type: 'line', data: { from: { id: a.id }, to: { id: b.id } } });
  return { c, other, a, b, line };
}

test('moving two connected cards to another board takes their line along, still attached', async () => {
  const { c, other, a, b, line } = await pair();
  const res = await post('/api/items/move', {
    canvasId: other,
    items: [
      { id: b.id, x: 700.4, y: 20 },
      { id: a.id, x: 400, y: 20 },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.items.map(i => [i.id, i.canvasId, i.x, i.y]),
    [
      [b.id, other, 700, 20],
      [a.id, other, 400, 20],
    ]
  );
  const moved = await lineOn(other, line.id);
  assert.deepEqual([moved.data.from, moved.data.to], [{ id: a.id }, { id: b.id }]);
  assert.equal(await lineOn(c, line.id), undefined);
});

test('moving one of two connected cards in a batch leaves a free end where it sat (AU9)', async () => {
  const { c, other, a, b, line } = await pair();
  await post('/api/items/move', { canvasId: other, items: [{ id: a.id, x: 0, y: 0 }] });
  const left = await lineOn(c, line.id);
  assert.deepEqual([left.data.from, left.data.to], [{ x: 100, y: 50 }, { id: b.id }]);
});

test('moving two connected cards within their board keeps both ends attached', async () => {
  const { c, a, b, line } = await pair();
  await post('/api/items/move', {
    canvasId: c,
    items: [
      { id: a.id, x: 120, y: 300 },
      { id: b.id, x: 420, y: 300 },
    ],
  });
  const kept = await lineOn(c, line.id);
  assert.deepEqual([kept.data.from, kept.data.to], [{ id: a.id }, { id: b.id }]);
});

test('copying two connected cards joins the copies with exactly one new line', async () => {
  const { c, other, a, b, line } = await pair();
  const res = await post('/api/items/copy', {
    canvasId: other,
    items: [
      { id: a.id, x: 10, y: 10 },
      { id: b.id, x: 310, y: 10 },
    ],
  });
  assert.equal(res.status, 200);
  const [ca, cb] = res.body.items;
  assert.deepEqual([ca.x, cb.x], [10, 310]);
  assert.ok(![a.id, b.id].includes(ca.id) && ![a.id, b.id].includes(cb.id));
  const lines = (await items(other)).filter(i => i.type === 'line');
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0].data.from, lines[0].data.to], [{ id: ca.id }, { id: cb.id }]);
  const original = await lineOn(c, line.id);
  assert.deepEqual([original.data.from, original.data.to], [{ id: a.id }, { id: b.id }]);
});

test('#124 copied to-dos have no move history and document checklists keep their fields', async () => {
  const canvasId = (await newBoard()).data.childCanvasId;
  const from = await add(canvasId, { type: 'todo', data: { tasks: [{ text: 'Buy tape' }] } });
  const to = await add(canvasId, { type: 'todo', data: { tasks: [] } });
  const taskId = from.data.tasks[0].id;
  const move = await fetch(base + '/api/tasks/' + taskId, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ listId: to.id, moveReason: 'Supplies' }),
  });
  assert.equal(move.status, 200);
  const { task } = await move.json();
  assert.deepEqual([task.moved.from, task.moved.by, task.moved.reason], [from.id, 'api', 'Supplies']);

  const checklist = await add(canvasId, { type: 'document', data: { tasks: [{ text: 'Check stock', moved: true }] } });
  const single = await post('/api/item/' + to.id + '/copy', { canvasId });
  const batch = await post('/api/items/copy', { canvasId, items: [{ id: to.id }, { id: checklist.id }] });
  assert.equal(single.status, 200);
  assert.equal(batch.status, 200);
  const { lists } = (await get('/api/todos')).body;
  for (const copied of [single.body, batch.body.items[0]]) {
    const [fresh] = copied.data.tasks;
    assert.notEqual(fresh.id, taskId);
    assert.equal(fresh.text, 'Buy tape');
    assert.equal(fresh.moved, null);
    const [stored] = JSON.parse(stmt.getItem.get(copied.id).data).tasks;
    assert.equal(Object.hasOwn(stored, 'moved'), false);
  }
  assert.equal(batch.body.items[1].data.tasks[0].moved, true);
  assert.deepEqual(lists.find(list => list.id === to.id).tasks[0].moved, task.moved);
});

test('a listed card inside a listed column travels with its column', async () => {
  const c = (await newBoard()).data.childCanvasId;
  const other = (await newBoard()).data.childCanvasId;
  const col = await add(c, { type: 'column', x: 50, y: 50 });
  const k = await add(c, { type: 'note', parentItemId: col.id });
  const res = await post('/api/items/move', {
    canvasId: other,
    items: [
      { id: k.id, x: 900, y: 900 },
      { id: col.id, x: 0, y: 0 },
    ],
  });
  const [mk, mcol] = res.body.items;
  assert.equal(mk.parentItemId, col.id);
  assert.equal(mk.canvasId, other);
  assert.deepEqual([mcol.x, mcol.y], [0, 0]);
});

test('a refused batch writes nothing', async () => {
  const board = await newBoard();
  const inner = board.data.childCanvasId;
  const { other, a } = await pair();
  const rows = () => [db.prepare('SELECT * FROM items').all(), db.prepare('SELECT * FROM canvases').all()];
  const before = rows();

  // The board would land inside itself; a is listed first so it would have moved.
  const into = await post('/api/items/move', {
    canvasId: inner,
    items: [
      { id: a.id, x: 0, y: 0 },
      { id: board.id, x: 0, y: 0 },
    ],
  });
  assert.deepEqual([into.status, into.body.error], [400, 'cannot move a board inside itself']);
  for (const route of ['/api/items/move', '/api/items/copy']) {
    const unknown = await post(route, {
      canvasId: other,
      items: [
        { id: a.id, x: 0, y: 0 },
        { id: 'i_missing', x: 0, y: 0 },
      ],
    });
    assert.equal(unknown.status, 404);
    assert.equal((await post(route, { canvasId: 'c_missing', items: [{ id: a.id }] })).status, 400);
    assert.equal((await post(route, { canvasId: other, items: [] })).status, 400);
    assert.equal((await post(route, { canvasId: other, items: 'x' })).status, 400);
  }
  assert.deepEqual(rows(), before);
});
