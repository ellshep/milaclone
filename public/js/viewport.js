'use strict';

import { state, dom, elMap } from './state.js';

// Camera / pan / zoom for the infinite canvas, plus screen<->world mapping.

export function applyCam() {
  dom.world.style.transform = `translate(${state.cam.x}px, ${state.cam.y}px) scale(${state.cam.scale})`;
  dom.zoomLvl.textContent = Math.round(state.cam.scale * 100) + '%';
  saveCam();
}

export function screenToWorld(clientX, clientY) {
  const r = dom.stage.getBoundingClientRect();
  return {
    x: (clientX - r.left - state.cam.x) / state.cam.scale,
    y: (clientY - r.top - state.cam.y) / state.cam.scale,
  };
}

export function saveCam() {
  if (state.view.canvas) localStorage.setItem('cam:' + state.view.canvas.id, JSON.stringify(state.cam));
}

export function loadCam(id) {
  try {
    const c = JSON.parse(localStorage.getItem('cam:' + id));
    if (c && c.scale) return c;
  } catch {}
  return { x: 80, y: 60, scale: 1 };
}

export function zoomBy(factor) {
  const r = dom.stage.getBoundingClientRect();
  const px = r.width / 2,
    py = r.height / 2;
  const wx = (px - state.cam.x) / state.cam.scale,
    wy = (py - state.cam.y) / state.cam.scale;
  state.cam.scale = Math.max(0.2, Math.min(2.5, state.cam.scale * factor));
  state.cam.x = px - wx * state.cam.scale;
  state.cam.y = py - wy * state.cam.scale;
  applyCam();
}

export function resetZoom() {
  state.cam = { x: 80, y: 60, scale: 1 };
  applyCam();
}

// Frames every free card on the board (never magnifying past 100%).
export function zoomToFit() {
  const boxes = state.view.items
    .filter(i => !i.parentItemId && i.type !== 'line' && elMap.get(i.id))
    .map(i => {
      const el = elMap.get(i.id);
      return [i.x, i.y, i.x + el.offsetWidth, i.y + el.offsetHeight];
    });
  if (!boxes.length) return resetZoom();
  const l = Math.min(...boxes.map(b => b[0])),
    t = Math.min(...boxes.map(b => b[1])),
    w = Math.max(...boxes.map(b => b[2])) - l,
    h = Math.max(...boxes.map(b => b[3])) - t;
  const r = dom.stage.getBoundingClientRect();
  const pad = 60;
  const scale = Math.max(0.2, Math.min(1, (r.width - 2 * pad) / w, (r.height - 2 * pad) / h));
  state.cam = { scale, x: (r.width - w * scale) / 2 - l * scale, y: (r.height - h * scale) / 2 - t * scale };
  applyCam();
}

// The smallest shift that brings [lo, hi] inside [min, max]; a span longer than
// the room lines up its start instead.
function fit(lo, hi, min, max) {
  if (hi - lo > max - min || lo < min) return min - lo;
  return hi > max ? max - hi : 0;
}

// How far to pan (screen px) so the `card` box sits wholly inside the `area` box.
export function revealOffset(card, area) {
  return {
    dx: fit(card.left, card.right, area.left, area.right),
    dy: fit(card.top, card.bottom, area.top, area.bottom),
  };
}

// The board is a transformed layer the browser can't scroll, so a card being
// edited behind the phone keyboard, header or footer is panned into the room
// they leave. Zoom never changes.
export function revealEditing() {
  const card = state.editingId && elMap.get(state.editingId);
  if (!card) return;
  const s = dom.stage.getBoundingClientRect();
  const vv = window.visualViewport;
  const area = vv
    ? {
        left: Math.max(s.left, vv.offsetLeft),
        top: Math.max(s.top, vv.offsetTop),
        right: Math.min(s.right, vv.offsetLeft + vv.width),
        bottom: Math.min(s.bottom, vv.offsetTop + vv.height),
      }
    : { left: s.left, top: s.top, right: s.right, bottom: s.bottom };
  // Hidden chrome measures 0 tall; the footer is measured after mobile.js lifted it.
  const header = document.getElementById('mheader')?.getBoundingClientRect();
  const footer = document.getElementById('mfooter')?.getBoundingClientRect();
  if (header?.height) area.top = Math.max(area.top, header.bottom);
  if (footer?.height) area.bottom = Math.min(area.bottom, footer.top);
  const { dx, dy } = revealOffset(card.getBoundingClientRect(), area);
  if (!dx && !dy) return;
  state.cam.x += dx;
  state.cam.y += dy;
  applyCam();
}

