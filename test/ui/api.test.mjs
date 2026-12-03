import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../public/js/api.js';

afterEach(() => vi.unstubAllGlobals());

it('reads unknown task statuses as open in cached canvas and Quick notes responses', async () => {
  const tasks = [
    { id: 'a', text: 'Milk', status: 'pending' },
    { id: 'b', text: 'Eggs', status: null },
    { id: 'c', text: 'Bread', done: true },
    { id: 'd', text: 'Cheese', status: 'stale', statusAt: 1000 },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(url =>
      Promise.resolve(
        Response.json(
          url === '/api/todos'
            ? { lists: [{ tasks }] }
            : {
                items: [
                  { type: 'todo', data: { tasks } },
                  { type: 'document', data: { tasks } },
                ],
              }
        )
      )
    )
  );

  const expected = [
    { id: 'a', text: 'Milk', status: 'open' },
    { id: 'b', text: 'Eggs', status: 'open' },
    { id: 'c', text: 'Bread', status: 'done', statusAt: null },
    { id: 'd', text: 'Cheese', status: 'stale', statusAt: 1000 },
  ];
  const [todo, doc] = (await api.canvas('a')).items;
  expect(todo.data.tasks).toEqual(expected);
  expect(doc.data.tasks).toEqual(tasks);
  expect((await api.todos()).lists[0].tasks).toEqual(expected);
});

// #160: create and remove go through write() like patch: they never throw, resolve
// null when a retry may work (with the connection toast) and false when the server
// rejects the change (with the "rejected" toast), and the server's reply on success.
const replies = {
  offline: () => Promise.reject(new TypeError('Failed to fetch')),
  503: () => Promise.resolve(Response.json({ error: 'busy' }, { status: 503 })),
  400: () => Promise.resolve(Response.json({ error: 'bad canvasId' }, { status: 400 })),
  404: () => Promise.resolve(Response.json({ error: 'not found' }, { status: 404 })),
};
const calls = {
  create: () => api.create({ canvasId: 'c_1', type: 'note', x: 0, y: 0 }),
  remove: () => api.remove('i_1'),
};
const toastText = () => document.getElementById('toast').textContent;

describe.each(Object.keys(calls))('api.%s', name => {
  beforeEach(async () => {
    // a success ends any outage, so the next failure toasts again
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ ok: true })));
    await calls[name]();
    document.getElementById('toast').textContent = '';
  });

  it.each([
    ['offline', null, 'Could not save — check your connection'],
    ['503', null, 'Could not save — check your connection'],
    ['400', false, 'Could not save — the server rejected the change'],
    ['404', false, 'Could not save — the server rejected the change'],
  ])('resolves %s to %s with a toast', async (reply, expected, toast) => {
    vi.stubGlobal('fetch', replies[reply]);
    await expect(calls[name]()).resolves.toBe(expected);
    expect(toastText()).toBe(toast);
  });

  it('resolves to the server reply on 200', async () => {
    const reply = name === 'create' ? { id: 'i_1', type: 'note', x: 0, y: 0, data: {} } : { ok: true };
    const fetch = vi.fn(() => Promise.resolve(Response.json(reply)));
    vi.stubGlobal('fetch', fetch);
    await expect(calls[name]()).resolves.toEqual(reply);
    expect(fetch.mock.calls[0][1].method).toBe(name === 'create' ? 'POST' : 'DELETE');
    expect(toastText()).toBe('');
  });
});
