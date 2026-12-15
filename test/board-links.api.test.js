'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'board-links-'));
process.env.DATA_DIR = tmp;

const express = require('express');
const { db, id, stmt } = require('../db');
const app = express();
app.use(require('../routes'));

let server, base, home;

test.before(async () => {
  await new Promise(resolve => (server = app.listen(0, '127.0.0.1', resolve)));
  base = `http://127.0.0.1:${server.address().port}`;
  home = (await (await fetch(`${base}/api/root`)).json()).rootCanvasId;
});

test.after(() => {
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const write = (method, route, body) =>
  fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- POST and PATCH only
    body: JSON.stringify(body),
  });
const postItem = async (type, data, canvasId = home) =>
  (await write('POST', '/api/item', { type, data, canvasId })).json();
const patchItem = (item, body) => write('PATCH', `/api/item/${item.id}`, body);
const readCard = async item => {
  const { items } = await (await fetch(`${base}/api/canvas/${item.canvasId}`)).json();
  return items.find(({ id }) => id === item.id);
};

// #239: a single edit must not change a board card's owned canvas.
test('a board edit refuses a different child and accepts its current child', async () => {
  const board = await postItem('board', { title: 'Renovation plan' });
  const alternate = await postItem('board', { title: 'Lighting plan' });
  const { childCanvasId } = board.data;
  const rejected = await patchItem(board, {
    x: 360,
    data: { childCanvasId: alternate.data.childCanvasId, title: 'Updated renovation plan' },
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: 'bad childCanvasId' });
  const saved = await readCard(board);
  assert.equal(saved.data.childCanvasId, childCanvasId);
  assert.equal(saved.x, board.x);
  assert.equal(saved._childTitle, 'Renovation plan');
  assert.equal((await readCard(alternate))._childTitle, 'Lighting plan');

  const accepted = await patchItem(board, { x: 360, data: { childCanvasId } });
  assert.equal(accepted.status, 200);
  assert.equal((await readCard(board)).x, 360);
});

// #239: bulk edits must refuse a child link even on an item that owns no board.
test('an invalid child link rejects the whole bulk edit', async () => {
  const board = await postItem('board', { title: 'Site measurements' });
  const alternate = await postItem('board', { title: 'Room layouts' });
  const note = await postItem('note', { body: 'Measure the kitchen doorway' });
  const move = { id: board.id, x: 240, data: board.data };
  for (const [item, childCanvasId] of [
    [alternate, board.data.childCanvasId],
    [note, null],
  ]) {
    const response = await write('PATCH', '/api/items', {
      updates: [move, { id: item.id, x: 360, data: { childCanvasId } }],
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'bad childCanvasId', id: item.id });
    const saved = await readCard(item);
    assert.equal(saved.data.childCanvasId, item.data.childCanvasId);
    assert.equal(saved.x, item.x);
    const unmoved = await readCard(board);
    assert.equal(unmoved.x, board.x);
    assert.equal(unmoved.data.childCanvasId, board.data.childCanvasId);
  }

  assert.equal((await write('PATCH', '/api/items', { updates: [move] })).status, 200);
  assert.equal((await readCard(board)).x, 240);
});

// #239: only live target canvases are valid when editing a shortcut link.
test('shortcut edits refuse an unknown or trashed target and allow a live target', async () => {
  const current = await postItem('board', { title: 'Current schedule' });
  const next = await postItem('board', { title: 'Next schedule' });
  const obsolete = await postItem('board', { title: 'Obsolete schedule' });
  assert.equal((await fetch(`${base}/api/item/${obsolete.id}`, { method: 'DELETE' })).status, 200);
  const shortcut = await postItem('shortcut', { targetCanvasId: current.data.childCanvasId });
  assert.equal((await patchItem(shortcut, { data: { targetCanvasId: id('c_') } })).status, 400);
  const response = await write('PATCH', '/api/items', {
    updates: [{ id: shortcut.id, data: { targetCanvasId: [obsolete.data.childCanvasId] } }],
  });
  assert.equal(response.status, 400);
  assert.equal((await readCard(shortcut)).data.targetCanvasId, current.data.childCanvasId);

  assert.equal((await patchItem(shortcut, { data: { targetCanvasId: next.data.childCanvasId } })).status, 200);
  assert.equal((await readCard(shortcut)).data.targetCanvasId, next.data.childCanvasId);
});

test('legacy shortcut targets round-trip through creation and edits', async () => {
  const board = await postItem('board', { title: 'Installation schedule' });
  const alternate = await postItem('board', { title: 'Delivery dates' });
  const targetCanvasId = [board.data.childCanvasId];
  const data = { targetCanvasId };
  const creation = await write('POST', '/api/item', { canvasId: home, type: 'shortcut', data });
  assert.equal(creation.status, 200);
  const shortcut = await creation.json();
  assert.deepEqual(shortcut.data, data);
  assert.equal((await readCard(shortcut))._target.title, 'Installation schedule');

  const single = await patchItem(shortcut, { x: 240, data });
  assert.equal(single.status, 200);
  const moved = await readCard(shortcut);
  assert.equal(moved.x, 240);
  assert.deepEqual(moved.data, data);

  for (const [x, target] of [
    [360, targetCanvasId],
    [480, [alternate.data.childCanvasId]],
  ]) {
    const bulk = await write('PATCH', '/api/items', {
      updates: [{ id: shortcut.id, x, data: { targetCanvasId: target } }],
    });
    assert.equal(bulk.status, 200);
    const saved = await readCard(shortcut);
    assert.equal(saved.x, x);
    assert.deepEqual(saved.data, data);
  }

  const invalid = { targetCanvasId: [board.data.childCanvasId, alternate.data.childCanvasId] };
  assert.equal((await write('POST', '/api/item', { canvasId: home, type: 'shortcut', data: invalid })).status, 400);
  assert.equal((await patchItem(shortcut, { x: 600, data: invalid })).status, 400);
  const bulk = await write('PATCH', '/api/items', { updates: [{ id: shortcut.id, x: 600, data: invalid }] });
  assert.equal(bulk.status, 400);
  const saved = await readCard(shortcut);
  assert.equal(saved.x, 480);
  assert.deepEqual(saved.data, data);
});