// The visual viewport this much (CSS px) shorter than the layout means the
// on-screen keyboard is up; smaller differences are browser bars.
const KEYBOARD_MIN = 100;

// Where the phone header and footer go to stay on the visible screen: null
// while the visual viewport fills the layout (leave the CSS alone), otherwise
// the shifts and the 1/scale that undoes a page pinch-zoom. The footer's bottom
// goes to the visual viewport's bottom and no higher: on iOS that edge is
// already the top of the floating up/down/check bar, which counts as part of
// the keyboard (#179's fixed extra gap counted the bar twice).
export function chromeOffset(layoutHeight, vv) {
  const scale = vv.scale || 1;
  const keyboard = layoutHeight - vv.height * scale > KEYBOARD_MIN;
  if (scale === 1 && !vv.offsetTop && !vv.offsetLeft && !keyboard) return null;
  return {
    inv: 1 / scale,
    tx: vv.offsetLeft,
    tyTop: vv.offsetTop,
    tyBottom: vv.offsetTop + vv.height - layoutHeight,
    keyboard,
  };
}

// Two-finger pinch zoom for touch screens. Keeps the world point under the
// initial pinch midpoint anchored to the moving midpoint, so it also pans.
function initPinch() {
  const pts = new Map();
  let start = null;
  dom.stage.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      state.pinching = true;
      state.pan = null;
      dom.stage.classList.remove('panning');
      const [a, b] = [...pts.values()];
      start = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
        cam: { ...state.cam },
      };
    }
  });
  document.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!state.pinching || pts.size !== 2 || !start) return;
    const [a, b] = [...pts.values()];
    const r = dom.stage.getBoundingClientRect();
    const scale = Math.max(0.2, Math.min(2.5, start.cam.scale * (Math.hypot(a.x - b.x, a.y - b.y) / start.dist)));
    const wx = (start.cx - r.left - start.cam.x) / start.cam.scale;
    const wy = (start.cy - r.top - start.cam.y) / start.cam.scale;
    state.cam.scale = scale;
    state.cam.x = (a.x + b.x) / 2 - r.left - wx * scale;
    state.cam.y = (a.y + b.y) / 2 - r.top - wy * scale;
    applyCam();
  });
  const drop = e => {
    pts.delete(e.pointerId);
    if (pts.size < 2) {
      state.pinching = false;
      start = null;
    }
  };
  document.addEventListener('pointerup', drop);
  document.addEventListener('pointercancel', drop);
}

// Wire up the zoom controls and wheel handler. Called once at boot.
export function initViewport() {
  document.getElementById('zoomIn').onclick = () => zoomBy(1.2);
  document.getElementById('zoomOut').onclick = () => zoomBy(1 / 1.2);
  document.getElementById('zoomReset').onclick = resetZoom;

  dom.stage.addEventListener(
    'wheel',
    e => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = dom.stage.getBoundingClientRect();
        const px = e.clientX - r.left,
          py = e.clientY - r.top;
        const wx = (px - state.cam.x) / state.cam.scale,
          wy = (py - state.cam.y) / state.cam.scale;
        const factor = Math.exp(-e.deltaY * 0.0015);
        state.cam.scale = Math.max(0.2, Math.min(2.5, state.cam.scale * factor));
        state.cam.x = px - wx * state.cam.scale;
        state.cam.y = py - wy * state.cam.scale;
      } else {
        state.cam.x -= e.deltaX;
        state.cam.y -= e.deltaY;
      }
      applyCam();
    },
    { passive: false }
  );

  initPinch();
}
