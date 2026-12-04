'use strict';

const { stmt, itemsForCanvas } = require('./db');
const { isBlank, isDone } = require('./tasklist');

// A board as Markdown in the shape scripts/import-milanote-md.js reads back:
// `# board` sections, `## first line` + lines for notes and comments, `> ` lines
// for pinned comments' entries, `## title` + `- [ ]` tasks for to-dos,
// `[title](url)` (+ note lines) for links, and `![name](url)` / `[name](url)`
// lines for images and files. Formatting is dropped: notes export their plain `data.text`.
// ponytail: the importer nests boards one level deep, so every board below this
// one becomes a flat `#` section; a note line that itself looks like Markdown
// syntax (`# x`, `- [ ] x`, `[a](b)`) is re-read as that syntax.

const oneLine = s =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
const label = s => oneLine(s).replace(/[[\]]/g, '');
// `(`, `)` and spaces would end the Markdown link early (encodeURIComponent keeps parens)
const url = s =>
  String(s || '').replace(/[()\s]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
const readingOrder = (a, b) => a.y - b.y || a.x - b.x;

// A pinned comment (#181): one `> **author** time` line per entry, then its
// text as `> ` lines.
const pinLines = d => [
  ...(d.entries || []).flatMap(e => [
    `> **${oneLine(e.author).replace(/\*/g, '') || 'Someone'}** ${new Date(Number(e.at) || 0).toISOString()}`,
    ...String(e.text || '')
      .split('\n')
      .map(l => '> ' + l.trim()),
  ]),
  '',
];

function cardLines(it, origin) {
  const d = it.data || {};
  if (it.type === 'comment' && d.anchor) return pinLines(d);
  // Swatches, tables and agent cards keep their plain text (the hex, `a | b` rows,
  // the agent's name and persona) in data.text too.
  // ponytail: these four come back from the importer as notes (text kept, card
  // type lost); teach scripts/import-milanote-md.js their shapes if that matters.
  if (['note', 'comment', 'swatch', 'table', 'document', 'agent'].includes(it.type)) {
    const lines = String(d.text || '')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    if (it.type === 'document') lines.unshift(oneLine(d.title) || 'Document');
    return lines.length ? ['## ' + lines[0], ...lines.slice(1), ''] : [];
  }
  if (it.type === 'todo') {
    const tasks = (d.tasks || []).filter(t => !isBlank(t));
    if (!tasks.length) return [];
    return [
      '## ' + (oneLine(d.title) || 'To-do'),
      ...tasks.map(t => `- [${isDone(t) ? 'x' : ' '}] ${oneLine(t.text)}`),
      '',
    ];
  }
  if (it.type === 'link' && d.url) {
    // ponytail: a link's note follows as plain lines, which the importer reads back as a separate note
    const note = String(d.text || '')
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    return [`[${label(d.title) || label(d.url)}](${url(d.url)})`, ...note, ''];
  }
  if ((it.type === 'image' || it.type === 'file') && d.src) {
    const href = url(d.src.startsWith('/') ? origin + d.src : d.src);
    return [`${it.type === 'image' ? '!' : ''}[${label(d.caption || d.name) || 'file'}](${href})`, ''];
  }
  return []; // columns export through their cards; boards become sections
}

function exportMarkdown(canvasId, origin = '') {
  const canvas = stmt.getCanvas.get(canvasId);
  if (!canvas) return null;
  const boards = [];
  const seen = new Set([canvas.id]);
  const section = c => {
    const items = itemsForCanvas(c.id);
    const lines = ['# ' + (oneLine(c.title) || 'Board'), ''];
    for (const it of items.filter(i => !i.parentItemId).sort(readingOrder)) {
      if (it.type === 'board') {
        const childId = it.data.childCanvasId;
        if (!seen.has(childId)) {
          seen.add(childId);
          boards.push(childId);
        }
      }
      const cards = it.type === 'column' ? items.filter(k => k.parentItemId === it.id).sort((a, b) => a.y - b.y) : [it];
      for (const k of cards) lines.push(...cardLines(k, origin));
    }
    return lines;
  };
  const out = section(canvas);
  for (let i = 0; i < boards.length; i++) {
    const c = stmt.getCanvas.get(boards[i]); // boards found below are appended as we go
    if (c) out.push(...section(c));
  }
  return (
    out
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n'
  );
}

module.exports = { exportMarkdown };
