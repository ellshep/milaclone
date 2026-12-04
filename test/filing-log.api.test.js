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

test('filing log creation grants access only to a new empty canvas', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = { canvasId: home, type: 'board', data: { title: 'Private' } };
  const privateBoard = (await post('/api/item', board)).body;
  const secret = { canvasId: privateBoard.data.childCanvasId, type: 'document', data: { text: 'Personal notes' } };
  const privateDoc = (await post('/api/item', secret)).body;
  assert.equal((await patch(itemPath(privateBoard), { data: { title: 'Logs' } })).status, 200);
  assert.equal((await patch(itemPath(privateBoard), { filingLog: true, agentAccess: true }, token)).status, 409);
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
  assert.equal(created.body._filingLogDestination, true);
  const view = (await get(childPath(created.body))).body;
  assert.equal(view.canvas.agentAccess, true);
  assert.deepEqual(view.items, []);
});

test('adopting a Logs board records identity and preserves a later owner block', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = (await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' } })).body;
  const adopt = { filingLog: true };
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await patch(itemPath(board), adopt)).status, 401);
  assert.equal((await patch(itemPath(board), adopt, token)).body._filingLogDestination, true);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, true);

  await patch(childPath(board), { agentAccess: false });
  await patch(itemPath(board), { _filingLogDestination: false, data: { _filingLogDestination: false } });
  const copy = (await post(`${itemPath(board)}/copy`, { canvasId: home })).body;
  await patch(itemPath(copy), { _filingLogDestination: true, data: { _filingLogDestination: true } });
  assert.equal((await patch(itemPath(copy), adopt, token)).status, 409);
  const items = (await get(`/api/canvas/${home}`)).body.items;
  assert.equal(items.find(item => item.id === board.id)._filingLogDestination, true);
  assert.equal(items.find(item => item.id === copy.id)._filingLogDestination, false);
  assert.equal((await patch(itemPath(board), { ...adopt, agentAccess: true }, token)).status, 200);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, false);
  assert.equal((await get(childPath(copy))).body.canvas.agentAccess, false);
});

test('the task API token protects the canonical log record across a move', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = (
    await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' }, filingLog: true }, token)
  ).body;
  const logRequest = { canvasId: home, type: 'document', data: { filingLog: true, text: 'Original history' } };
  const log = (await post('/api/item', logRequest)).body;
  const query = '/api/root?filingLog=true';
  assert.equal((await get(query)).status, 401);
  assert.equal((await patch(itemPath(board), { filingLog: true, filingLogItemId: log.id }, token)).status, 200);
  assert.deepEqual((await call('GET', query, undefined, token)).body.filingLog, { id: log.id, canvasId: home });
  const canvasId = board.data.childCanvasId;
  assert.equal((await post(`${itemPath(log)}/move`, { canvasId, x: 60, y: 60 })).body.id, log.id);
  assert.deepEqual((await call('GET', query, undefined, token)).body.filingLog, { id: log.id, canvasId });

  const replacement = { ...logRequest, canvasId, filingLog: true };
  assert.equal((await post('/api/item', replacement)).status, 401);
  const newLog = await post('/api/item', replacement, token);
  assert.equal(newLog.status, 200);
  assert.deepEqual((await call('GET', query, undefined, token)).body.filingLog, { id: newLog.body.id, canvasId });
});
