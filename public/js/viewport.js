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

// The phone layout: the media query the phone chrome in style.css uses.
export const isPhoneLayout = () => !!window.matchMedia?.('(max-width: 768px)').matches;

// What the person is typing into inside `card`: the caret of a rich body, else
// the focused field. Null while nothing in the card has the focus yet.
function typingRect(card) {
  const ae = document.activeElement;
  if (!ae || !card.contains(ae)) return null;
  const ed = ae.closest('[data-rich]')?.editor;
  if (ed) {
    try {
      return ed.view.coordsAtPos(ed.state.selection.head);
    } catch {} // a position TipTap can't measure: fall back to the field
  }
  return ae.getBoundingClientRect();
}

// The board is a transformed layer the browser can't scroll, so on the phone the
// card being edited is panned into the room the keyboard, header and footer leave:
// all of it when it fits, else just the field being typed in (lining up a long
// list's top would hide the row).
// On desktop the board never moves by itself (#256). Zoom never changes.
export function revealEditing() {
  if (!isPhoneLayout()) return;
  const card = state.editingId && elMap.get(state.editingId);
  const target = card && typingRect(card);
  if (!target) return;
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
  // A card that fits is shown whole; a taller one (a long list) shows the field.
  const box = card.getBoundingClientRect();
  const fits = box.bottom - box.top <= area.bottom - area.top && box.right - box.left <= area.right - area.left;
  const { dx, dy } = revealOffset(fits ? box : target, area);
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

// Pans the board with the pointer from `e` until it lifts. A press that moves
// less than 4 px is a tap: `onTap(upEvent)` runs instead. A second finger
// (pinch) takes over the camera and ends the pan.
export function startPan(e, onTap) {
  const pan = { sx: e.clientX, sy: e.clientY, cx: state.cam.x, cy: state.cam.y, moved: false };
  state.pan = pan;
  dom.stage.classList.add('panning');
  const move = ev => {
    if (state.pinching || state.pan !== pan) return;
    const dx = ev.clientX - pan.sx,
      dy = ev.clientY - pan.sy;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    pan.moved = true;
    state.cam.x = pan.cx + dx;
    state.cam.y = pan.cy + dy;
    applyCam();
  };
  const up = ev => {
    if (state.pan === pan) state.pan = null;
    dom.stage.classList.remove('panning');
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', up);
    if (!pan.moved && ev.type === 'pointerup' && !state.pinching) onTap?.(ev);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', up);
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
  // An edit's field takes the focus after the edit starts (and a new to-do row
  // takes it after Enter): reveal it then. The keyboard's resize re-runs it (mobile.js).
  document.addEventListener('focusin', e => {
    if (state.editingId && elMap.get(state.editingId)?.contains(e.target)) revealEditing();
  });
}
