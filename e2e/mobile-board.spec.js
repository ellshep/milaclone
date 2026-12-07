'use strict';

const { test, expect } = require('@playwright/test');
const { freshCanvas, touchDrag } = require('./helpers');

// Taps the centre of an element once it's visible and holding still.
// locator.tap() and click() wait for the element to keep its box across two
// animation frames, and headless WebKit under CI load can render no frame for
// 20 s or more while the page sits idle (AU26: requestAnimationFrame silent,
// timers and the server fine), so those taps ran into the 30 s test timeout.
// Here "holding still" is the same box twice 100 ms apart, which needs no
// frame, and page.touchscreen.tap needs none either (as in the double-tap test).
async function tap(locator) {
  await expect(locator).toBeVisible();
  let box = await locator.boundingBox();
  for (let prev = null; JSON.stringify(box) !== JSON.stringify(prev);) {
    prev = box;
    await locator.page().waitForTimeout(100);
    box = await locator.boundingBox();
  }
  await locator.page().touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

// #243: the offline strip overlays Quick notes without moving its layout.
test('offline banner overlays Quick notes without moving it', async ({ page, context }) => {
  await page.goto('/');
  await tap(page.locator('#mNotes'));
  const notes = page.locator('#quicknotes');
  await expect(notes).toBeVisible();
  const before = await notes.boundingBox();

  await context.setOffline(true);
  const banner = page.locator('#offline-banner');
  await expect(banner).toBeVisible();
  const placement = await banner.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    // The banner is click-through; include it in this hit-test only to measure paint order.
    el.style.pointerEvents = 'auto';
    const foreground = document.elementFromPoint(x + width / 2, y + height / 2) === el;
    el.style.removeProperty('pointer-events');
    const insetProbe = document.createElement('div');
    insetProbe.style.height = 'env(safe-area-inset-top)';
    document.body.append(insetProbe);
    const inset = insetProbe.getBoundingClientRect().height;
    insetProbe.remove();
    const text = document.createRange();
    text.selectNodeContents(el);
    return { x, y, width, foreground, inset, textTop: text.getBoundingClientRect().top };
  });
  expect(placement).toMatchObject({ x: 0, y: 0, width: before.width, foreground: true });
  expect(placement.textTop).toBeGreaterThan(placement.inset);
  expect(await notes.boundingBox()).toEqual(before);
});

// WebKit/Safari does not synthesize dblclick from touch double-taps, so board
// open has to be driven by our own pointer double-tap detection.

test('double-tap opens a board card on mobile Safari', async ({ page }) => {
  const canvasId = await freshCanvas(page);

  const board = await page.evaluate(async canvasId => {
    const it = await (
      await fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvasId, type: 'board', x: 40, y: 160, data: { title: 'Nested' } }),
      })
    ).json();
    return { id: it.id, childId: it.data.childCanvasId };
  }, canvasId);

  // Re-enter the canvas so the new card is rendered.
  await page.goto('/#' + canvasId);
  const card = page.locator(`.item.type-board[data-id="${board.id}"]`);
  await expect(card).toBeVisible();

  const box = await card.locator('.tile').boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);

  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#' + board.childId);
  await expect(page.locator('#mheader')).toBeVisible();
});

test('mobile footer stays glued to the viewport bottom after canvas zoom', async ({ page }) => {
  await page.goto('/');
  const footer = page.locator('#mfooter');
  await expect(footer).toBeVisible();

  const probe = () =>
    page.locator('#mfooter').evaluate(el => {
      const r = el.getBoundingClientRect();
      return {
        bottom: r.bottom,
        position: getComputedStyle(el).position,
        vh: window.innerHeight,
      };
    });

  const before = await probe();
  expect(before.position).toBe('fixed');
  expect(Math.abs(before.bottom - before.vh)).toBeLessThan(2);

  // Canvas camera zoom transforms #world only and must not lift the footer.
  await page.evaluate(() => {
    document.getElementById('world').style.transform = 'translate(40px, 80px) scale(1.8)';
  });

  const after = await probe();
  expect(after.position).toBe('fixed');
  expect(Math.abs(after.bottom - after.vh)).toBeLessThan(2);
});

