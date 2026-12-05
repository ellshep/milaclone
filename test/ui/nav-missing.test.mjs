import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { state } from '../../public/js/state.js';
import { HOME, RECIPES, canvasResponse, crumbs } from './nav-fixtures.mjs';

const fetch = vi.fn(url => canvasResponse(url, {}));
vi.stubGlobal('fetch', fetch);
const { openCanvas, reloadView, initNav } = await import('../../public/js/nav.js');
const { api } = await import('../../public/js/api.js');
const { isOffline, setOnline } = await import('../../public/js/connection.js');
const unavailable = () => Response.json({ error: 'Unavailable' }, { status: 503 });
const recipesNamed = title => ({
  ...RECIPES,
  canvas: { ...RECIPES.canvas, title },
  breadcrumb: [HOME.breadcrumb[0], { id: RECIPES.canvas.id, title }],
});

beforeEach(() => {
  fetch.mockClear();
  setOnline();
  history.replaceState(null, '', '/');
  state.rootCanvasId = HOME.canvas.id;
  state.view = { canvas: null, items: [], breadcrumb: [] };
});

it.each(['failed Home fallback', 'superseded Home fallback', 'background 404'])(
  'rejects a pre-404 cached reload after a %s',
  async outcome => {
    const { id } = RECIPES.canvas;
    await openCanvas(id, { replace: true });
    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const older = reloadView();
    fetch.mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 }));

    if (outcome === 'background 404') {
      await reloadView();
      expect(fetch).not.toHaveBeenCalledWith('/api/canvas/' + HOME.canvas.id);
    } else {
      const home = Promise.withResolvers();
      fetch.mockReturnValueOnce(home.promise);
      const fallback = openCanvas(id);
      await vi.waitFor(() => expect(fetch).toHaveBeenLastCalledWith('/api/canvas/' + HOME.canvas.id));
      if (outcome === 'superseded Home fallback') {
        history.replaceState(history.state, '', '#c_other');
        fetch.mockResolvedValueOnce(unavailable());
        await openCanvas('c_other');
        history.replaceState(history.state, '', '#' + id);
      }
      home.resolve(outcome === 'failed Home fallback' ? unavailable() : Response.json(HOME));
      await fallback;
    }

    fetch.mockResolvedValueOnce(Response.json({ results: [] }));
    await expect(api.search('recipes')).resolves.toEqual([]);
    cached.resolve(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view.canvas.title).toBe('Recipes');
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#' + id);
    expect(isOffline()).toBe(false);

    fetch.mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')));
    await reloadView();
    expect(state.view.canvas.title).toBe('Restored recipes');
  }
);

it('falls back to Home when the later overlapping open only has a cached reply', async () => {
  const { id } = RECIPES.canvas;
  await openCanvas(HOME.canvas.id, { replace: true });
  history.replaceState({ i: 1 }, '', '#' + id);
  const missing = Promise.withResolvers();
  const cached = Promise.withResolvers();
  fetch.mockReturnValueOnce(missing.promise).mockReturnValueOnce(cached.promise);
  const opened = openCanvas(id);
  const retried = openCanvas(id);
  missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
  await opened;
  expect(location.hash).toBe('#' + id);

  cached.resolve(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
  await retried;
  expect(crumbs()).toEqual(['Home']);
  expect(location.hash).toBe('#' + HOME.canvas.id);
  expect(isOffline()).toBe(false);

  fetch.mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')));
  await openCanvas(id);
  expect(crumbs()).toEqual(['Home', 'Restored recipes']);
  expect(location.hash).toBe('#' + id);
});

it.each(['reload', 'open'])('a later cached %s cannot replace a board confirmed missing by a reload', async method => {
  const { id } = RECIPES.canvas;
  await openCanvas(id, { replace: true });
  const current = state.view;
  const missing = Promise.withResolvers();
  const cached = Promise.withResolvers();
  fetch.mockReturnValueOnce(missing.promise).mockReturnValueOnce(cached.promise);
  const reloaded = reloadView();
  const retried = method === 'reload' ? reloadView() : openCanvas(id);
  missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
  await reloaded;
  cached.resolve(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
  await retried;
  expect(state.view).toBe(current);
  expect(location.hash).toBe('#' + id);
  expect(isOffline()).toBe(false);

  fetch.mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')));
  await reloadView();
  expect(state.view.canvas.title).toBe('Restored recipes');
  expect(isOffline()).toBe(false);
});

it('falls back to Home when a live 404 finishes after the later cached open', async () => {
  const { id } = RECIPES.canvas;
  await openCanvas(HOME.canvas.id, { replace: true });
  history.replaceState({ i: 1 }, '', '#' + id);
  const missing = Promise.withResolvers();
  const cached = () => Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } });
  fetch.mockReturnValueOnce(missing.promise).mockResolvedValueOnce(cached());
  const opened = openCanvas(id);
  await openCanvas(id);
  expect(crumbs()).toEqual(['Home', 'Cached recipes']);
  expect(isOffline()).toBe(true);

  missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
  await opened;
  expect(crumbs()).toEqual(['Home']);
  expect(location.hash).toBe('#' + HOME.canvas.id);
  expect(isOffline()).toBe(false);

  fetch.mockResolvedValueOnce(cached());
  await openCanvas(id);
  expect(crumbs()).toEqual(['Home', 'Cached recipes']);
  expect(isOffline()).toBe(true);
});

