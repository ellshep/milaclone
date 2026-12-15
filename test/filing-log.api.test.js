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
const filingCanvas = board => call('GET', `${childPath(board)}?filingLog=true`, undefined, token);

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
  const view = (await get(childPath(created.body))).body;
  assert.equal(view.canvas.agentAccess, true);
  assert.deepEqual(view.items, []);
  assert.notEqual(created.body.id, newer.id);
  assert.equal((await get(childPath(privateBoard))).body.canvas.agentAccess, false);
  await patch(childPath(privateBoard), { agentAccess: true });
  assert.equal((await state()).body.filingLogTarget, created.body.data.childCanvasId);
  await call('DELETE', itemPath(privateBoard));
  await call('DELETE', itemPath(newer));
});

test('ordinary edits leave the selected Logs board and its owner block intact', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const [board] = (await get(`/api/canvas/${home}`)).body.items;
  await patch(childPath(board), { agentAccess: false });
  await patch(itemPath(board), { _filingLogDestination: false, data: { _filingLogDestination: false } });
  const copy = (await post(`${itemPath(board)}/copy`, { canvasId: home })).body;
  await patch(itemPath(copy), { _filingLogDestination: true, data: { _filingLogDestination: true } });
  const items = (await get(`/api/canvas/${home}`)).body.items;
  assert.equal(items.find(item => item.id === board.id)._filingLogDestination, undefined);
  assert.equal(items.find(item => item.id === copy.id)._filingLogDestination, undefined);
  assert.deepEqual((await get('/api/root')).body, { rootCanvasId: home });
  assert.equal((await state()).body.filingLogTarget, board.data.childCanvasId);
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, false);
  assert.equal((await get(childPath(copy))).body.canvas.agentAccess, false);
  await call('DELETE', itemPath(copy));
  await call('DELETE', itemPath(board));
});

test('ordinary note writes preserve their data without marking a Filing log', async () => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const created = await post('/api/item', { canvasId: home, type: 'note', data: { filingLog: true } });
  assert.equal(created.status, 200);
  assert.equal(created.body.data.filingLog, true);
  assert.equal((await state()).body.filingLog, null);
  const edited = await patch(itemPath(created.body), { data: { filingLog: 'note value' } });
  assert.equal(edited.body.data.filingLog, 'note value');
  await call('DELETE', itemPath(created.body));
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

  const document = { type: 'document', canvasId: newer.data.childCanvasId, data: {} };
  await patch(childPath(older), { title: 'Logs', agentAccess: true });
  saveItem({ ...older, data: { childCanvasId: [older.data.childCanvasId] } });
  assert.equal((await state()).body.filingLogTarget, older.data.childCanvasId);
  assert.equal((await post('/api/item', { ...document, filingLog: true }, token)).status, 409);
  assert.equal((await get(`/api/canvas/${home}`)).body.items.length, 2);
  await call('DELETE', itemPath(older));
  await call('DELETE', itemPath(newer));
});

