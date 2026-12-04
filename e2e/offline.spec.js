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
  const toastMessages = await page.locator('#toast').evaluateHandle(el => {
    const messages = [];
    new MutationObserver(records => {
      for (const { addedNodes } of records) {
        for (const node of addedNodes) messages.push(node.textContent);
      }
    }).observe(el, { childList: true });
    return messages;
  });
  await context.setOffline(true);
  const failed = page.waitForEvent('requestfailed', r => isNoteSave(r, path));
  await editor.fill('Pick up the library books on Friday');
  await failed;
  await expect(banner(page)).toBeVisible();

  const saved = successfulSave(page, path);
  await context.setOffline(false);
  expect((await (await saved).json()).data.text).toBe('Pick up the library books on Friday');
  await expect(banner(page)).toBeHidden();
  expect((await toastMessages.jsonValue()).join('\n')).not.toMatch(/check your connection|still can't save/i);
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

test.describe('Focus on a narrow phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  test('keeps Refresh clear of the banner and its top inset', async ({ page, context }) => {
    const topInset = 47;
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: topInset, left: 0, right: 0, bottom: 0 } });
    const path = '**/api/focus?limit=all';
    await page.route(path, route => route.fulfill({ status: 503, json: { error: 'Service unavailable' } }));
    await page.goto('/focus');
    await expect(banner(page)).toBeVisible();
    await expect(page.locator('#empty')).toContainText('Use refresh to try again.');

    const { textTop, bottom } = await banner(page).evaluate(el => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return { textTop: text.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom };
    });
    expect(textTop).toBeGreaterThan(topInset);
    const controls = page.getByRole('navigation', { name: 'Focus page' });
    await expect(controls).toHaveCSS('opacity', '1');
    expect((await controls.boundingBox()).y).toBeGreaterThanOrEqual(bottom);

    await page.unroute(path);
    await page.getByRole('button', { name: 'Refresh' }).tap();
    await expect(banner(page)).toBeHidden();
    await expect(page.locator('#empty')).not.toContainText('Use refresh to try again.');
  });
});
