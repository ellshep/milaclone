import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../public/js/api.js';
import { createSaveQueue } from '../../public/js/savequeue.js';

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
// null when a retry may work and false when the server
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
const bannerText = () => document.getElementById('offline-banner').textContent;
const upload = () => api.upload(new File(['test'], 'test.txt'));

it.each([
  ['board write', calls.create],
  ['upload', upload],
])('a stale %s still returns its result without clearing the newer outage', async (_name, save) => {
  let respond;
  const fetch = vi.fn(() => new Promise(resolve => (respond = resolve)));
  vi.stubGlobal('fetch', fetch);
  const pending = save();
  window.dispatchEvent(new Event('offline'));
  respond(Response.json({ ok: true }));
  await expect(pending).resolves.toEqual({ ok: true });
  expect(bannerText()).toMatch(/^Offline/);

  fetch.mockResolvedValueOnce(Response.json({ ok: true }));
  await expect(save()).resolves.toEqual({ ok: true });
  expect(bannerText()).toBe('');
});

it('an upload with an interrupted body rejects and leaves the existing banner visible', async () => {
  window.dispatchEvent(new Event('offline'));
  const error = new TypeError('Response body interrupted');
  const body = new ReadableStream({ start: controller => controller.error(error) });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(body)).mockResolvedValueOnce(Response.json({})));
  await expect(upload()).rejects.toBe(error);
  expect(bannerText()).toMatch(/^Offline/);
  await upload();
  expect(bannerText()).toBe('');
});

it.each([
  ['queued edit', () => api.patch('i_1', { data: { text: 'Keep this edit' } }, false), ''],
  ['one-shot create', calls.create, 'Could not confirm the change was saved'],
  ['one-shot patch', () => api.patch('i_1', { data: { locked: true } }), 'Could not confirm the change was saved'],
])('reports a late failure for a %s without undoing a newer recovery', async (_name, save, toast) => {
  const delayed = Promise.withResolvers();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(Response.json({ rootCanvasId: 'home' }))
  );
  document.getElementById('toast').textContent = '';
  window.dispatchEvent(new Event('offline'));
  const pending = save();
  await expect(api.root()).resolves.toEqual({ rootCanvasId: 'home' });
  expect(bannerText()).toBe('');

  delayed.resolve(Response.json({ error: 'busy' }, { status: 503 }));
  await expect(pending).resolves.toBeNull();
  expect(bannerText()).toBe('');
  expect(toastText()).toBe(toast);
});

it.each([false, true])('saves a queued edit with positional keepalive %s', async keepalive => {
  const fetch = vi.fn(replies[503]);
  vi.stubGlobal('fetch', fetch);
  document.getElementById('toast').textContent = '';
  const queue = createSaveQueue({ send: api.patch, delay: 400, current: () => 'Edited' });
  queue.edit('i_1', { text: 'Edited' });
  await queue.flush('i_1', { keepalive });
  expect(fetch).toHaveBeenLastCalledWith('/api/item/i_1', expect.objectContaining({ method: 'PATCH', keepalive }));
  expect(queue.pending('i_1')).toBe(true);
  expect(toastText()).toBe('');
  expect(bannerText()).toMatch(/^Offline/);

  fetch.mockResolvedValueOnce(Response.json({ id: 'i_1', data: { text: 'Edited' } }));
  await queue.flush('i_1');
  expect(queue.pending('i_1')).toBe(false);
  expect(bannerText()).toBe('');
});

describe.each(Object.keys(calls))('api.%s', name => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ ok: true })));
    await calls[name]();
    document.getElementById('toast').textContent = '';
  });

  it.each([
    ['offline', null, 'Could not confirm the change was saved'],
    ['503', null, 'Could not confirm the change was saved'],
    ['400', false, 'Could not save — the server rejected the change'],
    ['404', false, 'Could not save — the server rejected the change'],
  ])('resolves %s to %s with the right toast behavior (#243)', async (reply, expected, toast) => {
    vi.stubGlobal('fetch', replies[reply]);
    await expect(calls[name]()).resolves.toBe(expected);
    expect(toastText()).toBe(toast);
    if (expected === null) expect(bannerText()).toMatch(/^Offline/);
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
