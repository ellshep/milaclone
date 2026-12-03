import { it, expect, vi } from 'vitest';
import fs from 'node:fs';

// sw.js run against a fake worker scope: which GETs it caches.
function loadWorker() {
  const listeners = {};
  const put = vi.fn(async () => {});
  const self = {
    location: new URL('http://mila.test/'),
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  const stored = ['mila-v2'];
  const caches = {
    open: async () => ({ put }),
    keys: async () => [...stored],
    delete: vi.fn(async name => stored.splice(stored.indexOf(name), 1).length > 0),
  };
  const fetch = async () => new Response('ok', { status: 200 });
  self.clients = { claim: async () => {} };
  new Function('self', 'caches', 'fetch', fs.readFileSync('public/sw.js', 'utf8'))(self, caches, fetch);
  const get = async url => {
    const waits = [];
    let answered = null;
    listeners.fetch({
      request: { method: 'GET', url, headers: new Headers(), mode: 'cors' },
      respondWith: p => (answered = p),
      waitUntil: p => waits.push(p),
    });
    if (answered) await answered;
    await Promise.all(waits);
    return !!answered;
  };
  const warm = async urls => {
    const waits = [];
    listeners.message({ data: { warm: urls }, waitUntil: p => waits.push(p) });
    await Promise.all(waits);
  };
  const activate = async () => {
    const waits = [];
    listeners.activate({ waitUntil: p => waits.push(p) });
    await Promise.all(waits);
  };
  return { get, put, warm, activate, caches };
}

it('caches plain same-origin GETs', async () => {
  const { get, put } = loadWorker();
  expect(await get('http://mila.test/api/canvas/abc')).toBe(true);
  expect(put).toHaveBeenCalledOnce();
});

it('leaves same-origin URLs with a query string alone, so they never pile up in the cache', async () => {
  const { get, put } = loadWorker();
  expect(await get('http://mila.test/api/search?q=pho')).toBe(false);
  expect(put).not.toHaveBeenCalled();
});

it('the install-time warm-up skips query URLs too', async () => {
  const { warm, put } = loadWorker();
  await warm(['http://mila.test/api/canvas/abc', 'http://mila.test/api/focus?limit=all']);
  expect(put.mock.calls.map(c => c[0])).toEqual(['http://mila.test/api/canvas/abc']);
});

// #167: a file purged from Trash must not be served from the phone's offline copy.
it('leaves uploads to the network, encoded paths included, and never stores them', async () => {
  const { get, put } = loadWorker();
  expect(await get('http://mila.test/uploads/a.png')).toBe(false);
  expect(await get('http://mila.test/%75ploads/a.png')).toBe(false);
  expect(put).not.toHaveBeenCalled();
});

it('the install-time warm-up skips uploads too', async () => {
  const { warm, put } = loadWorker();
  await warm(['http://mila.test/uploads/a.png', 'http://mila.test/api/canvas/abc']);
  expect(put.mock.calls.map(c => c[0])).toEqual(['http://mila.test/api/canvas/abc']);
});

it('activating deletes the mila-v2 cache, and the uploads it stored with it', async () => {
  const { activate, caches } = loadWorker();
  await activate();
  expect(caches.delete).toHaveBeenCalledWith('mila-v2');
});
