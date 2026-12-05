import { afterEach, expect, it, vi } from 'vitest';
import { acceptCachedRead, isOffline, readJSON, setOnline } from '../../public/js/connection.js';

afterEach(() => {
  setOnline();
  vi.restoreAllMocks();
});

function streamedResponse(data, headers) {
  let stream;
  const body = new ReadableStream({ start: controller => (stream = controller) });
  return {
    response: new Response(body, { headers }),
    finish() {
      stream.enqueue(new TextEncoder().encode(JSON.stringify(data)));
      stream.close();
    },
  };
}

for (const deferCache of [false, true]) {
  it.each([
    ['cache', 'cache'],
    ['cache', 'live'],
    ['live', 'cache'],
    ['live', 'live'],
  ])('uses %s headers first with the %s body first (deferred: ' + deferCache + ')', async (firstHead, firstBody) => {
    const cache = streamedResponse({ lists: [] }, { 'X-Mila-Cache': 'hit' });
    const live = streamedResponse({ lists: [{ title: 'Live list' }] });
    const [first, second] = firstHead === 'cache' ? [cache, live] : [live, cache];
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
    const reading = vi.spyOn(first.response, 'json');
    const firstRead = readJSON('/api/todos', { deferCache });
    await Promise.resolve();
    expect(reading).toHaveBeenCalledOnce();
    const secondRead = readJSON('/api/todos', { deferCache });
    const [cacheRead, liveRead] = firstHead === 'cache' ? [firstRead, secondRead] : [secondRead, firstRead];
    await Promise.resolve();
    expect(isOffline()).toBe(false);

    const accept = async () => {
      cache.finish();
      const data = await cacheRead;
      expect(data).toEqual({ lists: [] });
      if (deferCache) {
        expect(isOffline()).toBe(false);
        acceptCachedRead(data);
      }
    };
    const recover = async () => {
      live.finish();
      await expect(liveRead).resolves.toEqual({ lists: [{ title: 'Live list' }] });
    };
    if (firstBody === 'cache') {
      await accept();
      expect(isOffline()).toBe(true);
      await recover();
    } else {
      await recover();
      expect(isOffline()).toBe(false);
      await accept();
    }
    expect(isOffline()).toBe(firstHead === 'live');
  });
}
