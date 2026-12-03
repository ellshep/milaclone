'use strict';

import { state, dom, elMap } from './state.js';
import {
  colorVar,
  lucideEl,
  refreshIcons,
  autoGrow,
  isLocked,
  docToDom,
  isEmptyDoc,
  hexColor,
  wordLabel,
  toast,
} from './util.js';
import { enterEdit, exitEdit, saveData, deleteItem } from './editing.js';
import { openPalette, openCtx } from './menus.js';
import { updateSelectionChrome } from './boardchrome.js';
import { onItemPointerDown, startResize } from './drag.js';
import { openCanvas } from './nav.js';
import { api } from './api.js';
import { updateMobileChrome } from './mobile.js';
import { openDocument } from './document.js';
import { drawLines } from './lines.js';
import { isPin } from './pins.js';
import { labelChips, applyFilter } from './labels.js';
import { buildAgent } from './agentcard.js';
import { buildBoard, buildShortcut } from './boardcard.js';
import { buildTodo } from './todocard.js';
import { buildTable } from './tablecard.js';
import { buildSketch } from './sketchcard.js';
import { buildLink, buildImage, buildFile } from './mediacards.js';

// Rendering of the canvas: it owns the DOM for items, and other modules ask it
// to (re)render when data changes. It builds the card frame and the note,
// comment, swatch, document and column cards; the other types have their own
// *card(s).js module, handed makeField (and richField) from here.

function childrenOf(id) {
  return state.view.items.filter(it => it.parentItemId === id).sort((a, b) => (a.y || 0) - (b.y || 0));
}

// Re-rendering a card mid-edit would orphan its TipTap editor: finish the edit first.
const leaveRichEdit = el => el && el.querySelector('[data-rich]') && el.dataset.id === state.editingId && exitEdit();

export function render() {
  leaveRichEdit(elMap.get(state.editingId));
  dom.world.innerHTML = '';
  elMap.clear();
  const free = state.view.items.filter(it => !it.parentItemId);
  for (const it of free) {
    if (it.type === 'line' || isPin(it)) continue; // drawn by lines.js and pins.js
    const el = renderItem(it);
    dom.world.appendChild(el);
    elMap.set(it.id, el);
  }
  applyFilter(); // and redraws the lines, whose ends may have just hidden
  dom.hint.style.display = state.view.items.length ? 'none' : 'block';
  refreshIcons(dom.world);
}

export function renderCrumbs() {
  dom.crumbs.innerHTML = '';
  state.view.breadcrumb.forEach((c, i) => {
    if (i > 0) {
      const s = document.createElement('span');
      s.className = 'sep';
      s.textContent = '/';
      dom.crumbs.appendChild(s);
    }
    const b = document.createElement('button');
    b.className = 'crumb' + (i === state.view.breadcrumb.length - 1 ? ' current' : '');
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.style.background = colorVar(
      state.view.canvas && c.id === state.view.canvas.id ? state.view.canvas.color : 'slate'
    );
    b.appendChild(chip);
    const t = document.createElement('span');
    t.textContent = c.title;
    b.appendChild(t);
    if (i !== state.view.breadcrumb.length - 1) b.onclick = () => openCanvas(c.id);
    else b.onclick = () => renameBoard(b);
    dom.crumbs.appendChild(b);
  });
}

// Clicking the current board's name in the header edits it in place: Enter or
// blur saves, Escape cancels. Only this crumb is swapped (not the whole bar), so
// a click on another crumb that blurs the field still lands; if we navigated
// away meanwhile, the input is already detached and the swap is a no-op.
function renameBoard(b) {
  const canvas = state.view.canvas;
  const crumb = state.view.breadcrumb.at(-1);
  const input = document.createElement('input');
  input.className = 'crumb-input';
  input.value = canvas.title || '';
  input.setAttribute('aria-label', 'Board name');
  b.replaceWith(input);
  input.focus();
  input.select();
  let cancel = false;
  input.onkeydown = e => {
    if (e.key === 'Escape') cancel = true;
    if (e.key === 'Enter' || e.key === 'Escape') input.blur();
  };
  input.onblur = async () => {
    const title = input.value.trim();
    input.replaceWith(b);
    if (cancel || !title || title === canvas.title) return;
    const old = canvas.title;
    canvas.title = crumb.title = b.lastChild.textContent = title;
    if (!(await api.patchCanvas(canvas.id, { title }))) canvas.title = crumb.title = b.lastChild.textContent = old;
    if (state.view.canvas === canvas) updateMobileChrome();
  };
}

function makeField(tag, cls, value, placeholder) {
  const f = document.createElement(tag === 'area' ? 'textarea' : 'input');
  if (tag === 'area') f.rows = 1;
  f.className = cls;
  f.value = value || '';
  f.placeholder = placeholder || '';
  f.setAttribute('data-edit', '');
  f.readOnly = true;
  f.tabIndex = -1;
  if (tag === 'area') {
    f.addEventListener('input', () => autoGrow(f));
  }
  return f;
}

