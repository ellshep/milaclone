'use strict';

// #181: pinned comments on a card corner or a board point (pins.js).

const { test, expect } = require('@playwright/test');
const { freshCanvas } = require('./helpers');

const items = async (page, canvasId) => (await (await page.request.get('/api/canvas/' + canvasId)).json()).items;
const post = (page, body) =>
  page.evaluate(
    b =>
      fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      }).then(r => r.json()),
    body
  );

test('#181: a pin on a card opens its entries; Color recolours it and More → Move to Trash removes it', async ({
  page,
}) => {
  const id = await freshCanvas(page);
  const card = await post(page, { canvasId: id, type: 'note', x: 200, y: 160, data: { body: 'Pinned to' } });
  await page.reload();
  const cardEl = page.locator(`.item[data-id="${card.id}"]`);
  await expect(cardEl).toHaveCount(1);

  // The Pin tool on the card: the first comment asks for a name, and posting it creates the pin.
  await page.click('.tool[data-tool="pin"]');
  const box = await cardEl.boundingBox();
  await page.mouse.click(box.x + 40, box.y + 20);
  const pop = page.locator('#pinpop');
  await expect(pop).toBeVisible();
  await pop.locator('.pp-name').fill('Ada');
  await pop.locator('.pp-text').fill('Check the numbers');
  const created = page.waitForResponse(r => r.url().endsWith('/api/item') && r.request().method() === 'POST');
  await pop.locator('.pp-post').click();
  const pin = await (await created).json();
  expect(pin.data.anchor).toEqual({ id: card.id });
  expect(pin.data.entries.map(e => [e.author, e.text])).toEqual([['Ada', 'Check the numbers']]);

  // Drawn on the card's top-right corner with a count of one.
  const pinEl = page.locator(`#pins .pin[data-id="${pin.id}"]`);
  await expect(pinEl.locator('.pin-count')).toHaveText('1');
  const p = await pinEl.boundingBox();
  expect(Math.abs(p.x + p.width / 2 - (box.x + box.width))).toBeLessThan(2);
  expect(Math.abs(p.y + p.height / 2 - box.y)).toBeLessThan(2);

  // After a reload, tapping the pin opens the popover with the entry's initial, name, time and text.
  await page.reload();
  await page.locator(`#pins .pin[data-id="${pin.id}"]`).click();
  const entry = pop.locator('.pp-entry');
  await expect(entry).toHaveCount(1);
  await expect(entry.locator('.pp-avatar')).toHaveText('A');
  await expect(entry.locator('.pp-meta b')).toHaveText('Ada');
  await expect(entry.locator('time')).toHaveText(/now|minute/);
  await expect(entry.locator('.pp-body')).toHaveText('Check the numbers');
  await expect(pop.locator('.pp-name')).toBeHidden(); // the name is asked once per device

  // Color: a swatch recolours the pin.
  const colored = page.waitForResponse(r => r.url().includes('/api/item/') && r.request().method() === 'PATCH');
  await pop.locator('.pp-color').click();
  await page.locator('#palette .sw').nth(10).click(); // blue
  await colored;
  await expect(page.locator(`#pins .pin[data-id="${pin.id}"]`)).toHaveCSS('background-color', 'rgb(74, 163, 255)');
  expect((await items(page, id)).find(i => i.id === pin.id).color).toBe('blue');

  // More → Move to Trash removes it.
  await pop.locator('.pp-more-btn').click();
  const removed = page.waitForResponse(r => r.url().includes('/api/item/') && r.request().method() === 'DELETE');
  await pop.locator('.pp-trash').click();
  await removed;
  await expect(page.locator('#pins .pin')).toHaveCount(0);
  await expect(pop).toBeHidden();
  expect((await items(page, id)).some(i => i.id === pin.id)).toBe(false);
});

test('#181: the Pin tool on empty board pins to that point', async ({ page }) => {
  const id = await freshCanvas(page);
  await page.evaluate(() => localStorage.setItem('milaclone:author', 'Ben'));
  await page.click('.tool[data-tool="pin"]');
  await page.mouse.click(700, 420);
  const pop = page.locator('#pinpop');
  await expect(pop.locator('.pp-name')).toBeHidden();
  await pop.locator('.pp-text').fill('Over here');
  const created = page.waitForResponse(r => r.url().endsWith('/api/item') && r.request().method() === 'POST');
  await pop.locator('.pp-text').press('Control+Enter');
  const pin = await (await created).json();
  expect(Object.keys(pin.data.anchor).sort()).toEqual(['x', 'y']);
  expect(pin.data.entries[0].author).toBe('Ben');
  const p = await page.locator(`#pins .pin[data-id="${pin.id}"]`).boundingBox();
  expect(Math.abs(p.x + p.width / 2 - 700)).toBeLessThan(2);
  expect(Math.abs(p.y + p.height / 2 - 420)).toBeLessThan(2);
  expect((await items(page, id)).filter(i => i.type === 'comment')).toHaveLength(1);
});

test('#182: Reply, type, Send adds the entry at the end and the badge counts it', async ({ page }) => {
  const id = await freshCanvas(page);
  await page.evaluate(() => localStorage.setItem('milaclone:author', 'Ben'));
  const first = { id: 'e1', author: 'Ada', at: Date.now() - 60000, text: 'Check the numbers' };
  const pin = await post(page, {
    canvasId: id,
    type: 'comment',
    x: 300,
    y: 200,
    data: { anchor: { x: 300, y: 200 }, entries: [first], text: first.text },
  });
  await page.reload();
  const pinEl = page.locator(`#pins .pin[data-id="${pin.id}"]`);
  await expect(pinEl.locator('.pin-count')).toHaveText('1');
  await pinEl.click();

  const pop = page.locator('#pinpop');
  await expect(pop.locator('.pp-compose')).toBeHidden();
  await pop.locator('.pp-reply').click();
  await expect(pop.locator('.pp-text')).toHaveAttribute('placeholder', 'Write a comment…');
  await expect(pop.locator('.pp-text')).toBeFocused();
  const sendBtn = pop.locator('.pp-post');
  await expect(sendBtn).toHaveText('Send');
  await expect(sendBtn).toBeDisabled();
  await pop.locator('.pp-text').fill('Done');
  const saved = page.waitForResponse(r => r.url().includes('/api/item/') && r.request().method() === 'PATCH');
  await sendBtn.click();

  const entries = pop.locator('.pp-entry');
  await expect(entries).toHaveCount(2);
  await expect(entries.last().locator('.pp-meta b')).toHaveText('Ben');
  await expect(entries.last().locator('.pp-body')).toHaveText('Done');
  await expect(pinEl.locator('.pin-count')).toHaveText('2');
  await expect(pop.locator('.pp-compose')).toBeHidden();
  await saved;
  const stored = (await items(page, id)).find(i => i.id === pin.id).data;
  expect(stored.entries.map(e => e.text)).toEqual(['Check the numbers', 'Done']);
  expect(stored.text).toBe('Check the numbers\nDone');
});
