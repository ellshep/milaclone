'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filing-log-test-'));
process.env.DATA_DIR = dir;
const token = 'filing-log-test-token';
process.env.TASK_API_TOKEN = token;
const app = express();
app.use(require('../routes'));

let server;
let base;
test.before(async () => {
  await new Promise(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(method, route, data, bearer) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  const res = await fetch(base + route, {
    method,
    headers,
    // oxlint-disable-next-line unicorn/no-invalid-fetch-options -- GET sends no body
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: res.status, body: await res.json() };
}

const get = route => call('GET', route);
const post = (route, data, bearer) => call('POST', route, data, bearer);
const patch = (route, data, bearer) => call('PATCH', route, data, bearer);
const itemPath = item => `/api/item/${item.id}`;
const childPath = board => `/api/canvas/${board.data.childCanvasId}`;
const state = () => call('GET', '/api/root?filingLog=true', undefined, token);

test('filing log creation grants access only to a new empty canvas', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = { canvasId: home, type: 'board', data: { title: 'Private' } };
  const privateBoard = (await post('/api/item', board)).body;
  const secret = { canvasId: privateBoard.data.childCanvasId, type: 'document', data: { text: 'Personal notes' } };
  const privateDoc = (await post('/api/item', secret)).body;
  assert.equal((await patch(itemPath(privateBoard), { data: { title: 'Logs' } })).status, 200);
  assert.equal((await patch(childPath(privateBoard), { filingLog: true, agentAccess: true }, token)).status, 409);
  const privateView = (await get(childPath(privateBoard))).body;
  assert.equal(privateView.canvas.title, 'Logs');
  assert.equal(privateView.canvas.agentAccess, false);
  assert.deepEqual(
    privateView.items.map(item => [item.id, item.data]),
    [[privateDoc.id, secret.data]]
  );

  const request = { ...board, data: { title: 'Logs' }, filingLog: true };
  assert.equal((await post('/api/item', request)).status, 401);
  const created = await post('/api/item', request, token);
  assert.equal(created.status, 200);
  assert.equal(created.body._filingLogDestination, undefined);
  assert.equal((await state()).body.filingLogDestination.id, created.body.data.childCanvasId);
  const view = (await get(childPath(created.body))).body;
  assert.equal(view.canvas.agentAccess, true);
  assert.deepEqual(view.items, []);
});

test('adopting a Logs board records identity and preserves a later owner block', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = (await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' } })).body;
  const adopt = { filingLog: true };
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await patch(childPath(board), adopt)).status, 401);
  const adopted = await patch(childPath(board), adopt, token);
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.filingLogDestination, undefined);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, true);

  await patch(childPath(board), { agentAccess: false });
  await patch(itemPath(board), { _filingLogDestination: false, data: { _filingLogDestination: false } });
  const copy = (await post(`${itemPath(board)}/copy`, { canvasId: home })).body;
  await patch(itemPath(copy), { _filingLogDestination: true, data: { _filingLogDestination: true } });
  assert.equal((await patch(childPath(copy), adopt, token)).status, 409);
  const items = (await get(`/api/canvas/${home}`)).body.items;
  assert.equal(items.find(item => item.id === board.id)._filingLogDestination, undefined);
  assert.equal(items.find(item => item.id === copy.id)._filingLogDestination, undefined);
  assert.deepEqual((await get('/api/root')).body, { rootCanvasId: home });
  assert.deepEqual((await state()).body.filingLogDestination, {
    id: board.data.childCanvasId,
    title: 'Logs',
    parentCanvasId: home,
    agentAccess: false,
  });
  assert.equal((await patch(childPath(board), { ...adopt, agentAccess: true }, token)).status, 200);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, false);
  assert.equal((await get(childPath(copy))).body.canvas.agentAccess, false);
});

test('a live canonical log can move and cannot be replaced', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = (
    await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' }, filingLog: true }, token)
  ).body;
  const logRequest = { canvasId: home, type: 'document', data: { filingLog: true, text: 'Original history' } };
  const log = (await post('/api/item', logRequest)).body;
  assert.equal((await get('/api/root?filingLog=true')).status, 401);
  const canvasId = board.data.childCanvasId;
  const movePath = `${itemPath(log)}/move`;
  const move = { canvasId, x: 60, y: 60, filingLog: true };
  assert.equal((await post(movePath, move)).status, 401);
  assert.equal((await post(movePath, move, token)).body.id, log.id);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId, agentAccess: true });

  const replacement = { ...logRequest, canvasId, filingLog: true };
  assert.equal((await post('/api/item', replacement)).status, 401);
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  const copy = (await post(`${itemPath(log)}/copy`, { canvasId })).body;
  assert.equal((await patch(childPath(board), { filingLog: true, filingLogItemId: copy.id }, token)).status, 409);
  assert.equal((await state()).body.filingLog.id, log.id);

  const other = (await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' } })).body;
  await patch(childPath(other), { agentAccess: true });
  assert.equal((await patch(childPath(other), { filingLog: true }, token)).status, 200);
  await patch(childPath(board), { title: 'Archive', agentAccess: false });
  const nextMove = { ...move, canvasId: other.data.childCanvasId };
  assert.equal((await post(movePath, nextMove, token)).status, 409);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId, agentAccess: false });
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await post(movePath, nextMove, token)).body.id, log.id);

  assert.equal((await call('DELETE', itemPath(log))).status, 200);
  replacement.canvasId = nextMove.canvasId;
  const newLog = await post('/api/item', replacement, token);
  assert.equal(newLog.status, 200);
  assert.deepEqual((await state()).body.filingLog, {
    id: newLog.body.id,
    canvasId: nextMove.canvasId,
    agentAccess: true,
  });
});
