'use strict';

const { expect } = require('@playwright/test');

// Each test works inside its own freshly-created (empty) board canvas so tests
// stay independent despite sharing one server + DB.
async function freshCanvas(page) {
  await page.goto('/');
  const childId = await page.evaluate(async () => {
    const root = (await (await fetch('/api/root')).json()).rootCanvasId;
    const it = await (
      await fetch('/api/item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvasId: root, type: 'board', data: { title: 'fixture' } }),
      })
    ).json();
    return it.data.childCanvasId;
  });
  await page.goto('/#' + childId);
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#' + childId);
  return childId;
}

// arm a toolbar tool, then click the canvas to drop the new card there.
// Waits for the create round-trip and the new card, so any auto-edit has settled.
async function place(page, tool, x = 600, y = 400) {
  await page.click(`.tool[data-tool="${tool}"]`);
  const created = page.waitForResponse(r => r.url().endsWith('/api/item') && r.request().method() === 'POST');
  await page.mouse.click(x, y);
  const it = await (await created).json();
  // the response lands before createAt renders the card and enters edit mode
  await expect(page.locator(`[data-id="${it.id}"]`)).toHaveCount(1);
}

// note/todo/link/column cards drop into edit mode; click empty canvas to leave it
async function leaveEdit(page) {
  await page.mouse.click(1150, 660);
  await expect(page.locator('.item.editing')).toHaveCount(0);
}

// No key trashes a card (#255): this goes through the card's (or line's) context menu,
// which acts on the whole selection when the card is part of it.
async function trashViaMenu(target) {
  const page = target.page();
  await target.dispatchEvent('contextmenu', { button: 2 });
  await page.locator('#ctxmenu .ctx-item', { hasText: /to Trash$/ }).click();
}

// A one-finger touch drag from `from` to `to` (client px), as pointer events:
// Playwright's touchscreen only taps. `hold` waits (ms) before moving, as a
// long-press would. Events go to the element under the finger, like real ones.
async function touchDrag(page, from, to, { hold = 0, steps = 8 } = {}) {
  await page.evaluate(
    async ({ from, to, hold, steps }) => {
      // A made-up pointer can't be captured (NotFoundError); real fingers can.
      for (const m of ['setPointerCapture', 'releasePointerCapture']) {
        const real = Element.prototype[m];
        if (real.synthetic) continue;
        Element.prototype[m] = function (id) {
          if (id !== 41) return real.call(this, id);
        };
        Element.prototype[m].synthetic = true;
      }
      const pause = ms => new Promise(r => setTimeout(r, ms));
      const fire = (type, x, y) =>
        (document.elementFromPoint(x, y) || document.body).dispatchEvent(
          new PointerEvent(type, {
            pointerId: 41,
            pointerType: 'touch',
            isPrimary: true,
            clientX: x,
            clientY: y,
            button: type === 'pointermove' ? -1 : 0,
            buttons: type === 'pointerup' ? 0 : 1,
            bubbles: true,
            cancelable: true,
          })
        );
      fire('pointerdown', from.x, from.y);
      await pause(hold);
      for (let i = 1; i <= steps; i++) {
        fire('pointermove', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
        await pause(16);
      }
      fire('pointerup', to.x, to.y);
    },
    { from, to, hold, steps }
  );
}

module.exports = { freshCanvas, place, leaveEdit, trashViaMenu, touchDrag };
