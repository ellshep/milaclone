'use strict';

// Issue #243: recovering the Focus list must keep active input and tell the
// user when the displayed order could not be refreshed.
const { test, expect } = require('@playwright/test');
const {
  focusRead,
  orderWrite,
  books,
  rent,
  milk,
  unavailable,
  holdResponseBodies,
  captureDoneRequests,
} = require('./focus-response-fixtures');

test('Focus keeps a retained Done ring held as a completed task fades out', async ({ page }) => {
  await page.clock.install();
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent, milk] } }));
  await page.route('**/api/focus/*/done', route => route.fulfill({ json: { ok: true } }));
  await page.goto('/focus');
  const ring = task => page.getByRole('button', { name: `Hold to finish: ${task.text}` });
  const doneBooks = page.waitForResponse(response => response.url().endsWith(`/${books.id}/done`));
  await ring(books).evaluate(button => button.click());
  await doneBooks;
  await page.clock.runFor(500);
  await ring(rent).focus();
  await page.keyboard.down('Space');
  await expect(page.locator('#three .holding')).toHaveText(new RegExp(rent.text));
  await page.clock.runFor(700);
  await expect(ring(books)).toHaveCount(0);
  await expect(page.locator('#three .holding')).toHaveText(new RegExp(rent.text));
  const doneRent = page.waitForResponse(response => response.url().endsWith(`/${rent.id}/done`));
  await page.clock.runFor(500);
  await expect(page.locator('#three .charged')).toHaveText(new RegExp(rent.text));
  await doneRent;
  await page.keyboard.up('Space');
});

test('Focus defers swapping two captured Done rings until their holds end', async ({ page }) => {
  const tasks = [books, rent, milk];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText(tasks.map(task => task.text));

  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await refreshing.promise;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touchPoints = [];
  for (const [id, task] of [books, rent].entries()) {
    const { x, y, width, height } = await page
      .getByRole('button', { name: `Hold to finish: ${task.text}` })
      .boundingBox();
    touchPoints.push({ id, x: x + width / 2, y: y + height / 2 });
  }
  const doneRequests = [];
  await page.route('**/api/focus/*/done', route => {
    doneRequests.push(route.request().url());
    return route.fulfill(unavailable);
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints });
  const heldTitles = page.locator('#three .holding .title');
  await expect(heldTitles).toHaveText([books.text, rent.text]);

  const renamed = { ...milk, text: 'Pick up milk' };
  await refresh.fulfill({ json: { tasks: [rent, books, renamed] } });
  await expect(titles).toHaveText([books.text, rent.text, renamed.text]);
  await expect(heldTitles).toHaveText([books.text, rent.text]);

  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(titles).toHaveText([rent.text, books.text, renamed.text]);
  await expect(heldTitles).toHaveCount(0);
  await page.clock.runFor(1000);
  expect(doneRequests).toEqual([]);
});

test('Focus saves the active drag after Refresh returns the same List rows', async ({ page }) => {
  const initial = [books, rent, milk];
  const reordered = [{ ...milk, tier: 'placed' }, books, rent];
  const writes = [];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: initial } }));
  await page.route('**' + orderWrite, route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { tasks: reordered } });
  });
  await page.goto('/focus#list');
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText(initial.map(task => task.text));

  const [body] = await holdResponseBodies(page, '/api/focus?limit=all');
  const refreshed = [books, { ...rent, note: 'Call first' }, milk];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: refreshed } }), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await body.reading;
  const row = task => page.getByRole('listitem').filter({ hasText: task.text });
  const grip = await row(milk).locator('.grip').boundingBox();
  const target = await row(books).boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + 4);
  await expect(row(books)).toHaveClass(/drop-before/);

  body.release();
  await body.settled;
  await expect(row(milk)).toHaveClass(/dragging/);
  await expect(row(books)).toHaveClass(/drop-before/);
  await page.mouse.up();
  await expect(titles).toHaveText(reordered.map(task => task.text));
  expect(writes).toEqual([{ ids: [milk.id, books.id] }]);
});

