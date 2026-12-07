import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import {
  applyCam,
  screenToWorld,
  saveCam,
  loadCam,
  zoomBy,
  zoomToFit,
  initViewport,
  revealOffset,
  revealEditing,
  chromeOffset,
} from '../../public/js/viewport.js';
import { state, dom, elMap } from '../../public/js/state.js';

// jsdom has no layout: give the stage a fixed 800×600 box at (10, 20).
dom.stage.getBoundingClientRect = () => ({ left: 10, top: 20, right: 810, bottom: 620, width: 800, height: 600 });

const pointer = (type, id, x, y, target = dom.stage) => {
  const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
  Object.defineProperties(e, { pointerId: { value: id }, pointerType: { value: 'touch' } });
  target.dispatchEvent(e);
};

beforeAll(() => initViewport());
beforeEach(() => {
  state.cam = { x: 0, y: 0, scale: 1 };
  state.view.canvas = { id: 'c_test' };
  localStorage.clear();
});

describe('viewport', () => {
  it('applyCam writes the transform, zoom label and saved camera', () => {
    state.cam = { x: 5, y: 6, scale: 1.5 };
    applyCam();
    expect(dom.world.style.transform).toBe('translate(5px, 6px) scale(1.5)');
    expect(dom.zoomLvl.textContent).toBe('150%');
    expect(loadCam('c_test')).toEqual({ x: 5, y: 6, scale: 1.5 });
  });

  it('loadCam defaults when nothing or garbage is stored; saveCam skips without a canvas', () => {
    expect(loadCam('c_none')).toEqual({ x: 80, y: 60, scale: 1 });
    localStorage.setItem('cam:c_bad', '{nope');
    expect(loadCam('c_bad')).toEqual({ x: 80, y: 60, scale: 1 });
    localStorage.clear();
    state.view.canvas = null;
    saveCam();
    expect(localStorage.length).toBe(0);
  });

  it('screenToWorld undoes stage offset, pan and scale', () => {
    state.cam = { x: 100, y: 50, scale: 2 };
    expect(screenToWorld(310, 220)).toEqual({ x: 100, y: 75 });
  });

  it('zoomBy keeps the stage centre fixed and clamps the scale', () => {
    zoomBy(2);
    expect(state.cam).toEqual({ x: -400, y: -300, scale: 2 });
    zoomBy(100);
    expect(state.cam.scale).toBe(2.5);
    zoomBy(0.001);
    expect(state.cam.scale).toBe(0.2);
  });

  it('zoom buttons and reset', () => {
    document.getElementById('zoomIn').click();
    expect(state.cam.scale).toBeCloseTo(1.2);
    document.getElementById('zoomOut').click();
    expect(state.cam.scale).toBeCloseTo(1);
    document.getElementById('zoomReset').click();
    expect(state.cam).toEqual({ x: 80, y: 60, scale: 1 });
  });

  it('zoomToFit frames the free cards, never past 100%, and resets on an empty board', () => {
    const box = (w, h) =>
      Object.defineProperties(document.createElement('div'), { offsetWidth: { value: w }, offsetHeight: { value: h } });
    state.view.items = [
      { id: 'a', x: 0, y: 0 },
      { id: 'b', x: 1500, y: 900 },
      { id: 'in', x: 9999, y: 9999, parentItemId: 'col' }, // column cards don't count
    ];
    elMap.set('a', box(100, 100)).set('b', box(100, 100)).set('in', box(100, 100));
    zoomToFit(); // 1600×1000 into 680×480 → width-bound at 0.425, centred vertically
    expect(state.cam.scale).toBeCloseTo(0.425);
    expect(state.cam.x).toBeCloseTo(60);
    expect(state.cam.y).toBeCloseTo(87.5);
    state.view.items = [{ id: 'a', x: 100, y: 100 }];
    zoomToFit(); // a lone card is centred at 100%
    expect(state.cam).toEqual({ scale: 1, x: 250, y: 150 });
    state.view.items = [];
    zoomToFit();
    expect(state.cam).toEqual({ x: 80, y: 60, scale: 1 });
    elMap.clear();
  });

  it('wheel pans; ctrl+wheel zooms around the pointer', () => {
    dom.stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 10, deltaY: 20, cancelable: true }));
    expect(state.cam).toMatchObject({ x: -10, y: -20 });
    state.cam = { x: 0, y: 0, scale: 1 };
    dom.stage.dispatchEvent(
      new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, clientX: 10, clientY: 20, cancelable: true })
    );
    expect(state.cam.scale).toBeGreaterThan(1);
    expect(state.cam).toMatchObject({ x: 0, y: 0 }); // pointer at stage origin stays put
  });

  it('two-finger pinch zooms and ends when a finger lifts', () => {
    pointer('pointerdown', 1, 110, 120);
    pointer('pointermove', 1, 110, 120, document); // single finger: no pinch yet
    expect(state.pinching).toBeFalsy();
    pointer('pointerdown', 2, 210, 120);
    expect(state.pinching).toBe(true);
    pointer('pointermove', 2, 310, 120, document); // fingers twice as far apart
    expect(state.cam.scale).toBeCloseTo(2);
    pointer('pointerup', 2, 310, 120, document);
    expect(state.pinching).toBe(false);
    pointer('pointermove', 9, 0, 0, document); // unknown pointer is ignored
    pointer('pointercancel', 1, 110, 120, document);
  });

  it('ignores non-touch pointers for pinch', () => {
    const e = new MouseEvent('pointerdown', { bubbles: true });
    Object.defineProperties(e, { pointerId: { value: 7 }, pointerType: { value: 'mouse' } });
    dom.stage.dispatchEvent(e);
    expect(state.pinching).toBeFalsy();
  });

  // #178: a card the iOS keyboard would cover is panned into the room left above it.
  describe('revealOffset', () => {
    const area = { left: 0, top: 100, right: 390, bottom: 400 }; // below the header, above the footer
    it('moves a card below the area up just enough to show it', () => {
      expect(revealOffset({ left: 40, top: 500, right: 200, bottom: 620 }, area)).toEqual({ dx: 0, dy: -220 });
    });
    it('leaves a card already inside the area where it is', () => {
      expect(revealOffset({ left: 40, top: 150, right: 200, bottom: 270 }, area)).toEqual({ dx: 0, dy: 0 });
    });
    it('aligns the top of a card taller than the area', () => {
      expect(revealOffset({ left: 40, top: 250, right: 200, bottom: 650 }, area)).toEqual({ dx: 0, dy: -150 });
    });
    it('moves a card above or off the side of the area down and in', () => {
      expect(revealOffset({ left: -60, top: 20, right: 100, bottom: 140 }, area)).toEqual({ dx: 60, dy: 80 });
      expect(revealOffset({ left: 300, top: 150, right: 460, bottom: 270 }, area)).toEqual({ dx: -70, dy: 0 });
    });
  });

  // #256: only the phone layout pans, and only to the field being typed in.
  describe('revealEditing', () => {
    let card, field;
    const rect = (left, top, right, bottom) => ({
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top,
    });
    const phone = on => (window.matchMedia = q => ({ matches: on && q === '(max-width: 768px)' }));
    beforeEach(() => {
      phone(true);
      card = document.createElement('div');
      field = document.createElement('textarea');
      card.appendChild(field);
      document.body.appendChild(card);
      elMap.set('e', card);
      state.editingId = 'e';
      card.getBoundingClientRect = () => rect(100, 300, 260, 2000); // a long list
    });
    afterEach(() => {
      card.remove();
      delete window.matchMedia;
      state.editingId = null;
      elMap.clear();
    });

    it('pans just enough to show the focused field, not the top of a tall card', () => {
      field.getBoundingClientRect = () => rect(100, 700, 260, 724);
      field.focus();
      state.cam = { x: 5, y: 6, scale: 1.5 };
      revealEditing(); // stage is 800×600 at (10, 20): bottom edge 620
      expect(state.cam).toEqual({ x: 5, y: 6 - 104, scale: 1.5 });
      field.getBoundingClientRect = () => rect(100, 300, 260, 324);
      revealEditing();
      expect(state.cam.y).toBe(-98);
    });

    it('shows a card that fits whole, as when renaming a board half behind the footer', () => {
      card.getBoundingClientRect = () => rect(100, 560, 260, 700);
      field.getBoundingClientRect = () => rect(100, 570, 260, 590);
      state.cam = { x: 0, y: 0, scale: 1 };
      field.focus();
      expect(state.cam.y).toBe(620 - 700);
    });

    it('does nothing on desktop, or before a field in the card has the focus', () => {
      field.getBoundingClientRect = () => rect(100, 700, 260, 724);
      state.cam = { x: 0, y: 0, scale: 1 };
      revealEditing(); // nothing focused yet
      phone(false);
      field.focus();
      revealEditing();
      expect(state.cam).toEqual({ x: 0, y: 0, scale: 1 });
    });

    it('follows the caret of a rich body, falling back to the field if TipTap cannot measure it', () => {
      const rich = document.createElement('div');
      rich.setAttribute('data-rich', '');
      rich.tabIndex = 0;
      card.appendChild(rich);
      rich.getBoundingClientRect = () => rect(100, 650, 260, 900);
      let head = 7;
      rich.editor = {
        state: { selection: { head: 7 } },
        view: {
          coordsAtPos: pos => {
            if (pos !== head) throw new Error('no such position');
            return rect(120, 640, 121, 660);
          },
        },
      };
      rich.focus();
      state.cam = { x: 0, y: 0, scale: 1 };
      revealEditing();
      expect(state.cam.y).toBe(620 - 660);
      head = 0;
      state.cam.y = 0;
      revealEditing(); // brings the whole field in instead
      expect(state.cam.y).toBe(620 - 900);
    });

    it('runs when a field in the card being edited takes the focus', () => {
      field.getBoundingClientRect = () => rect(100, 700, 260, 724);
      state.cam = { x: 0, y: 0, scale: 1 };
      field.focus(); // focusin, wired by initViewport
      expect(state.cam.y).toBe(-104);
    });

    it('keeps the field between the phone header and the footer lifted over the keyboard', () => {
      field.getBoundingClientRect = () => rect(100, 500, 260, 540);
      const box = (id, top, bottom) =>
        (document.getElementById(id).getBoundingClientRect = () => ({ top, bottom, height: bottom - top }));
      box('mheader', 0, 110);
      box('mfooter', 422, 508); // an 86 px tray resting on the keyboard's bar, whose top is at 508
      window.visualViewport = { offsetLeft: 0, offsetTop: 0, width: 390, height: 508 };
      state.cam = { x: 0, y: 0, scale: 1 };
      field.focus();
      expect(state.cam.y).toBe(422 - 540);
      delete window.visualViewport;
      delete document.getElementById('mheader').getBoundingClientRect;
      delete document.getElementById('mfooter').getBoundingClientRect;
    });
  });

  // #179: the phone footer sits wholly above the keyboard and iOS's accessory bar.
  // On iOS the visual viewport already ends at the top of that up/down/check bar
  // (the bar is part of the keyboard), so the footer goes exactly there: an extra
  // lift on top left it floating about 75 px above the bar on an iPhone.
  describe('chromeOffset', () => {
    it('leaves the chrome alone with no keyboard and no zoom', () => {
      expect(chromeOffset(844, { scale: 1, height: 844, offsetTop: 0, offsetLeft: 0 })).toBeNull();
    });
    it('puts the footer bottom on the top of the keyboard bar when only the height shrank', () => {
      // 844 px layout, visual viewport down to 508: the footer's bottom moves from 844 to 508.
      expect(chromeOffset(844, { scale: 1, height: 508, offsetTop: 0, offsetLeft: 0 })).toEqual({
        inv: 1,
        tx: 0,
        tyTop: 0,
        tyBottom: -336,
        keyboard: true,
      });
    });
    it('follows a scrolled visual viewport with the keyboard up', () => {
      // Visible 120..628 of the layout: the footer's bottom lands at 628, 216 above 844.
      const pin = chromeOffset(844, { scale: 1, height: 508, offsetTop: 120, offsetLeft: 0 });
      expect(pin.tyTop).toBe(120);
      expect(pin.tyBottom).toBe(-216);
    });
    it('keeps the pinch-zoom placement: glued to the visible edges', () => {
      // 2× pinch: the visible part is half the layout, shifted 100 right and 200 down.
      expect(chromeOffset(844, { scale: 2, height: 422, offsetTop: 200, offsetLeft: 100 })).toEqual({
        inv: 0.5,
        tx: 100,
        tyTop: 200,
        tyBottom: -222,
        keyboard: false,
      });
    });
  });
});