test('board selection footer offers color icon rename and delete', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const board = await page.evaluate(async canvasId => {
    const it = await (
      await fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvasId, type: 'board', x: 40, y: 160, data: { title: 'Phone' } }),
      })
    ).json();
    return { id: it.id };
  }, canvasId);
  await page.goto('/#' + canvasId);
  const card = page.locator(`.item.type-board[data-id="${board.id}"]`);
  await expect(card).toBeVisible();
  await tap(card.locator('.tile'));

  await expect(card.locator('.card-tools')).toHaveCount(0);
  await expect(page.locator('#mfBoard')).toBeVisible();
  await expect(page.locator('#mfNav')).toBeHidden();

  await tap(page.locator('#mfBoardRename'));
  await expect(page.locator('.item.type-board .btitle')).toBeFocused();
  await page.keyboard.type('Mobile');
  await tap(page.locator('#mfBoardDone'));
  await expect(page.locator('#mfNav')).toBeVisible();
  await expect(page.locator('.item.type-board .btitle')).toHaveValue('Mobile');

  // Wait out the board double-tap window so this re-select does not navigate in.
  await page.waitForTimeout(400);
  await tap(card.locator('.tile'));
  await expect(page.locator('#mfBoard')).toBeVisible();
  await tap(page.locator('#mfBoardMore'));
  await expect(page.locator('#mBoardSheet')).toBeVisible();
  await tap(page.locator('#mBoardSheet [data-act="delete"]'));
  await expect(page.locator('.item.type-board')).toHaveCount(0);
});

// #178: renaming a board card the footer covers pans the board until the whole card shows.
test('renaming a board card half behind the footer pans it into view', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  // A fresh board's camera puts world (0, 0) at screen (80, 60): leave 40 px of the card above the footer.
  const footerTop = await page.locator('#mfooter').evaluate(el => el.getBoundingClientRect().top);
  const board = await page.evaluate(
    async ({ canvasId, y }) =>
      (
        await fetch('/api/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ canvasId, type: 'board', x: 40, y, data: { title: 'Low' } }),
        })
      ).json(),
    { canvasId, y: footerTop - 60 - 40 }
  );
  await page.goto('/#' + canvasId);
  const card = page.locator(`.item.type-board[data-id="${board.id}"]`);
  await expect(card).toBeVisible();
  const before = await card.boundingBox();
  expect(before.y + before.height).toBeGreaterThan(footerTop); // starts half hidden
  await page.touchscreen.tap(before.x + before.width / 2, footerTop - 20);
  await expect(page.locator('#mfBoard')).toBeVisible();

  await tap(page.locator('#mfBoardRename'));
  await expect(card.locator('.btitle')).toBeFocused();
  const after = await card.boundingBox();
  const bar = await page.locator('#mfooter').boundingBox();
  expect(after.y).toBeGreaterThanOrEqual(0);
  expect(after.y + after.height).toBeLessThanOrEqual(bar.y + 0.5);
});

test('U2.3 no rubber-band or pull-to-refresh, and no iOS callout on cards (fields keep it)', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  await page.evaluate(
    canvasId =>
      fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvasId, type: 'board', x: 40, y: 160, data: { title: 'Callout' } }),
      }),
    canvasId
  );
  await page.goto('/#' + canvasId);
  await expect(page.locator('.item.type-board')).toBeVisible();
  expect(await page.locator('html').evaluate(el => getComputedStyle(el).overscrollBehaviorY)).toBe('none');
  expect(await page.locator('body').evaluate(el => getComputedStyle(el).overscrollBehaviorY)).toBe('none');
  // -webkit-touch-callout exists only in iOS WebKit (desktop builds drop it from the CSSOM),
  // so check the shipped rules; the computed value is part of the iPhone check.
  const sheet = (await (await page.request.get('/style.css')).text()).replace(/\s+/g, ' ');
  expect(sheet).toContain('#stage, .item { -webkit-touch-callout: none; }');
  expect(sheet).toContain(
    ".item input, .item textarea, .item [contenteditable='true'] { -webkit-touch-callout: default; }"
  );
});

