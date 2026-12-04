'use strict';

// Focus list recovery after an order response is interrupted.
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
  countFocusReads,
  captureDoneRequests,
} = require('./focus-response-fixtures');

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
  const [refreshHandled] = await watchFocusRead(page);
  await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }));
  await page.route(focusRead, route => fallback.resolve(route), { times: 1 });
  await reset.click();
  const recovery = await fallback.promise;
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await refreshing.promise;

  await recovery.fulfill(unavailable);
  const warning = page.getByText("Couldn't refresh the saved order. Use Refresh to try again.", { exact: true });
  const titles = page.locator('#list .row-title');
  await expect(warning).toBeVisible();
  await expect(titles).toHaveText([books.text, rent.text]);

  await refresh.fulfill({ ...unavailable, headers: refreshHandled.headers });
  await refreshHandled.handled;
  await expect(warning).toBeVisible();
  await expect(titles).toHaveText([books.text, rent.text]);

  await page.getByRole('link', { name: 'Three' }).click();
  await expect(page.getByRole('list', { name: 'Focus three' })).toBeVisible();
  await expect(warning).toBeVisible();
  await page.getByRole('link', { name: 'List' }).click();
  await expect(page.getByRole('list', { name: 'Every ranked task' })).toBeVisible();
  await expect(titles).toHaveText([books.text, rent.text]);
  await expect(warning).toBeVisible();

  const committed = [rent, { ...books, tier: 'queue' }];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: committed } }), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(titles).toHaveText([rent.text, books.text]);
  await expect(reset).toBeHidden();
  await expect(warning).toBeHidden();
});

