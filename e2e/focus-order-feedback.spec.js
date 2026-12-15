'use strict';

// Focus distinguishes an accepted order from a later rejected action.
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

const laundry = { id: 'wash-laundry', text: 'Wash laundry', listId: milk.listId, listTitle: 'Home', tier: 'queue' };

test('Focus keeps a newer visibility retry when an older snapshot applies', async ({ page }) => {
  let tasks = [rent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  const banner = page.locator('#offline-banner');
  const retry = page.getByText("Can't reach the board. Use refresh to try again.");
  await expect(titles).toHaveText([rent.text]);
  const [older] = await holdResponseBodies(page, '/api/focus?limit=all');
  const returnToFocus = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  tasks = [books, rent];
  await returnToFocus();
  await older.reading;
  await page.route(focusRead, route => route.fulfill(unavailable), { times: 1 });
  await returnToFocus();
  await expect(banner).toBeVisible();
  await expect(retry).toBeVisible();

  older.release();
  await older.settled;
  await expect(titles).toHaveText([books.text, rent.text]);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(banner).toBeHidden();
  await expect(retry).toBeVisible();
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await page.mouse.move(-10, -10);
  await expect(refresh).toHaveCSS('opacity', '1');
  tasks = [milk];
  await refresh.click();
  await expect(titles).toHaveText([milk.text]);
  await expect(retry).toBeHidden();
});

for (const reconcileFirst of [false, true]) {
  test(`Focus keeps a visibility retry with reconciliation ${reconcileFirst ? 'first' : 'last'}`, async ({ page }) => {
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.route('**' + orderWrite, route => route.fulfill({ contentType: 'application/json', body: '{"tasks":' }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    const readCount = await countFocusReads(page);
    const [body] = await holdResponseBodies(page, '/api/focus?limit=all');
    const reconciliation = Promise.withResolvers();
    await page.route(focusRead, route => reconciliation.resolve(route), { times: 1 });
    await reset.click();
    const earlier = await reconciliation.promise;
    const committed = [rent, { ...books, tier: 'queue' }];
    await earlier.fulfill({ json: { tasks: committed } });
    await body.reading;

    const refreshing = Promise.withResolvers();
    const [outcome] = await watchFocusRead(page);
    await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
    const rentRow = page.locator('#list .row').filter({ hasText: rent.text });
    await rentRow.focus();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const newer = await refreshing.promise;

    const titles = page.locator('#list .row-title');
    const applyReconciliation = async () => {
      body.release();
      await body.settled;
      await expect(titles).toHaveText([rent.text, books.text]);
      await expect(rentRow).toBeFocused();
    };
    if (reconcileFirst) await applyReconciliation();
    await newer.fulfill({ ...unavailable, headers: outcome.headers });
    await outcome.handled;
    const banner = page.locator('#offline-banner');
    const retry = page.getByText("Can't reach the board. Use refresh to try again.");
    await expect(banner).toBeVisible();
    await expect(titles).toHaveText(reconcileFirst ? [rent.text, books.text] : [books.text, rent.text]);
    await expect(rentRow).toBeFocused();
    if (!reconcileFirst) await applyReconciliation();

    const probe = page.waitForResponse('**/api/health?check');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    expect((await probe).ok()).toBe(true);
    await expect(banner).toBeHidden();
    await expect(retry).toBeVisible();
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await page.mouse.move(-10, -10);
    await expect(refresh).toHaveCSS('opacity', '1');
    expect(await readCount()).toBe(2);

    await page.route(focusRead, route => route.fulfill({ json: { tasks: [...committed, milk] } }), { times: 1 });
    await refresh.click();
    await expect(titles).toHaveText([rent.text, books.text, milk.text]);
    await expect(retry).toBeHidden();
  });
}

test('Focus keeps a failed Refresh visible below the order rejection after recovery', async ({ page }) => {
  const tasks = [{ ...books, tier: 'placed' }, rent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.route('**' + orderWrite, route => route.fulfill({ status: 400, json: { error: 'Invalid order' } }));
  await page.goto('/focus#list');
  await page.getByRole('button', { name: 'Reset order' }).click();
  const message = page.locator('#empty');
  const rejected = "Couldn't save the new order. Try again.";
  await expect(message).toHaveText(rejected);

  const refresh = page.getByRole('button', { name: 'Refresh' });
  await page.route(focusRead, route => route.fulfill(unavailable), { times: 1 });
  await refresh.click();
  const banner = page.locator('#offline-banner');
  await expect(banner).toBeVisible();
  const probe = page.waitForResponse('**/api/health?check');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  expect((await probe).ok()).toBe(true);
  await expect(banner).toBeHidden();
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText([books.text, rent.text]);
  await expect(message).toHaveText(`${rejected} Can't reach the board. Use refresh to try again.`);

  await refresh.click();
  await expect(message).toBeHidden();
  await expect(titles).toHaveText([books.text, rent.text]);
});

// Issues #243 and #124: use the latest move without guessing which row owns Done feedback.
for (const move of ['a direct move in a capped snapshot', 'two moves between snapshots']) {
  test(`Focus preserves Done feedback after ${move}`, async ({ page }) => {
    const original = { ...rent, createdAt: Date.parse('2026-10-01T12:00:00Z') };
    const direct = move.startsWith('a direct');
    const destination = {
      ...original,
      listId: 'i_studio',
      listTitle: 'Studio',
      text: 'Pay December rent',
      moved: {
        from: direct ? original.listId : 'i_bills',
        at: Date.parse('2026-12-01T12:00:00Z'),
        by: 'api',
        reason: null,
      },
    };
    const message = "Couldn't mark it done. Try again.";
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [original], counts: { open: 1 } } }), {
      times: 1,
    });
    await page.route(`**/api/focus/${original.id}/done`, route => route.fulfill({ status: 404, json: {} }));
    await page.goto('/focus');
    await page.getByRole('button', { name: `Hold to finish: ${original.text}` }).evaluate(button => button.click());
    const inline = page.locator('#three').getByText(message);
    await expect(inline).toBeVisible();

    await page.route(focusRead, route =>
      route.fulfill({ json: { tasks: [destination], counts: { open: direct ? 1001 : 1 } } })
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.locator('#three .title')).toHaveText(destination.text);
    if (direct) await expect(inline).toBeVisible();
    else {
      await expect(inline).toHaveCount(0);
      await expect(page.getByText(`${original.text} — ${message}`)).toBeVisible();
    }
  });
}

