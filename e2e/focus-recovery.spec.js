'use strict';

// Focus list recovery when server responses arrive out of order.
const { test, expect } = require('@playwright/test');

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

test('a refresh started during an order response body keeps the committed list if it fails', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.route('**' + orderWrite, route => route.fulfill({ json: { tasks: [rent, { ...books, tier: 'queue' }] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();
  const [body] = await holdResponseBodies(page, orderWrite);
  await reset.click();
  await body.reading;

  const refresh = Promise.withResolvers();
  await page.route(focusRead, route => refresh.resolve(route));
  await page.getByRole('button', { name: 'Refresh' }).click();
  const read = await refresh.promise;
  body.release();
  await expect(reset).toBeHidden();
  await read.fulfill({ status: 503, json: { error: 'Service unavailable' } });

  await expect(page.locator('#offline-banner')).toBeVisible();
  await expect(page.locator('#list .row-title')).toHaveText([rent.text, books.text]);
});

test('an interrupted committed Focus order keeps the list when its fallback fails', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const fallback = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const refreshHandled = await watchFocusRead(page);
  await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }));
  await page.route(focusRead, route => fallback.resolve(route), { times: 1 });
  await reset.click();
  const recovery = await fallback.promise;
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await refreshing.promise;

  await recovery.fulfill(unavailable);
  const rejection = page.getByText("Couldn't save the new order. Try again.");
  const titles = page.locator('#list .row-title');
  await expect(rejection).toBeVisible();
  await expect(titles).toHaveText([books.text, rent.text]);

  await refresh.fulfill({ ...unavailable, headers: refreshHandled.headers });
  await refreshHandled.handled;
  await expect(rejection).toBeVisible();
  await expect(titles).toHaveText([books.text, rent.text]);
});

test('Focus does not report a failed order whose snapshot Refresh already accepted', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const refreshReads = await page.evaluateHandle(() => {
    const fetch = window.fetch.bind(window);
    const reads = [];
    window.fetch = (url, init) => {
      if (url === '/api/focus?limit=all') reads.push(url);
      return fetch(url, init);
    };
    return reads;
  });
  const [body] = await holdResponseBodies(page, orderWrite);
  await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }));
  await reset.click();
  await body.reading;

  const committed = [rent, { ...books, tier: 'queue' }];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: committed } }));
  await page.getByRole('button', { name: 'Refresh' }).click();
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText([rent.text, books.text]);
  await expect(reset).toBeHidden();

  body.release();
  await body.settled;
  expect(await refreshReads.evaluate(reads => reads.length)).toBe(1);
  await expect(page.getByText("Couldn't save the new order. Try again.")).toBeHidden();
});

for (const via of ['the fallback', 'Refresh']) {
  test(`Focus accepts a committed order with an unreadable body through ${via}`, async ({ page }) => {
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }));

    const fallback = Promise.withResolvers();
    const outcome = await watchFocusRead(page);
    await page.route(focusRead, route => fallback.resolve(route), { times: 1 });
    await reset.click();
    const recovery = await fallback.promise;
    const committed = { tasks: [rent, { ...books, tier: 'queue' }] };
    const titles = page.locator('#list .row-title');
    if (via === 'Refresh') {
      await page.route(focusRead, route => route.fulfill({ json: committed }), { times: 1 });
      await page.getByRole('button', { name: 'Refresh' }).click();
      await expect(titles).toHaveText([rent.text, books.text]);
      await recovery.fulfill({ ...unavailable, headers: outcome.headers });
    } else {
      await recovery.fulfill({ json: committed, headers: outcome.headers });
    }
    await outcome.handled;
    await expect(titles).toHaveText([rent.text, books.text]);
    await expect(reset).toBeHidden();
    await expect(page.getByText("Couldn't save the new order. Try again.")).toBeHidden();
  });
}