it('keeps a live reload 404 that finishes after a later cached reload', async () => {
  const { id } = RECIPES.canvas;
  await openCanvas(id, { replace: true });
  const missing = Promise.withResolvers();
  const live = Promise.withResolvers();
  const cached = title => Response.json(recipesNamed(title), { headers: { 'X-Mila-Cache': 'hit' } });
  fetch
    .mockReturnValueOnce(missing.promise)
    .mockReturnValueOnce(live.promise)
    .mockResolvedValueOnce(cached('First cached recipes'));
  const reloaded = reloadView();
  const restoring = reloadView();
  await reloadView();
  expect(state.view.canvas.title).toBe('First cached recipes');
  expect(isOffline()).toBe(true);

  missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
  await reloaded;
  expect(isOffline()).toBe(false);
  fetch.mockResolvedValueOnce(cached('Second cached recipes'));
  await reloadView();
  expect(state.view.canvas.title).toBe('First cached recipes');
  expect(isOffline()).toBe(false);

  live.resolve(Response.json(recipesNamed('Restored recipes')));
  await restoring;
  expect(state.view.canvas.title).toBe('Restored recipes');
  expect(location.hash).toBe('#' + id);
  expect(isOffline()).toBe(false);
});

it('honors the newer live snapshot even after applying a cached one', async () => {
  const { id } = RECIPES.canvas;
  await openCanvas(id, { replace: true });
  const missing = Promise.withResolvers();
  fetch
    .mockReturnValueOnce(missing.promise)
    .mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')))
    .mockResolvedValueOnce(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
  const opened = openCanvas(id);
  await reloadView();
  await reloadView();
  expect(state.view.canvas.title).toBe('Cached recipes');
  missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
  await opened;
  expect(state.view.canvas.title).toBe('Cached recipes');
  expect(location.hash).toBe('#' + id);
});

it.each([
  ['reopen', 'reopen'],
  ['reopen', 'reload'],
  ['reload', 'reopen'],
  ['reload', 'reload'],
])('uses a live %s response that did not repaint to supersede an older %s 404', async (liveRead, missingRead) => {
  const { id } = RECIPES.canvas;
  const read = { reopen: () => openCanvas(id), reload: reloadView };
  const cache = title => Response.json(recipesNamed(title), { headers: { 'X-Mila-Cache': 'hit' } });
  await openCanvas(id, { replace: true });
  let missingBody;
  const body = new ReadableStream({ start: controller => (missingBody = controller) });
  const missing = new Response(body, { status: 404 });
  const live = Promise.withResolvers();
  fetch.mockResolvedValueOnce(missing).mockReturnValueOnce(live.promise).mockResolvedValueOnce(cache('Rendered cache'));
  const deleted = read[missingRead]();
  const restored = read[liveRead]();
  await openCanvas(id);
  expect(crumbs()).toEqual(['Home', 'Rendered cache']);

  live.resolve(Response.json(recipesNamed('Restored recipes')));
  await restored;
  expect(state.view.canvas.title).toBe('Rendered cache');
  expect(isOffline()).toBe(false);
  missingBody.enqueue(new TextEncoder().encode('{"error":"not found"}'));
  missingBody.close();
  await deleted;
  expect(crumbs()).toEqual(['Home', 'Rendered cache']);
  expect(location.hash).toBe('#' + id);
  expect(isOffline()).toBe(false);

  fetch.mockResolvedValueOnce(cache('Next cached view'));
  await openCanvas(id);
  expect(crumbs()).toEqual(['Home', 'Next cached view']);
  expect(location.hash).toBe('#' + id);
  expect(isOffline()).toBe(true);
});

it.each(['explicit failure first', 'fallback first', 'newer Home first', 'new destination'])(
  'uses the current navigation intent when Home requests overlap (%s)',
  async outcome => {
    const { id } = RECIPES.canvas;
    const homeId = HOME.canvas.id;
    await openCanvas(id, { replace: true });
    const homeStarted = Promise.withResolvers();
    const home = Promise.withResolvers();
    fetch.mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 })).mockImplementationOnce(url => {
      homeStarted.resolve(url);
      return home.promise;
    });
    const fallback = openCanvas(id);
    expect(await homeStarted.promise).toBe('/api/canvas/' + homeId);
    fetch.mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')));
    await reloadView();
    expect(state.view.canvas.title).toBe('Restored recipes');

    const clicked = Promise.withResolvers();
    fetch.mockReturnValueOnce(clicked.promise);
    const openHome = openCanvas(homeId);
    const useExplicit = outcome === 'newer Home first';
    const superseded = outcome === 'new destination';
    const length = history.length;
    if (useExplicit) {
      clicked.resolve(Response.json({ ...HOME, canvas: { ...HOME.canvas, title: 'Live Home' } }));
      await openHome;
    } else if (outcome !== 'fallback first') {
      clicked.resolve(unavailable());
      await openHome;
      if (superseded) await openCanvas(id);
    }
    home.resolve(Response.json(HOME, { headers: { 'X-Mila-Cache': 'hit' } }));
    await fallback;
    expect(state.view.canvas.title).toBe(superseded ? 'Recipes' : useExplicit ? 'Live Home' : 'Home');
    expect(location.hash).toBe('#' + (superseded ? id : homeId));
    expect(history.state).toEqual({ i: superseded ? 0 : 1 });
    expect(history.length).toBe(length + (superseded ? 0 : 1));
    expect(isOffline()).toBe(!superseded && !useExplicit);
    if (outcome === 'fallback first') {
      clicked.resolve(unavailable());
      await openHome;
      expect(location.hash).toBe('#' + homeId);
      expect(history.length).toBe(length + 1);
    }
  }
);

