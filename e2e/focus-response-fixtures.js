'use strict';

// Named Focus tasks and transport controls for response-ordering journeys.
const focusRead = '**/api/focus?limit=all';
const orderWrite = '/api/focus/order';
const books = { id: 'return-books', text: 'Return library books', listTitle: 'Library', tier: 'placed' };
const rent = { id: 'pay-rent', text: 'Pay rent', listTitle: 'Home', tier: 'queue' };
const milk = { id: 'buy-milk', text: 'Buy milk', listTitle: 'Home', tier: 'queue' };
const unavailable = { status: 503, json: { error: 'Service unavailable' } };

async function holdResponseBodies(page, paths, count = 1) {
  const bodies = Array.from({ length: count }, () => ({
    reading: Promise.withResolvers(),
    release: Promise.withResolvers(),
    settled: Promise.withResolvers(),
  }));
  await page.exposeFunction('holdFocusResponse', index => {
    bodies[index].reading.resolve();
    return bodies[index].release.promise;
  });
  await page.exposeFunction('focusBodySettled', index => bodies[index].settled.resolve());
  await page.evaluate(
    ({ paths, count }) => {
      const fetch = window.fetch.bind(window);
      let nextBody = 0;
      window.fetch = async (url, init) => {
        const response = await fetch(url, init);
        if (paths.includes(url) && response.ok && nextBody < count) {
          const json = response.json.bind(response);
          response.json = async () => {
            const index = nextBody++;
            await window.holdFocusResponse(index);
            try {
              return await json();
            } finally {
              requestAnimationFrame(() => window.focusBodySettled(index));
            }
          };
        }
        return response;
      };
    },
    { paths: [paths].flat(), count }
  );
  return bodies.map(({ reading, release, settled }) => ({
    reading: reading.promise,
    release: release.resolve,
    settled: settled.promise,
  }));
}

async function watchFocusRead(page) {
  const handled = Promise.withResolvers();
  await page.exposeFunction('focusReadHandled', handled.resolve);
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (response.headers.has('X-Test-Focus-Read')) requestAnimationFrame(() => window.focusReadHandled());
      return response;
    };
  });
  return { handled: handled.promise, headers: { 'X-Test-Focus-Read': 'handled' } };
}

module.exports = { focusRead, orderWrite, books, rent, milk, unavailable, holdResponseBodies, watchFocusRead };