test('Focus rereads once overlapping order writes have headers even while their bodies stall', async ({ page }) => {
  const queue = [milk, rent, { ...books, tier: 'queue' }];
  let serverTasks = [books, milk, rent];
  function commit(ids) {
    const placed = ids.map(id => ({ ...queue.find(task => task.id === id), tier: 'placed' }));
    serverTasks = [...placed, ...queue.filter(task => !ids.includes(task.id))];
    return serverTasks;
  }
  await page.route(focusRead, route => route.fulfill({ json: { tasks: serverTasks } }));
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (ids.length) expect(ids).toEqual([milk.id, books.id]);
    return route.fulfill({ json: { tasks: commit(ids) } });
  });
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();
  const [resetBody, reorderBody] = await holdResponseBodies(page, orderWrite, 2);
  const reread = Promise.withResolvers();
  await page.route(focusRead, route => reread.resolve(route));

  await reset.click();
  await resetBody.reading;
  await page.locator('#list .row', { hasText: milk.text }).press('Alt+ArrowUp');
  await reorderBody.reading;
  // Another client places Rent before the reconciliation read takes its snapshot.
  commit([rent.id]);
  await (await reread.promise).fulfill({ json: { tasks: serverTasks } });
  const expectCommittedOrder = async () => {
    await expect(page.locator('#list .row-title')).toHaveText([rent.text, milk.text, books.text]);
    await expect(page.locator('#list .row.placed .row-title')).toHaveText([rent.text]);
    await expect(reset).toBeVisible();
  };
  await expectCommittedOrder();
  for (const body of [reorderBody, resetBody]) {
    body.release();
    await body.settled;
    await expectCommittedOrder();
  }
});

test('Focus retains rows after a second commit in the same batch when reads fail', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, milk, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const resetting = Promise.withResolvers();
  const reordering = Promise.withResolvers();
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) return resetting.resolve(route);
    expect(ids).toEqual([milk.id, books.id]);
    reordering.resolve(route);
  });
  const [resetBody, reorderBody] = await holdResponseBodies(page, orderWrite, 2);
  await reset.click();
  const resetWrite = await resetting.promise;
  await page.locator('#list .row', { hasText: milk.text }).press('Alt+ArrowUp');
  const reorderWrite = await reordering.promise;

  const resetTasks = [milk, rent, { ...books, tier: 'queue' }];
  await resetWrite.fulfill({ json: { tasks: resetTasks } });
  await resetBody.reading;
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await page.route(focusRead, route => route.fulfill({ json: { tasks: resetTasks } }), { times: 1 });
  await refresh.click();
  const titles = page.locator('#list .row-title');
  const resetTitles = [milk.text, rent.text, books.text];
  await expect(titles).toHaveText(resetTitles);
  await expect(reset).toBeHidden();

  const reconciliation = Promise.withResolvers();
  await page.route(focusRead, route => reconciliation.resolve(route), { times: 1 });
  await reorderWrite.fulfill({ json: { tasks: [{ ...milk, tier: 'placed' }, books, rent] } });
  await reorderBody.reading;
  await (await reconciliation.promise).fulfill(unavailable);
  await expect(page.locator('#offline-banner')).toBeVisible();

  const outcome = await watchFocusRead(page);
  await page.route(focusRead, route => route.fulfill({ ...unavailable, headers: outcome.headers }), { times: 1 });
  await refresh.click();
  await outcome.handled;
  await expect(titles).toHaveText(resetTitles);

  for (const body of [resetBody, reorderBody]) {
    body.release();
    await body.settled;
  }
});

test('a failed Focus refresh preserves the remaining task while Done is pending', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus');
  const done = page.getByRole('button', { name: `Hold to finish: ${books.text}` });
  await expect(done).toBeVisible();

  const refreshing = Promise.withResolvers();
  const finishing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route));
  await page.route(`**/api/focus/${books.id}/done`, route => finishing.resolve(route));
  await page.getByRole('button', { name: 'Refresh' }).click();
  const read = await refreshing.promise;
  await done.evaluate(button => button.click());
  const write = await finishing.promise;

  await read.fulfill({ status: 503, json: { error: 'Service unavailable' } });
  await expect(page.locator('#offline-banner')).toBeVisible();
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText([books.text, rent.text]);
  await write.fulfill({ json: { ok: true } });
  await expect(titles).toHaveText([rent.text]);
});

