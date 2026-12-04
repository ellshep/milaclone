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
const { saveItem } = require('../db');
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

test('canvas routes serve ordinary requests with an older task router', async () => {
  const taskPath = require.resolve('../tasks-api');
  const canvasPath = require.resolve('../canvas-routes');
  const tasks = require.cache[taskPath];
  const originalTasks = tasks.exports;
  const originalCanvas = require.cache[canvasPath];
  const skewed = express();
  try {
    tasks.exports = express.Router();
    delete require.cache[canvasPath];
    skewed.use(express.json(), require('../canvas-routes'));
  } finally {
    tasks.exports = originalTasks;
    require.cache[canvasPath] = originalCanvas;
  }
  const running = await new Promise(resolve => {
    const listener = skewed.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const url = `http://127.0.0.1:${running.address().port}`;
    const root = await fetch(`${url}/api/root`);
    assert.equal(root.status, 200);
    const { rootCanvasId } = await root.json();
    assert.equal((await fetch(`${url}/api/canvas/${rootCanvasId}`)).status, 200);
    assert.equal((await fetch(`${url}/api/root?filingLog=true`)).status, 503);
    const postItem = body =>
      fetch(`${url}/api/item`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await postItem({ canvasId: rootCanvasId, type: 'document' })).status, 200);
    assert.equal((await postItem({ canvasId: rootCanvasId, filingLog: true })).status, 503);
    const view = await (await fetch(`${url}/api/canvas/${rootCanvasId}`)).json();
    const [document] = view.items;
    await call('DELETE', itemPath(document));
  } finally {
    running.close();
  }
});

test('filing log creation grants access only to a new empty canvas', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = { canvasId: home, type: 'board', data: { title: 'Private' } };
  const privateBoard = (await post('/api/item', board)).body;
  const secret = { canvasId: privateBoard.data.childCanvasId, type: 'document', data: { text: 'Personal notes' } };
  const privateDoc = (await post('/api/item', secret)).body;
  assert.equal((await patch(itemPath(privateBoard), { data: { title: 'Logs' } })).status, 200);
  assert.equal((await patch(childPath(privateBoard), { filingLog: true, agentAccess: true }, token)).status, 400);
  const privateView = (await get(childPath(privateBoard))).body;
  assert.equal(privateView.canvas.title, 'Logs');
  assert.equal(privateView.canvas.agentAccess, false);
  assert.deepEqual(
    privateView.items.map(item => [item.id, item.data]),
    [[privateDoc.id, secret.data]]
  );

  const newer = (await post('/api/item', { ...board, data: { title: 'Logs' } })).body;
  await patch(childPath(newer), { agentAccess: true });
  assert.equal((await state()).body.filingLogTarget, null);
  const request = { ...board, data: { title: 'Logs' }, filingLog: true };
  assert.equal((await post('/api/item', request)).status, 401);
  const created = await post('/api/item', request, token);
  assert.equal(created.status, 200);
  assert.equal(created.body._filingLogDestination, undefined);
  assert.equal((await state()).body.filingLogDestination.id, created.body.data.childCanvasId);
  const view = (await get(childPath(created.body))).body;
  assert.equal(view.canvas.agentAccess, true);
  assert.deepEqual(view.items, []);
  assert.notEqual(created.body.id, newer.id);
  assert.equal((await get(childPath(privateBoard))).body.canvas.agentAccess, false);
  await call('DELETE', itemPath(privateBoard));
  await call('DELETE', itemPath(newer));
});

test('ordinary edits leave the selected Logs board and its owner block intact', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const [board] = (await get(`/api/canvas/${home}`)).body.items;
  const adopt = { filingLog: true };
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await patch(childPath(board), adopt)).status, 401);
  const adopted = await patch(childPath(board), adopt, token);
  assert.equal(adopted.status, 400);
  assert.equal(adopted.body.filingLogDestination, undefined);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, true);

  await patch(childPath(board), { agentAccess: false });
  await patch(itemPath(board), { _filingLogDestination: false, data: { _filingLogDestination: false } });
  const copy = (await post(`${itemPath(board)}/copy`, { canvasId: home })).body;
  await patch(itemPath(copy), { _filingLogDestination: true, data: { _filingLogDestination: true } });
  assert.equal((await patch(childPath(copy), adopt, token)).status, 400);
  const items = (await get(`/api/canvas/${home}`)).body.items;
  assert.equal(items.find(item => item.id === board.id)._filingLogDestination, undefined);
  assert.equal(items.find(item => item.id === copy.id)._filingLogDestination, undefined);
  assert.deepEqual((await get('/api/root')).body, { rootCanvasId: home });
  assert.deepEqual((await state()).body.filingLogDestination, {
    id: board.data.childCanvasId,
  });
  assert.equal((await patch(childPath(board), { ...adopt, agentAccess: true }, token)).status, 400);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, false);
  assert.equal((await get(childPath(copy))).body.canvas.agentAccess, false);
  await call('DELETE', itemPath(copy));
  await call('DELETE', itemPath(board));
});