test('Focus does not report a failed order whose snapshot Refresh already accepted', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();

  const readCount = await countFocusReads(page);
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
  expect(await readCount()).toBe(1);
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
    const [outcome] = await watchFocusRead(page);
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

for (const outcome of ['a fresh recovery read', 'a usable PUT after a 503', 'a failed read and unreadable PUT']) {
  test(`Focus handles an interrupted Reset followed by ${outcome}`, async ({ page }) => {
    const readSucceeds = outcome === 'a fresh recovery read';
    const bodyFails = outcome === 'a failed read and unreadable PUT';
    const initial = [books, milk, rent];
    const queuedBooks = { ...books, tier: 'queue' };
    const resetTasks = [milk, rent, queuedBooks];
    const placedRent = { ...rent, tier: 'placed' };
    const committed = [books, placedRent, milk];
    const laterClientOrder = [placedRent, milk, queuedBooks];
    const unreadable = { contentType: 'application/json', body: '{"tasks":' };
    await page.route(focusRead, route => route.fulfill({ json: { tasks: initial } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();

    const [resetBody, reorderBody] = await holdResponseBodies(page, orderWrite, 2);
    await page.route('**' + orderWrite, route => {
      const { ids } = route.request().postDataJSON();
      if (!ids.length) return route.fulfill(unreadable);
      expect(ids).toEqual([books.id, rent.id]);
      return route.fulfill(bodyFails ? unreadable : { json: { tasks: committed } });
    });
    const recovering = Promise.withResolvers();
    const [replacement] = await watchFocusRead(page);
    let reads = 0;
    await page.route(focusRead, route => {
      if (++reads === 1) return recovering.resolve(route);
      const result = readSucceeds ? { json: { tasks: laterClientOrder } } : unavailable;
      return route.fulfill({ ...result, headers: replacement.headers });
    });

    await reset.click();
    await resetBody.reading;
    resetBody.release();
    const staleRead = await recovering.promise;
    await page.getByRole('listitem').filter({ hasText: rent.text }).press('Alt+ArrowUp');
    await reorderBody.reading;
    await staleRead.fulfill({ json: { tasks: resetTasks } });
    await replacement.handled;
    const titles = page.locator('#list .row-title');
    await expect(titles).toHaveText((readSucceeds ? laterClientOrder : initial).map(task => task.text));
    const warning = page.getByText("Couldn't refresh the saved order. Use Refresh to try again.", { exact: true });
    await expect(page.locator('#empty')).toBeHidden();

    reorderBody.release();
    await reorderBody.settled;
    const displayed = readSucceeds ? laterClientOrder : bodyFails ? initial : committed;
    await expect(titles).toHaveText(displayed.map(task => task.text));
    if (bodyFails) await expect(warning).toBeVisible();
    else await expect(page.locator('#empty')).toBeHidden();
    expect(reads).toBe(2);
  });
}

test('Focus keeps a rejected reorder visible across mode changes during Reset recovery', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) return route.fulfill({ contentType: 'application/json', body: '{"tasks":' });
    expect(ids).toEqual([rent.id, books.id]);
    return route.fulfill({ status: 400, json: { error: 'Invalid order' } });
  });
  const recovering = Promise.withResolvers();
  const replacing = Promise.withResolvers();
  const [replacement] = await watchFocusRead(page);
  await page.route(focusRead, route => recovering.resolve(route), { times: 1 });

  await reset.click();
  const staleRead = await recovering.promise;
  await page.route(focusRead, route => replacing.resolve(route), { times: 1 });
  await page.getByRole('listitem').filter({ hasText: rent.text }).press('Alt+ArrowUp');
  const replacementRead = await replacing.promise;
  const warning = page.getByText("Couldn't save the new order. Try again.");
  await expect(warning).toBeVisible();
  await page.getByRole('link', { name: 'Three' }).click();
  await expect(page.getByRole('list', { name: 'Focus three' })).toBeVisible();
  await expect(warning).toBeVisible();

  const committed = { tasks: [rent, { ...books, tier: 'queue' }] };
  await staleRead.fulfill({ json: committed });
  await replacementRead.fulfill({ ...unavailable, headers: replacement.headers });
  await replacement.handled;
  await page.getByRole('link', { name: 'List' }).click();
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText([books.text, rent.text]);
  await expect(warning).toBeVisible();
  await expect(page.getByText("Couldn't refresh the saved order. Use Refresh to try again.")).toBeVisible();

  await page.route(focusRead, route => route.fulfill({ json: committed }), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(titles).toHaveText([rent.text, books.text]);
  await expect(warning).toBeHidden();
});

for (const when of ['after Done invalidates its read', 'after a Done hold ends']) {
  test(`Focus recovers an interrupted Reset ${when}`, async ({ page }) => {
    const duringHold = when === 'after a Done hold ends';
    const queuedBooks = { ...books, tier: 'queue' };
    const resetTasks = [milk, rent, queuedBooks];
    let serverTasks = [books, milk, rent];
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: serverTasks } }));
    await page.route('**' + orderWrite, route => {
      expect(route.request().postDataJSON()).toEqual({ ids: [] });
      serverTasks = resetTasks;
      return route.fulfill({ contentType: 'application/json', body: '{"tasks":' });
    });
    await page.route(`**/api/focus/${rent.id}/done`, route => {
      serverTasks = [milk, queuedBooks];
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    const [body] = await holdResponseBodies(page, orderWrite);
    const [stale] = await watchFocusRead(page);
    const recovering = Promise.withResolvers();
    let reads = 0;
    await page.route(focusRead, route => {
      reads++;
      if (!duringHold && reads === 1) return recovering.resolve(route);
      return route.fulfill({ json: { tasks: serverTasks } });
    });

    await reset.click();
    await body.reading;
    if (!duringHold) {
      body.release();
      await recovering.promise;
    }
    await page.getByRole('link', { name: 'Three' }).click();
    const done = page.getByRole('button', { name: `Hold to finish: ${rent.text}` });
    await expect(done).toBeVisible();
    if (duringHold) {
      await done.focus();
      await page.keyboard.down('Space');
      body.release();
      await body.settled;
      expect(await done.evaluate(button => button.closest('.task').classList.contains('holding'))).toBe(true);
      expect(reads).toBe(0);
      await page.keyboard.up('Space');
    } else {
      await done.evaluate(button => button.click());
      await expect(done).toHaveCount(0);
      await (await recovering.promise).fulfill({ json: { tasks: resetTasks }, headers: stale.headers });
      await stale.handled;
    }

    const titles = duringHold ? [milk.text, rent.text, books.text] : [milk.text, books.text];
    await expect(page.locator('#three .title')).toHaveText(titles);
    await page.getByRole('link', { name: 'List' }).click();
    await expect(page.locator('#list .row-title')).toHaveText(titles);
    await expect(reset).toBeHidden();
    await expect(page.getByText("Couldn't save the new order. Try again.")).toBeHidden();
    expect(reads).toBe(duringHold ? 1 : 2);
  });
}

const laundry = { id: 'wash-laundry', text: 'Wash laundry', listTitle: 'Home', tier: 'queue' };

async function holdReorderDuringResetRecovery(page) {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, milk, rent, laundry] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();
  const initialRead = Promise.withResolvers();
  await page.route(focusRead, route => initialRead.resolve(route), { times: 1 });
  await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }), {
    times: 1,
  });
  await reset.click();
  const staleRead = await initialRead.promise;

  const [body] = await holdResponseBodies(page, orderWrite);
  const outcomes = await watchFocusRead(page, 2);
  const replacementRead = Promise.withResolvers();
  const committed = [books, { ...milk, tier: 'placed' }, { ...laundry, tier: 'placed' }, rent];
  await page.route(focusRead, route => replacementRead.resolve(route), { times: 1 });
  await page.route(
    '**' + orderWrite,
    route => {
      expect(route.request().postDataJSON()).toEqual({ ids: [books.id, milk.id, laundry.id] });
      return route.fulfill({ json: { tasks: committed } });
    },
    { times: 1 }
  );
  await page.getByRole('listitem').filter({ hasText: laundry.text }).press('Alt+ArrowUp');
  await body.reading;
  await staleRead.fulfill(unavailable);
  return { body, recovery: await replacementRead.promise, outcomes, committed };
}

