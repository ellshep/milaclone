'use strict';

// #181: a pinned comment is a `comment` item with `data.anchor`. One pinned to a
// card travels with that card through trash, restore and copy; one copied or
// moved on its own is pinned to the board where it lands.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// db.js opens the database on require, so DATA_DIR must point at a temp dir first.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'board-pins-'));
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

const get = p => fetch(base + p).then(r => r.json());
const send = (m, p, b) =>
  fetch(base + p, {
    method: m,
    headers: { 'Content-Type': 'application/json' },
    // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- m is never GET
    body: JSON.stringify(b),
  }).then(r => r.json());

async function board() {
  const rootId = (await get('/api/root')).rootCanvasId;
  return (await send('POST', '/api/item', { canvasId: rootId, type: 'board' })).data.childCanvasId;
}
const pins = async cid => (await get('/api/canvas/' + cid)).items.filter(i => i.type === 'comment');
const entry = { id: 'e1', author: 'Ada', at: 1764633600000, text: 'Check the numbers' };

test('a pin on a card and on a board point keeps its anchor and first entry, as plain text', async () => {
  const c = await board();
  const card = await send('POST', '/api/item', { canvasId: c, type: 'note', data: { body: 'Budget' } });
  const data = anchor => ({ anchor, entries: [entry], text: entry.text });
  const onCard = await send('POST', '/api/item', { canvasId: c, type: 'comment', data: data({ id: card.id }) });
  const onPoint = await send('POST', '/api/item', { canvasId: c, type: 'comment', data: data({ x: 400, y: 80 }) });

  const saved = await pins(c);
  assert.deepEqual(saved.find(p => p.id === onCard.id).data, data({ id: card.id })); // no rich `doc` added
  assert.deepEqual(saved.find(p => p.id === onPoint.id).data, data({ x: 400, y: 80 }));
  const hits = (await get('/api/search?q=numbers')).results;
  assert.equal(hits.length, 2); // data.text is what search reads
});

test("trashing a card trashes its pin, restore brings it back, and a copy keeps it on the copy's card", async () => {
  const c = await board();
  const card = await send('POST', '/api/item', { canvasId: c, type: 'note', data: { body: 'Budget' } });
  const pin = await send('POST', '/api/item', {
    canvasId: c,
    type: 'comment',
    data: { anchor: { id: card.id }, entries: [entry], text: entry.text },
  });

  await send('DELETE', '/api/item/' + card.id);
  assert.deepEqual(await pins(c), []);
  assert.equal((await get('/api/trash')).items.filter(t => t.id === pin.id).length, 0); // not listed on its own
  await send('POST', `/api/item/${card.id}/restore`);
  assert.deepEqual(
    (await pins(c)).map(p => p.id),
    [pin.id]
  );

  const copy = await send('POST', `/api/item/${card.id}/copy`, { canvasId: c, x: 600, y: 0 });
  const copied = (await pins(c)).find(p => p.id !== pin.id);
  assert.deepEqual(copied.data.anchor, { id: copy.id });
  assert.deepEqual(copied.data.entries, [entry]);

  // On its own, a pin lands pinned to the spot it was pasted or sent to.
  const other = await board();
  await send('POST', `/api/item/${pin.id}/move`, { canvasId: other, x: 40, y: 50 });
  assert.deepEqual((await pins(other))[0].data.anchor, { x: 40, y: 50 });
  await send('POST', `/api/item/${copied.id}/copy`, { canvasId: c, x: 10, y: 20 });
  assert.deepEqual((await pins(c)).at(-1).data.anchor, { x: 10, y: 20 });
});

// #182: replies merge on the server by entry id, so two devices replying to the
// same thread at once both keep theirs.
test('two replies written against the same entries both survive, ordered by time', async () => {
  const c = await board();
  const pin = await send('POST', '/api/item', {
    canvasId: c,
    type: 'comment',
    data: { anchor: { x: 0, y: 0 }, entries: [entry], text: entry.text },
  });
  const fromPhone = { id: 'e2', author: 'Ben', at: entry.at + 2000, text: 'Done' };
  const fromLaptop = { id: 'e3', author: 'Ada', at: entry.at + 1000, text: 'Thanks' };
  await send('PATCH', '/api/item/' + pin.id, { data: { entries: [entry, fromPhone], text: 'stale' } });
  const saved = await send('PATCH', '/api/item/' + pin.id, { data: { entries: [entry, fromLaptop], text: 'stale' } });

  assert.deepEqual(saved.data.entries, [entry, fromLaptop, fromPhone]);
  assert.equal(saved.data.text, 'Check the numbers\nThanks\nDone');
  assert.deepEqual((await pins(c))[0].data, saved.data);
});