test('Focus ignores a canceled touch when another touch is dragging', async ({ page }) => {
  const initial = [books, rent, milk];
  const refreshed = [books, milk, rent];
  const reordered = [{ ...milk, tier: 'placed' }, books, rent];
  const writes = [];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: initial } }));
  await page.route('**' + orderWrite, route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { tasks: reordered } });
  });
  await page.goto('/focus#list');
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText(initial.map(task => task.text));

  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await refreshing.promise;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const row = task => page.getByRole('listitem').filter({ hasText: task.text });
  const gripPoint = async (task, id) => {
    const { x, y, width, height } = await row(task).locator('.grip').boundingBox();
    return { id, x: x + width / 2, y: y + height / 2 };
  };
  const first = await gripPoint(books, 0);
  await touch('touchStart', first);
  await expect(row(books)).toHaveClass(/dragging/);
  await refresh.fulfill({ json: { tasks: refreshed } });
  await expect(titles).toHaveText(refreshed.map(task => task.text));
  await expect(page.locator('#list .dragging')).toHaveCount(0);

  const second = await gripPoint(milk, 1);
  await touch('touchStart', second);
  const target = await row(books).boundingBox();
  await touch('touchMove', { ...second, x: target.x + target.width / 2, y: target.y + 4 });
  await expect(row(books)).toHaveClass(/drop-before/);
  await touch('touchEnd', first);
  await expect(row(milk)).toHaveClass(/dragging/);
  expect(writes).toEqual([]);

  await touch('touchEnd');
  await expect(titles).toHaveText(reordered.map(task => task.text));
  expect(writes).toEqual([{ ids: [milk.id, books.id] }]);
});

test('Focus removes both Done rings when a refresh removes tasks with the same ID in different lists', async ({
  page,
}) => {
  const duplicates = [
    { ...rent, listId: 'household', text: 'Pay home rent' },
    { ...rent, listId: 'studio', listTitle: 'Studio', text: 'Pay studio rent' },
  ];
  let tasks = [...duplicates, milk];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText([duplicates[0].text, duplicates[1].text, milk.text]);
  tasks = [milk];
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(titles).toHaveText([milk.text]);
});

test('Focus keeps a Done rejection on the originating row when task IDs repeat', async ({ page }) => {
  const studioRent = { ...rent, listId: 'i_studio', listTitle: 'Studio', text: 'Pay studio rent' };
  const renamed = { ...studioRent, text: 'Pay December studio rent' };
  let tasks = [rent, studioRent, books];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(focusRead, route => route.fulfill({ json: { tasks, counts: { open: tasks.length } } }));
  const rejecting = Promise.withResolvers();
  await page.route(`**/api/focus/${rent.id}/done`, route => rejecting.resolve(route));
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText([rent.text, studioRent.text, books.text]);

  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await refresh.click();
  const read = await refreshing.promise;
  await page.getByRole('button', { name: `Hold to finish: ${studioRent.text}` }).evaluate(button => button.click());
  const done = await rejecting.promise;
  await read.fulfill({ json: { tasks: [rent, renamed, books], counts: { open: 3 } } });
  await expect(titles).toHaveText([rent.text, renamed.text, books.text]);
  await done.fulfill({ status: 409, json: { error: 'Done rejected' } });

  const message = "Couldn't mark it done. Try again.";
  const ring = task => page.locator('#three .task').filter({ has: page.getByText(task.text, { exact: true }) });
  await expect(ring(renamed).getByText(message)).toBeVisible();
  await expect(ring(rent).getByText(message)).toHaveCount(0);
  tasks = [rent, books, milk, renamed];
  await refresh.click();
  await expect(titles).toHaveText([rent.text, books.text, milk.text]);
  const namedWarning = page.getByText(`${renamed.text} — ${message}`);
  await expect(namedWarning).toBeVisible();
  await expect(ring(rent).getByText(message)).toHaveCount(0);

  tasks = [rent, books];
  await refresh.click();
  await expect(titles).toHaveText([rent.text, books.text]);
  await expect(page.getByText(message)).toHaveCount(0);
});