test('a Focus refresh sent before an order rejection keeps that rejection visible', async ({ page }) => {
  const reordered = [{ ...rent, tier: 'placed' }, books];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const resetting = Promise.withResolvers();
  await page.route('**' + orderWrite, route => {
    if (!route.request().postDataJSON().ids.length) return resetting.resolve(route);
    return route.fulfill({ json: { tasks: reordered } });
  });
  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await reset.click();
  const resetWrite = await resetting.promise;
  const order = page.waitForResponse(response => response.url().endsWith(orderWrite));
  await page.locator('#list .row', { hasText: rent.text }).press('Alt+ArrowUp');
  await order;
  await page.getByRole('button', { name: 'Refresh' }).click();
  const read = await refreshing.promise;

  const reconciliation = Promise.withResolvers();
  await page.route(focusRead, route => reconciliation.resolve(route));
  await resetWrite.fulfill({ status: 400, json: { error: 'Invalid order' } });
  const reread = await reconciliation.promise;
  const rejection = page.getByText("Couldn't save the new order. Try again.");
  await expect(rejection).toBeVisible();

  await read.fulfill({ json: { tasks: reordered } });
  await expect(page.locator('#list .row-title')).toHaveText([rent.text, books.text]);
  // The earlier Refresh must not erase the rejection when it updates the list.
  await expect(rejection).toBeVisible();
  await reread.fulfill({ status: 503, json: { error: 'Service unavailable' } });
});

test('a successful Focus reconciliation clears a prior batch’s order rejection', async ({ page }) => {
  const reordered = [{ ...rent, tier: 'placed' }, books];
  const resetOrder = [{ ...books, tier: 'queue' }, rent];
  let committed = [books, rent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: committed } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  async function overlap(rowText, key, rejectReset) {
    const resetting = Promise.withResolvers();
    await page.route(
      '**' + orderWrite,
      route => {
        if (!route.request().postDataJSON().ids.length) return resetting.resolve(route);
        committed = rejectReset ? reordered : [books, { ...rent, tier: 'placed' }];
        return route.fulfill({ json: { tasks: committed } });
      },
      { times: 2 }
    );
    await reset.click();
    const resetWrite = await resetting.promise;
    const reorder = page.waitForResponse(response => response.url().endsWith(orderWrite));
    await page.locator('#list .row', { hasText: rowText }).press(key);
    await reorder;
    if (rejectReset) await resetWrite.fulfill({ status: 400, json: { error: 'Invalid order' } });
    else {
      committed = resetOrder;
      await resetWrite.fulfill({ json: { tasks: committed } });
    }
  }

  const titles = page.locator('#list .row-title');
  const rejection = page.getByText("Couldn't save the new order. Try again.");
  await overlap(rent.text, 'Alt+ArrowUp', true);
  await expect(titles).toHaveText([rent.text, books.text]);
  await expect(rejection).toBeVisible();
  await overlap(books.text, 'Alt+ArrowUp', false);
  await expect(titles).toHaveText([books.text, rent.text]);
  await expect(reset).toBeHidden();
  await expect(rejection).toBeHidden();
});

for (const when of ['pending', 'accepted', 'refreshed']) {
  test(`Focus handles a delayed Reset rejection with a newer ${when} reorder`, async ({ page }) => {
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    const viaRefresh = when === 'refreshed';
    const [fallback, reorderBody] = await holdResponseBodies(
      page,
      viaRefresh ? ['/api/focus?limit=all', orderWrite] : '/api/focus?limit=all',
      viaRefresh ? 2 : 1
    );
    const reordering = Promise.withResolvers();
    await page.route('**' + orderWrite, route => {
      if (route.request().postDataJSON().ids.length) return reordering.resolve(route);
      return route.fulfill({ status: 400, json: { error: 'Invalid order' } });
    });

    await reset.click();
    await fallback.reading;
    await page.locator('#list .row', { hasText: rent.text }).press('Alt+ArrowUp');
    const write = await reordering.promise;
    const rejection = page.getByText("Couldn't save the new order. Try again.");
    if (when === 'pending') {
      fallback.release();
      await expect(rejection).toBeVisible();
    }
    const committed = { tasks: [{ ...rent, tier: 'placed' }, books] };
    await write.fulfill({ json: committed });
    if (viaRefresh) {
      await reorderBody.reading;
      await page.route(focusRead, route => route.fulfill({ json: committed }), { times: 1 });
      await page.getByRole('button', { name: 'Refresh' }).click();
    }
    await expect(page.locator('#list .row-title')).toHaveText([rent.text, books.text]);
    if (viaRefresh) {
      reorderBody.release();
      await reorderBody.settled;
    }
    if (when !== 'pending') fallback.release();
    await fallback.settled;
    await expect(rejection).toBeHidden();
  });
}

