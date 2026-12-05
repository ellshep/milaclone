import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { state } from '../../public/js/state.js';
import { HOME, RECIPES, VIEWS, canvasResponse, crumbs, navigating } from './nav-fixtures.mjs';

let held = {};
const fetch = vi.fn(url => canvasResponse(url, held));
// Stubbed before the app's modules load, so a boot on import would show up here.
vi.stubGlobal('fetch', fetch);
await Promise.all(navigating.map(m => import(`../../public/js/${m}.js`)));
const bootFetches = fetch.mock.calls.length;
const { openCanvas, reloadView, initNav } = await import('../../public/js/nav.js');
const { api } = await import('../../public/js/api.js');
const { isOffline, setOnline } = await import('../../public/js/connection.js');

beforeEach(() => {
  held = {};
  fetch.mockClear();
  setOnline();
  history.replaceState(null, '', '/');
  state.rootCanvasId = HOME.canvas.id;
  state.view = { canvas: null, items: [], breadcrumb: [] };
});

describe('modules that navigate', () => {
  it('load without booting the app', () => {
    expect(bootFetches).toBe(0); // main.js's boot fetches /api/root first
  });
});

describe('openCanvas', () => {
  it('shows the board and adds a history entry for it', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    await openCanvas(RECIPES.canvas.id);
    expect(state.view.canvas.title).toBe('Recipes');
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#c_RSUfsf8PUv-N');
    expect(history.state).toEqual({ i: 1 });
  });

  it('lets a later navigation win over an earlier one that answers last', async () => {
    const slow = (held[RECIPES.canvas.id] = Promise.withResolvers());
    const first = openCanvas(RECIPES.canvas.id);
    await openCanvas(HOME.canvas.id);
    slow.resolve();
    await first;
    expect(state.view.canvas.title).toBe('Home');
    expect(location.hash).toBe('#c_Mdw_eBugqEbl');
  });

  it.each(['accepted', 'superseded'])('shows the cache warning only for an accepted board (%s)', async outcome => {
    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const opening = openCanvas(RECIPES.canvas.id);
    if (outcome === 'superseded') await openCanvas(HOME.canvas.id);
    else {
      fetch.mockResolvedValueOnce(Response.json({ results: [] }));
      await expect(api.search('recipes')).resolves.toEqual([]);
    }
    expect(isOffline()).toBe(false);

    cached.resolve(Response.json(RECIPES, { headers: { 'X-Mila-Cache': 'hit' } }));
    await opening;
    const accepted = outcome === 'accepted';
    expect(state.view.canvas.title).toBe(accepted ? 'Recipes' : 'Home');
    expect(isOffline()).toBe(accepted);
    if (accepted) {
      await reloadView();
      expect(isOffline()).toBe(false);
    }
  });

  it('keeps a board the URL moved to while the fetch was in flight', async () => {
    const slow = (held[RECIPES.canvas.id] = Promise.withResolvers());
    const pending = openCanvas(RECIPES.canvas.id);
    history.pushState(null, '', '#c_Mdw_eBugqEbl');
    slow.resolve();
    await pending;
    expect(state.view.canvas).toBeNull();
    expect(location.hash).toBe('#c_Mdw_eBugqEbl');
  });

  it('opens another board even when the current board was reloaded meanwhile', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const slow = (held[RECIPES.canvas.id] = Promise.withResolvers());
    const opening = openCanvas(RECIPES.canvas.id);
    await reloadView();
    slow.resolve();
    await opening;
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#' + RECIPES.canvas.id);
  });

  it.each(['fresh reply', '503', 'transport failure'])(
    'orders repeated opens of a pending board after a %s',
    async reply => {
      await openCanvas(RECIPES.canvas.id, { replace: true });
      const delayed = Promise.withResolvers();
      fetch.mockReturnValueOnce(delayed.promise);
      const older = openCanvas(HOME.canvas.id);
      if (reply === '503') fetch.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
      if (reply === 'transport failure') fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await openCanvas(HOME.canvas.id);

      const fresh = reply === 'fresh reply';
      expect(state.view.canvas?.id).toBe(fresh ? HOME.canvas.id : RECIPES.canvas.id);
      expect(location.hash).toBe('#' + (fresh ? HOME.canvas.id : RECIPES.canvas.id));
      delayed.resolve(Response.json({ ...HOME, items: [] }, { headers: { 'X-Mila-Cache': 'hit' } }));
      await older;
      expect(crumbs()).toEqual(['Home']);
      expect(state.view.items).toEqual(fresh ? HOME.items : []);
      expect(location.hash).toBe('#' + HOME.canvas.id);
      expect(isOffline()).toBe(!fresh);
    }
  );

  it('falls back to Home for a board that is gone', async () => {
    await openCanvas('c_trashedBoard1');
    expect(state.view.canvas.title).toBe('Home');
    expect(location.hash).toBe('#c_Mdw_eBugqEbl');
  });

  it('falls back after explicitly reopening a deleted child but stays there after a background 404', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    await openCanvas(RECIPES.canvas.id);
    const missing = () => Response.json({ error: 'not found' }, { status: 404 });
    fetch.mockResolvedValueOnce(missing());
    await reloadView();
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#' + RECIPES.canvas.id);
    fetch.mockResolvedValueOnce(missing());
    await openCanvas(RECIPES.canvas.id);
    expect(crumbs()).toEqual(['Home']);
    expect(location.hash).toBe('#' + HOME.canvas.id);
    expect(history.state).toEqual({ i: 1 });
  });

  it('discards an explicit-open 404 older than the accepted board reload', async () => {
    await openCanvas(RECIPES.canvas.id, { replace: true });
    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const older = openCanvas(RECIPES.canvas.id);
    await reloadView();
    delayed.resolve(Response.json({ error: 'not found' }, { status: 404 }));
    await older;
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#' + RECIPES.canvas.id);
  });

  it('falls back on a newer 404 before an older cached body completes', async () => {
    await openCanvas(RECIPES.canvas.id, { replace: true });
    let stream;
    const body = new ReadableStream({ start: controller => (stream = controller) });
    fetch.mockResolvedValueOnce(new Response(body, { headers: { 'X-Mila-Cache': 'hit' } }));
    const older = openCanvas(RECIPES.canvas.id);
    fetch.mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 }));
    await openCanvas(RECIPES.canvas.id);
    const fallback = state.view;
    expect(fallback.canvas.id).toBe(HOME.canvas.id);
    stream.enqueue(new TextEncoder().encode(JSON.stringify(RECIPES)));
    stream.close();
    await older;
    expect({ view: state.view, offline: isOffline() }).toEqual({ view: fallback, offline: false });
  });

  it('blocks a pre-404 cached reload while Home fallback is pending', async () => {
    await openCanvas(RECIPES.canvas.id, { replace: true });
    const current = state.view;
    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const older = reloadView();
    const home = (held[HOME.canvas.id] = Promise.withResolvers());
    fetch.mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 }));
    const fallback = openCanvas(RECIPES.canvas.id);
    await vi.waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/api/canvas/' + HOME.canvas.id));
    cached.resolve(Response.json(RECIPES, { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view).toBe(current);
    expect(location.hash).toBe('#' + RECIPES.canvas.id);
    expect(isOffline()).toBe(false);
    home.resolve();
    await fallback;
    expect(crumbs()).toEqual(['Home']);
    expect(location.hash).toBe('#' + HOME.canvas.id);
  });

  it.each([
    ['open', true],
    ['open', false],
    ['reload', true],
    ['reload', false],
  ])('blocks an older cached %s behind a pending 404 (newer open succeeds: %s)', async (method, succeeds) => {
    const { id } = RECIPES.canvas;
    await openCanvas(method === 'open' ? HOME.canvas.id : id, { replace: true });
    const current = state.view;
    const hash = location.hash;
    const [cached, missing, newest] = Array.from({ length: 3 }, () => Promise.withResolvers());
    fetch.mockReturnValueOnce(cached.promise).mockReturnValueOnce(missing.promise).mockReturnValueOnce(newest.promise);
    const older = method === 'open' ? openCanvas(id) : reloadView();
    const deletion = openCanvas(id);
    const retry = openCanvas(id);

    missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
    await deletion;
    cached.resolve(Response.json(RECIPES, { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view).toBe(current);
    expect(location.hash).toBe(hash);
    expect(isOffline()).toBe(false);

    newest.resolve(succeeds ? Response.json(RECIPES) : Response.json({ error: 'Unavailable' }, { status: 503 }));
    await retry;
    expect(crumbs()).toEqual(succeeds ? ['Home', 'Recipes'] : ['Home']);
    expect(location.hash).toBe('#' + (succeeds ? id : HOME.canvas.id));
    expect(isOffline()).toBe(false);
  });

  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])('resolves a 404 alongside another open (usable: %s, newer settled first: %s)', async (usable, newerFirst) => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const destination = '#' + RECIPES.canvas.id;
    history.replaceState({ i: 1 }, '', destination);
    const missing = Promise.withResolvers();
    const newer = Promise.withResolvers();
    fetch.mockReturnValueOnce(missing.promise).mockReturnValueOnce(newer.promise);
    const firstOpen = openCanvas(RECIPES.canvas.id);
    const secondOpen = openCanvas(RECIPES.canvas.id);
    const settleMissing = () => {
      missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
      return firstOpen;
    };
    const settleNewer = () => {
      newer.resolve(usable ? Response.json(RECIPES) : Response.json({ error: 'Unavailable' }, { status: 503 }));
      return secondOpen;
    };

    await (newerFirst ? settleNewer() : settleMissing());
    expect(location.hash).toBe(destination);
    await (newerFirst ? settleMissing() : settleNewer());
    expect(crumbs()).toEqual(usable ? ['Home', 'Recipes'] : ['Home']);
    expect(location.hash).toBe(usable ? destination : '#' + HOME.canvas.id);
  });

  it.each([true, false])('corrects the URL after a fresher reload only if the open succeeds (%s)', async succeeds => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const otherHash = '#' + RECIPES.canvas.id;
    history.replaceState({ i: 1 }, '', otherHash);
    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const opening = openCanvas(HOME.canvas.id);
    await reloadView();
    const current = state.view;
    const card = () => document.querySelector('#world [data-id]');
    const rendered = card();
    const editingId = HOME.items[0].id;
    state.editingId = editingId;

    delayed.resolve(
      succeeds
        ? Response.json({ ...HOME, items: [] }, { headers: { 'X-Mila-Cache': 'hit' } })
        : Response.json({ error: 'Unavailable' }, { status: 503 })
    );
    await opening;
    expect(location.hash).toBe(succeeds ? '#' + HOME.canvas.id : otherHash);
    expect(history.state).toEqual({ i: succeeds ? 2 : 1 });
    expect(state.view).toBe(current);
    expect(card()).toBe(rendered);
    expect(state.editingId).toBe(editingId);
    expect(isOffline()).toBe(false);
    state.editingId = null;
  });

  it('falls back from a missing board after the displayed board reloads', async () => {
    await openCanvas(RECIPES.canvas.id, { replace: true });
    const missingId = 'c_trashedBoard1';
    history.replaceState(history.state, '', '#' + missingId);
    const missing = Promise.withResolvers();
    fetch.mockReturnValueOnce(missing.promise);
    const opening = openCanvas(missingId);
    await reloadView();
    expect(crumbs()).toEqual(['Home', 'Recipes']);

    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const reloading = reloadView();
    missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
    await opening;
    cached.resolve(Response.json(RECIPES, { headers: { 'X-Mila-Cache': 'hit' } }));
    await reloading;

    expect(crumbs()).toEqual(['Home']);
    expect(location.hash).toBe('#' + HOME.canvas.id);
    expect(isOffline()).toBe(false);
  });

  it('says so when Home itself cannot be found', async () => {
    state.rootCanvasId = 'c_missingHome1';
    await openCanvas('c_missingHome1');
    expect(state.view.error).toBe('not found');
    expect(document.getElementById('toast').textContent).toBe('Board not found');
  });
});

