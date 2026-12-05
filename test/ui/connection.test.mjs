import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../public/js/api.js';
import { isOffline, readJSON, setOffline, setOnline } from '../../public/js/connection.js';

const status = () => document.querySelector('#offline-banner');

afterEach(() => {
  setOnline();
  vi.restoreAllMocks();
});

// #243: one polite live region announces the message once per outage.
it('shows one banner, leaves it alone on repeated offline calls and clears it on reconnect', () => {
  const banner = status();
  const changes = new MutationObserver(() => {});
  changes.observe(banner, { childList: true });
  try {
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.getAttribute('aria-live')).toBe('polite');
    expect(banner.textContent).toBe('');

    setOffline();
    setOffline();
    expect(isOffline()).toBe(true);
    expect(banner.textContent).toBe('Offline — changes will save when you reconnect. Keep this tab open.');
    expect(document.querySelectorAll('#offline-banner')).toHaveLength(1);
    expect(changes.takeRecords()).toHaveLength(1);

    setOnline();
    setOnline();
    expect(isOffline()).toBe(false);
    expect(banner.textContent).toBe('');
    expect(changes.takeRecords()).toHaveLength(1);
  } finally {
    changes.disconnect();
  }
});

// #243: a failed read still rejects for its caller and activates the banner.
it('shows the banner if the board read throws', async () => {
  const error = new TypeError('Failed to fetch');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(error);
  await expect(readJSON('/api/root')).rejects.toBe(error);
  expect(isOffline()).toBe(true);
});

it.each([200, 408])('an unmarked HTTP %i read keeps the banner while the browser is offline', async code => {
  const browserOnline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  const path = code === 200 ? '/api/root' : '/api/focus?limit=all';
  const data = code === 200 ? { rootCanvasId: 'home' } : { error: 'Request timeout' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(data, { status: code }));
  const read = () => readJSON(path, { requireOk: code !== 200 });
  const expected = code === 200 ? data : null;

  await expect(read()).resolves.toEqual(expected);
  await new Promise(resolve => setImmediate(resolve));
  expect(status().textContent).toMatch(/^Offline/);

  browserOnline.mockReturnValue(true);
  await expect(read()).resolves.toEqual(expected);
  await vi.waitFor(() => expect(status().textContent).toBe(''));
});

it.each([200, 408])('an unmarked HTTP %i read started offline cannot confirm recovery', async code => {
  const browserOnline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  const path = code === 200 ? '/api/root' : '/api/focus?limit=all';
  const data = code === 200 ? { rootCanvasId: 'home' } : { error: 'Request timeout' };
  const response = Promise.withResolvers();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(response.promise)
    .mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(data, { status: code }));
  const read = () => readJSON(path, { requireOk: code !== 200 });
  const pending = read();

  browserOnline.mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await new Promise(resolve => setImmediate(resolve));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/health?check', { cache: 'no-store' });
  response.resolve(Response.json(data, { status: code }));
  await expect(pending).resolves.toEqual(code === 200 ? data : null);
  await new Promise(resolve => setImmediate(resolve));
  expect(status().textContent).toMatch(/^Offline/);

  await read();
  await vi.waitFor(() => expect(status().textContent).toBe(''));
});

it('keeps the banner when an older board response finishes after a newer board request fails', async () => {
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  const first = { canvas: { id: 'a' }, items: [] };
  const second = { canvas: { id: 'b' }, items: [] };
  const error = new TypeError('Failed to fetch board B');
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(body))
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce(Response.json(second));

  const pending = api.canvas('a');
  await Promise.resolve();
  await expect(api.canvas('b')).rejects.toBe(error);
  expect(status().textContent).toMatch(/^Offline/);

  stream.enqueue(new TextEncoder().encode(JSON.stringify(first)));
  stream.close();
  await expect(pending).resolves.toEqual(first);
  expect(status().textContent).toMatch(/^Offline/);

  await expect(api.canvas('b')).resolves.toEqual(second);
  expect(status().textContent).toBe('');
});

// #243: reconnection events are signals to check the server, not proof of recovery.
it('checks on online and visible events during an outage but only clears after a successful check', async () => {
  const requests = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(Response.json({ error: 'Service unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const changeVisibility = () => document.dispatchEvent(new Event('visibilitychange'));

  window.dispatchEvent(new Event('online'));
  expect(requests).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('offline'));
  expect(isOffline()).toBe(true);
  changeVisibility();
  expect(requests).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(isOffline()).toBe(true);
  visibility.mockReturnValue('visible');
  changeVisibility();
  await Promise.resolve();
  expect(isOffline()).toBe(true);
  changeVisibility();
  await vi.waitFor(() => expect(isOffline()).toBe(false));
  expect(requests.mock.calls).toEqual(Array.from({ length: 3 }, () => ['/api/health?check', { cache: 'no-store' }]));
});

it.each([false, true])('a truncated read reports the outage whether already offline is %s', async alreadyOffline => {
  if (alreadyOffline) setOffline();
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body));
  const pending = readJSON('/api/root');
  await Promise.resolve();
  expect(Boolean(status().textContent)).toBe(alreadyOffline);

  const error = new TypeError('Response body interrupted');
  stream.error(error);
  await expect(pending).rejects.toBe(error);
  expect(status().textContent).toMatch(/^Offline/);

  fetch.mockResolvedValueOnce(Response.json({ rootCanvasId: 'home' }));
  await expect(readJSON('/api/root')).resolves.toEqual({ rootCanvasId: 'home' });
  expect(status().textContent).toBe('');
});

