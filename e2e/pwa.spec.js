'use strict';

// U2: Mila as an installable, offline-capable home-screen app.

const { test, expect } = require('@playwright/test');
const { freshCanvas } = require('./helpers');

// a 1x1 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAAJJRU5ErkJggg==';

test('U2.1 the manifest names Mila, runs standalone, and every icon loads', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/icons/apple-touch-icon.png');
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute('content', 'Mila');
  await expect(page.locator('meta[name="theme-color"]')).toHaveCount(2);

  const m = await (await request.get('/manifest.webmanifest')).json();
  expect(m).toMatchObject({ name: 'Mila', short_name: 'Mila', display: 'standalone', start_url: '/' });
  expect(m.background_color).toMatch(/^#[0-9a-f]{6}$/);
  expect(m.theme_color).toMatch(/^#[0-9a-f]{6}$/);
  expect(m.icons.map(i => i.sizes + (i.purpose ? ' ' + i.purpose : ''))).toEqual([
    '192x192',
    '512x512',
    '512x512 maskable',
  ]);
  for (const src of [...m.icons.map(i => i.src), '/icons/apple-touch-icon.png']) {
    const r = await request.get(src);
    expect(r.status(), src).toBe(200);
    expect(r.headers()['content-type'], src).toMatch(/^image\//);
  }
});

test.describe('offline', () => {
  test.use({ serviceWorkers: 'allow' });

  test('U2.2 after one online launch, the last board opens with no network', async ({ page, context }) => {
    const id = await freshCanvas(page);
    await page.evaluate(
      id =>
        fetch('/api/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ canvasId: id, type: 'note', x: 300, y: 200, data: { body: 'Still here offline' } }),
        }),
      id
    );
    await page.reload();
    await expect(page.locator('.item.type-note')).toContainText('Still here offline');

    // #243: the banner on a reopened board must come from a cache hit, not a failed startup read.
    const startupReads = ['/api/root', '/api/canvas/' + id, '/api/todos'];
    await expect
      .poll(() =>
        page.evaluate(
          async urls => (await Promise.all(urls.map(url => caches.match(url)))).every(Boolean),
          ['/', ...startupReads]
        )
      )
      .toBe(true);
    // A warm cache does not mean the worker has claimed this page yet.
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/sw\.js$/);

    await context.setOffline(true);
    const reads = Promise.all(startupReads.map(path => page.waitForResponse(r => new URL(r.url()).pathname === path)));
    await page.reload();
    await expect(page.locator('.item.type-note')).toContainText('Still here offline');
    await expect(page.locator('#crumbs')).toContainText('fixture');
    for (const response of await reads) {
      expect(response.status()).toBe(200);
      expect(response.fromServiceWorker()).toBe(true);
      expect(await response.headerValue('x-mila-cache')).toBe('hit');
    }
    await expect(page.locator('#offline-banner')).toBeVisible();
  });

  // #167: an upload never reaches the offline cache, so one purged from Trash can't be served from it.
  test('U2.3 an image loaded under the worker is not cached', async ({ page }) => {
    await freshCanvas(page);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const src = await page.evaluate(async png => {
      const fd = new FormData();
      fd.append('file', new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))], { type: 'image/png' }), 'x.png');
      const { src } = await (await fetch('/api/upload', { method: 'POST', body: fd })).json();
      const img = new Image();
      img.src = src;
      await img.decode();
      return src;
    }, PNG_B64);
    expect(src).toMatch(/^\/uploads\//);
    // the page's own board load is cached, so the worker is caching; the upload is not
    await expect.poll(() => page.evaluate(async () => !!(await caches.match('/')))).toBe(true);
    expect(await page.evaluate(async src => (await caches.match(src)) === undefined, src)).toBe(true);
  });
});