// #239: an unchanged child link is accepted even when stored in an older shape.
test('single and bulk edits accept an unchanged legacy child link', async () => {
  const board = await postItem('board', { title: 'Delivery schedule' });
  const childCanvasId = [board.data.childCanvasId];
  stmt.updateItem.run({ ...stmt.getItem.get(board.id), data: JSON.stringify({ childCanvasId }) });

  const single = await patchItem(board, {
    x: 360,
    color: 'green',
    data: { childCanvasId, title: 'Revised delivery schedule', icon: 'clock' },
  });
  assert.equal(single.status, 200);
  assert.deepEqual((await single.json()).data, { childCanvasId });
  const child = await fetch(`${base}/api/canvas/${board.data.childCanvasId}`);
  const { canvas } = await child.json();
  assert.equal(canvas.title, 'Revised delivery schedule');
  assert.equal(canvas.icon, 'clock');
  assert.equal(canvas.color, 'green');

  const cleared = await patchItem(board, { color: null, data: { title: null, icon: null } });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).data, { childCanvasId, title: null, icon: null });
  const reloaded = await fetch(`${base}/api/canvas/${board.data.childCanvasId}`);
  assert.deepEqual((await reloaded.json()).canvas, { ...canvas, color: null });

  const bulk = await write('PATCH', '/api/items', { updates: [{ id: board.id, x: 400, data: { childCanvasId } }] });
  assert.equal(bulk.status, 200);
  const saved = await readCard(board);
  assert.equal(saved.x, 400);
  assert.deepEqual(saved.data.childCanvasId, childCanvasId);
});

test('board metadata edits require a live saved child', async () => {
  const project = await postItem('board', { title: 'Lighting project' });
  const board = await postItem('board', { title: 'Fixture locations' }, project.data.childCanvasId);
  const row = stmt.getItem.get(board.id);
  for (const childCanvasId of [{}, id('c_')]) {
    const data = { childCanvasId, title: null, icon: null };
    const broken = { ...row, data: JSON.stringify(data) };
    stmt.updateItem.run(broken);
    assert.equal((await readCard(board))._childCount, 0);

    for (const edit of [
      { data: { title: 'Updated locations' } },
      { data: { icon: 'lightbulb' } },
      { color: 'green' },
      { color: null },
    ]) {
      const response = await patchItem(board, { x: 360, ...edit });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'bad childCanvasId' });
      assert.deepEqual(stmt.getItem.get(board.id), broken);
    }

    const move = await patchItem(board, { x: 360, data: { title: null, icon: null } });
    assert.equal(move.status, 200);
    const saved = await move.json();
    assert.equal(saved.x, 360);
    assert.deepEqual(saved.data, data);
  }
});

// #239: export must tolerate old data with a board listed under two paths.
test('Markdown export includes a shared board and its contents once', async () => {
  const project = await postItem('board', { title: 'Kitchen renovation' });
  const canvas = project.data.childCanvasId;
  const plans = await postItem('board', { title: 'Plans' }, canvas);
  const quotes = await postItem('board', { title: 'Quotes' }, canvas);
  const shared = await postItem('board', { title: 'Measurements' }, plans.data.childCanvasId);
  await postItem('note', { body: 'Kitchen doorway is 32 inches wide' }, shared.data.childCanvasId);
  stmt.insertItem.run({
    ...stmt.getItem.get(shared.id),
    id: id('i_'),
    canvasId: quotes.data.childCanvasId,
  });
  const legacy = await postItem('board', { title: 'Supplier contacts' }, quotes.data.childCanvasId);
  stmt.updateItem.run({
    ...stmt.getItem.get(legacy.id),
    data: JSON.stringify({ childCanvasId: [legacy.data.childCanvasId] }),
  });
  const retired = await postItem('board', { title: 'Retired estimates' }, quotes.data.childCanvasId);
  stmt.updateItem.run({ ...stmt.getItem.get(retired.id), data: JSON.stringify({ childCanvasId: {} }) });

  const response = await fetch(`${base}/api/canvas/${canvas}/export.md`);
  assert.equal(response.status, 200);
  const lines = (await response.text()).split('\n');
  assert.deepEqual(lines.filter(line => line.startsWith('# ')).sort(), [
    '# Kitchen renovation',
    '# Measurements',
    '# Plans',
    '# Quotes',
    '# Supplier contacts',
  ]);
  assert.equal(lines.filter(line => line.includes('Kitchen doorway is 32 inches wide')).length, 1);
});
