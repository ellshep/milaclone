'use strict';

import { tableText } from './util.js';
import { enterEdit, saveData } from './editing.js';

// Plain-text cells. Tab walks the cells (they're ordinary inputs); the bar adds
// or removes a row/column at the last focused cell. `makeField` is cards.js's
// inert-until-editing field builder.
export function buildTable(el, it, makeField) {
  el.classList.add('table');
  // Rows from the API may be ragged: pad every row to the widest.
  const src = Array.isArray(it.data.rows) && it.data.rows.length ? it.data.rows : [['']];
  const width = Math.max(1, ...src.map(r => (Array.isArray(r) ? r.length : 0)));
  const rows = src.map(r => Array.from({ length: width }, (_, i) => String((Array.isArray(r) && r[i]) ?? '')));
  const save = () => saveData(it, { rows, text: tableText(rows) });
  let at = [0, 0];
  const grid = document.createElement('table');
  grid.className = 'tgrid';
  const draw = focus => {
    grid.replaceChildren();
    rows.forEach((r, ri) => {
      const tr = grid.insertRow();
      r.forEach((c, ci) => {
        const f = makeField('input', 'tcell', c, '');
        if (el.classList.contains('editing')) {
          f.readOnly = false;
          f.tabIndex = 0;
        }
        f.addEventListener('focus', () => (at = [ri, ci]));
        f.addEventListener('input', () => {
          r[ci] = f.value;
          save();
        });
        tr.insertCell().appendChild(f);
      });
    });
    if (focus) grid.rows[focus[0]]?.cells[focus[1]]?.firstChild.focus();
  };
  draw();
  el.appendChild(grid);
  const bar = document.createElement('div');
  bar.className = 'tbar';
  bar.setAttribute('data-nodrag', '');
  const op = (label, title, fn) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.title = title;
    b.onclick = e => {
      e.stopPropagation();
      fn();
      save();
      enterEdit(el);
      draw(at);
    };
    bar.appendChild(b);
  };
  op('+ Row', 'Add a row below', () => {
    rows.splice(
      at[0] + 1,
      0,
      rows[0].map(() => '')
    );
    at = [at[0] + 1, at[1]];
  });
  op('+ Column', 'Add a column to the right', () => {
    rows.forEach(r => r.splice(at[1] + 1, 0, ''));
    at = [at[0], at[1] + 1];
  });
  op('− Row', 'Remove this row', () => {
    if (rows.length > 1) rows.splice(at[0], 1);
    at = [Math.min(at[0], rows.length - 1), at[1]];
  });
  op('− Column', 'Remove this column', () => {
    if (rows[0].length > 1) rows.forEach(r => r.splice(at[1], 1));
    at = [at[0], Math.min(at[1], rows[0].length - 1)];
  });
  el.appendChild(bar);
}