const ACCENTED = new Set(['note', 'todo', 'comment', 'column', 'table', 'document']);

function renderItem(it) {
  const el = document.createElement('div');
  el.className = 'item type-' + it.type;
  el.dataset.id = it.id;
  if (state.selection.has(it.id)) el.classList.add('selected');
  if (isLocked(it)) el.classList.add('locked');
  if (!it.parentItemId) {
    el.style.left = it.x + 'px';
    el.style.top = it.y + 'px';
    el.style.width = (it.w || 240) + 'px';
    el.style.zIndex = it.z ?? 1; // may be negative after Send to Back
  } else {
    el.classList.add('in-column');
  }

  if (it.type === 'note') buildNote(el, it);
  else if (it.type === 'todo') buildTodo(el, it, makeField);
  else if (it.type === 'link') buildLink(el, it, makeField, richField);
  else if (it.type === 'image') buildImage(el, it, makeField);
  else if (it.type === 'file') buildFile(el, it);
  else if (it.type === 'comment') buildComment(el, it);
  else if (it.type === 'board') buildBoard(el, it, makeField);
  else if (it.type === 'column') buildColumn(el, it);
  else if (it.type === 'swatch') buildSwatch(el, it);
  else if (it.type === 'table') buildTable(el, it, makeField);
  else if (it.type === 'document') buildDocument(el, it);
  else if (it.type === 'sketch') buildSketch(el, it);
  else if (it.type === 'shortcut') buildShortcut(el, it);
  else if (it.type === 'agent') buildAgent(el, it, { field: makeField, save: patch => saveData(it, patch) });

  // A chosen colour shows as a stripe down the card's left edge.
  if (it.color && ACCENTED.has(it.type)) {
    const a = Object.assign(document.createElement('div'), { className: 'accent' });
    a.style.background = colorVar(it.color);
    el.appendChild(a);
  }

  const chips = labelChips(it);
  if (chips) (el.querySelector('.col-head') || el).appendChild(chips);

  // Boards use the rail / mobile footer for color·icon·rename·delete.
  // Other cards keep the floating properties badge.
  if (it.type !== 'board') {
    const tools = document.createElement('div');
    tools.className = 'card-tools';
    const colorBtn = document.createElement('div');
    colorBtn.className = 'swatch';
    colorBtn.style.background = colorVar(it.color || 'slate');
    colorBtn.title = 'Color';
    colorBtn.setAttribute('data-nodrag', '');
    colorBtn.onclick = e => {
      e.stopPropagation();
      openPalette(it, colorBtn, 'color');
    };
    const delBtn = document.createElement('button');
    delBtn.setAttribute('data-nodrag', '');
    delBtn.appendChild(lucideEl('trash-2'));
    delBtn.title = 'Delete';
    delBtn.onclick = e => {
      e.stopPropagation();
      deleteItem(it.id);
    };
    if (it.type !== 'shortcut') tools.appendChild(colorBtn); // a shortcut wears its board's colour
    tools.appendChild(delBtn);
    if (isLocked(it)) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'lock-badge';
      lockBadge.appendChild(lucideEl('lock'));
      lockBadge.title = 'Position locked';
      tools.appendChild(lockBadge);
    }
    el.appendChild(tools);
  } else if (isLocked(it)) {
    const lockBadge = document.createElement('span');
    lockBadge.className = 'lock-badge board-lock';
    lockBadge.appendChild(lucideEl('lock'));
    lockBadge.title = 'Position locked';
    el.appendChild(lockBadge);
  }

  if (!it.parentItemId && !isLocked(it)) {
    const rz = document.createElement('div');
    rz.className = 'resize';
    rz.setAttribute('data-nodrag', '');
    rz.addEventListener('pointerdown', e => startResize(e, it, el));
    el.appendChild(rz);
  }

  el.addEventListener('pointerdown', e => onItemPointerDown(e, it, el));
  el.addEventListener('contextmenu', e => openCtx(e, it));
  return el;
}

function buildNote(el, it) {
  el.classList.add('note');
  el.appendChild(richField('nbody', it, 'Write a note…'));
}

// A note/comment/link body: the static render of data.doc; editing the card swaps
// in TipTap (rich.js).
function richField(cls, it, placeholder) {
  const f = document.createElement('div');
  f.className = cls + ' rich';
  f.dataset.edit = '';
  f.dataset.rich = '';
  f.dataset.placeholder = placeholder;
  f.tabIndex = -1;
  f.toggleAttribute('data-empty', isEmptyDoc(it.data.doc));
  f.appendChild(docToDom(it.data.doc));
  return f;
}

function buildComment(el, it) {
  el.classList.add('comment');
  const mark = document.createElement('div');
  mark.className = 'cmark';
  mark.appendChild(lucideEl('message-circle'));
  el.appendChild(mark);
  el.appendChild(richField('cbody', it, 'Add a comment…'));
}

