'use strict';

import { state, dom, elMap } from './state.js';
import { colorVar, lucideEl, refreshIcons, rid, toast, ago } from './util.js';
import { screenToWorld } from './viewport.js';
import { api } from './api.js';
import { select, saveData, deleteItem } from './editing.js';
import { openPalette } from './menus.js';
import { drawLines, rectOf } from './lines.js';

// Pinned comments (#181): a `comment` item with `data.anchor`, `{ id }` (drawn on
// that card's top-right corner, following it) or a free `{ x, y }` board point,
// the same end shape lines use. It shows as a round pin with a count badge in
// one layer above the cards; tapping it opens a popover listing `data.entries`
// (`{ id, author, at, text }`, newest last). Writing the first entry creates the
// pin; Reply opens the box for the next one (#182). The server merges `entries`
// by id, so replies sent at once from two devices both stay, and keeps
// `data.text`, the entries' text joined by newlines, for search and export.
// The author is a name kept per device.

export const isPin = it => it.type === 'comment' && !!it.data?.anchor;

const NAME_KEY = 'milaclone:author';
const author = () => {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch {
    return '';
  }
};
const saveAuthor = name => {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    // private mode: asked again next time
  }
};

// The world point a pin sits on: its card's top-right corner, or its own point.
function spotOf(anchor) {
  if (!anchor.id) return Number.isFinite(anchor.x) && Number.isFinite(anchor.y) ? anchor : null;
  const r = rectOf(anchor.id);
  return r && { x: r.x + r.w, y: r.y };
}

let layer = null;
const pins = new Map(); // id -> pin element, kept across redraws so focus and the popover's place survive

function pinEl(it) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pin';
  b.dataset.id = it.id;
  b.title = 'Comment';
  b.appendChild(lucideEl('message-circle'));
  const count = document.createElement('span');
  count.className = 'pin-count';
  b.appendChild(count);
  b.addEventListener('pointerdown', e => {
    if (e.button !== 0 || state.armed) return; // an armed tool places at this spot instead
    e.stopPropagation(); // not a selection box or pan
    select(it.id);
    openPin(it);
  });
  b.addEventListener('click', e => e.detail === 0 && openPin(it)); // Enter or Space
  refreshIcons(b);
  return b;
}

// (Re)places every pin on this board; lines.js calls it whenever lines redraw.
export function drawPins() {
  if (!layer || layer.parentNode !== dom.world) {
    layer = Object.assign(document.createElement('div'), { id: 'pins' });
    dom.world.appendChild(layer);
    pins.clear();
  }
  const seen = new Set();
  for (const it of state.view.items) {
    if (!isPin(it)) continue;
    const at = spotOf(it.data.anchor);
    if (!at) {
      elMap.delete(it.id); // its card is gone or hidden: not drawn, like a line
      continue;
    }
    let b = pins.get(it.id);
    if (!b) {
      b = pinEl(it);
      pins.set(it.id, b);
      layer.appendChild(b);
    }
    seen.add(it.id);
    elMap.set(it.id, b);
    b.style.left = at.x + 'px';
    b.style.top = at.y + 'px';
    b.style.background = colorVar(it.color || 'orange');
    b.classList.toggle('selected', state.selection.has(it.id));
    b.lastChild.textContent = (it.data.entries || []).length;
  }
  for (const [id, b] of pins) {
    if (seen.has(id)) continue;
    b.remove();
    pins.delete(id);
  }
  if (open?.it && !seen.has(open.it.id))
    closePin(); // trashed meanwhile
  else if (open?.it) {
    paintHead();
    if (pop.querySelector('.pp-list').children.length !== (open.it.data.entries || []).length) paintList();
  }
}

// The pins' own redraws mustn't wake lines.js's observer.
export const inPinLayer = n => !!layer && layer.contains(n);

// ---- The popover ---------------------------------------------------------------

let pop = null;
let open = null; // { it, replying } for a pin, or { draft: { anchor, at } } before its first entry

function build() {
  pop = document.createElement('div');
  pop.id = 'pinpop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Comment');
  pop.innerHTML = `
    <div class="pp-head">
      <button type="button" class="pp-color" title="Color" aria-label="Color"></button>
      <span class="pp-title">Comment</span>
      <button type="button" class="pp-btn pp-more-btn" title="More" aria-label="More" aria-expanded="false"><i data-lucide="ellipsis"></i></button>
      <button type="button" class="pp-btn pp-close" title="Close" aria-label="Close"><i data-lucide="x"></i></button>
      <div class="pp-menu" hidden><button type="button" class="pp-trash">Move to Trash</button></div>
    </div>
    <ol class="pp-list"></ol>
    <button type="button" class="pp-reply">Reply</button>
    <form class="pp-compose">
      <input class="pp-name" maxlength="60" placeholder="Your name" aria-label="Your name" />
      <textarea class="pp-text" rows="2" placeholder="Write a comment…" aria-label="Comment"></textarea>
      <button type="submit" class="pp-post" disabled>Send</button>
    </form>`;
  document.body.appendChild(pop);
  refreshIcons(pop);
  const q = s => pop.querySelector(s);
  const menu = q('.pp-menu');
  q('.pp-color').onclick = e => open?.it && openPalette(open.it, e.currentTarget, 'color');
  q('.pp-more-btn').onclick = e => {
    menu.hidden = !menu.hidden;
    e.currentTarget.setAttribute('aria-expanded', String(!menu.hidden));
  };
  q('.pp-close').onclick = closePin;
  q('.pp-reply').onclick = () => {
    open.replying = true;
    paint();
    q(author() ? '.pp-text' : '.pp-name').focus();
  };
  q('.pp-text').addEventListener('input', setSend);
  q('.pp-trash').onclick = () => {
    const it = open?.it;
    closePin();
    if (it) deleteItem(it.id);
  };
  q('.pp-compose').onsubmit = e => {
    e.preventDefault();
    post();
  };
  q('.pp-text').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) post();
  });
  // A press anywhere else closes it (the colour palette belongs to it).
  document.addEventListener(
    'pointerdown',
    e => open && !e.target.closest('#pinpop, #palette') && !pins.get(open.it?.id)?.contains(e.target) && closePin(),
    true
  );
  document.addEventListener('keydown', e => e.key === 'Escape' && open && closePin());
}