const strictReads = [
  ['/api/focus?limit=all', () => readJSON('/api/focus?limit=all', { requireOk: true })],
  ['/api/trash', () => api.trash()],
];

it.each(strictReads)('requires complete JSON for recovery from a non-OK read of %s', async (path, read) => {
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 408 }))
    .mockResolvedValueOnce(new Response('{', { status: 408 }))
    .mockResolvedValueOnce(new Response(null, { status: 408 }))
    .mockResolvedValueOnce(new Response('{', { status: 408 }))
    .mockResolvedValueOnce(new Response(body, { status: 408 }));
  for (const offline of [false, true]) {
    if (offline) setOffline();
    for (let i = 0; i < 2; i++) {
      await expect(read()).resolves.toBeNull();
      await new Promise(resolve => setImmediate(resolve));
      expect(isOffline()).toBe(offline);
    }
  }
  // A strict caller handles the rejection before the error body arrives.
  await expect(read()).resolves.toBeNull();
  expect(isOffline()).toBe(true);
  stream.enqueue(new TextEncoder().encode('{"error":"Request timeout"}'));
  stream.close();
  await vi.waitFor(() => expect(isOffline()).toBe(false));
  expect(fetch.mock.calls).toEqual(Array.from({ length: 5 }, () => [path]));
});

it.each(strictReads)('an interrupted non-OK body from %s blocks older recovery', async (_path, read) => {
  const probeBody = Promise.withResolvers();
  const probe = Response.json({ ok: true });
  const json = vi.spyOn(probe, 'json').mockReturnValue(probeBody.promise);
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(probe)
    .mockResolvedValueOnce(new Response(body, { status: 408 }));
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(json).toHaveBeenCalledOnce();

  await expect(read()).resolves.toBeNull();
  stream.enqueue(new TextEncoder().encode('{"error":'));
  stream.error(new TypeError('Response body interrupted'));
  await new Promise(resolve => setImmediate(resolve));
  probeBody.resolve({ ok: true });
  await probeBody.promise;
  expect(status().textContent).toMatch(/^Offline/);
});

it('keeps the banner when a health check and a read complete after a second offline event', async () => {
  let finishProbe, finishRead;
  const probe = new Promise(resolve => (finishProbe = resolve));
  const read = new Promise(resolve => (finishRead = resolve));
  const ok = Response.json({ ok: true });
  const parsed = vi.spyOn(ok, 'json');
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(probe).mockReturnValueOnce(read);
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
  const pending = readJSON('/api/root');
  window.dispatchEvent(new Event('offline'));

  finishProbe(ok);
  finishRead(Response.json({ rootCanvasId: 'home' }));
  await expect(pending).resolves.toEqual({ rootCanvasId: 'home' });
  expect(parsed).toHaveBeenCalledOnce();
  expect(status().textContent).toMatch(/^Offline/);

  fetch.mockResolvedValueOnce(Response.json({ ok: true }));
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(status().textContent).toBe(''));
});

it.each(['before', 'after'])('recovers when a parallel Focus read fails %s the health probe finishes', async order => {
  const probe = Promise.withResolvers();
  const focus = Promise.withResolvers();
  let cachedBody;
  const body = new ReadableStream({ start: controller => (cachedBody = controller) });
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(probe.promise)
    .mockResolvedValueOnce(new Response(body, { headers: { 'X-Mila-Cache': 'hit' } }))
    .mockReturnValueOnce(focus.promise);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  window.dispatchEvent(new Event('offline'));
  document.dispatchEvent(new Event('visibilitychange'));
  const cached = readJSON('/api/todos');
  const reload = readJSON('/api/focus?limit=all', { requireOk: true });
  const unavailable = () => Response.json({ error: 'Service unavailable' }, { status: 503 });
  const finishReload = async () => {
    focus.resolve(unavailable());
    await expect(reload).resolves.toBeNull();
  };

  if (order === 'before') {
    await finishReload();
    expect(status().textContent).toMatch(/^Offline/);
  }

  probe.resolve(Response.json({ ok: true }));
  await vi.waitFor(() => expect(status().textContent).toBe(''));
  if (order === 'after') {
    await finishReload();
    expect(status().textContent).toBe('');
  }

  const error = new TypeError('Interrupted cached body');
  cachedBody.error(error);
  await expect(cached).rejects.toBe(error);
  expect(status().textContent).toBe('');

  fetch.mockResolvedValueOnce(unavailable());
  await expect(readJSON('/api/focus?limit=all', { requireOk: true })).resolves.toBeNull();
  expect(status().textContent).toMatch(/^Offline/);
});

