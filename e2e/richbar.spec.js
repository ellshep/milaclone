'use strict';

// #258: the desktop formatting bar for the note, comment or link note being edited.

const { test, expect } = require('@playwright/test');
const { freshCanvas, leaveEdit } = require('./helpers');

const docOf = async (page, canvasId) =>
  (await (await page.request.get('/api/canvas/' + canvasId)).json()).items[0].data.doc;
const saved = page => page.waitForResponse(r => r.url().includes('/api/item/') && r.request().method() === 'PATCH');

async function note(page, canvasId, text) {
  await page.evaluate(
    b =>
      fetch('/api/item', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }),
    { canvasId, type: 'note', x: 300, y: 200, data: { body: text } }
  );
  await page.reload();
}

// Edits the note and selects its first word by double-clicking it.
async function selectFirstWord(page) {
  await page.locator('.item.type-note').click();
  const pm = page.locator('.item.type-note .ProseMirror');
  await expect(pm).toBeFocused();
  await pm
    .locator('p')
    .first()
    .dblclick({ position: { x: 8, y: 8 } });
  return pm;
}

test('the bar shows only while a note is being edited, and never at phone width', async ({ page }) => {
  const id = await freshCanvas(page);
  await note(page, id, 'hello world');
  const bar = page.locator('#richbar');
  await expect(bar).toBeHidden();
  await page.locator('.item.type-note').click();
  await expect(bar).toBeVisible();
  await expect(bar.locator('[data-mark]')).toHaveCount(8);
  await leaveEdit(page);
  await expect(bar).toBeHidden();

  await page.setViewportSize({ width: 390, height: 800 });
  await page.locator('.item.type-note').click();
  await expect(page.locator('.item.type-note .ProseMirror')).toBeFocused();
  await expect(bar).toBeHidden();
});

test('Bold applies to the selection, lights up and is saved', async ({ page }) => {
  const id = await freshCanvas(page);
  await note(page, id, 'hello world');
  const pm = await selectFirstWord(page);
  const bold = page.locator('#richbar [data-mark="bold"]');
  await expect(bold).not.toHaveClass(/active/);
  const p = saved(page);
  await bold.click();
  await p;
  await expect(pm.locator('strong')).toHaveText('hello');
  await expect(bold).toHaveClass(/active/);
  await expect(pm).toBeFocused(); // the button never takes the focus

  await page.reload();
  await expect(page.locator('.item.type-note .nbody strong')).toHaveText('hello');
  const marks = (await docOf(page, id)).content[0].content[0].marks;
  expect(marks).toEqual([{ type: 'bold' }]);
});

test('Heading 2 and Bullet list change the block and save it', async ({ page }) => {
  const id = await freshCanvas(page);
  await note(page, id, 'Title\nfirst item');
  const pm = await selectFirstWord(page);
  await page.locator('#richbar [data-act="styles"]').click();
  await page.locator('#richbar [data-style="h2"]').click();
  await expect(pm.locator('h2')).toHaveText('Title');
  await expect(page.locator('#richbar .rb-style-label')).toHaveText('Heading 2');
  await pm.locator('p', { hasText: 'first item' }).click();
  const p = saved(page);
  await page.locator('#richbar [data-mark="bulletList"]').click();
  await p;
  await expect(pm.locator('ul li')).toHaveText('first item');
  await expect
    .poll(async () => (await docOf(page, id)).content.slice(0, 2).map(n => n.type))
    .toEqual(['heading', 'bulletList']);
});

test('Link refuses a javascript: address and saves an https one', async ({ page }) => {
  const id = await freshCanvas(page);
  await note(page, id, 'docs here');
  const pm = await selectFirstWord(page);
  const field = page.locator('#richbar .rb-link input');
  await page.locator('#richbar [data-act="link"]').click();
  await expect(field).toBeFocused();
  await field.fill('javascript:alert(1)');
  await field.press('Enter');
  await expect(page.locator('#toast')).toContainText('Links must start with');
  await expect(pm.locator('a')).toHaveCount(0);

  await field.fill('https://example.com/docs');
  const p = saved(page);
  await field.press('Enter');
  await p;
  await expect(field).toBeHidden();
  await expect(pm.locator('a')).toHaveText('docs');
  await expect(pm.locator('a')).toHaveAttribute('href', 'https://example.com/docs');
  await expect(page.locator('#richbar [data-act="link"]')).toHaveClass(/active/);
  const marks = (await docOf(page, id)).content[0].content[0].marks;
  expect(marks[0]).toMatchObject({ type: 'link', attrs: { href: 'https://example.com/docs' } });
});
