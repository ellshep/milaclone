import { beforeEach, expect, it, vi } from 'vitest';
import { state } from '../../public/js/state.js';
import { HOME, RECIPES, canvasResponse, crumbs } from './nav-fixtures.mjs';

const fetch = vi.fn(url => canvasResponse(url, {}));
vi.stubGlobal('fetch', fetch);
const { openCanvas, reloadView } = await import('../../public/js/nav.js');
const { api } = await import('../../public/js/api.js');
const { isOffline, setOnline } = await import('../../public/js/connection.js');
const unavailable = () => Response.json({ error: 'Unavailable' }, { status: 503 });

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
    const stale = {
      ...RECIPES,
      canvas: { ...RECIPES.canvas, title: 'Cached recipes' },
      breadcrumb: [HOME.breadcrumb[0], { id, title: 'Cached recipes' }],
    };
    cached.resolve(Response.json(stale, { headers: { 'X-Mila-Cache': 'hit' } }));
    await older;
    expect(state.view.canvas.title).toBe('Recipes');
    expect(crumbs()).toEqual(['Home', 'Recipes']);
    expect(location.hash).toBe('#' + id);
    expect(isOffline()).toBe(false);

    const restored = {
      ...RECIPES,
      canvas: { ...RECIPES.canvas, title: 'Restored recipes' },
      breadcrumb: [HOME.breadcrumb[0], { id, title: 'Restored recipes' }],
    };
    fetch.mockResolvedValueOnce(Response.json(restored));
    await reloadView();
    expect(state.view.canvas.title).toBe('Restored recipes');
  }
);