test('Focus names a Done rejection after Refresh removes the attempted task', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let tasks = [rent, books];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  const rejecting = Promise.withResolvers();
  await page.route(`**/api/focus/${rent.id}/done`, route => rejecting.resolve(route));
  await page.goto('/focus');

  const refreshing = [Promise.withResolvers(), Promise.withResolvers()];
  let reads = 0;
  await page.route(focusRead, route => refreshing[reads++].resolve(route), { times: 2 });
  const refresh = page.getByRole('button', { name: 'Refresh' });
  const rentRing = page.getByRole('button', { name: `Hold to finish: ${rent.text}` });
  await expect(rentRing).toBeVisible();
  await refresh.click();
  const read = await refreshing[0].promise;
  await refresh.click();
  const delayed = await refreshing[1].promise;
  await rentRing.evaluate(button => button.click());
  const done = await rejecting.promise;

  tasks = [books];
  await read.fulfill({ json: { tasks } });
  await expect(rentRing).toHaveCount(0);
  await done.fulfill({ status: 404, json: { error: 'Task already done' } });
  const warning = page.getByText(`${rent.text} — Couldn't mark it done. Try again.`);
  await expect(warning).toBeVisible();
  const renamed = { ...books, text: 'Return books tomorrow' };
  await delayed.fulfill({ json: { tasks: [renamed] } });
  await expect(page.locator('#three .title')).toHaveText([renamed.text]);
  await expect(warning).toBeVisible();
  await refresh.click();
  await expect(warning).toHaveCount(0);
});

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
    let extraReads = 0;
    await page.route(
      focusRead,
      route => {
        extraReads++;
        return route.fulfill({ ...unavailable, headers: outcomes[1].headers });
      },
      { times: 1 }
    );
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
    if (doneTask) await outcomes[1].handled;
    body.release();
    await body.settled;

    const titles = doneTask ? '#three .title' : '#list .row-title';
    const expected = [books.text, milk.text, laundry.text];
    if (!doneTask) expected.push(rent.text);
    await expect(page.locator(titles)).toHaveText(expected);
    await expect(warning).toBeVisible();
    if (!doneTask) {
      await expect(rentRow).toBeFocused();
      expect(extraReads).toBe(0);
    }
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
          ? {
              ...task,
              listId: 'i_bills',
              text: renamed,
              moved: { from: rent.listId, at: Date.now(), by: 'api', reason: null },
            }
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
