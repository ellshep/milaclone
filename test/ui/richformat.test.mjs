import { describe, it, expect } from 'vitest';
import { TEXT_STYLES, MARKS, linkHref, setLink } from '../../public/js/richformat.js';

// A stand-in TipTap editor: records the chain of commands run and answers isActive from a set.
function fakeEditor(active = []) {
  const calls = [];
  const chain = new Proxy(
    {},
    {
      get: (_, name) =>
        name === 'run'
          ? () => true
          : (...args) => {
              calls.push([name, ...args]);
              return chain;
            },
    }
  );
  return {
    calls,
    chain: () => chain,
    isActive: (name, attrs) => active.includes(attrs ? name + attrs.level : name),
  };
}

describe('richformat', () => {
  it('runs each mark command through a focused chain and reports it active', () => {
    for (const m of MARKS) {
      const ed = fakeEditor([m.id]);
      m.run(ed);
      expect(ed.calls[0]).toEqual(['focus']);
      expect(ed.calls[1][0]).toMatch(/^toggle/);
      expect(m.active(ed)).toBe(true);
      expect(m.active(fakeEditor())).toBe(false);
    }
  });

  it('text styles set a paragraph or toggle a heading level', () => {
    const ed = fakeEditor(['heading2']);
    TEXT_STYLES.find(s => s.id === 'h2').run(ed);
    TEXT_STYLES.find(s => s.id === 'p').run(ed);
    expect(ed.calls).toEqual([['focus'], ['toggleHeading', { level: 2 }], ['focus'], ['setParagraph']]);
    expect(TEXT_STYLES.filter(s => s.active(ed)).map(s => s.id)).toEqual(['h2']);
  });

  it('accepts http(s) and mailto links, adds https to a bare domain and refuses other schemes', () => {
    expect(linkHref(' https://example.com/a ')).toBe('https://example.com/a');
    expect(linkHref('mailto:me@example.com')).toBe('mailto:me@example.com');
    expect(linkHref('example.com/path')).toBe('https://example.com/path');
    expect(linkHref('')).toBe('');
    expect(linkHref('javascript:alert(1)')).toBeNull();
    expect(linkHref('data:text/html,x')).toBeNull();
    expect(linkHref('not a link')).toBeNull();
  });

  it('sets a link over the whole mark, or removes it for an empty href', () => {
    const ed = fakeEditor();
    setLink(ed, 'https://example.com');
    setLink(ed, '');
    expect(ed.calls).toEqual([
      ['focus'],
      ['extendMarkRange', 'link'],
      ['setLink', { href: 'https://example.com' }],
      ['focus'],
      ['extendMarkRange', 'link'],
      ['unsetLink'],
    ]);
  });
});