test('Quick notes lifts the page touch lock while open, so its lists can scroll', async ({ page }) => {
  await freshCanvas(page);
  const touch = sel => page.locator(sel).evaluate(el => getComputedStyle(el).touchAction);
  expect(await touch('html')).toBe('none');
  expect(await touch('body')).toBe('none');

  await tap(page.locator('#mNotes'));
  await expect(page.locator('#quicknotes')).toBeVisible();
  expect(await touch('html')).toBe('auto');
  expect(await touch('body')).toBe('auto');
  expect(await touch('.qn-home-scroll')).toBe('pan-y');
  expect(await page.locator('.qn-home-scroll').evaluate(el => getComputedStyle(el).overflowY)).toBe('auto');

  await tap(page.locator('#qnBoards'));
  await expect(page.locator('#quicknotes')).toBeHidden();
  expect(await touch('html')).toBe('none');
  expect(await touch('body')).toBe('none');
});

// #180: Labels in the phone footer row opens the Labels sheet for the selected card.
test('the phone footer labels a selected note and a board card', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const post = body =>
    page.evaluate(
      b =>
        fetch('/api/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(b),
        }).then(r => r.json()),
      body
    );
  const note = await post({ canvasId, type: 'note', x: 40, y: 40, data: { body: 'Call the plumber' } });
  const board = await post({ canvasId, type: 'board', x: 40, y: 260, data: { title: 'Garden' } });
  await page.goto('/#' + canvasId);

  for (const [it, target, label] of [
    [note, '', 'home'],
    [board, ' .tile', 'outside'],
  ]) {
    const card = page.locator(`.item[data-id="${it.id}"]`);
    await tap(page.locator(`.item[data-id="${it.id}"]${target}`));
    await expect(page.locator('#mfBoard')).toBeVisible();
    // A board card keeps Icon and Rename; any other card offers Color, Labels and More.
    await expect(page.locator('#mfBoardIcon')).toBeVisible({ visible: it === board });
    await expect(page.locator('#mfBoardRename')).toBeVisible({ visible: it === board });

    await tap(page.locator('#mfBoardLabels'));
    await expect(page.locator('#labelDialog')).toBeVisible();
    await page.locator('#labelNew').fill(label);
    await page.locator('#labelNew').press('Enter');
    await tap(page.locator('#labelDialog').getByRole('button', { name: 'Done' }));
    await expect(page.locator('#labelDialog')).toBeHidden();
    await expect(card.locator('.label-chip')).toHaveText(label);
    await tap(page.locator('#mfBoardDone'));
    await expect(page.locator('#mfNav')).toBeVisible();
  }

  await expect
    .poll(async () => {
      const { items } = await (await page.request.get('/api/canvas/' + canvasId)).json();
      return items.map(i => [i.id, i.data.labels]);
    })
    .toEqual(
      expect.arrayContaining([
        [note.id, ['home']],
        [board.id, ['outside']],
      ])
    );
});

// #256: in a long list, the row being typed in (not the card's top) is kept above the footer.
test('a new to-do row at the footer is panned into view, not the top of the list', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const tasks = Array.from({ length: 30 }, (_, i) => ({ id: 'r' + i, text: 'Row ' + i, status: 'open' }));
  await page.evaluate(
    b =>
      fetch('/api/item', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }),
    { canvasId, type: 'todo', x: 20, y: 40, data: { title: 'Long', tasks } }
  );
  await page.goto('/#' + canvasId);
  const card = page.locator('.item.type-todo');
  await expect(card).toBeVisible();
  const footerTop = await page.locator('#mfooter').evaluate(el => el.getBoundingClientRect().top);
  // The last row that sits wholly above the footer.
  const n = await page
    .locator('.task .txt')
    .evaluateAll((fs, top) => fs.filter(f => f.getBoundingClientRect().bottom < top - 4).length - 1, footerTop);
  const row = page.locator('.task .txt').nth(n);
  const box = await row.boundingBox();
  await page.touchscreen.tap(box.x + 40, box.y + box.height / 2);
  await expect(card).toHaveClass(/editing/);
  if (!(await row.evaluate(f => f === document.activeElement)))
    await page.touchscreen.tap(box.x + 40, box.y + box.height / 2);
  await expect(row).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Enter');
  const focused = await page.evaluate(() => document.activeElement.getBoundingClientRect().toJSON());
  const bar = await page.locator('#mfooter').boundingBox();
  // Lining up the list's top (the old reveal) would leave the new row behind the footer.
  expect(focused.bottom).toBeLessThanOrEqual(bar.y + 2); // the row grows to fit its text a frame later
  expect(focused.top).toBeGreaterThanOrEqual(0);
});