describe('board history during a pending navigation', () => {
  beforeAll(initNav);
  const nextHashChange = () => new Promise(resolve => window.addEventListener('hashchange', resolve, { once: true }));

  it.each([
    ['reload', true],
    ['reload', false],
    ['reopen', true],
    ['reopen', false],
  ])('uses a live %s across history navigation (404 first: %s)', async (source, missingFirst) => {
    const { id } = RECIPES.canvas;
    const homeId = HOME.canvas.id;
    await openCanvas(homeId, { replace: true });
    await openCanvas(id);
    const missing = Promise.withResolvers();
    const live = Promise.withResolvers();
    const home = Promise.withResolvers();
    fetch.mockReturnValueOnce(missing.promise).mockReturnValueOnce(live.promise).mockReturnValueOnce(home.promise);
    const older = reloadView();
    const newer = source === 'reload' ? reloadView() : openCanvas(id);

    const back = nextHashChange();
    history.back();
    await back;
    expect(fetch).toHaveBeenNthCalledWith(5, '/api/canvas/' + homeId);
    const finishMissing = async () => {
      missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
      await older;
    };
    if (missingFirst) await finishMissing();
    live.resolve(Response.json(recipesNamed('Live recipes while Home loads')));
    await newer;
    if (!missingFirst) await finishMissing();
    expect(state.view.canvas.title).toBe('Recipes');
    expect(location.hash).toBe('#' + homeId);
    expect(history.state).toEqual({ i: 0 });
    expect(isOffline()).toBe(false);

    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const forward = nextHashChange();
    history.forward();
    await forward;
    expect(fetch).toHaveBeenNthCalledWith(6, '/api/canvas/' + id);
    home.resolve(Response.json(HOME));
    cached.resolve(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
    await vi.waitFor(() => expect(crumbs()).toEqual(['Home', 'Cached recipes']));
    expect(location.hash).toBe('#' + id);
    expect(history.state).toEqual({ i: 1 });
    expect(isOffline()).toBe(true);
  });

  it.each(['Recipes', 'Home'])('keeps %s selected when Recipes is restored during Home fallback', async selection => {
    const { id } = RECIPES.canvas;
    const homeId = HOME.canvas.id;
    await openCanvas(id, { replace: true });
    fetch.mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 }));
    const homeStarted = Promise.withResolvers();
    const home = Promise.withResolvers();
    fetch.mockImplementationOnce(url => {
      homeStarted.resolve(url);
      return home.promise;
    });
    const fallback = openCanvas(id);
    expect(await homeStarted.promise).toBe('/api/canvas/' + homeId);

    fetch.mockResolvedValueOnce(Response.json(recipesNamed('Restored recipes')));
    await reloadView();
    expect(state.view.canvas.title).toBe('Restored recipes');
    if (selection === 'Home') {
      const changed = nextHashChange();
      location.hash = homeId;
      await changed;
      expect(fetch).toHaveBeenCalledTimes(4);
    }
    const expectedHash = '#' + (selection === 'Home' ? homeId : id);
    const entry = history.state;
    const length = history.length;
    home.resolve(Response.json(HOME, { headers: { 'X-Mila-Cache': 'hit' } }));
    await fallback;

    expect(state.view.canvas.title).toBe(selection === 'Home' ? 'Home' : 'Restored recipes');
    expect(location.hash).toBe(expectedHash);
    expect(history.state).toEqual(entry);
    expect(history.length).toBe(length);
    expect(isOffline()).toBe(selection === 'Home');
  });

  it.each(['reload', 'reopen'])('keeps a %s 404 for the board that remains on screen', async source => {
    const { id } = RECIPES.canvas;
    await openCanvas(id, { replace: true });
    history.pushState({ i: 1 }, '', '#' + HOME.canvas.id);
    const childSelected = nextHashChange();
    history.back();
    await childSelected;
    expect(location.hash).toBe('#' + id);

    const cached = Promise.withResolvers();
    fetch.mockReturnValueOnce(cached.promise);
    const older = reloadView();
    const missing = Promise.withResolvers();
    fetch.mockReturnValueOnce(missing.promise);
    const newer = source === 'reload' ? reloadView() : openCanvas(id);

    const home = Promise.withResolvers();
    fetch.mockReturnValueOnce(home.promise);
    const homeSelected = nextHashChange();
    history.forward();
    await homeSelected;
    expect(fetch).toHaveBeenLastCalledWith('/api/canvas/' + HOME.canvas.id);
    missing.resolve(Response.json({ error: 'not found' }, { status: 404 }));
    await newer;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(location.hash).toBe('#' + HOME.canvas.id);
    expect(state.view.canvas.title).toBe('Recipes');

    const returned = Promise.withResolvers();
    fetch.mockReturnValueOnce(returned.promise);
    const childReselected = nextHashChange();
    history.back();
    await childReselected;
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(fetch).toHaveBeenLastCalledWith('/api/canvas/' + id);
    cached.resolve(Response.json(recipesNamed('Cached recipes'), { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view.canvas.title).toBe('Recipes');
    expect(location.hash).toBe('#' + id);
    expect(isOffline()).toBe(false);

    home.resolve(Response.json(HOME));
    returned.resolve(Response.json(recipesNamed('Restored recipes')));
    await vi.waitFor(() => expect(crumbs()).toEqual(['Home', 'Restored recipes']));
    expect(location.hash).toBe('#' + id);
  });
});
