'use strict';

// The formatting commands a rich body offers, as data: each knows how to run
// itself on a TipTap editor and whether the caret or selection already has it.
// The desktop formatting bar (richbar.js) draws them; the phone footer (#214)
// can draw the same list. Every extension used here is already in editor.js
// (StarterKit brings underline and link; Highlight and TaskList are added there).

export const TEXT_STYLES = [
  {
    id: 'p',
    label: 'Normal',
    run: ed => ed.chain().focus().setParagraph().run(),
    active: ed => ed.isActive('paragraph'),
  },
  ...[1, 2, 3].map(level => ({
    id: 'h' + level,
    label: 'Heading ' + level,
    run: ed => ed.chain().focus().toggleHeading({ level }).run(),
    active: ed => ed.isActive('heading', { level }),
  })),
];

const toggle = (id, label, icon, key, cmd, name = id) => ({
  id,
  label: key ? `${label} (${key})` : label,
  icon,
  run: ed => ed.chain().focus()[cmd]().run(),
  active: ed => ed.isActive(name),
});

export const MARKS = [
  toggle('bold', 'Bold', 'bold', '⌘B', 'toggleBold'),
  toggle('italic', 'Italic', 'italic', '⌘I', 'toggleItalic'),
  toggle('underline', 'Underline', 'underline', '⌘U', 'toggleUnderline'),
  toggle('strike', 'Strikethrough', 'strikethrough', '', 'toggleStrike'),
  toggle('bulletList', 'Bullet list', 'list', '', 'toggleBulletList'),
  toggle('orderedList', 'Numbered list', 'list-ordered', '', 'toggleOrderedList'),
  toggle('taskList', 'Checklist', 'list-checks', '', 'toggleTaskList'),
  toggle('highlight', 'Highlight', 'highlighter', '', 'toggleHighlight'),
];

// A link must be http(s) or mailto, the same rule docToDom renders with; a bare
// domain gets https://. Returns the href to store, '' to remove the link, or
// null for anything refused.
export function linkHref(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  if (/^(https?:\/\/|mailto:)\S+$/i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null; // javascript:, data:, ftp: …
  return /^[^\s/]+\.[^\s/]+\S*$/.test(s) ? 'https://' + s : null;
}

// Applies a link to the selection (or the link the caret is in); '' removes it.
export function setLink(ed, href) {
  const chain = ed.chain().focus().extendMarkRange('link');
  return href ? chain.setLink({ href }).run() : chain.unsetLink().run();
}