test('Focus clears a Done rejection when a different task with the same ID becomes visible', async ({ page }) => {
  const studioRent = { ...rent, listId: 'i_studio', listTitle: 'Studio', text: 'Pay studio rent' };
  let tasks = [rent, books];
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(focusRead, route => route.fulfill({ json: { tasks, counts: { open: tasks.length } } }));
  await page.route(`**/api/focus/${rent.id}/done`, route =>
    route.fulfill({ status: 404, json: { error: 'Task not found' } })
  );
  await page.goto('/focus');
  await page.getByRole('button', { name: `Hold to finish: ${rent.text}` }).evaluate(button => button.click());
  const warning = page.getByText("Couldn't mark it done. Try again.");
  await expect(warning).toBeVisible();

  tasks = [studioRent, books];
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('#three .title')).toHaveText([studioRent.text, books.text]);
  await expect(warning).toHaveCount(0);
});

test('Focus names a Done rejection after Refresh removes the attempted task', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let tasks = [rent, books];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  const rejecting = Promise.withResolvers();
  await page.route(`**/api/focus/${rent.id}/done`, route => rejecting.resolve(route));
  await page.goto('/focus');

  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  const refresh = page.getByRole('button', { name: 'Refresh' });
  const rentRing = page.getByRole('button', { name: `Hold to finish: ${rent.text}` });
  await expect(rentRing).toBeVisible();
  await refresh.click();
  const read = await refreshing.promise;
  await rentRing.evaluate(button => button.click());
  const done = await rejecting.promise;

  tasks = [books];
  await read.fulfill({ json: { tasks } });
  await expect(rentRing).toHaveCount(0);
  await done.fulfill({ status: 404, json: { error: 'Task already done' } });
  const warning = page.getByText(`${rent.text} — Couldn't mark it done. Try again.`);
  await expect(warning).toBeVisible();
  await refresh.click();
  await expect(warning).toHaveCount(0);
});

test('Focus List keeps keyboard focus on the same list when task IDs repeat', async ({ page }) => {
  const studioRent = { ...rent, listId: 'i_studio', listTitle: 'Studio', text: 'Pay studio rent' };
  let tasks = [rent, studioRent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus#list');
  const row = page.locator('#list .row').filter({ hasText: studioRent.text });
  await row.focus();
  await expect(row).toBeFocused();

  tasks = [{ ...rent, text: 'Pay home rent' }, studioRent];
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('Pay home rent')).toBeVisible();
  await expect(row).toBeFocused();
});

test('Focus shows a pending Done rejection after a newer snapshot brings back its row', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent, books], counts: { open: 2 } } }));
  const rejecting = Promise.withResolvers();
  await page.route(`**/api/focus/${rent.id}/done`, route => rejecting.resolve(route));
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText([rent.text, books.text]);

  const reads = [Promise.withResolvers(), Promise.withResolvers()];
  let nextRead = 0;
  await page.route(focusRead, route => reads[nextRead++].resolve(route), { times: reads.length });
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await refresh.click();
  const withoutRent = await reads[0].promise;
  await refresh.click();
  const withRent = await reads[1].promise;
  await page.getByRole('button', { name: `Hold to finish: ${rent.text}` }).evaluate(button => button.click());
  const done = await rejecting.promise;

  await withoutRent.fulfill({ json: { tasks: [books], counts: { open: 1 } } });
  await expect(titles).toHaveText([books.text]);
  const reopened = { ...rent, text: 'Pay reopened rent', status: 'open', statusAt: Date.now() };
  await withRent.fulfill({ json: { tasks: [reopened, books], counts: { open: 2 } } });
  await expect(titles).toHaveText([reopened.text, books.text]);
  await done.fulfill({ status: 404, json: { error: 'Task already done' } });

  const row = page.locator('#three .task').filter({ hasText: reopened.text });
  await expect(row.getByText("Couldn't mark it done. Try again.")).toBeVisible();
});

test('Focus ignores release of a canceled touch during a replacement Done hold', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent] } }));
  await page.route(`**/api/focus/${rent.id}/done`, route => route.fulfill({ json: { ok: true } }));
  await page.goto('/focus');
  const ring = page.getByRole('button', { name: `Hold to finish: ${rent.text}` });
  await expect(ring).toBeVisible();
  const { x, y, width, height } = await ring.boundingBox();
  const point = id => ({ id, x: x + width / 2, y: y + height / 2 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const held = page.locator('#three .holding .title');
  await touch('touchStart', point(0));
  await expect(held).toHaveText(rent.text);
  await page.getByRole('link', { name: 'List' }).press('Enter');
  await expect(held).toHaveCount(0);
  await page.getByRole('link', { name: 'Three' }).press('Enter');
  await expect(ring).toBeVisible();
  await touch('touchStart', point(1));
  await expect(held).toHaveText(rent.text);
  await touch('touchEnd', point(0));
  await expect(held).toHaveText(rent.text);
  const done = page.waitForResponse(response => response.url().endsWith(`/${rent.id}/done`));
  await page.clock.runFor(950);
  await done;
  await touch('touchEnd');
});

