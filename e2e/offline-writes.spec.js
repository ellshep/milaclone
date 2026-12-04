'use strict';

// #160: creating or deleting a card while offline, or when the server refuses,
// leaves the board consistent (no thrown error or `{ error }` card).
// #243: connection failures use the banner; the rejection still uses a toast.

const { test, expect } = require('@playwright/test');
const { freshCanvas, place } = require('./helpers');

const api = (page, method, url, body) =>
  page.evaluate(
    async ([method, url, body]) => {
      const r = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
      });
      return r.json();
    },
    [method, url, body]
  );

function pageErrors(page) {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  return errors;
}

test('placing a note offline adds no card', async ({ page }) => {
  await freshCanvas(page);
  const errors = pageErrors(page);
  await page.route('**/api/item', r =>
    r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()
  );
  await page.click('.tool[data-tool="note"]');
  await expect(page.locator('#offline-banner')).toBeHidden();
  await page.mouse.click(600, 400);
  await expect(page.locator('#offline-banner')).toBeVisible();
  await expect(page.locator('#world .item')).toHaveCount(0);
  await expect(page.locator('#toast')).not.toContainText('check your connection');
  expect(errors).toEqual([]);
});

test('deleting a card offline keeps it and does not say it moved to trash', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const img = await api(page, 'POST', '/api/item', { canvasId, type: 'image', data: { src: '/x.png' } });
  await page.reload();
  const card = page.locator(`.item[data-id="${img.id}"]`);
  await card.click();
  await expect(card).toHaveClass(/selected/);
  const errors = pageErrors(page);
  await page.route('**/api/item/' + img.id, r =>
    r.request().method() === 'DELETE' ? r.abort('internetdisconnected') : r.continue()
  );
  await expect(page.locator('#offline-banner')).toBeHidden();
  await page.keyboard.press('Delete');
  await expect(page.locator('#offline-banner')).toBeVisible();
  await expect(page.locator('#toast')).not.toContainText(/Moved to trash|check your connection/);
  await expect(card).toBeVisible();
  expect((await api(page, 'GET', '/api/canvas/' + canvasId)).items.map(i => i.id)).toEqual([img.id]);
  expect(errors).toEqual([]);
});

test('placing a note on a board trashed elsewhere toasts the rejection and later redraws work', async ({ page }) => {
  await page.goto('/');
  const root = (await api(page, 'GET', '/api/root')).rootCanvasId;
  const board = await api(page, 'POST', '/api/item', { canvasId: root, type: 'board', data: { title: 'fixture' } });
  await page.goto('/#' + board.data.childCanvasId);
  await expect(page.locator('#world .item')).toHaveCount(0);
  const errors = pageErrors(page);
  await api(page, 'DELETE', '/api/item/' + board.id); // another device trashes the board

  await page.click('.tool[data-tool="note"]');
  await page.mouse.click(600, 400);

  await expect(page.locator('#toast')).toContainText('the server rejected the change');
  await expect(page.locator('#world .item')).toHaveCount(0);

  // the refused create left nothing in the view: the next card renders
  await api(page, 'POST', '/api/item/' + board.id + '/restore');
  await place(page, 'note', 500, 300);
  await expect(page.locator('#world .item')).toHaveCount(1);
  expect(errors).toEqual([]);
});
