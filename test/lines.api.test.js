'use strict';

// Lines between cards (F6.1): they travel with their cards through trash,
// restore, copy and move, and an end whose card leaves the board turns into a
// free point instead of an invisible, unselectable line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// db.js opens the database on require, so DATA_DIR must point at a temp dir first.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'board-lines-'));
process.env.DATA_DIR = TMP;

const express = require('express');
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
const send = (m, p, b) =>
  fetch(base + p, {
    method: m,
    headers: { 'Content-Type': 'application/json' },
    // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- m is never GET
    body: JSON.stringify(b),
  }).then(async r => ({ status: r.status, body: await r.json() }));

async function root() {
  return (await get('/api/root')).body.rootCanvasId;
}

test('lines travel with their cards: trashed, restored, purged, and copied only whole', async () => {
  const board = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body;
  const c = board.data.childCanvasId;
  const card = async () => (await send('POST', '/api/item', { canvasId: c, type: 'note' })).body;
  const [a, b] = [await card(), await card()];
  const line = (
    await send('POST', '/api/item', { canvasId: c, type: 'line', data: { from: { id: a.id }, to: { id: b.id } } })
  ).body;
  const lines = async cid => (await get('/api/canvas/' + cid)).body.items.filter(i => i.type === 'line');

  await send('DELETE', '/api/item/' + a.id);
  assert.deepEqual(await lines(c), []); // trashed with its card…
  assert.equal((await get('/api/trash')).body.items.filter(t => t.id === line.id).length, 0); // …not listed on its own
  await send('POST', `/api/item/${a.id}/restore`);
  assert.deepEqual(
    (await lines(c)).map(l => l.id),
    [line.id]
  );

  // Copying one end drops the line; copying the whole board remaps both ends.
  await send('POST', `/api/item/${a.id}/copy`, { canvasId: c, x: 0, y: 0 });
  assert.equal((await lines(c)).length, 1);
  const copy = (await send('POST', `/api/item/${board.id}/copy`, { canvasId: await root(), x: 0, y: 0 })).body;
  const cc = copy.data.childCanvasId;
  const [copied] = await lines(cc);
  const cards = (await get('/api/canvas/' + cc)).body.items.filter(i => i.type === 'note').map(i => i.id);
  assert.ok(cards.includes(copied.data.from.id) && cards.includes(copied.data.to.id));
  assert.ok(![a.id, b.id].includes(copied.data.from.id));

  await send('DELETE', '/api/item/' + b.id);
  await send('DELETE', '/api/trash');
  const left = (await get('/api/canvas/' + c)).body.items.map(i => i.id);
  assert.ok(!left.includes(line.id));
});

test('AU9 moving one end of a line away leaves a free point where that card was', async () => {
  const board = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body;
  const c = board.data.childCanvasId;
  const other = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body.data.childCanvasId;
  const add = async body => (await send('POST', '/api/item', { canvasId: c, ...body })).body;
  const a = await add({ type: 'note', x: 100, y: 50 });
  const b = await add({ type: 'note', x: 400, y: 50 });
  const col = await add({ type: 'column', x: 300, y: 40 });
  const k = await add({ type: 'note', parentItemId: col.id });
  const j = await add({ type: 'note', parentItemId: col.id });
  const line = async (from, to) => (await add({ type: 'line', data: { from: { id: from }, to: { id: to } } })).id;
  const ab = await line(a.id, b.id);
  const bk = await line(b.id, k.id);
  const bj = await line(b.id, j.id);
  const ends = async id => {
    const l = (await get('/api/canvas/' + c)).body.items.find(i => i.id === id);
    return [l.data.from, l.data.to];
  };
  const move = id => send('POST', `/api/item/${id}/move`, { canvasId: other, x: 0, y: 0 });

  await move(a.id);
  assert.deepEqual(await ends(ab), [{ x: 100, y: 50 }, { id: b.id }]);
  await move(j.id); // a card cut out of a column frees its end at the column
  assert.deepEqual(await ends(bj), [{ id: b.id }, { x: 300, y: 40 }]);
  await move(col.id); // and so does a card that leaves inside its column
  assert.deepEqual(await ends(bk), [{ id: b.id }, { x: 300, y: 40 }]);
});

test('AU9 a card whose column is gone frees its line end at its own spot', async () => {
  const { db } = require('../db');
  const c = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body.data.childCanvasId;
  const other = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body.data.childCanvasId;
  const add = async body => (await send('POST', '/api/item', { canvasId: c, ...body })).body;
  const a = await add({ type: 'note', x: 100, y: 50 });
  const b = await add({ type: 'note', x: 400, y: 70 });
  const ab = (await add({ type: 'line', data: { from: { id: a.id }, to: { id: b.id } } })).id;
  db.prepare("UPDATE items SET parentItemId = 'i_gone' WHERE id = ?").run(b.id); // an old row with an odd parent
  assert.equal((await send('POST', `/api/item/${b.id}/move`, { canvasId: other, x: 0, y: 0 })).status, 200);
  const l = (await get('/api/canvas/' + c)).body.items.find(i => i.id === ab);
  assert.deepEqual(l.data.to, { x: 400, y: 70 });
});

// Issue #169: a line trashed with one card came back pointing at its other card
// after that card had been moved to another board, so it was never drawn.
test('AU24 restoring a line whose other card moved away frees that end at the card', async () => {
  const c = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body.data.childCanvasId;
  const other = (await send('POST', '/api/item', { canvasId: await root(), type: 'board' })).body.data.childCanvasId;
  const add = async body => (await send('POST', '/api/item', { canvasId: c, ...body })).body;
  const a = await add({ type: 'note', x: 100, y: 50 });
  const b = await add({ type: 'note', x: 400, y: 70 });
  const d = await add({ type: 'note', x: 700, y: 90 });
  const line = async to => (await add({ type: 'line', data: { from: { id: a.id }, to: { id: to } } })).id;
  const ab = await line(b.id);
  const ad = await line(d.id);

  await send('DELETE', '/api/item/' + a.id); // both lines go to the trash with a
  await send('POST', `/api/item/${b.id}/move`, { canvasId: other, x: 500, y: 600 });
  await send('DELETE', '/api/item/' + d.id);
  assert.equal((await send('POST', `/api/item/${a.id}/restore`)).status, 200);

  const lines = (await get('/api/canvas/' + c)).body.items.filter(i => i.type === 'line');
  const ends = id => {
    const l = lines.find(i => i.id === id);
    return [l.data.from, l.data.to];
  };
  assert.deepEqual(ends(ab), [{ id: a.id }, { x: 500, y: 600 }]);
  // d is only in the trash: its end stays attached, so restoring d draws the line again.
  assert.deepEqual(ends(ad), [{ id: a.id }, { id: d.id }]);
});