test('stale Logs board choices conflict at the server', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const board = { canvasId: home, type: 'board', data: { title: 'Personal' } };
  const first = (await post('/api/item', board)).body;
  const second = (await post('/api/item', board)).body;
  const [older, newer] =
    first.createdAt < second.createdAt || (first.createdAt === second.createdAt && first.id < second.id)
      ? [first, second]
      : [second, first];
  assert.equal((await state()).body.filingLogTarget, null);
  await patch(childPath(newer), { title: 'Logs', agentAccess: true });
  assert.equal((await post('/api/item', { ...board, data: { title: 'Logs' }, filingLog: true }, token)).status, 409);
  assert.equal((await state()).body.filingLogTarget, newer.data.childCanvasId);

  const document = { type: 'document', canvasId: newer.data.childCanvasId, data: { filingLog: true } };
  const untracked = (await post('/api/item', { ...document, data: {} })).body;
  await patch(childPath(older), { title: 'Logs', agentAccess: true });
  assert.equal((await patch(childPath(newer), { filingLog: true, filingLogItemId: untracked.id }, token)).status, 400);
  assert.equal((await post('/api/item', { ...document, filingLog: true }, token)).status, 409);
  assert.equal((await state()).body.filingLogDestination, null);
  assert.equal((await get(`/api/canvas/${home}`)).body.items.length, 2);
  await call('DELETE', itemPath(older));
  await call('DELETE', itemPath(newer));
});

test('a live canonical log can move and cannot be replaced', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const boardRequest = { canvasId: home, type: 'board', data: { title: 'Logs' }, filingLog: true };
  const logRequest = { canvasId: home, type: 'document', data: { filingLog: true, text: 'Original history' } };
  assert.equal((await post('/api/item', logRequest, token)).status, 400);
  assert.equal((await post('/api/item', logRequest)).status, 400);
  assert.deepEqual((await get(`/api/canvas/${home}`)).body.items, []);
  const log = (await post('/api/item', { ...logRequest, data: { text: 'Original history' } })).body;
  assert.equal((await patch(itemPath(log), { data: { filingLog: true } })).body.data.filingLog, undefined);
  assert.equal((await post('/api/item', { ...boardRequest, filingLogItemId: log.id }, token)).status, 409);
  saveItem({ ...log, data: { ...log.data, filingLog: true } });
  assert.equal((await patch(itemPath(log), { data: { filingLog: false } })).body.data.filingLog, true);
  await call('DELETE', itemPath(log));
  assert.equal((await state()).body.filingLog, null);
  await post(`${itemPath(log)}/restore`);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId: home });
  assert.equal((await post('/api/item', boardRequest, token)).status, 409);
  await call('DELETE', itemPath(log));
  const board = (await post('/api/item', boardRequest, token)).body;
  assert.equal((await get('/api/root?filingLog=true')).status, 401);
  const canvasId = board.data.childCanvasId;
  const replacement = { ...logRequest, canvasId, filingLog: true };
  await post(`${itemPath(log)}/restore`);
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  const backup = (await post(`${itemPath(log)}/copy`, { canvasId })).body;
  assert.equal(backup.data.filingLog, true);
  assert.equal((await patch(childPath(board), { filingLog: true, filingLogItemId: backup.id }, token)).status, 400);
  assert.equal((await post(`${itemPath(backup)}/move`, { canvasId, filingLog: true }, token)).status, 409);
  const movePath = `${itemPath(log)}/move`;
  const move = { canvasId, x: 60, y: 60, filingLog: true };
  assert.equal((await post(movePath, move)).status, 401);
  assert.equal((await post(movePath, move, token)).body.id, log.id);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId });

  assert.equal((await post('/api/item', replacement)).status, 401);
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  assert.equal((await state()).body.filingLog.id, log.id);
  assert.equal((await post(movePath, { canvasId: home })).status, 200);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId: home });
  assert.equal((await post(movePath, move, token)).body.data.text, 'Original history');

  const other = (await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' } })).body;
  await patch(childPath(other), { agentAccess: true });
  await patch(childPath(board), { title: 'Archive' });
  const nextMove = { ...move, canvasId: other.data.childCanvasId };
  assert.equal((await state()).body.filingLogTarget, nextMove.canvasId);
  const append = { filingLog: true, data: { text: 'Updated history' } };
  assert.equal((await patch(itemPath(log), append, token)).status, 409);
  await patch(childPath(board), { agentAccess: false });
  assert.equal((await patch(itemPath(log), append, token)).body.data.text, 'Updated history');
  assert.equal((await post(movePath, nextMove, token)).status, 409);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId });
  assert.equal((await state()).body.filingLogDestination.id, canvasId);

  assert.equal((await call('DELETE', itemPath(log))).status, 200);
  assert.equal((await post('/api/item', { ...replacement, canvasId: nextMove.canvasId }, token)).status, 409);
  const newLog = await post('/api/item', replacement, token);
  assert.equal(newLog.status, 200);
  assert.deepEqual((await state()).body.filingLog, { id: newLog.body.id, canvasId });
  assert.deepEqual((await get(childPath(other))).body.items, []);

  const newMovePath = `${itemPath(newLog.body)}/move`;
  await post(newMovePath, { canvasId: other.data.childCanvasId });
  assert.equal(
    (await patch(itemPath(newLog.body), { filingLog: true, data: { text: 'Unexpected' } }, token)).status,
    409
  );
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await post(newMovePath, nextMove, token)).status, 409);
  assert.equal((await state()).body.filingLogDestination.id, canvasId);
  assert.equal((await patch(itemPath(newLog.body), append, token)).body.data.text, 'Updated history');
  assert.equal((await state()).body.filingLogDestination.id, nextMove.canvasId);

  await patch(childPath(other), { title: 'Archive' });
  const created = await post(
    '/api/item',
    {
      canvasId: home,
      type: 'board',
      data: { title: 'Logs' },
      filingLog: true,
      filingLogItemId: newLog.body.id,
    },
    token
  );
  assert.equal(created.status, 200);
  assert.deepEqual((await state()).body.filingLog, {
    id: newLog.body.id,
    canvasId: created.body.data.childCanvasId,
  });
});
