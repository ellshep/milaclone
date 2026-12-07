'use strict';

import { lucideEl, refreshIcons, toast } from './util.js';
import { TEXT_STYLES, MARKS, linkHref, setLink } from './richformat.js';

// The desktop formatting bar (#richbar, in the top bar, which the phone layout
// hides): shown while a note, comment or link-note body has its TipTap editor
// mounted (rich.js calls showRichbar / hideRichbar). Its buttons never take the
// focus, so the editor keeps its selection; each lights up when the caret or
// selection already has that format. Link asks for a URL in a field in the bar.

let editor = null;
const q = sel => document.querySelector('#richbar ' + sel);

function sync() {
  if (!editor) return;
  const style = TEXT_STYLES.find(s => s.active(editor)) || TEXT_STYLES[0];
  q('.rb-style-label').textContent = style.label;
  for (const s of TEXT_STYLES) q(`[data-style="${s.id}"]`).classList.toggle('active', s === style);
  for (const m of MARKS) q(`[data-mark="${m.id}"]`).classList.toggle('active', m.active(editor));
  q('[data-act="link"]').classList.toggle('active', editor.isActive('link'));
}

const closeMenus = () => {
  q('.rb-styles').hidden = true;
  q('.rb-link').hidden = true;
};

export function showRichbar(ed) {
  if (editor) editor.off('transaction', sync);
  editor = ed;
  ed.on('transaction', sync);
  closeMenus();
  document.getElementById('richbar').hidden = false;
  sync();
}

export function hideRichbar(ed) {
  if (!editor || (ed && ed !== editor)) return;
  editor.off('transaction', sync);
  editor = null;
  closeMenus();
  document.getElementById('richbar').hidden = true;
}

function button(label, icon, data) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'rb-btn';
  b.title = label;
  b.setAttribute('aria-label', label);
  Object.assign(b.dataset, data);
  if (icon) b.appendChild(lucideEl(icon));
  return b;
}

// Builds the bar's buttons into the static #richbar markup. Called once at boot.
export function initRichbar() {
  const bar = document.getElementById('richbar');
  const styles = q('.rb-styles');
  for (const s of TEXT_STYLES) {
    const b = button(s.label, null, { style: s.id });
    b.textContent = s.label;
    b.classList.add('rb-style-' + s.id);
    styles.appendChild(b);
  }
  const marks = q('.rb-marks');
  for (const m of MARKS) marks.appendChild(button(m.label, m.icon, { mark: m.id }));
  marks.appendChild(button('Link', 'link', { act: 'link' }));
  refreshIcons(bar);

  // Pressing a button must not move the focus out of the editor; the link field may take it.
  bar.addEventListener('mousedown', e => {
    if (!e.target.closest('input')) e.preventDefault();
  });
  bar.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || !editor) return;
    if (b.dataset.act === 'styles') {
      const open = styles.hidden;
      closeMenus();
      styles.hidden = !open;
    } else if (b.dataset.style) {
      TEXT_STYLES.find(s => s.id === b.dataset.style).run(editor);
      closeMenus();
    } else if (b.dataset.mark) {
      MARKS.find(m => m.id === b.dataset.mark).run(editor);
    } else if (b.dataset.act === 'link') {
      const form = q('.rb-link');
      const open = form.hidden;
      closeMenus();
      form.hidden = !open;
      if (open) {
        form.elements.href.value = editor.getAttributes('link').href || '';
        form.elements.href.focus();
      }
    }
  });
  const form = q('.rb-link');
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!editor) return;
    const href = linkHref(form.elements.href.value);
    if (href === null) {
      toast('Links must start with http://, https:// or mailto:');
      return;
    }
    setLink(editor, href);
    form.hidden = true;
  });
}