describe('reloadView', () => {
  // Issue #243: a cache result that the board discards must not show the banner.
  it.each(['navigation', 'a newer reload'])('discards a cached reload superseded by %s', async supersededBy => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const older = reloadView();
    if (supersededBy === 'navigation') await openCanvas(RECIPES.canvas.id);
    else await reloadView();

    const current = state.view;
    delayed.resolve(Response.json({ ...HOME, items: [] }, { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view).toBe(current);
    expect(isOffline()).toBe(false);
  });

  it('shows the server copy of the current board without moving the camera', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    state.cam = { x: -300, y: 40, scale: 2 };
    VIEWS[HOME.canvas.id] = { ...HOME, items: [] };
    await reloadView();
    expect(state.view.items).toEqual([]);
    expect(state.cam).toEqual({ x: -300, y: 40, scale: 2 });
    VIEWS[HOME.canvas.id] = HOME;
  });

  it('applies a pending board reload when a newer refresh fails', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const older = reloadView();
    fetch.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await reloadView();
    expect(state.view.items).toEqual(HOME.items);

    delayed.resolve(Response.json({ ...HOME, items: [] }));
    await older;
    expect(state.view.items).toEqual([]);
    expect(isOffline()).toBe(false);
  });

  it('applies a pending reload when opening a different board fails', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const reloading = reloadView();

    fetch.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await openCanvas(RECIPES.canvas.id);
    expect(state.view.items).toEqual(HOME.items);
    expect(location.hash).toBe('#' + HOME.canvas.id);
    expect(isOffline()).toBe(true);

    delayed.resolve(Response.json({ ...HOME, items: [] }));
    await reloading;
    expect(state.view.items).toEqual([]);
    expect(location.hash).toBe('#' + HOME.canvas.id);
    expect(isOffline()).toBe(false);
  });
});

