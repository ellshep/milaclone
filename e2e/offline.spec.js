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

test('announces a failed Search read inside the active dialog', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.locator('#crumbs .crumb.current')).toHaveText('Home');
  await page.route('**/api/search?*', route => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Search' });
  const input = dialog.getByRole('searchbox');
  await input.fill('library');
  await input.press('Enter');
  await expect(dialog.getByRole('status')).toContainText('Offline');
  await expect(banner(page)).toHaveCount(1);

  const cdp = await context.newCDPSession(page);
  const liveStatus = async () => {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const statuses = nodes.filter(
      node =>
        !node.ignored &&
        node.role?.value === 'status' &&
        node.properties?.some(p => p.name === 'live' && p.value.value === 'polite')
    );
    expect(statuses).toHaveLength(1);
    const [status] = statuses;
    return { status, parent: nodes.find(node => node.nodeId === status.parentId) };
  };
  expect((await liveStatus()).parent).toMatchObject({ role: { value: 'dialog' }, name: { value: 'Search' } });
  await dialog.evaluate(el => el.close());
  await expect(dialog).toBeHidden();
  await expect(banner(page)).toContainText('Offline');
  const { status } = await liveStatus();
  const { node } = await cdp.send('DOM.describeNode', { backendNodeId: status.backendDOMNodeId });
  const id = node.attributes.indexOf('id');
  expect(node.attributes.slice(id, id + 2)).toEqual(['id', 'offline-banner']);
});