for (const action of ['reorder', 'Done', 'Done on Rent']) {
  test(`Focus displays a confirmed order after a later ${action} rejects`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { body, recovery, outcomes, committed } = await holdReorderDuringResetRecovery(page);
    await page.route(focusRead, route => route.fulfill({ ...unavailable, headers: outcomes[1].headers }), { times: 1 });
    const rejecting = Promise.withResolvers();
    const doneTask = action === 'Done' ? milk : action === 'Done on Rent' ? rent : null;
    const message = doneTask ? "Couldn't mark it done. Try again." : "Couldn't save the new order. Try again.";
    const warning = page.getByText(message);
    const rentRow = page.getByRole('listitem').filter({ hasText: rent.text });
    if (doneTask) {
      await page.route(`**/api/focus/${doneTask.id}/done`, route => rejecting.resolve(route));
      await page.getByRole('link', { name: 'Three' }).click();
      await page.getByRole('button', { name: `Hold to finish: ${doneTask.text}` }).evaluate(button => button.click());
    } else {
      await page.route('**' + orderWrite, route => rejecting.resolve(route));
      await rentRow.press('Alt+ArrowUp');
    }
    const laterAction = await rejecting.promise;
    const readResult = doneTask ? unavailable : { json: { tasks: committed } };
    await recovery.fulfill({ ...readResult, headers: outcomes[0].headers });
    await outcomes[0].handled;
    if (doneTask === rent) await laterAction.abort('failed');
    else await laterAction.fulfill({ status: 400, json: { error: 'Action rejected' } });
    await expect(warning).toBeVisible();
    await outcomes[1].handled;
    body.release();
    await body.settled;

    const titles = doneTask ? '#three .title' : '#list .row-title';
    const expected = [books.text, milk.text, laundry.text];
    if (!doneTask) expected.push(rent.text);
    await expect(page.locator(titles)).toHaveText(expected);
    await expect(warning).toBeVisible();
    if (!doneTask) await expect(rentRow).toBeFocused();
    if (doneTask === rent) {
      const namedWarning = page.getByText(`${rent.text} — ${message}`);
      await expect(namedWarning).toBeVisible();
      await page.getByRole('link', { name: 'List' }).click();
      await expect(namedWarning).toBeVisible();
      await expect(rentRow).toBeVisible();
      await page.route('**' + orderWrite, route => route.fulfill({ status: 400, json: {} }), { times: 1 });
      await page.route(focusRead, route => route.fulfill({ json: { tasks: committed } }), { times: 1 });
      await page.getByRole('button', { name: 'Reset order' }).click();
      await expect(page.getByText("Couldn't save the new order. Try again.")).toBeVisible();
      await expect(namedWarning).toBeVisible();
      const renamed = 'Pay December rent';
      // A task keeps its Done feedback when renamed and moved to another list.
      const updated = committed.map(task =>
        task.id === rent.id
          ? { ...task, listId: 'i_bills', text: renamed, movedFrom: rent.listId, movedAt: Date.now() }
          : task
      );
      const refresh = page.getByRole('button', { name: 'Refresh' });
      const updatedWarning = page.getByText(`${renamed} — ${message}`);
      await page.route(focusRead, route => route.fulfill({ json: { tasks: updated } }), { times: 1 });
      await refresh.click();
      await expect(page.getByRole('listitem').filter({ hasText: renamed })).toBeVisible();
      await expect(updatedWarning).toBeVisible();
      // When the server returns only the top of the queue, absence is not deletion.
      const top = committed.slice(0, 3);
      for (const open of [1001, top.length]) {
        await page.route(focusRead, route => route.fulfill({ json: { tasks: top, counts: { open } } }), { times: 1 });
        await refresh.click();
        await expect(page.getByRole('listitem').filter({ hasText: renamed })).toHaveCount(0);
        if (open > top.length) await expect(updatedWarning).toBeVisible();
        else await expect(updatedWarning).toBeHidden();
      }
    } else if (doneTask) {
      await page.route(`**/api/focus/${doneTask.id}/done`, route => route.fulfill({ json: { ok: true } }), {
        times: 1,
      });
      await page.getByRole('button', { name: `Hold to finish: ${doneTask.text}` }).evaluate(button => button.click());
      await expect(warning).toBeHidden();
    }
  });
}

test('Focus cancels an early touch hold when a confirmed order removes its ring', async ({ page }) => {
  const { body, recovery, outcomes } = await holdReorderDuringResetRecovery(page);
  await recovery.fulfill({ ...unavailable, headers: outcomes[0].headers });
  await outcomes[0].handled;
  await page.route(`**/api/focus/${rent.id}/done`, route => route.fulfill({ status: 400, json: {} }));
  const doneRequests = await captureDoneRequests(page);

  await page.getByRole('link', { name: 'Three' }).click();
  const button = page.getByRole('button', { name: `Hold to finish: ${rent.text}` });
  await expect(button).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const box = await button.boundingBox();
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
  });
  await expect(page.locator('#three .task.holding')).toHaveText(new RegExp(rent.text));
  await expect(button).not.toBeFocused();

  body.release();
  await expect(page.locator('#three .title')).toHaveText([books.text, milk.text, laundry.text]);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.clock.runFor(1000);
  expect(await doneRequests.jsonValue()).toEqual([]);
});
