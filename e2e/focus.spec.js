'use strict';

// The /focus page (next-phases M2.2). Other specs add to-do tasks to the same
// server in parallel, and the focus order ranks every list, so these tests use
// tasks that sort first (overdue since 2000) or look only at their own rows.

const { test, expect } = require('@playwright/test');

test.describe.configure({ mode: 'serial' });

// Unique ids per run, and every task this spec adds is marked done afterwards,
// so a re-run (or --repeat-each) starts from the same order.
let added = [];
test.afterEach(async ({ request }) => {
  for (const id of added) await request.post(`/api/focus/${encodeURIComponent(id)}/done`);
  added = [];
});

async function addList(request, title, tasks) {
  added.push(...tasks.map(t => t.id));
  const { rootCanvasId } = await (await request.get('/api/root')).json();
  const r = await request.post('/api/item', {
    data: { canvasId: rootCanvasId, type: 'todo', x: 0, y: 0, data: { title, tasks } },
  });
  expect(r.ok()).toBeTruthy();
  return r.json();
}
const task = (text, extra = {}) =>
  Object.assign({ id: `${text}-${Date.now()}-${Math.random()}`, text, status: 'open', createdAt: 1 }, extra);

// Hold the pointer down on a task's ring for `ms`.
async function hold(page, name, ms) {
  const box = await page.getByRole('button', { name }).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  await page.mouse.up();
}

test('Three: three tasks at one size; holding a ring marks one done, a tap does not', async ({ page, request }) => {
  await addList(request, 'Focus three', [
    task('Renew passport', { due: '2000-01-01', rankReason: 'Blocks the trip' }),
    task('Call the plumber', { due: '2000-01-02' }),
    task('Pay the electric bill', { due: '2000-01-03' }),
    task('Book the dentist', { due: '2000-01-04' }),
  ]);
  await page.goto('/focus');
  const titles = page.locator('#three .title');
  await expect(titles).toHaveText(['Renew passport', 'Call the plumber', 'Pay the electric bill']);
  await expect(page.locator('#three .task').first().locator('.due')).toContainText('days overdue');
  const sizes = await titles.evaluateAll(ns => ns.map(n => getComputedStyle(n).fontSize));
  expect(new Set(sizes).size).toBe(1);
  await expect(page.locator('#queue')).toHaveText(/^\d+ in queue$/);

  // the model's reason shows on hover only
  const first = page.locator('#three .task').first();
  await expect(first.locator('.reason')).toBeHidden();
  await titles.first().hover();
  await expect(first.locator('.reason')).toHaveText('Blocks the trip');

  // a tap only shows the hint; letting go early drains the ring
  await page.getByRole('button', { name: 'Hold to finish: Renew passport' }).click();
  await expect(first.locator('.hint')).toHaveCSS('opacity', '1');
  await hold(page, 'Hold to finish: Renew passport', 400);
  await page.waitForTimeout(800);
  await expect(page.locator('#three .task.charged')).toHaveCount(0);
  await expect(titles.first()).toHaveText('Renew passport');

  const saved = page.waitForResponse(r => r.url().endsWith('/done'));
  await hold(page, 'Hold to finish: Renew passport', 1100);
  expect((await saved).ok()).toBe(true);
  await expect(titles).toHaveText(['Call the plumber', 'Pay the electric bill', 'Book the dentist']);
  const lists = (await (await request.get('/api/todos')).json()).lists;
  expect(lists.flatMap(l => l.tasks).find(t => t.id === added[0]).status).toBe('done');

  // holding Space works the same from the keyboard
  await page.getByRole('button', { name: 'Hold to finish: Call the plumber' }).focus();
  await page.keyboard.down(' ');
  await page.waitForTimeout(1100);
  await page.keyboard.up(' ');
  await expect(titles.first()).toHaveText('Pay the electric bill');
});

test('List: drag to reorder saves placements, and Reset clears them', async ({ page, request }) => {
  await addList(request, 'Focus list', [
    task('Sort the garage', { createdAt: 2 }),
    task('Fix the bike light', { createdAt: 3 }),
    task('Order printer ink', { createdAt: 4 }),
    task('Return library books', { due: '2000-02-01' }),
  ]);
  await page.goto('/focus#list');
  const mine = page.locator('#list .row', { hasText: /Sort the garage|Fix the bike light|Order printer ink/ });
  await expect(mine).toHaveText([/Sort the garage/, /Fix the bike light/, /Order printer ink/]);
  // each row says which list and board it's on
  await expect(mine.first().locator('.where')).toHaveText('Focus list in Home');
  // overdue tasks are marked and can't be dragged
  const overdue = page.locator('#list .row.overdue', { hasText: 'Return library books' });
  await expect(overdue.locator('.due')).toContainText('days overdue');
  await expect(overdue).not.toHaveClass(/movable/);
  await expect(overdue.locator('.grip svg')).toHaveCount(0);

  const saved = page.waitForResponse(r => r.url().endsWith('/api/focus/order'));
  await page
    .locator('#list .row', { hasText: 'Order printer ink' })
    .locator('.grip')
    .dragTo(page.locator('#list .row', { hasText: 'Sort the garage' }), { targetPosition: { x: 20, y: 4 } });
  await saved;
  await expect(mine).toHaveText([/Order printer ink/, /Sort the garage/, /Fix the bike light/]);

  // Alt+↓ moves a task down one
  await page.locator('#list .row', { hasText: 'Order printer ink' }).focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(mine).toHaveText([/Sort the garage/, /Order printer ink/, /Fix the bike light/]);

  await page.getByRole('button', { name: 'Reset order' }).click();
  await expect(mine).toHaveText([/Sort the garage/, /Fix the bike light/, /Order printer ink/]);
  await expect(page.getByRole('button', { name: 'Reset order' })).toBeHidden();
});