// #243: a committed order save supersedes a refresh issued before it completes.
for (const outcome of ['failed', 'pre-commit']) {
  test(`a Focus order response supersedes a ${outcome} refresh`, async ({ page }) => {
    const task = { id: 'return-books', text: 'Return the library books', listTitle: 'Library', tier: 'placed' };
    const current = { ...task, text: 'Return the library books on Friday' };
    const path = '**/api/focus?limit=all';
    await page.route(path, route => route.fulfill({ json: { tasks: [task] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset' });
    await expect(reset).toBeVisible();

    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/focus/order', async route => {
      started.resolve();
      await release.promise;
      await route.fulfill({ json: { tasks: [{ ...current, tier: 'queue' }] } });
    });
    await reset.click();
    await started.promise;
    await page.route(path, route =>
      outcome === 'failed'
        ? route.fulfill({ status: 503, json: { error: 'Service unavailable' } })
        : route.fulfill({ json: { tasks: [current] } })
    );
    await page.getByRole('button', { name: 'Refresh' }).click();
    const title = page.getByText(current.text, { exact: true });
    if (outcome === 'failed') {
      await expect(page.locator('#empty')).toContainText('Use refresh to try again.');
      await expect(banner(page)).toBeVisible();
    } else {
      await expect(title).toBeVisible();
      await expect(reset).toBeVisible();
    }
    release.resolve();

    await expect(title).toBeVisible();
    await expect(page.locator('#empty')).toBeHidden();
    await expect(reset).toBeHidden();
    await expect(banner(page)).toBeHidden();
  });
}

for (const [format, body] of [
  ['complete', '{"ok":true}'],
  ['truncated', '{"ok":'],
]) {
  test(`Focus Done preserves the committed action with ${format} JSON`, async ({ page }) => {
    const task = { id: 'return-books', text: 'Return the library books', listTitle: 'Library', tier: 'queue' };
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/focus?limit=all', route => route.fulfill({ json: { tasks: [task] } }));
    await page.route(`**/api/focus/${task.id}/done`, route => route.fulfill({ contentType: 'application/json', body }));
    await page.goto('/focus');
    const done = page.getByRole('button', { name: `Hold to finish: ${task.text}` });
    await expect(done).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await expect(banner(page)).toBeVisible();
    await done.evaluate(button => button.click());

    await expect(done).toHaveCount(0);
    if (format === 'complete') await expect(banner(page)).toBeHidden();
    else await expect(banner(page)).toBeVisible();
  });
}

test('overlapping Focus writes reconcile to the committed order', async ({ page }) => {
  const books = { id: 'return-books', text: 'Return the library books', listTitle: 'Library', tier: 'placed' };
  const rent = { id: 'pay-rent', text: 'Pay rent', listTitle: 'Home', tier: 'queue' };
  const milk = { id: 'buy-milk', text: 'Buy milk', listTitle: 'Home', tier: 'queue' };
  let tasks = [books, rent, milk];
  const path = '**/api/focus?limit=all';
  await page.route(path, route => route.fulfill({ json: { tasks } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset' });
  await expect(reset).toBeVisible();

  const earlyRead = Promise.withResolvers();
  const reread = Promise.withResolvers();
  let reads = 0;
  await page.route(path, route => (++reads === 1 ? earlyRead : reread).resolve(route));
  await observeFailedFocusFrames(page);
  const failedFrame = page.waitForEvent('console', { predicate: message => message.text() === 'Focus 503 received' });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const refresh = await earlyRead.promise;

  const resetStarted = Promise.withResolvers();
  const resetSent = Promise.withResolvers();
  const reorderCommitted = Promise.withResolvers();
  const releaseReorder = Promise.withResolvers();
  await page.route('**/api/focus/order', async route => {
    const { ids } = route.request().postDataJSON();
    if (!ids.length) {
      resetStarted.resolve();
      await reorderCommitted.promise;
      tasks = [milk, { ...books, tier: 'queue' }, rent];
      await route.fulfill({ json: { tasks } });
      resetSent.resolve();
    } else {
      expect(ids).toEqual([rent.id, books.id]);
      const stale = [{ ...rent, tier: 'placed' }, books, milk];
      tasks = stale;
      reorderCommitted.resolve();
      await releaseReorder.promise;
      await route.fulfill({ json: { tasks: stale } });
    }
  });
  await reset.click();
  await resetStarted.promise;
  const rentRow = page.locator('#list .row').filter({ hasText: rent.text });
  await rentRow.press('Alt+ArrowUp');
  await resetSent.promise;
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  releaseReorder.resolve();

  const reconciliation = await reread.promise;
  await refresh.fulfill({ status: 503, json: { error: 'Service unavailable' } });
  await failedFrame;
  const titles = page.locator('#list .row-title');
  await expect(titles).toHaveText([books.text, rent.text, milk.text]);

  const lateRead = Promise.withResolvers();
  await page.route(path, route => lateRead.resolve(route), { times: 1 });
  const lateFrame = page.waitForEvent('console', { predicate: message => message.text() === 'Focus 503 received' });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await (await lateRead.promise).fulfill({ status: 503, json: { error: 'Service unavailable' } });
  await lateFrame;
  await expect(titles).toHaveText([books.text, rent.text, milk.text]);

  // Refresh takes focus; put it back on the row before testing reconciliation.
  await rentRow.focus();
  await expect(rentRow).toBeFocused();
  const grip = await rentRow.locator('.grip').boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await expect(rentRow).toHaveClass(/dragging/);
  await reconciliation.fulfill({ json: { tasks } });
  await expect(banner(page)).toBeHidden();
  await expect(rentRow).toHaveClass(/dragging/);
  await expect(titles).toHaveText([books.text, rent.text, milk.text]);
  await page.mouse.move(0, grip.y + grip.height / 2);
  await page.mouse.up();

  await expect(titles).toHaveText([milk.text, books.text, rent.text]);
  await expect(reset).toBeHidden();
  await expect(rentRow).toBeFocused();
});

for (const status of [200, 503]) {
  test(`Focus keeps order rejection feedback when reconciliation returns ${status}`, async ({ page }) => {
    const books = { id: 'return-books', text: 'Return the library books', listTitle: 'Library', tier: 'placed' };
    const rent = { id: 'pay-rent', text: 'Pay rent', listTitle: 'Home', tier: 'queue' };
    const committed = [{ ...rent, tier: 'placed' }, books];
    const path = '**/api/focus?limit=all';
    await page.route(path, route => route.fulfill({ json: { tasks: [books, rent] } }));
    await page.goto('/focus#list');
    const reset = page.getByRole('button', { name: 'Reset' });
    await expect(reset).toBeVisible();

    const resetting = Promise.withResolvers();
    const rereading = Promise.withResolvers();
    await page.route('**/api/focus/order', route => {
      if (route.request().postDataJSON().ids.length) return route.fulfill({ json: { tasks: committed } });
      resetting.resolve(route);
    });
    await page.route(path, route => rereading.resolve(route));
    await reset.click();
    await page.locator('#list .row').filter({ hasText: rent.text }).press('Alt+ArrowUp');
    await (await resetting.promise).fulfill({ status: 400, json: { error: 'Invalid order' } });
    const read = await rereading.promise;
    await read.fulfill({ status, json: status === 200 ? { tasks: committed } : { error: 'Service unavailable' } });

    const titles = page.locator('#list .row-title');
    if (status === 503) {
      await expect(banner(page)).toBeVisible();
      await expect(titles).toHaveText([books.text, rent.text]);
    } else {
      await expect(titles).toHaveText([rent.text, books.text]);
    }
    await expect(page.getByText("Couldn't save the new order. Try again.")).toBeVisible();
  });
}

function observeFailedFocusFrames(page) {
  return page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (args[0] === '/api/focus?limit=all' && response.status === 503) {
        requestAnimationFrame(() => console.info('Focus 503 received'));
      }
      return response;
    };
  });
}

test('an older failed Focus refresh does not replace a newer order result', async ({ page }) => {
  const task = { id: 'return-books', text: 'Return the library books', listTitle: 'Library', tier: 'placed' };
  const path = '**/api/focus?limit=all';
  await page.route(path, route => route.fulfill({ json: { tasks: [task] } }));
  await page.route('**/api/focus/order', route => route.fulfill({ json: { tasks: [{ ...task, tier: 'queue' }] } }));
  await page.goto('/focus#list');
  const reset = page.getByRole('button', { name: 'Reset' });
  await expect(reset).toBeVisible();

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(path, async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ status: 503, json: { error: 'Service unavailable' } });
  });
  await observeFailedFocusFrames(page);
  const failedFrame = page.waitForEvent('console', { predicate: message => message.text() === 'Focus 503 received' });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await started.promise;
  await reset.click();
  await expect(reset).toBeHidden();
  release.resolve();
  await failedFrame;
  await expect(page.getByText(task.text, { exact: true })).toBeVisible();
  await expect(page.locator('#empty')).toBeHidden();
});