// A colour chip plus its hex; clicking the chip copies the hex.
function buildSwatch(el, it) {
  el.classList.add('swatch-card');
  let color = hexColor(it.data.hex) || '#888888'; // never raw CSS from the API (e.g. url())
  const chip = document.createElement('div');
  chip.className = 'sw-chip';
  chip.style.background = color;
  chip.title = 'Copy ' + color;
  chip.setAttribute('data-nodrag', ''); // a click copies; the card drags by its label
  chip.addEventListener('click', () => {
    (navigator.clipboard ? navigator.clipboard.writeText(color) : Promise.reject()).then(
      () => toast('Copied ' + color),
      () => toast('Could not copy')
    );
  });
  const hex = makeField('input', 'sw-hex', color, '#000000');
  hex.addEventListener('change', () => {
    const h = hexColor(hex.value);
    hex.value = h || color; // an invalid code reverts
    if (!h) return;
    color = h;
    saveData(it, { hex: h, text: h });
    chip.style.background = h;
    chip.title = 'Copy ' + h;
  });
  el.appendChild(chip);
  el.appendChild(hex);
}

// A long-form card: the canvas shows title, snippet and word count; double-click
// (or Open) edits it full screen in document.js.
function buildDocument(el, it) {
  el.classList.add('document');
  const head = document.createElement('div');
  head.className = 'doc-head';
  head.appendChild(lucideEl('file-text'));
  const title = makeField('input', 'dtitle', it.data.title, 'Untitled document');
  title.addEventListener('input', () => saveData(it, { title: title.value }));
  head.appendChild(title);
  el.appendChild(head);
  const snip = document.createElement('div');
  snip.className = 'dsnip';
  snip.textContent = String(it.data.text || '').slice(0, 280);
  el.appendChild(snip);
  const foot = document.createElement('div');
  foot.className = 'dfoot';
  foot.textContent = wordLabel(it.data.text);
  const open = document.createElement('button');
  open.className = 'dopen';
  open.setAttribute('data-nodrag', '');
  open.textContent = 'Open';
  open.onclick = e => {
    e.stopPropagation();
    openDocument(it);
  };
  foot.appendChild(open);
  el.appendChild(foot);
  el.addEventListener('dblclick', e => {
    if (el.classList.contains('editing') && e.target.closest('[data-edit]')) return;
    openDocument(it);
  });
}

function buildColumn(el, it) {
  el.classList.add('column');
  const head = document.createElement('div');
  head.className = 'col-head';
  const chip = document.createElement('div');
  chip.className = 'col-chip';
  chip.style.background = colorVar(it.color || 'slate');
  const title = makeField('input', 'col-title', it.data.title, 'Column');
  title.addEventListener('input', () => saveData(it, { title: title.value }));
  head.appendChild(chip);
  head.appendChild(title);
  // Collapse to just the header (saved on the column); the count shows either way.
  const kids = childrenOf(it.id);
  const count = document.createElement('span');
  count.className = 'col-count';
  count.textContent = kids.length;
  count.title = kids.length + (kids.length === 1 ? ' card' : ' cards');
  head.appendChild(count);
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'col-fold';
  fold.setAttribute('data-nodrag', '');
  fold.setAttribute('aria-expanded', String(!it.data.collapsed));
  fold.title = it.data.collapsed ? 'Expand column' : 'Collapse column';
  fold.appendChild(lucideEl('chevron-down'));
  fold.onclick = e => {
    e.stopPropagation();
    saveData(it, { collapsed: !it.data.collapsed });
    refreshItem(it);
  };
  head.appendChild(fold);
  el.classList.toggle('collapsed', !!it.data.collapsed);
  el.appendChild(head);
  const body = document.createElement('div');
  body.className = 'col-body';
  body.dataset.colbody = it.id;
  el.appendChild(body);
  if (!kids.length) {
    const e = document.createElement('div');
    e.className = 'col-empty';
    e.textContent = 'Drag cards here';
    body.appendChild(e);
  }
  for (const k of kids) {
    const ke = renderItem(k);
    body.appendChild(ke);
    elMap.set(k.id, ke);
  }
}

export function refreshItem(it) {
  if (it.type === 'line' || isPin(it)) return drawLines();
  const old = elMap.get(it.id);
  if (!old) return;
  leaveRichEdit(old);
  const fresh = renderItem(it);
  old.replaceWith(fresh);
  elMap.set(it.id, fresh);
  refreshIcons(fresh);
  if (state.editingId === it.id) {
    // Still mid-edit (a recolour, say): the fresh card must be editable too.
    state.editingId = null;
    enterEdit(fresh);
  }
  if (it.type === 'column') {
    for (const k of childrenOf(it.id)) {
      const ke = fresh.querySelector(`[data-id="${k.id}"]`);
      if (ke) elMap.set(k.id, ke);
    }
  }
  if (it.id === state.selectedId) updateSelectionChrome(); // repaints the phone footer swatch
  applyFilter(); // after elMap holds the fresh column children
}
