'use strict';

// #243: save failures and failed reads show a persistent connection banner.
const { test, expect } = require('@playwright/test');
const { freshCanvas } = require('./helpers');

async function editNote(page) {
  const canvasId = await freshCanvas(page);
  const created = await page.request.post('/api/item', {
    data: { canvasId, type: 'note', x: 300, y: 200, data: { body: 'Pick up the library books' } },
  });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  await page.reload();
  const note = page.locator(`[data-id="${id}"]`);
  await note.click();
  const editor = note.locator('.ProseMirror');
  await expect(editor).toBeFocused();
  return { editor, path: `/api/item/${id}` };
}

const banner = page => page.locator('#offline-banner');
const isNoteSave = (request, path) => request.method() === 'PATCH' && request.url().endsWith(path);
const successfulSave = (page, path) => page.waitForResponse(r => r.ok() && isNoteSave(r.request(), path));

test('an offline note edit saves after reconnecting without a connection toast', async ({ page, context }) => {
  const { editor, path } = await editNote(page);
  await context.setOffline(true);
  const failed = page.waitForEvent('requestfailed', r => isNoteSave(r, path));
  await editor.fill('Pick up the library books on Friday');
  await failed;
  await expect(banner(page)).toBeVisible();
  await expect(page.locator('#toast')).not.toContainText('check your connection');

  const saved = successfulSave(page, path);
  await context.setOffline(false);
  expect((await (await saved).json()).data.text).toBe('Pick up the library books on Friday');
  await expect(banner(page)).toBeHidden();
});

test('a 503 save shows the banner until its retry reaches the server', async ({ page }) => {
  const { editor, path } = await editNote(page);
  let unavailable = true;
  await page.route('**' + path, route =>
    unavailable && route.request().method() === 'PATCH'
      ? route.fulfill({ status: 503, json: { error: 'Service unavailable' } })
      : route.continue()
  );
  await editor.fill('Return the library books on Friday');
  await expect(banner(page)).toBeVisible();

  const saved = successfulSave(page, path);
  unavailable = false;
  expect((await (await saved).json()).data.text).toBe('Return the library books on Friday');
  await expect(banner(page)).toBeHidden();
});

test('a rejected note edit still shows a rejection toast, not the banner', async ({ page }) => {
  const { editor, path } = await editNote(page);
  await page.route('**' + path, route =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 400, json: { error: 'Invalid item data' } })
      : route.continue()
  );
  await editor.fill('Return the library books on Saturday');
  await expect(page.locator('#toast')).toContainText('the server rejected the change');
  await expect(banner(page)).toBeHidden();
});

test('Focus shows a failed load and clears the banner on a fresh read', async ({ page }) => {
  const path = '**/api/focus?limit=all';
  await page.route(path, route => route.fulfill({ status: 503, json: { error: 'Service unavailable' } }));
  await page.goto('/focus');
  await expect(banner(page)).toBeVisible();

  await page.unroute(path);
  await page.getByRole('button', { name: 'Refresh' }).focus();
  await page.keyboard.press('Enter');
  await expect(banner(page)).toBeHidden();
});
