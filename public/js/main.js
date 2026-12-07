'use strict';

import { state, dom, elMap } from './state.js';
import { api } from './api.js';
import { refreshIcons, GRID, isTyping } from './util.js';
import { initViewport, zoomBy, zoomToFit, resetZoom } from './viewport.js';
import {
  deselect,
  renameSelected,
  exitEdit,
  undoDelete,
  flushAllSaves,
  hasPendingSaves,
  selectIds,
} from './editing.js';
import { closePalette, closeCtx } from './menus.js';
import { initNav, openCanvas, reloadView } from './nav.js';
import { duplicateSelected } from './clipboard.js';
import { nudgeSelection } from './drag.js';
import { arm, disarm, initTools, setDragMode } from './tools.js';
import { initMobile } from './mobile.js';
import { initBoardChrome } from './boardchrome.js';
import { initQuickNotes, isQuickNotesOpen } from './quicknotes.js';
import { initTrash } from './trash.js';
import { initCapture } from './capture.js';
import { initLightbox } from './lightbox.js';
import { initDocument } from './document.js';
import { initLines } from './lines.js';
import { initLabels } from './labels.js';
import { initSearch, openSearch } from './search.js';
import { initExport } from './export.js';
import { initRichbar } from './richbar.js';

// Entry point: global keyboard + pointer handling and boot. Navigation lives in
// nav.js; wiring for the viewport and toolbar lives in their own modules and is
// activated here.

document.addEventListener('keydown', e => {
  if (isQuickNotesOpen()) return; // Quick notes owns the keyboard while it's up
  if (document.querySelector('dialog[open]')) return; // so does a modal sheet
  const ae = document.activeElement;
  const typing = isTyping();
  if (e.key === 'Escape') {
    disarm();
    deselect();
    closePalette();
    closeCtx();
  }
  const mod = e.metaKey || e.ctrlKey;
  // Canvas zoom, even mid-typing, so the browser never zooms the page instead.
  if (mod && ['=', '+', '-', '0'].includes(e.key)) {
    e.preventDefault();
    if (e.key === '0') resetZoom();
    else zoomBy(e.key === '-' ? 1 / 1.2 : 1.2);
    return;
  }
  if (mod && e.key.toLowerCase() === 'k') {
    e.preventDefault(); // also from inside a text field
    openSearch();
    return;
  }
  if (typing) return;
  // Space held = pan mode, unless a focused control should get the keypress.
  const control = ae && ae.closest('button, a, select, summary, [role="button"], [tabindex]:not([tabindex="-1"])');
  if (e.key === ' ' && !control) {
    e.preventDefault(); // no page scroll
    if (!state.spaceDown) {
      state.spaceDown = true;
      dom.stage.classList.add('space-pan');
    }
    return;
  }
  // cmd+C / X / V arrive as copy/cut/paste events, handled in capture.js.
  if (mod && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    duplicateSelected();
    return;
  }
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
    e.preventDefault();
    undoDelete();
    return;
  }
  // Back / forward through visited boards, and up to the parent board.
  if (mod && (e.key === '[' || e.key === ']')) {
    e.preventDefault();
    // Back never leaves the app: history.state.i counts this tab's board visits.
    if (e.key === ']') history.forward();
    else if (history.state?.i > 0) history.back();
    return;
  }
  if (mod && e.key.toLowerCase() === 'u') {
    e.preventDefault();
    const bc = state.view.breadcrumb;
    if (bc.length > 1) openCanvas(bc[bc.length - 2].id);
    return;
  }
  const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (arrow && state.selection.size && !mod && !control) {
    e.preventDefault();
    const step = GRID * (e.shiftKey ? 10 : 1);
    nudgeSelection(arrow[0] * step, arrow[1] * step);
    return;
  }
  if (e.key === '/' && !mod) {
    e.preventDefault();
    document.getElementById('shortcutsDialog').showModal();
    return;
  }
  if (e.key.toLowerCase() === 'z' && !mod) {
    zoomToFit();
    return;
  }
  if (e.key === 'Enter' && state.selectedId && !mod) {
    e.preventDefault();
    renameSelected();
    return;
  }
  // No key trashes a card: only its trash button, its menu and the board Delete buttons do (#255).
  if (mod && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    // Not the cards a label filter has dimmed or hidden: acting on the selection must only hit what you see.
    selectIds(
      state.view.items
        .filter(i => !i.parentItemId && !elMap.get(i.id)?.classList.contains('filtered-out'))
        .map(i => i.id)
    );
    return;
  }
  if (!mod && (e.key.toLowerCase() === 'h' || e.key.toLowerCase() === 'v')) {
    setDragMode(e.key.toLowerCase() === 'h' ? 'hand' : 'select');
    return;
  }
  const map = { n: 'note', l: 'link', t: 'todo', b: 'board', c: 'column', m: 'comment' };
  if (map[e.key.toLowerCase()] && !mod) {
    const btn = document.querySelector(`.tool[data-tool="${map[e.key.toLowerCase()]}"]`);
    if (btn) arm(map[e.key.toLowerCase()], btn);
  }
});

document.addEventListener(
  'pointerdown',
  e => {
    if (isQuickNotesOpen()) return;
    if (!e.target.closest('#palette') && !e.target.closest('.swatch')) closePalette();
    if (!e.target.closest('#ctxmenu') && !e.target.closest('.item')) closeCtx();
    // The formatting bar works on the card being edited, so pressing it keeps the edit.
    if (state.editingId && !e.target.closest('.item, #richbar')) exitEdit();
  },
  true
);

// Another device may have changed this board while the tab was in the
// background: once our own queued edits have landed, show the server's copy.
// Skipped mid-edit so a caret or half-typed field isn't replaced.
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.view.canvas) return;
  try {
    await flushAllSaves(false);
    if (hasPendingSaves()) return; // a save failed: keep the edit on screen until it lands
    if (!state.editingId && !state.drag && !isQuickNotesOpen() && !document.querySelector('dialog[open]')) {
      await reloadView();
    }
  } catch {
    /* offline: the next focus or navigation tries again */
  }
});

const endSpacePan = () => {
  state.spaceDown = false;
  dom.stage.classList.remove('space-pan');
};
document.addEventListener('keyup', e => e.key === ' ' && endSpacePan());
window.addEventListener('blur', endSpacePan);

initNav();
initViewport();
initMobile();
initBoardChrome();
initQuickNotes();
initTools();
initTrash();
initCapture();
initLightbox();
initDocument();
initLines();
initLabels();
initSearch();
initExport();
initRichbar();

(async function boot() {
  refreshIcons();
  const r = await api.root();
  state.rootCanvasId = r.rootCanvasId;
  const startId = location.hash.slice(1) || state.rootCanvasId;
  await openCanvas(startId, { replace: true });
  registerServiceWorker();
})();

// U2.2 offline shell. Needs HTTPS or localhost; elsewhere register() rejects and the
// app simply runs online-only. After install, hand the worker this page's loads to cache.
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker
    .register('/sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then(reg => {
      const warm = performance
        .getEntriesByType('resource')
        .filter(e => !['audio', 'video', 'beacon'].includes(e.initiatorType))
        .map(e => e.name);
      reg.active?.postMessage({ warm: [location.origin + '/', ...warm] });
    })
    .catch(() => {});
}