it.each([
  ['reopen', 'reload', true],
  ['reopen', 'reload', false],
  ['reload', 'reopen', true],
  ['reload', 'reopen', false],
])('handles a late cached %s after a newer %s (success: %s)', async (first, second, newerSucceeds) => {
  await openCanvas(HOME.canvas.id, { replace: true });
  const read = { reopen: () => openCanvas(HOME.canvas.id), reload: reloadView };
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  const cached = new Response(body, { headers: { 'X-Mila-Cache': 'hit' } });
  const reading = vi.spyOn(cached, 'json');
  fetch.mockResolvedValueOnce(cached);
  const older = read[first]();
  await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());

  fetch.mockResolvedValueOnce(
    newerSucceeds ? Response.json(HOME) : Response.json({ error: 'Unavailable' }, { status: 503 })
  );
  await read[second]();
  expect(state.view.items).toEqual(HOME.items);

  stream.enqueue(new TextEncoder().encode(JSON.stringify({ ...HOME, items: [] })));
  stream.close();
  await older;
  expect(state.view.items).toEqual(newerSucceeds ? HOME.items : []);
  expect(isOffline()).toBe(!newerSucceeds);
});

describe('initNav', () => {
  beforeAll(initNav);

  it('opens the board a Back or Forward lands on', async () => {
    history.replaceState(null, '', '#c_RSUfsf8PUv-N');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await vi.waitFor(() => expect(state.view.canvas?.title).toBe('Recipes'));
    expect(fetch).toHaveBeenCalledWith('/api/canvas/c_RSUfsf8PUv-N');
  });

  it('retries a failed board open on Forward after recovery', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    await openCanvas(RECIPES.canvas.id);
    history.back();
    await vi.waitFor(() => expect(crumbs()).toEqual(['Home']));

    fetch.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await openCanvas(RECIPES.canvas.id);
    expect(crumbs()).toEqual(['Home']);
    expect(isOffline()).toBe(true);

    history.forward();
    await vi.waitFor(() => expect(location.hash).toBe('#' + RECIPES.canvas.id));
    await vi.waitFor(() => expect(crumbs()).toEqual(['Home', 'Recipes']));
    expect(isOffline()).toBe(false);
  });

  it('shares a pending history target after related and superseded opens settle', async () => {
    await openCanvas(HOME.canvas.id, { replace: true });
    const superseded = Promise.withResolvers();
    fetch.mockReturnValueOnce(superseded.promise);
    const oldHome = openCanvas(HOME.canvas.id);

    const delayed = Promise.withResolvers();
    fetch.mockReturnValueOnce(delayed.promise);
    const opening = openCanvas(RECIPES.canvas.id);
    fetch.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await openCanvas(RECIPES.canvas.id);
    superseded.resolve(Response.json(HOME));
    await oldHome;

    fetch.mockClear();
    history.replaceState(null, '', '#' + RECIPES.canvas.id);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(fetch).not.toHaveBeenCalled();

    delayed.resolve(Response.json(RECIPES));
    await opening;
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(isOffline()).toBe(false);
  });
});