function paintHead() {
  pop.querySelector('.pp-color').style.background = colorVar(open.it.color || 'orange');
}

function entryEl(e) {
  const li = document.createElement('li');
  li.className = 'pp-entry';
  const avatar = document.createElement('span');
  avatar.className = 'pp-avatar';
  avatar.textContent = (e.author || '?').trim().charAt(0).toUpperCase() || '?';
  const body = document.createElement('div');
  const meta = document.createElement('div');
  meta.className = 'pp-meta';
  const name = document.createElement('b');
  name.textContent = e.author || 'Someone';
  const time = document.createElement('time');
  time.dateTime = new Date(e.at || 0).toISOString();
  time.textContent = ago(e.at || 0);
  meta.append(name, ' ', time);
  const text = document.createElement('p');
  text.className = 'pp-body';
  text.textContent = e.text;
  body.append(meta, text);
  li.append(avatar, body);
  return li;
}

const paintList = () => pop.querySelector('.pp-list').replaceChildren(...(open.it?.data.entries || []).map(entryEl));

// Send is off while the box is empty.
const setSend = () => (pop.querySelector('.pp-post').disabled = !pop.querySelector('.pp-text').value.trim());

function paint() {
  const it = open.it;
  const composing = !it || !!open.replying;
  pop.querySelector('.pp-head').hidden = !it;
  pop.querySelector('.pp-menu').hidden = true;
  paintList();
  pop.querySelector('.pp-reply').hidden = composing;
  pop.querySelector('.pp-compose').hidden = !composing;
  pop.querySelector('.pp-name').hidden = !!author();
  setSend();
  if (it) paintHead();
}

// Beside the pin (or where it will go), kept on screen.
function place(sx, sy) {
  const w = pop.offsetWidth,
    h = pop.offsetHeight;
  let left = sx + 20;
  if (left + w > innerWidth - 8) left = sx - w - 20;
  pop.style.left = Math.max(8, Math.min(left, innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(sy - 20, innerHeight - h - 8)) + 'px';
}

function openPin(it) {
  if (!pop) build();
  open = { it };
  pop.classList.add('open');
  paint();
  const r = pins.get(it.id)?.getBoundingClientRect();
  if (r) place(r.left + r.width / 2, r.top + r.height / 2);
}

function closePin() {
  if (!open) return;
  open = null;
  pop.classList.remove('open');
  pop.querySelector('.pp-text').value = '';
}

// The armed Pin tool: a press on a card pins to its corner, anywhere else to that
// point. Nothing is saved until the first entry is posted.
export function startPin(e) {
  e.preventDefault(); // keep the field's focus
  const card = document.elementFromPoint(e.clientX, e.clientY)?.closest('.item[data-id]');
  const p = screenToWorld(e.clientX, e.clientY);
  const anchor = card ? { id: card.dataset.id } : { x: Math.round(p.x), y: Math.round(p.y) };
  const at = spotOf(anchor);
  if (!at) return;
  if (!pop) build();
  open = { draft: { anchor, at } };
  pop.classList.add('open');
  paint();
  const r = card?.getBoundingClientRect();
  place(r ? r.right : e.clientX, r ? r.top : e.clientY);
  pop.querySelector(author() ? '.pp-text' : '.pp-name').focus();
}

async function post() {
  const area = pop.querySelector('.pp-text');
  const nameField = pop.querySelector('.pp-name');
  const text = area.value.trim();
  if (!text) return area.focus();
  const name = author() || nameField.value.trim();
  if (!name) {
    toast('Add your name first');
    return nameField.focus();
  }
  saveAuthor(name);
  const entry = { id: rid(), author: name, at: Date.now(), text };
  const current = open;
  if (current.it) {
    const entries = [...(current.it.data.entries || []), entry];
    saveData(current.it, { entries, text: entries.map(x => x.text).join('\n') });
  } else {
    const { anchor, at } = current.draft;
    let it = null;
    try {
      it = await api.create({
        canvasId: state.view.canvas.id,
        type: 'comment',
        x: Math.round(at.x),
        y: Math.round(at.y),
        w: 28,
        data: { anchor, entries: [entry], text },
      });
    } catch {
      // offline: said below
    }
    if (!it || it.error) return toast('Could not save the comment — check your connection');
    state.view.items.push(it);
    current.it = it;
    delete current.draft;
    drawLines(); // draws the new pin
    select(it.id);
  }
  area.value = '';
  current.replying = false;
  if (open === current) {
    paint();
    drawLines(); // the count badge
  }
}