test('List: a finger drags a row by its grip', async ({ page, request }) => {
  await addList(request, 'Focus touch', [
    task('Clean the oven', { createdAt: 5 }),
    task('Defrost the freezer', { createdAt: 6 }),
  ]);
  await page.goto('/focus#list');
  const mine = page.locator('#list .row', { hasText: /Clean the oven|Defrost the freezer/ });
  await expect(mine).toHaveText([/Clean the oven/, /Defrost the freezer/]);

  // Chromium turns these into touch pointer events, as a phone sends them.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const at = async (loc, dy) => {
    const b = await loc.boundingBox();
    return { x: b.x + b.width / 2, y: b.y + dy(b) };
  };
  const from = await at(mine.nth(1).locator('.grip'), b => b.height / 2);
  const to = await at(mine.nth(0), () => 4);
  const touch = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [p] : [] });
  const saved = page.waitForResponse(r => r.url().endsWith('/api/focus/order'));
  await touch('touchStart', from);
  for (let i = 1; i <= 8; i++) {
    await touch('touchMove', { x: from.x, y: from.y + ((to.y - from.y) * i) / 8 });
  }
  await touch('touchEnd');
  expect((await saved).ok()).toBe(true);
  await expect(mine).toHaveText([/Defrost the freezer/, /Clean the oven/]);
  await page.getByRole('button', { name: 'Reset order' }).click();
  await expect(page.getByRole('button', { name: 'Reset order' })).toBeHidden();
});

test('controls appear on hover; the mode switch and refresh work', async ({ page, request }) => {
  await addList(request, 'Focus controls', [task('Wash the car', { createdAt: 0 })]);
  await page.goto('/focus');
  const controls = page.locator('.controls');
  await page.mouse.move(5, 5);
  await expect(controls).toHaveCSS('opacity', '1');
  await page.getByRole('link', { name: 'List' }).click();
  await expect(page.locator('#list .row', { hasText: 'Wash the car' })).toBeVisible();
  await expect(page.locator('#three')).toBeHidden();

  await addList(request, 'Focus refresh', [task('Water the plants', { createdAt: 0 })]);
  await expect(page.locator('#list .row', { hasText: 'Water the plants' })).toHaveCount(0); // no polling
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.locator('#list .row', { hasText: 'Water the plants' })).toHaveCount(1);
});

const focusRead = '**/api/focus?limit=all';
const orderWrite = '/api/focus/order';
const books = { id: 'return-books', text: 'Return library books', listTitle: 'Library', tier: 'placed' };
const rent = { id: 'pay-rent', text: 'Pay rent', listTitle: 'Home', tier: 'queue' };
const milk = { id: 'buy-milk', text: 'Buy milk', listTitle: 'Home', tier: 'queue' };

async function holdResponseBodies(page, path, count = 1) {
  const bodies = Array.from({ length: count }, () => ({
    reading: Promise.withResolvers(),
    release: Promise.withResolvers(),
    parsed: Promise.withResolvers(),
  }));
  await page.exposeFunction('holdFocusResponse', index => {
    bodies[index].reading.resolve();
    return bodies[index].release.promise;
  });
  await page.exposeFunction('focusBodyParsed', index => bodies[index].parsed.resolve());
  await page.evaluate(path => {
    const fetch = window.fetch.bind(window);
    let nextBody = 0;
    window.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (url === path && response.ok) {
        const json = response.json.bind(response);
        response.json = async () => {
          const index = nextBody++;
          await window.holdFocusResponse(index);
          const view = await json();
          requestAnimationFrame(() => window.focusBodyParsed(index));
          return view;
        };
      }
      return response;
    };
  }, path);
  return bodies.map(({ reading, release, parsed }) => ({
    reading: reading.promise,
    release: release.resolve,
    parsed: parsed.promise,
  }));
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

test('Focus rereads once overlapping order writes have headers even while their bodies stall', async ({ page }) => {
  const unplacedBooks = { ...books, tier: 'queue' };
  const resetOrder = [milk, rent, unplacedBooks];
  const reorder = [{ ...milk, tier: 'placed' }, books, rent];
  const committed = [{ ...rent, tier: 'placed' }, milk, unplacedBooks];
  await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, milk, rent] } }));
  await page.route('**' + orderWrite, route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) return route.fulfill({ json: { tasks: resetOrder } });
    expect(ids).toEqual([milk.id, books.id]);
    return route.fulfill({ json: { tasks: reorder } });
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
  await (await reread.promise).fulfill({ json: { tasks: committed } });
  const expectCommittedOrder = async () => {
    await expect(page.locator('#list .row-title')).toHaveText([rent.text, milk.text, books.text]);
    await expect(page.locator('#list .row.placed .row-title')).toHaveText([rent.text]);
    await expect(reset).toBeVisible();
  };
  await expectCommittedOrder();
  for (const body of [reorderBody, resetBody]) {
    body.release();
    await body.parsed;
    await expectCommittedOrder();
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

for (const when of ['pending', 'accepted']) {
  test(`Focus handles a delayed Reset rejection with a newer ${when} reorder`, async ({ page }) => {
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();
    const [fallback] = await holdResponseBodies(page, '/api/focus?limit=all');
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
    await write.fulfill({ json: { tasks: [{ ...rent, tier: 'placed' }, books] } });
    await expect(page.locator('#list .row-title')).toHaveText([rent.text, books.text]);
    if (when === 'accepted') fallback.release();
    await fallback.parsed;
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