test('a rejected Focus reorder reloads even while an earlier reconciliation is pending', async ({ page }) => {
  const listed = [books, rent, milk];
  const committed = [milk, { ...books, tier: 'queue' }, rent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: listed } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const resetting = Promise.withResolvers();
  let writes = 0;
  await page.route('**' + orderWrite, route => {
    writes++;
    if (writes === 1) resetting.resolve(route);
    else if (writes === 2) return route.fulfill({ json: { tasks: [{ ...rent, tier: 'placed' }, books, milk] } });
    else return route.fulfill({ status: 503, json: { error: 'Service unavailable' } });
  });
  const reconciling = Promise.withResolvers();
  let reads = 0;
  await page.route(focusRead, route => {
    if (++reads === 1) reconciling.resolve(route);
    else return route.fulfill({ json: { tasks: committed } });
  });

  const row = page.locator('#list .row', { hasText: rent.text });
  await reset.click();
  const resetWrite = await resetting.promise;
  const reordered = page.waitForResponse(r => r.url().endsWith(orderWrite));
  await row.press('Alt+ArrowUp');
  await reordered;
  await resetWrite.fulfill({ json: { tasks: committed } });
  const staleRead = await reconciling.promise;

  await row.press('Alt+ArrowUp');
  await expect(page.getByText("Couldn't save the new order. Try again.")).toBeVisible();
  await staleRead.fulfill({ status: 503, json: { error: 'Service unavailable' } });
  await expect(page.locator('#list .row-title')).toHaveText([milk.text, books.text, rent.text]);
  expect(reads).toBe(2);
});

for (const when of ['during overlapping writes', 'during their reconciliation']) {
  test(`Focus reconciles when Done commits ${when} with its body still pending`, async ({ page }) => {
    const donePath = `/api/focus/${books.id}/done`;
    const committed = [milk, rent, { ...books, tier: 'queue' }];
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent, milk] } }));
    await page.route('**' + donePath, route => route.fulfill({ json: { ok: true } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    const [body] = await holdResponseBodies(page, donePath);

    const resetting = Promise.withResolvers();
    await page.route('**' + orderWrite, route => {
      if (route.request().postDataJSON().ids.length) {
        return route.fulfill({ json: { tasks: [{ ...rent, tier: 'placed' }, books, milk] } });
      }
      resetting.resolve(route);
    });
    const reads = [Promise.withResolvers(), Promise.withResolvers()];
    let readCount = 0;
    await page.route(focusRead, route => reads[readCount++].resolve(route));

    await reset.click();
    const resetRequest = await resetting.promise;
    const reordered = page.waitForResponse(r => r.url().endsWith(orderWrite));
    await page.locator('#list .row', { hasText: rent.text }).press('Alt+ArrowUp');
    await reordered;
    const duringRead = when === 'during their reconciliation';
    if (duringRead) {
      await resetRequest.fulfill({ json: { tasks: committed } });
      await reads[0].promise;
    }

    await page.getByRole('link', { name: 'Three' }).click();
    const done = page.getByRole('button', { name: `Hold to finish: ${books.text}` });
    await done.evaluate(button => button.click());
    await body.reading;
    await expect(done).toHaveCount(0);

    if (duringRead) await (await reads[0].promise).fulfill({ json: { tasks: committed } });
    else await resetRequest.fulfill({ json: { tasks: committed } });
    const latest = await reads[duringRead ? 1 : 0].promise;
    await latest.fulfill({ json: { tasks: [milk, rent] } });
    await expect(page.locator('#three .title')).toHaveText([milk.text, rent.text]);
    expect(readCount).toBe(duringRead ? 2 : 1);
    body.release();
  });
}
