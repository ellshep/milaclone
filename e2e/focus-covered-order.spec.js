'use strict';

const { test, expect } = require('@playwright/test');
const {
  focusRead,
  orderWrite,
  books,
  rent,
  holdResponseBodies,
  countFocusReads,
} = require('./focus-response-fixtures');

for (const action of ['reorder', 'Done']) {
  test(`Focus skips reconciliation for a covered PUT before ${action}`, async ({ page }) => {
    const queuedBooks = { ...books, tier: 'queue' };
    let tasks = [books, rent];
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route(focusRead, route => route.fulfill({ json: { tasks } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset order' });
    await expect(reset).toBeVisible();

    const readCount = await countFocusReads(page);
    const [body] = await holdResponseBodies(page, orderWrite);
    await page.route('**' + orderWrite, route => {
      const { ids } = route.request().postDataJSON();
      if (!ids.length) {
        tasks = [rent, queuedBooks];
        return route.fulfill({ contentType: 'application/json', body: '{"tasks":' });
      }
      expect(ids).toEqual([books.id]);
      tasks = [books, rent];
      return route.fulfill({ json: { tasks } });
    });
    await page.route(`**/api/focus/${rent.id}/done`, route => {
      tasks = [queuedBooks];
      return route.fulfill({ json: { ok: true } });
    });

    await reset.click();
    await body.reading;
    await page.getByRole('button', { name: 'Refresh' }).click();
    const titles = page.locator('#list .row-title');
    await expect(titles).toHaveText([rent.text, books.text]);

    if (action === 'Done') {
      await page.getByRole('link', { name: 'Three' }).click();
      await page.getByRole('button', { name: `Hold to finish: ${rent.text}` }).evaluate(button => button.click());
      await expect(page.locator('#three .title')).toHaveText([books.text]);
    } else {
      await page.getByRole('listitem').filter({ hasText: books.text }).press('Alt+ArrowUp');
      await expect(titles).toHaveText([books.text, rent.text]);
    }

    body.release();
    await body.settled;
    expect(await readCount()).toBe(1);
    await expect(page.getByText("Couldn't save the new order. Try again.")).toBeHidden();
  });
}
