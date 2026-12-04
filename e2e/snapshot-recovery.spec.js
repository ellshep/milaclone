'use strict';

const { test, expect } = require('@playwright/test');
const { holdResponseBodies, unavailable } = require('./focus-response-fixtures');

const cacheHit = { 'X-Mila-Cache': 'hit' };

for (const newerSucceeds of [false, true]) {
  const outcome = newerSucceeds ? 'a newer refresh succeeds' : 'a newer refresh fails';

  test(`Quick notes chooses the latest usable snapshot when ${outcome}`, async ({ page }) => {
    const path = '/api/todos';
    const snapshot = title => ({
      rootCanvasId: 'c_notes',
      lists: [{ id: 'i_notes', canvasId: 'c_notes', title, tasks: [] }],
    });
    const rows = page.locator('#qnLists');
    const toggle = page.locator('#phoneNotes');
    await page.route('**' + path, route => route.fulfill({ json: snapshot('Starting list') }));
    await page.goto('/');
    await toggle.click();
    await expect(rows).toContainText('Starting list');
    await toggle.click();

    const [body] = await holdResponseBodies(page, path);
    const pending = Promise.withResolvers();
    await page.route('**' + path, route => pending.resolve(route), { times: 1 });
    await toggle.click();
    const older = await pending.promise;
    const refreshing = Promise.withResolvers();
    await page.route('**' + path, route => refreshing.resolve(route), { times: 1 });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const newer = await refreshing.promise;
    await older.fulfill({ json: snapshot('Earlier list'), headers: cacheHit });
    await body.reading;
    await newer.fulfill(newerSucceeds ? { json: snapshot('Newer list') } : unavailable);
    const banner = page.locator('#offline-banner');
    if (newerSucceeds) await expect(rows).toContainText('Newer list');
    else await expect(banner).toBeVisible();

    body.release();
    await body.settled;
    await expect(rows).toContainText(newerSucceeds ? 'Newer list' : 'Earlier list');
    if (newerSucceeds) await expect(banner).toBeHidden();
  });

  test(`Trash chooses the latest usable post-restore snapshot when ${outcome}`, async ({ page }) => {
    const path = '/api/trash';
    const entry = (id, title) => ({
      id,
      title,
      canvasId: 'c_other',
      type: 'note',
      restorable: true,
      trashedAt: Date.now(),
    });
    const toRestore = entry('i_restore', 'Restore me');
    const snapshot = title => ({ items: [entry('i_remaining', title)] });
    await page.route('**' + path, route => route.fulfill({ json: { items: [toRestore] } }));
    await page.route('**/api/item/i_restore/restore', route => route.fulfill({ json: { ok: true } }));
    await page.goto('/');
    await page.locator('#trashBtn').click();
    const trash = page.getByRole('dialog', { name: 'Trash' });
    await expect(trash.getByText('Restore me')).toBeVisible();

    const [body] = await holdResponseBodies(page, path);
    const pending = Promise.withResolvers();
    await page.route('**' + path, route => pending.resolve(route), { times: 1 });
    await trash.getByRole('button', { name: 'Restore', exact: true }).click();
    const older = await pending.promise;
    await trash.getByRole('button', { name: 'Close' }).click();
    const refreshing = Promise.withResolvers();
    await page.route('**' + path, route => refreshing.resolve(route), { times: 1 });
    await page.locator('#trashBtn').click();
    const newer = await refreshing.promise;
    await older.fulfill({ json: snapshot('Earlier entry'), headers: cacheHit });
    await body.reading;
    await newer.fulfill(newerSucceeds ? { json: snapshot('Newer entry') } : unavailable);
    const banner = page.locator('#offline-banner');
    if (newerSucceeds) await expect(trash.getByText('Newer entry')).toBeVisible();
    else await expect(trash.getByRole('status')).toHaveText(/^Offline/);

    body.release();
    await body.settled;
    await expect(trash.getByText(newerSucceeds ? 'Newer entry' : 'Earlier entry')).toBeVisible();
    await expect(trash.getByText('Restore me')).toHaveCount(0);
    if (newerSucceeds) await expect(banner).toBeHidden();
  });
}