test.describe('Offline banner on a narrow phone', () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  const topInset = 47;

  async function expectViewportCover(page) {
    const viewportFit = await page.locator('meta[name="viewport"]').evaluate(meta => {
      const directives = meta.content
        .toLowerCase()
        .split(',')
        .map(directive => directive.trim().split(/\s*=\s*/));
      return Object.fromEntries(directives)['viewport-fit'];
    });
    expect(viewportFit).toBe('cover');
  }

  test.beforeEach(async ({ page, context }) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: topInset, left: 0, right: 0, bottom: 0 } });
  });

  test('keeps Focus Refresh clear of the wrapped banner on a failed read', async ({ page }) => {
    const path = '**/api/focus?limit=all';
    await page.route(path, route => route.fulfill({ status: 503, json: { error: 'Service unavailable' } }));
    await page.goto('/focus');
    await expectViewportCover(page);
    await expect(banner(page)).toBeVisible();
    await expect(page.locator('#empty')).toContainText('Use refresh to try again.');

    const { textTop, bottom } = await banner(page).evaluate(el => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return { textTop: text.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom };
    });
    expect(textTop).toBeGreaterThan(topInset);
    const refresh = page.getByRole('button', { name: 'Refresh' });
    await expect(refresh).toHaveCSS('opacity', '1');
    expect((await refresh.boundingBox()).y).toBeGreaterThanOrEqual(bottom);
    await expect(page.getByRole('navigation', { name: 'Focus page' })).toHaveCSS('opacity', '0');

    // #243: recovery can clear the strip before the failed Focus read is retried.
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(banner(page)).toBeHidden();
    await expect(page.locator('#empty')).toContainText('Use refresh to try again.');
    await expect(refresh).toHaveCSS('opacity', '1');

    await page.unroute(path);
    await refresh.tap();
    await expect(page.locator('#empty')).not.toContainText('Use refresh to try again.');
  });

  test('keeps the Focus List controls and title in place through an outage', async ({ page, context }) => {
    const title = 'Pick up all the library books and return the ones we already finished reading';
    const tasks = [{ id: 'task-1', text: title, listTitle: 'Library', tier: 'queue' }];
    await page.route('**/api/focus?limit=all', route => route.fulfill({ json: { tasks } }));
    await page.goto('/focus#list');
    const task = page.getByText(title, { exact: true });
    await expect(task).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const refresh = page.getByRole('button', { name: 'Refresh' });
    const controls = page.getByRole('navigation', { name: 'Focus page' });
    const layout = async () => ({
      refresh: await refresh.boundingBox(),
      controls: await controls.boundingBox(),
      title: await task.boundingBox(),
    });
    const before = await layout();

    await context.setOffline(true);
    await expect(banner(page)).toBeVisible();
    await expect(refresh).toHaveCSS('opacity', '1');
    await expect(controls).toHaveCSS('opacity', '0');
    await refresh.focus();
    await expect(controls).toHaveCSS('opacity', '1');
    const offline = await layout();
    expect(offline).toEqual(before);
    expect(offline.refresh.y + offline.refresh.height).toBeLessThan(offline.title.y);

    await context.setOffline(false);
    await expect(banner(page)).toBeHidden();
    expect(await layout()).toEqual(before);
  });

  test('keeps the Quick notes banner text below a nonzero top inset', async ({ page, context }) => {
    await page.goto('/');
    await expectViewportCover(page);
    await page.locator('#mNotes').tap();
    const notes = page.locator('#quicknotes');
    await expect(notes).toBeVisible();
    const before = await notes.boundingBox();

    await context.setOffline(true);
    await expect(banner(page)).toBeVisible();
    const placement = await banner(page).evaluate(el => {
      const insetProbe = document.createElement('div');
      insetProbe.style.height = 'env(safe-area-inset-top)';
      document.body.append(insetProbe);
      const inset = insetProbe.getBoundingClientRect().height;
      insetProbe.remove();
      const text = document.createRange();
      text.selectNodeContents(el);
      return { inset, textTop: text.getBoundingClientRect().top };
    });
    expect(placement.inset).toBe(topInset);
    expect(placement.textTop).toBeGreaterThan(topInset);
    expect(await notes.boundingBox()).toEqual(before);
  });
});
