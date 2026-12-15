'use strict';

import { state } from './state.js';
import { colorVar, lucideEl, refreshIcons } from './util.js';
import { deselect, renameSelected, deleteItem } from './editing.js';
import { openPalette, closePalette, toggleAgentAccess } from './menus.js';
import { openLabels } from './labels.js';
import { disarm } from './tools.js';

// Selection chrome (Milanote-style). On the desktop a selected board card swaps
// the create rail for Color · Icon · Rename · Delete; other cards keep the
// floating card-tools badge. On a phone any single selected card (lines aside)
// swaps the footer's tab bar for Color · Labels · More · Done, with Icon and
// Rename added for a board card (#180). A board card's More sheet also holds
// Allow/Block Agents, the phone's copy of its card-menu row (A3).

const el = id => document.getElementById(id);

function selectedCard() {
  if (!state.selectedId || state.selection.size > 1) return null;
  const it = state.view.items.find(i => i.id === state.selectedId);
  return it && it.type !== 'line' ? it : null;
}

function selectedBoard() {
  const it = selectedCard();
  return it && it.type === 'board' ? it : null;
}

function paintGlyph(host, name) {
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  host.appendChild(lucideEl(name || 'layout-grid'));
}

function paintChrome(it) {
  const color = it.color || it._childColor || 'slate';
  const icon = it._childIcon || 'layout-grid';
  const swRail = el('railBoardSwatch');
  const swMob = el('mfBoardSwatch');
  if (swRail) swRail.style.background = colorVar(color);
  if (swMob) swMob.style.background = colorVar(color);
  paintGlyph(el('railBoardIconGlyph'), icon);
  paintGlyph(el('mfBoardIconGlyph'), icon);
  refreshIcons(el('railBoard'));
  refreshIcons(el('mfBoard'));
}

export function updateSelectionChrome() {
  const card = selectedCard();
  const board = selectedBoard();
  const mfNav = el('mfNav');
  const mfTray = el('mfTray');
  const mfBoard = el('mfBoard');

  el('railCreate').hidden = !!board;
  el('railBoard').hidden = !board;
  if (card) {
    disarm();
    mfNav.hidden = true;
    mfTray.hidden = true;
    mfBoard.hidden = false;
    // A shortcut wears its board's colour, as on its card badge.
    el('mfBoardColor').hidden = card.type === 'shortcut';
    el('mfBoardIcon').hidden = !board;
    el('mfBoardRename').hidden = !board;
    if (board) paintChrome(board);
    else el('mfBoardSwatch').style.background = colorVar(card.color || 'slate');
  } else {
    mfBoard.hidden = true;
    if (mfTray.hidden) mfNav.hidden = false;
    el('mBoardSheet').hidden = true;
    closePalette();
  }
}

export function initBoardChrome() {
  el('railBoardBack').onclick = () => deselect();
  el('railBoardColor').onclick = e => {
    const it = selectedBoard();
    if (!it) return;
    openPalette(it, e.currentTarget, 'color');
  };
  el('railBoardIcon').onclick = e => {
    const it = selectedBoard();
    if (!it) return;
    openPalette(it, e.currentTarget, 'icon');
  };
  el('railBoardRename').onclick = () => renameSelected();
  el('railBoardDelete').onclick = () => {
    const it = selectedBoard();
    if (!it) return;
    deleteItem(it.id);
  };

  el('mfBoardColor').onclick = e => {
    const it = selectedCard();
    if (!it) return;
    openPalette(it, e.currentTarget, 'color');
  };
  el('mfBoardLabels').onclick = () => openLabels();
  el('mfBoardIcon').onclick = e => {
    const it = selectedBoard();
    if (!it) return;
    openPalette(it, e.currentTarget, 'icon');
  };
  el('mfBoardRename').onclick = () => renameSelected();
  el('mfBoardDone').onclick = () => deselect();

  const sheet = el('mBoardSheet');
  el('mfBoardMore').onclick = () => {
    const board = selectedBoard();
    const agents = el('mBoardAgents');
    agents.hidden = !board;
    if (board) agents.textContent = board._childAgentAccess ? 'Block Agents' : 'Allow Agents';
    sheet.hidden = !sheet.hidden;
  };
  sheet.addEventListener('click', e => {
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'agents') {
      const board = selectedBoard();
      if (board) toggleAgentAccess(board);
    }
    if (act.dataset.act === 'delete') {
      const it = selectedCard();
      if (it) deleteItem(it.id);
    }
    sheet.hidden = true;
  });
  document.addEventListener(
    'pointerdown',
    e => {
      if (!sheet.hidden && !e.target.closest('#mBoardSheet') && !e.target.closest('#mfBoardMore')) {
        sheet.hidden = true;
      }
    },
    true
  );

  updateSelectionChrome();
}