test('Focus does not send overlapping Done requests to the same task endpoint', async ({ page }) => {
  const studioRent = { ...rent, listId: 'i_studio', listTitle: 'Studio', text: 'Pay studio rent' };
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent, studioRent] } }));
  const responding = Promise.withResolvers();
  await page.route(`**/api/focus/${rent.id}/done`, async route => {
    await responding.promise;
    await route.fulfill(unavailable);
  });
  await page.goto('/focus');
  const doneRequests = await captureDoneRequests(page);
  const clickRing = task =>
    page.getByRole('button', { name: `Hold to finish: ${task.text}` }).evaluate(el => el.click());
  await clickRing(rent);
  await clickRing(studioRent);
  expect(await doneRequests.jsonValue()).toEqual([`/api/focus/${rent.id}/done`]);
  responding.resolve();
});

test('Focus retains the held ring when an in-flight Refresh fails', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent] } }));
  await page.route(`**/api/focus/${rent.id}/done`, route => route.fulfill({ json: { ok: true } }));
  await page.goto('/focus');
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const refreshing = Promise.withResolvers();
  await page.route(focusRead, route => refreshing.resolve(route), { times: 1 });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await refreshing.promise;
  const held = page.locator('#three .holding .title');
  await page.getByRole('button', { name: `Hold to finish: ${rent.text}` }).focus();
  await page.keyboard.down('Space');
  await expect(held).toHaveText(rent.text);
  await refresh.fulfill(unavailable);
  await expect(page.getByText("Can't reach the board. Use refresh to try again.")).toBeVisible();
  await expect(held).toHaveText(rent.text);
  const done = page.waitForResponse(response => response.url().endsWith(`/${rent.id}/done`));
  await page.clock.runFor(950);
  await done;
  await page.keyboard.up('Space');
});

test('Focus keeps a main Enter hold when the keypad Enter is released', async ({ page }) => {
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent] } }));
  await page.route(`**/api/focus/${rent.id}/done`, route => route.fulfill({ json: { ok: true } }));
  await page.goto('/focus');
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.getByRole('button', { name: `Hold to finish: ${rent.text}` }).focus();
  await page.keyboard.down('Enter');
  await page.keyboard.press('NumpadEnter');
  await expect(page.locator('#three .holding .title')).toHaveText(rent.text);
  const done = page.waitForResponse(response => response.url().endsWith(`/${rent.id}/done`));
  await page.clock.runFor(950);
  await done;
  await page.keyboard.up('Enter');
});

test('Focus warns that the displayed order is stale after an overlapping save cannot be reread', async ({ page }) => {
  const resetOrder = [milk, rent, { ...books, tier: 'queue' }];
  let tasks = [books, milk, rent];
  await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset order' });
  await expect(reset).toBeVisible();
  const resetting = Promise.withResolvers();
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) return resetting.resolve(route);
    expect(ids).toEqual([books.id, rent.id]);
    tasks = [books, { ...rent, tier: 'placed' }, milk];
    return route.fulfill({ json: { tasks } });
  });
  await page.route(focusRead, route => route.fulfill(unavailable), { times: 1 });
  await reset.click();
  const resetWrite = await resetting.promise;
  const reordered = page.waitForResponse(response => response.url().endsWith(orderWrite));
  await page.getByRole('listitem').filter({ hasText: rent.text }).press('Alt+ArrowUp');
  await reordered;
  tasks = resetOrder;
  await resetWrite.fulfill({ json: { tasks } });
  const warning = page.getByText("Couldn't refresh the saved order. Use Refresh to try again.");
  const titles = page.locator('#list .row-title');
  await expect(warning).toBeVisible();
  await expect(titles).toHaveText([books.text, milk.text, rent.text]);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(titles).toHaveText([milk.text, rent.text, books.text]);
  await expect(warning).toBeHidden();
});
