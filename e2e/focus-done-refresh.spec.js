'use strict';

const { test, expect } = require('@playwright/test');
const {
  focusRead,
  orderWrite,
  books,
  rent,
  milk,
  holdResponseBodies,
  countFocusReads,
} = require('./focus-response-fixtures');

for (const scenario of ['manual', 'visibility', 'cropped', 'contains the completed task']) {
  const compatible = scenario === 'manual' || scenario === 'visibility';
  test(`Focus handles a ${scenario} refresh that overlaps Done`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books], counts: { open: 1 } } }));
    await page.route(`**/api/focus/${books.id}/done`, route => route.fulfill({ json: { ok: true } }));
    await page.goto('/focus');
    const titles = page.locator('#three .title');
    await expect(titles).toHaveText([books.text]);
    const readCount = await countFocusReads(page);
    const [body] = await holdResponseBodies(page, '/api/focus?limit=all');
    const pending = Promise.withResolvers();
    await page.route(focusRead, route => pending.resolve(route), { times: 1 });
    if (scenario === 'visibility') await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    else await page.getByRole('button', { name: 'Refresh' }).click();
    const refresh = await pending.promise;

    const ring = page.getByRole('button', { name: `Hold to finish: ${books.text}` });
    await ring.evaluate(button => button.click());
    await expect(ring).toHaveCount(0);
    const tasks = scenario === 'contains the completed task' ? [books, rent] : [rent];
    await refresh.fulfill({ json: { tasks, counts: { open: compatible ? 1 : 2 } } });
    await body.reading;
    body.release();
    await body.settled;

    if (compatible) await expect(titles).toHaveText([rent.text]);
    else await expect(titles).toHaveCount(0);
    expect(await readCount()).toBe(1);
  });
}

for (const newer of ['applied list', 'confirmed order']) {
  test(`Focus keeps a ${newer} over an older refresh that reflects Done`, async ({ page }) => {
    const ordering = newer === 'confirmed order';
    const placedRent = { ...rent, tier: 'placed' };
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks: [books, placedRent], counts: { open: 2 } } }));
    await page.route(`**/api/focus/${books.id}/done`, route => route.fulfill({ json: { ok: true } }));
    await page.goto('/focus');
    const ring = page.getByRole('button', { name: `Hold to finish: ${books.text}` });
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await expect(ring).toBeVisible();
    const [newerBody, olderBody] = await holdResponseBodies(page, [orderWrite, '/api/focus?limit=all'], 2);
    const pending = Promise.withResolvers();
    await page.route(focusRead, route => pending.resolve(route), { times: 1 });
    await refresh.click();
    const older = await pending.promise;
    await ring.evaluate(button => button.click());
    await expect(ring).toHaveCount(0);

    const titles = page.locator('#three .title');
    if (ordering) {
      await page.route('**' + orderWrite, route => route.fulfill({ json: { tasks: [rent] } }));
      await page.getByRole('link', { name: 'List' }).click();
      await page.getByRole('button', { name: 'Reset order' }).click();
      await newerBody.reading;
      await page.getByRole('link', { name: 'Three' }).click();
    } else {
      await page.route(focusRead, route => route.fulfill({ json: { tasks: [rent, milk], counts: { open: 2 } } }));
      await refresh.click();
      await newerBody.reading;
      newerBody.release();
      await expect(titles).toHaveText([rent.text, milk.text]);
    }

    await older.fulfill({ json: { tasks: [milk], counts: { open: 1 } } });
    await olderBody.reading;
    olderBody.release();
    await olderBody.settled;
    await expect(titles).toHaveText(ordering ? [rent.text] : [rent.text, milk.text]);
    if (ordering) {
      newerBody.release();
      await newerBody.settled;
    }
  });
}