// #259: the phone starts in Hand mode, where a drag on a card pans; Select draws a box.
test('Hand mode pans from a card; the footer toggle switches to Select, where a drag selects', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const mk = (x, y, name) =>
    page.evaluate(
      b =>
        fetch('/api/item', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(b),
        }).then(r => r.json()),
      { canvasId, type: 'file', x, y, data: { name } }
    );
  const a = await mk(20, 120, 'a.pdf');
  const b = await mk(20, 260, 'b.pdf');
  await page.goto('/#' + canvasId);
  const card = page.locator(`.item[data-id="${a.id}"]`);
  await expect(card).toBeVisible();
  const toggle = page.locator('#mDragMode');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  const cam = () => page.locator('#world').evaluate(w => w.style.transform);
  const before = await cam();
  const box = await card.boundingBox();
  await touchDrag(page, { x: box.x + 20, y: box.y + 20 }, { x: box.x - 40, y: box.y - 30 });
  await expect.poll(cam).not.toBe(before);
  const saved = (await (await page.request.get('/api/canvas/' + canvasId)).json()).items.find(i => i.id === a.id);
  expect([saved.x, saved.y]).toEqual([20, 120]);

  await tap(toggle);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  const boxes = [await card.boundingBox(), await page.locator(`.item[data-id="${b.id}"]`).boundingBox()];
  const right = Math.max(...boxes.map(r => r.x + r.width)) + 10;
  const bottom = Math.max(...boxes.map(r => r.y + r.height)) + 10;
  await touchDrag(page, { x: right, y: boxes[0].y - 10 }, { x: boxes[0].x - 5, y: bottom });
  await expect(page.locator('#world .item.selected')).toHaveCount(2);
});

// #260: a card moves only after a long-press, so a quick swipe from a card can't fling it.
test('a quick drag from a card never moves it; a long-press then a drag does', async ({ page }) => {
  const canvasId = await freshCanvas(page);
  const a = await page.evaluate(
    b =>
      fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      }).then(r => r.json()),
    { canvasId, type: 'file', x: 20, y: 120, data: { name: 'a.pdf' } }
  );
  await page.goto('/#' + canvasId);
  const card = page.locator(`.item[data-id="${a.id}"]`);
  await expect(card).toBeVisible();
  const where = async () => {
    const it = (await (await page.request.get('/api/canvas/' + canvasId)).json()).items[0];
    return [it.x, it.y];
  };
  await tap(page.locator('#mDragMode')); // Select: a quick drag would draw a selection box
  let box = await card.boundingBox();
  await touchDrag(page, { x: box.x + 20, y: box.y + 20 }, { x: box.x + 80, y: box.y + 100 });
  await page.waitForTimeout(300);
  expect(await where()).toEqual([20, 120]);
  expect((await card.boundingBox()).y).toBe(box.y);

  box = await card.boundingBox();
  const saved = page.waitForResponse(r => r.url().includes('/api/item') && r.request().method() === 'PATCH');
  await touchDrag(page, { x: box.x + 20, y: box.y + 20 }, { x: box.x + 60, y: box.y + 100 }, { hold: 500 });
  await saved;
  const [x, y] = await where();
  expect(x).toBeGreaterThan(40);
  expect(y).toBeGreaterThan(180);
  await expect(card).not.toHaveClass(/lifted|dragging/);
});
