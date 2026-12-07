'use strict';

import { lucideEl, refreshIcons, autoGrow, rid, dueInfo, clampIndents } from './util.js';
import { enterEdit, saveData, trackTasks } from './editing.js';

// The to-do card: a title and a list of tasks, each with a checkbox, a text
// field, a × button, a drag grip at the right end and Quick notes' due date and
// tags (read-only here). Enter adds a task below, Tab nests it, Backspace on an
// empty task removes it and moves the caret to the task above.
// `makeField` is cards.js's inert-until-editing field builder.

const MAX_INDENT = 4;

export function buildTodo(el, it, makeField) {
  el.classList.add('todo');
  trackTasks(it);
  const title = makeField('input', 'ttitle', it.data.title, 'To-do');
  title.addEventListener('input', () => saveData(it, { title: title.value }));
  el.appendChild(title);
  const list = document.createElement('div');
  list.className = 'tasks';
  el.appendChild(list);
  const tasks = it.data.tasks || [];
  // Rows are keyed by id (reorder): give any missing or duplicated one a fresh id.
  const seen = new Set();
  for (const t of tasks) {
    if (!t.id || seen.has(t.id)) t.id = rid();
    seen.add(t.id);
  }
  const renderTasks = () => {
    list.innerHTML = '';
    tasks.forEach(task => {
      const row = document.createElement('div');
      const isDone = () => task.status === 'done';
      row.className = 'task' + (isDone() ? ' done' : '');
      row.dataset.tid = task.id;
      row.style.setProperty('--indent', task.indent || 0);
      const grip = document.createElement('span'); // lucide swaps the <i>, so the listener sits on a wrapper
      grip.className = 'grip';
      grip.title = 'Drag to reorder';
      grip.appendChild(lucideEl('grip-vertical'));
      grip.setAttribute('data-nodrag', '');
      grip.addEventListener('pointerdown', e => reorderTask(e, row));
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isDone();
      cb.setAttribute('data-nodrag', '');
      cb.onclick = e => {
        e.stopPropagation();
        task.status = cb.checked ? 'done' : 'open';
        row.classList.toggle('done', cb.checked);
        saveData(it, { tasks });
      };
      const tx = makeField('area', 'txt', task.text, 'List item');
      tx.addEventListener('input', () => {
        task.text = tx.value;
        saveData(it, { tasks });
      });
      tx.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const ni = { id: rid(), text: '', status: 'open' };
          tasks.splice(tasks.indexOf(task) + 1, 0, ni);
          saveData(it, { tasks });
          renderTasks();
          enterEdit(el);
          list.querySelectorAll('.txt')[tasks.indexOf(ni)].focus();
        }
        if (e.key === 'Tab') {
          // Nest under the task above (one level deeper at most), or back out.
          e.preventDefault();
          const before = tasks.map(t => t.indent || 0);
          task.indent = Math.max(0, (task.indent || 0) + (e.shiftKey ? -1 : 1));
          clampIndents(tasks, MAX_INDENT); // also pulls up the tasks under an outdented one
          if (tasks.every((t, i) => (t.indent || 0) === before[i])) return;
          for (const r of list.children) {
            const t = tasks.find(x => x.id === r.dataset.tid);
            if (t) r.style.setProperty('--indent', t.indent || 0);
          }
          saveData(it, { tasks });
        }
        if (e.key === 'Backspace' && tx.value === '' && tasks.length > 1) {
          // The caret goes to the end of the row above (the first row: the new
          // first row's start), so the next Backspace edits that row. Left on the
          // page body, it would reach the board instead.
          e.preventDefault();
          const i = tasks.indexOf(task);
          tasks.splice(i, 1);
          clampIndents(tasks, MAX_INDENT);
          saveData(it, { tasks });
          renderTasks();
          enterEdit(el);
          const f = list.querySelectorAll('.txt')[Math.max(0, i - 1)];
          const at = i > 0 ? f.value.length : 0;
          f.focus();
          f.setSelectionRange(at, at);
        }
      });
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '×';
      del.setAttribute('data-nodrag', '');
      del.onclick = e => {
        e.stopPropagation();
        tasks.splice(tasks.indexOf(task), 1);
        clampIndents(tasks, MAX_INDENT);
        saveData(it, { tasks });
        renderTasks();
      };
      // Quick notes' due date and tags, read-only here.
      const body = document.createElement('div');
      body.className = 'tbody';
      body.appendChild(tx);
      const due = dueInfo(task.due);
      if (due || (task.tags && task.tags.length)) {
        const meta = document.createElement('div');
        meta.className = 'tmeta';
        if (due) {
          const d = document.createElement('span');
          d.className = 'tdue';
          d.textContent = due.label;
          d.title = due.full + ' (' + due.sub + ')';
          d.classList.toggle('overdue', due.n <= 0 && !isDone());
          meta.appendChild(d);
        }
        for (const tag of task.tags || []) {
          const t = document.createElement('span');
          t.className = 'ttag';
          t.textContent = '#' + tag;
          meta.appendChild(t);
        }
        body.appendChild(meta);
      }
      // checkbox · text · × · grip: the grip stays clear of the checkbox (#257).
      row.appendChild(cb);
      row.appendChild(body);
      row.appendChild(del);
      row.appendChild(grip);
      list.appendChild(row);
      requestAnimationFrame(() => autoGrow(tx));
    });
    refreshIcons(list);
  };
  // Drag a task by its grip; the list's DOM order becomes the new order on release.
  // Listens on document: moving the row in the DOM would drop a pointer capture.
  const reorderTask = (e, row) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    row.classList.add('dragging');
    const move = ev => {
      const next = [...list.children].find(r => {
        if (r === row) return false;
        const b = r.getBoundingClientRect();
        return ev.clientY < b.top + b.height / 2;
      });
      if (next !== row.nextSibling) list.insertBefore(row, next || null);
    };
    const up = ev => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      row.classList.remove('dragging');
      // A rebuilt card (merged save from another device) owns the list now, and
      // an interrupted gesture puts the rows back: neither saves.
      if (!list.isConnected) return;
      const order = [...list.children].map(r => r.dataset.tid);
      if (ev.type === 'pointercancel' || order.every((id, i) => tasks[i].id === id)) return renderTasks();
      tasks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      clampIndents(tasks, MAX_INDENT);
      saveData(it, { tasks });
      renderTasks();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  };
  renderTasks();
  const add = document.createElement('button');
  add.className = 'add';
  add.setAttribute('data-nodrag', '');
  add.textContent = '+ Add item';
  add.onclick = e => {
    e.stopPropagation();
    tasks.push({ id: rid(), text: '', status: 'open' });
    saveData(it, { tasks });
    renderTasks();
    enterEdit(el);
    const f = list.querySelectorAll('.txt');
    f[f.length - 1].focus();
  };
  el.appendChild(add);
}
