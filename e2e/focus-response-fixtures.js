'use strict';

// Named Focus tasks and transport controls for response-ordering journeys.
const focusRead = '**/api/focus?limit=all';
const orderWrite = '/api/focus/order';
const books = {
  id: 'return-books',
  text: 'Return library books',
  listId: 'i_library',
  listTitle: 'Library',
  tier: 'placed',
};
const rent = { id: 'pay-rent', text: 'Pay rent', listId: 'i_home', listTitle: 'Home', tier: 'queue' };
const milk = { id: 'buy-milk', text: 'Buy milk', listId: 'i_home', listTitle: 'Home', tier: 'queue' };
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

async function watchFocusRead(page, count = 1) {
  const reads = Array.from({ length: count }, () => Promise.withResolvers());
  await page.exposeFunction('focusReadHandled', index => reads[index].resolve());
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      const index = response.headers.get('X-Test-Focus-Read');
      if (index !== null) requestAnimationFrame(() => window.focusReadHandled(index));
      return response;
    };
  });
  return reads.map(({ promise }, index) => ({ handled: promise, headers: { 'X-Test-Focus-Read': String(index) } }));
}

async function countFocusReads(page) {
  const reads = await page.evaluateHandle(() => {
    const fetch = window.fetch.bind(window);
    const count = { value: 0 };
    window.fetch = (url, init) => {
      if (url === '/api/focus?limit=all') count.value++;
      return fetch(url, init);
    };
    return count;
  });
  return () => reads.evaluate(count => count.value);
}

async function captureDoneRequests(page) {
  return page.evaluateHandle(() => {
    const fetch = window.fetch.bind(window);
    const requests = [];
    window.fetch = (...args) => {
      if (args[0].endsWith('/done')) requests.push(args[0]);
      return fetch(...args);
    };
    return requests;
  });
}

module.exports = {
  focusRead,
  orderWrite,
  books,
  rent,
  milk,
  unavailable,
  holdResponseBodies,
  watchFocusRead,
  countFocusReads,
  captureDoneRequests,
};
