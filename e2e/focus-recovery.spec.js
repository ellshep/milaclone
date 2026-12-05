'use strict';

// Focus list recovery when server responses arrive out of order.
const { test, expect } = require('@playwright/test');

const {
  focusRead,
  orderWrite,
  books,
  rent,
  milk,
  unavailable,
  holdResponseBodies,
  watchFocusRead,
} = require('./focus-response-fixtures');

// Issue #243: replacing a Focus row on refresh must not strand later orders.
test('Focus reconciles orders after Refresh replaces a row with its pointer still down', async ({ page }) => {
  const refreshed = [books, milk, rent];
  const resetOrder = [milk, rent, { ...books, tier: 'queue' }];
  let tasks = [books, rent, milk];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus#list');
  const rentRow = page.getByRole('listitem').filter({ hasText: rent.text });
  const grip = rentRow.locator('.grip');
  await expect(grip).toBeVisible();

  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const read = await refreshing.promise;
  const box = await grip.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(rentRow).toHaveClass(/dragging/);
  await page.mouse.move(1, box.y);
  await read.fulfill({ json: { tasks: refreshed } });
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText([books.text, milk.text, rent.text]);

  // Keyboard commands still work while the pointer is down outside the list.
  const resetting = Promise.withResolvers();
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) return resetting.resolve(route);
    expect(ids).toEqual([books.id, rent.id]);
    tasks = [books, { ...rent, tier: 'placed' }, milk];
    return route.fulfill({ json: { tasks } });
  });
  await page.getByRole('button', { name: 'Reset order' }).press('Enter');
  const reset = await resetting.promise;
  const reordered = page.waitForResponse(r => r.url().endsWith(orderWrite));
  await rentRow.press('Alt+ArrowUp');
  await reordered;
  tasks = resetOrder;
  await reset.fulfill({ json: { tasks } });
  await expect(titles).toHaveText([milk.text, rent.text, books.text]);
  await page.mouse.up();
});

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

  const [outcome] = await watchFocusRead(page);
  await page.route(focusRead, route => route.fulfill({ ...unavailable, headers: outcome.headers }), { times: 1 });
  await refresh.click();
  await outcome.handled;
  await expect(titles).toHaveText(resetTitles);

  for (const body of [resetBody, reorderBody]) {
    body.release();
    await body.settled;
  }
});

for (const [trigger, doneHeadersFirst] of [
  ['manual', false],
  ['manual', true],
  ['visibility', false],
  ['visibility', true],
]) {
  const refreshKind = trigger === 'manual' ? 'refresh' : 'visibility refresh';
  const first = doneHeadersFirst ? 'Done headers first' : 'Refresh failure first';
  test(`a failed Focus ${refreshKind} preserves the remaining task (${first})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.goto('/focus');
    const done = page.getByRole('button', { name: `Hold to finish: ${books.text}` });
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await expect(done).toBeVisible();

    const refreshing = Promise.withResolvers();
    const finishing = Promise.withResolvers();
    await page.route(focusRead, route => refreshing.resolve(route));
    const donePath = `/api/focus/${books.id}/done`;
    await page.route(`**${donePath}`, route => finishing.resolve(route));
    const [doneBody] = await holdResponseBodies(page, donePath);
    const [outcome] = await watchFocusRead(page);
    if (trigger === 'manual') await refresh.click();
    else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const read = await refreshing.promise;
    await done.evaluate(button => button.click());
    const write = await finishing.promise;
    const titles = page.locator('#three .title');
    const confirmDone = async () => {
      await write.fulfill({ json: { ok: true } });
      await doneBody.reading;
    };
    if (doneHeadersFirst) {
      await confirmDone();
      await expect(titles).toHaveText([rent.text]);
    }

    await read.fulfill({ ...unavailable, headers: outcome.headers });
    await outcome.handled;
    const banner = page.locator('#offline-banner');
    await expect(banner).toBeVisible();
    await expect(titles).toHaveText(doneHeadersFirst ? [rent.text] : [books.text, rent.text]);
    if (!doneHeadersFirst) await confirmDone();
    doneBody.release();
    await doneBody.settled;
    await expect(titles).toHaveText([rent.text]);
    await expect(banner).toBeHidden();
    const retry = page.getByText("Can't reach the board. Use refresh to try again.");
    await expect(retry).toBeVisible();
    await refresh.evaluate(button => button.blur());
    await page.mouse.move(-10, -10);
    await expect(refresh).toHaveCSS('opacity', '1');

    await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent, milk] } }), { times: 1 });
    await refresh.click();
    await expect(titles).toHaveText([rent.text, milk.text]);
    await expect(retry).toBeHidden();
  });
}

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

// Issue #243: a recovery read must retain genuine rejection, not blame a saved order.
for (const saved of [false, true]) {
  test(`Focus reconciles a ${saved ? 'saved' : 'rejected'} order while an earlier read is pending`, async ({
    page,
  }) => {
    const resetOrder = [milk, { ...books, tier: 'queue' }, rent];
    const reordered = [{ ...rent, tier: 'placed' }, books, milk];
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent, milk] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();

    const resetting = Promise.withResolvers();
    let writes = 0;
    await page.route('**' + orderWrite, route => {
      if (++writes === 1) return resetting.resolve(route);
      expect(route.request().postDataJSON().ids).toEqual([rent.id, books.id]);
      if (writes === 2) return route.fulfill({ json: { tasks: reordered } });
      return route.fulfill(saved ? { contentType: 'application/json', body: '{"tasks":' } : unavailable);
    });
    const reading = [Promise.withResolvers(), Promise.withResolvers()];
    let reads = 0;
    await page.route(focusRead, route => reading[reads++].resolve(route));

    const row = page.locator('#list .row', { hasText: rent.text });
    await reset.click();
    const resetWrite = await resetting.promise;
    const reorderedResponse = page.waitForResponse(r => r.url().endsWith(orderWrite));
    await row.press('Alt+ArrowUp');
    await reorderedResponse;
    await resetWrite.fulfill({ json: { tasks: resetOrder } });
    const staleRead = await reading[0].promise;

    await row.press('Alt+ArrowUp');
    const latest = await reading[1].promise;
    const warning = page.getByText("Couldn't save the new order. Try again.");
    const titles = page.locator('#list .row-title');
    if (!saved) await expect(warning).toBeVisible();
    await staleRead.fulfill(unavailable);
    await latest.fulfill({ json: { tasks: saved ? reordered : resetOrder } });
    await expect(titles).toHaveText(saved ? [rent.text, books.text, milk.text] : [milk.text, books.text, rent.text]);
    if (saved) await expect(warning).toBeHidden();
    else await expect(warning).toBeVisible();
    expect(reads).toBe(2);
  });
}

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