// #243: a successful probe can clear a later outage if its headers arrive during it.
it('accepts fresh health headers after an intervening recovery and failure', async () => {
  const probe = Promise.withResolvers();
  const error = new TypeError('Failed to fetch');
  vi.spyOn(globalThis, 'fetch')
    .mockReturnValueOnce(probe.promise)
    .mockResolvedValueOnce(Response.json({ rootCanvasId: 'home' }))
    .mockRejectedValueOnce(error);
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
  await readJSON('/api/root');
  expect(status().textContent).toBe('');
  await expect(readJSON('/api/search?q=library')).rejects.toBe(error);
  expect(status().textContent).toMatch(/^Offline/);

  probe.resolve(Response.json({ ok: true }));
  await vi.waitFor(() => expect(status().textContent).toBe(''));
});

// #243: a health response must not erase a request failure newer than its headers.
it.each(['before', 'after'])('keeps a newer outage that reports %s the health body finishes', async order => {
  let body;
  const probe = new Response(new ReadableStream({ start: controller => (body = controller) }));
  const json = vi.spyOn(probe, 'json');
  const read = Promise.withResolvers();
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(probe).mockReturnValueOnce(read.promise);
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(json).toHaveBeenCalledOnce());

  const pending = readJSON('/api/todos');
  const finishRead = async () => {
    const error = new TypeError('Failed to fetch');
    read.reject(error);
    await expect(pending).rejects.toBe(error);
  };
  if (order === 'before') await finishRead();
  body.enqueue(new TextEncoder().encode('{"ok":true}'));
  body.close();
  await json.mock.results[0].value;
  if (order === 'after') {
    expect(status().textContent).toBe('');
    await finishRead();
  }
  expect(status().textContent).toMatch(/^Offline/);
});

it.each(['HTTP 503', 'failed fetch', 'interrupted body'])(
  'keeps the banner after a newer health probe has %s',
  async failure => {
    const firstBody = Promise.withResolvers();
    const first = Response.json({ ok: true });
    const json = vi.spyOn(first, 'json').mockReturnValue(firstBody.promise);
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(first);
    const second = new Response('{');
    const secondJSON = vi.spyOn(second, 'json');
    if (failure === 'failed fetch') fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    else if (failure === 'HTTP 503') fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    else fetch.mockResolvedValueOnce(second);
    fetch.mockResolvedValueOnce(Response.json({ ok: true }));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');

    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(json).toHaveBeenCalledOnce();
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    if (failure === 'interrupted body') await secondJSON.mock.results[0].value.catch(() => {});

    firstBody.resolve({ ok: true });
    await firstBody.promise;
    expect(status().textContent).toMatch(/^Offline/);

    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(status().textContent).toBe(''));
    expect(fetch).toHaveBeenCalledTimes(3);
  }
);

// #243: an old read failure cannot override a newer disconnect or recovery.
it.each(['before', 'after'])('ignores a pre-outage read that fails %s the recovery probe returns', async order => {
  let failRead, finishProbe;
  const read = new Promise((_, reject) => (failRead = reject));
  const probe = new Promise(resolve => (finishProbe = resolve));
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(read).mockReturnValueOnce(probe);

  const pending = readJSON('/api/todos');
  window.dispatchEvent(new Event('offline'));
  window.dispatchEvent(new Event('online'));

  const error = new TypeError('The old request lost its connection');
  const recovery = async () => {
    finishProbe(Response.json({ ok: true }));
    await vi.waitFor(() => expect(status().textContent).toBe(''));
  };
  if (order === 'after') await recovery();
  failRead(error);
  await expect(pending).rejects.toBe(error);
  if (order === 'before') {
    expect(status().textContent).toMatch(/^Offline/);
    await recovery();
  }
  expect(status().textContent).toBe('');
});

it('ignores an older 503 after a fresh read while already online', async () => {
  let finishRead;
  const oldRead = new Promise(resolve => (finishRead = resolve));
  const data = { lists: [] };
  vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(oldRead).mockResolvedValueOnce(Response.json(data));

  const pending = readJSON('/api/todos');
  await expect(readJSON('/api/todos')).resolves.toEqual(data);
  finishRead(Response.json(data, { status: 503 }));
  await expect(pending).resolves.toEqual(data);
  expect(status().textContent).toBe('');
});

it('shows the banner at offline startup before an unmarked legacy-worker read', async () => {
  vi.resetModules();
  const browserOnline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const page = document.implementation.createHTMLDocument();
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', new EventTarget());
  const data = { rootCanvasId: 'home' };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(data));
  try {
    const { api: startupApi } = await import('../../public/js/api.js');
    const banner = page.getElementById('offline-banner');
    expect(banner.textContent).toMatch(/^Offline/);
    expect(fetch).not.toHaveBeenCalled();

    await expect(startupApi.root()).resolves.toEqual(data);
    expect(banner.textContent).toMatch(/^Offline/);

    browserOnline.mockReturnValue(true);
    await expect(startupApi.root()).resolves.toEqual(data);
    expect(banner.textContent).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});