test('the same filing log resumes after restore and can be replaced only after purge', async t => {
  const home = (await get('/api/root')).body.rootCanvasId;
  const boardRequest = { canvasId: home, type: 'board', data: { title: 'Logs' }, filingLog: true };
  const doc = { type: 'doc', content: [{ type: 'heading', content: [{ type: 'text', text: 'Original run' }] }] };
  const original = { doc, text: 'Original history' };
  const logRequest = { canvasId: home, type: 'document', data: original };
  assert.equal((await post('/api/item', { ...logRequest, data: { ...original, filingLog: true } }, token)).status, 400);
  assert.deepEqual((await get(`/api/canvas/${home}`)).body.items, []);
  const log = (await post('/api/item', logRequest)).body;
  assert.equal((await patch(itemPath(log), { data: { filingLog: true } })).body.data.filingLog, undefined);
  assert.equal((await post('/api/item', { ...boardRequest, filingLogItemId: log.id }, token)).status, 409);
  saveItem({ ...log, data: { ...original, filingLog: true } });
  assert.equal((await patch(itemPath(log), { data: { filingLog: false } })).body.data.filingLog, true);
  const clock = t.mock.method(Date, 'now', () => log.createdAt + 1);
  const homeCopy = (await post(`${itemPath(log)}/copy`, { canvasId: home })).body;
  clock.mock.restore();
  await call('DELETE', itemPath(log));
  assert.deepEqual((await state()).body, {
    rootCanvasId: home,
    filingLogTarget: null,
    filingLog: null,
    filingLogInTrash: true,
  });
  assert.equal((await post('/api/item', boardRequest, token)).status, 409);
  assert.equal((await post('/api/item', { ...boardRequest, filingLogItemId: log.id }, token)).status, 409);
  assert.equal((await post('/api/item', { ...boardRequest, filingLogItemId: homeCopy.id }, token)).status, 409);
  const board = (await post('/api/item', { ...boardRequest, filingLog: false })).body;
  await patch(childPath(board), { agentAccess: true });
  const canvasId = board.data.childCanvasId;
  const replacement = { ...logRequest, canvasId, filingLog: true };
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  assert.deepEqual((await get(childPath(board))).body.items, []);

  await post(`${itemPath(log)}/restore`);
  await call('DELETE', itemPath(homeCopy));
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId: home });
  assert.equal((await get('/api/root?filingLog=true')).status, 401);
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  const backup = (await post(`${itemPath(log)}/copy`, { canvasId })).body;
  assert.equal(backup.data.filingLog, true);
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
  const moved = (await post(movePath, move, token)).body;
  assert.equal(moved.data.text, 'Original history');
  assert.match(moved.filingLogRevision, /^[a-f0-9]{64}$/);
  assert.equal((await get(`${childPath(board)}?filingLog=true`)).status, 401);

  const other = (await post('/api/item', { canvasId: home, type: 'board', data: { title: 'Logs' } })).body;
  await patch(childPath(other), { agentAccess: true });
  await patch(childPath(board), { title: 'Archive' });
  const nextMove = { ...move, canvasId: other.data.childCanvasId };
  assert.equal((await state()).body.filingLogTarget, nextMove.canvasId);
  const append = { filingLog: true, filingLogRevision: moved.filingLogRevision, data: { text: 'Updated history' } };
  assert.equal((await patch(itemPath(log), append, token)).status, 409);
  await patch(childPath(board), { agentAccess: false });
  for (const changed of [{ text: 'Edited history' }, { doc: { type: 'doc', content: [{ type: 'paragraph' }] } }]) {
    await patch(itemPath(log), { data: changed });
    assert.equal((await patch(itemPath(log), append, token)).status, 409);
    const stored = (await get(childPath(board))).body.items.find(item => item.id === log.id);
    assert.deepEqual(stored.data, { ...original, ...changed, filingLog: true });
    assert.equal(stored.filingLogRevision, undefined);
    const snapshot = (await filingCanvas(board)).body.items.find(item => item.id === log.id);
    assert.notEqual(snapshot.filingLogRevision, moved.filingLogRevision);
    await patch(itemPath(log), { data: original });
  }
  await patch(itemPath(log), { data: { title: 'Renamed after the snapshot' } });
  const nested = await post(`${itemPath(board)}/move`, { canvasId: nextMove.canvasId });
  assert.equal(nested.status, 200);
  assert.equal(nested.body.canvasId, nextMove.canvasId);
  assert.equal((await state()).body.filingLogTarget, canvasId);
  const appended = await patch(itemPath(log), append, token);
  assert.equal(appended.status, 200);
  assert.equal(appended.body.data.text, 'Updated history');
  assert.equal(appended.body.data.title, 'Renamed after the snapshot');
  assert.equal((await post(movePath, nextMove, token)).status, 409);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId });
  assert.equal((await get(childPath(board))).body.canvas.agentAccess, false);
  assert.equal((await post(`${itemPath(board)}/move`, { canvasId: home })).status, 200);

  assert.equal((await call('DELETE', itemPath(log))).status, 200);
  const trashedCanonical = (await state()).body;
  assert.equal(trashedCanonical.filingLog, null);
  assert.equal(trashedCanonical.filingLogInTrash, true);
  assert.equal((await post('/api/item', replacement, token)).status, 409);
  assert.equal((await post('/api/item', { ...replacement, canvasId: nextMove.canvasId }, token)).status, 409);
  await post(`${itemPath(log)}/restore`);
  assert.deepEqual((await state()).body.filingLog, { id: log.id, canvasId });
  assert.equal((await get(childPath(board))).body.items.find(item => item.id === log.id).data.text, 'Updated history');
  await call('DELETE', itemPath(log));
  assert.equal((await call('DELETE', '/api/trash')).status, 200);
  assert.equal((await state()).body.filingLogInTrash, false);
  assert.equal((await state()).body.filingLog, null);
  const newLog = await post('/api/item', replacement, token);
  assert.equal(newLog.status, 200);
  assert.notEqual(newLog.body.id, log.id);
  assert.equal(newLog.body.data.filingLog, true);
  assert.deepEqual((await state()).body.filingLog, { id: newLog.body.id, canvasId });
  assert.deepEqual((await get(childPath(other))).body.items, []);

  const newMovePath = `${itemPath(newLog.body)}/move`;
  await post(newMovePath, { canvasId: other.data.childCanvasId });
  assert.equal((await post(newMovePath, move, token)).status, 409);
  assert.equal((await patch(itemPath(newLog.body), append, token)).status, 409);
  await patch(childPath(board), { agentAccess: true });
  assert.equal((await post(newMovePath, nextMove, token)).status, 409);
  const snapshot = (await filingCanvas(other)).body.items.find(item => item.id === newLog.body.id);
  const revised = { ...append, filingLogRevision: snapshot.filingLogRevision };
  assert.equal((await patch(itemPath(newLog.body), revised, token)).body.data.text, 'Updated history');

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
  await patch(childPath(other), { title: 'Logs' });
  assert.equal((await state()).body.filingLogTarget, nextMove.canvasId);
  assert.equal((await post(newMovePath, nextMove, token)).body.id, newLog.body.id);
  assert.equal((await state()).body.filingLog.canvasId, nextMove.canvasId);
});
