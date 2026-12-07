'use strict';

import { state, dom } from './state.js';
import { toast } from './util.js';
import { addFiles } from './capture.js';
import { screenToWorld, startPan, isPhoneLayout } from './viewport.js';
import { createAt, defaultsFor } from './create.js';
import { deselect, selectIds } from './editing.js';
import { elMap } from './state.js';
import { startLine } from './lines.js';
import { startPin } from './pins.js';
import { pickTemplate } from './templates.js';

// Toolbar arming, canvas panning + placing new cards, the Hand / Select drag
// mode, and file/image uploads.

// Hand: a plain drag anywhere on the board pans it, even one that starts on a
// card (drag.js), and a tap still selects. Select: a drag on empty canvas draws
// a selection box and a drag on a card moves it. Space-drag, middle-drag and
// a pinch always pan. Starts as Select on desktop and Hand on the phone; not saved.
export function setDragMode(mode) {
  state.dragMode = mode;
  dom.stage.classList.toggle('hand-mode', mode === 'hand');
  for (const b of document.querySelectorAll('[data-drag-mode]')) {
    b.classList.toggle('active', b.dataset.dragMode === mode);
    b.setAttribute('aria-pressed', String(b.dataset.dragMode === mode));
  }
  const phone = document.getElementById('mDragMode');
  if (phone) {
    phone.setAttribute('aria-pressed', String(mode === 'hand'));
    phone.setAttribute(
      'aria-label',
      mode === 'hand' ? 'Hand: dragging moves around the board' : 'Select: dragging selects cards'
    );
  }
}

export function arm(tool, btn) {
  disarm();
  state.armed = tool;
  dom.stage.classList.add('armed');
  btn.classList.add('armed');
  const hint = {
    line: 'Drag from a card or point to another',
    template: 'Tap where the copy should go',
    pin: 'Tap a card or a spot to pin a comment',
  };
  toast(hint[tool] || 'Tap the canvas to place your ' + tool);
}

export function disarm() {
  state.armed = null;
  dom.stage.classList.remove('armed');
  document.querySelectorAll('.tool.armed, .mtool.armed').forEach(b => b.classList.remove('armed'));
}

// A line is boxed by its stroke, not its bounding box (a long diagonal's box is
// mostly empty canvas): screen points sampled along it, or null for a card.
function linePoints(el) {
  const ln = el instanceof SVGElement && el.querySelector('.line-stroke');
  if (!ln) return null;
  const m = ln.getScreenCTM();
  const [a, b] = [
    ['x1', 'y1'],
    ['x2', 'y2'],
  ].map(([x, y]) => new DOMPoint(+ln.getAttribute(x), +ln.getAttribute(y)).matrixTransform(m));
  return Array.from({ length: 17 }, (_, i) => ({ x: a.x + ((b.x - a.x) * i) / 16, y: a.y + ((b.y - a.y) * i) / 16 }));
}

// Selection box: every free card it touches is selected (shift adds to the
// current selection). The selection updates live while dragging. Card rects are
// measured once (nothing moves mid-box), and the stage captures the pointer so a
// release outside the window still ends the box.
export function startMarquee(e) {
  const base = e.shiftKey ? [...state.selection] : [];
  if (!e.shiftKey) deselect();
  const box = document.createElement('div');
  box.className = 'marquee';
  dom.stage.appendChild(box);
  const sr = dom.stage.getBoundingClientRect();
  const cards = state.view.items
    .filter(i => !i.parentItemId && elMap.get(i.id))
    .map(i => ({ id: i.id, r: elMap.get(i.id).getBoundingClientRect(), pts: linePoints(elMap.get(i.id)) }));
  const sx = e.clientX,
    sy = e.clientY;
  let moved = false;
  let lastHit = '';
  dom.stage.setPointerCapture(e.pointerId);
  const move = ev => {
    const l = Math.min(sx, ev.clientX),
      t = Math.min(sy, ev.clientY),
      r = Math.max(sx, ev.clientX),
      b = Math.max(sy, ev.clientY);
    if (state.pinching) return end(); // a second finger: the pinch takes over
    if (!moved && r - l < 3 && b - t < 3) return;
    moved = true;
    Object.assign(box.style, {
      left: l - sr.left + 'px',
      top: t - sr.top + 'px',
      width: r - l + 'px',
      height: b - t + 'px',
    });
    const hit = cards
      .filter(c =>
        c.pts
          ? c.pts.some(p => p.x > l && p.x < r && p.y > t && p.y < b)
          : c.r.left < r && c.r.right > l && c.r.top < b && c.r.bottom > t
      )
      .map(c => c.id);
    const key = hit.join(',');
    if (key !== lastHit) {
      lastHit = key;
      selectIds([...new Set([...base, ...hit])]);
    }
  };
  const end = () => {
    box.remove();
    dom.stage.removeEventListener('pointermove', move);
    dom.stage.removeEventListener('pointerup', end);
    dom.stage.removeEventListener('pointercancel', end);
  };
  dom.stage.addEventListener('pointermove', move);
  dom.stage.addEventListener('pointerup', end);
  dom.stage.addEventListener('pointercancel', end);
}

// Wire up the rail buttons, canvas pan/place, and the upload inputs. Called once at boot.
export function initTools() {
  document.querySelectorAll('#railCreate .tool').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.tool;
      if (state.armed === t) {
        disarm();
        return;
      }
      arm(t, btn);
    });
  });

  dom.stage.addEventListener('pointerdown', e => {
    if (e.button !== 0 && e.button !== 1) return;
    if (state.pinching) return;
    if (state.armed) {
      const w = screenToWorld(e.clientX, e.clientY);
      const t = state.armed;
      disarm();
      if (t === 'line') return e.button === 0 && startLine(e);
      if (t === 'pin') return e.button === 0 && startPin(e);
      if (t === 'template') return pickTemplate(w);
      if (t === 'image') {
        state.pendingImageWorld = w;
        dom.fileInput.click();
      } else if (t === 'upload') {
        state.pendingUploadWorld = w;
        dom.uploadInput.click();
      } else createAt(t, w.x - defaultsFor(t).w / 2, w.y - 20);
      return;
    }
    // In Select mode a left-drag (or one finger) on empty canvas draws a
    // selection box; Hand mode, space-drag and middle-drag pan (decision D2).
    if (e.button === 0 && !state.spaceDown && state.dragMode === 'select') {
      startMarquee(e);
      return;
    }
    e.preventDefault(); // middle-click autoscroll
    deselect();
    startPan(e);
  });

  setDragMode(isPhoneLayout() ? 'hand' : 'select');
  for (const b of document.querySelectorAll('[data-drag-mode]')) {
    b.addEventListener('click', () => setDragMode(b.dataset.dragMode));
  }

  // Picked files land where the tool was clicked (several at once lay out in a grid).
  const onPicked = (input, key) =>
    input.addEventListener('change', () => {
      const files = [...input.files];
      input.value = '';
      const at = state[key] || undefined;
      state[key] = null;
      if (files.length) addFiles(files, at);
    });
  onPicked(dom.fileInput, 'pendingImageWorld');
  onPicked(dom.uploadInput, 'pendingUploadWorld');
}
