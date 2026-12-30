// The rules of a person's own media library (D10-21-04/05/06/08): which links may be kept, names and titles, and that
// each item keeps the time it was first added.
import { historyRef, itemsOf, kindOf, linkOf, nameOf, ITEMS_MAX, NAME_MAX, TITLE_MAX } from '../lib/mediaLibrary';

describe('the media library rules', () => {
  it('keeps http(s) links without a name or password in them, and files of Bridge', () => {
    expect(linkOf(' https://www.youtube.com/watch?v=dQw4w9WgXcQ ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(linkOf('http://Example.com')).toBe('http://example.com/');
    expect(linkOf('/uploads/a/b-c_d.jpg')).toBe('/uploads/a/b-c_d.jpg');
    for (const bad of ['javascript:alert(1)', 'ftp://example.com', 'https://u:p@example.com', '/uploads/../x', '/etc/passwd', 'not a link', `https://e.com/${'x'.repeat(2000)}`, 'https://e.com/\u0000', 5, null]) {
      expect(linkOf(bad)).toBeNull();
    }
    expect(linkOf('https://example.com/\n')).toBe('https://example.com/');
    expect(linkOf('https://example.com/a\tb')).toBeNull();
    expect(linkOf('https://example.com/ok')).toBe('https://example.com/ok');
  });

  it('names, kinds and items', () => {
    expect(kindOf('playlist')).toBe('playlist');
    expect(kindOf('album')).toBe('album');
    expect(kindOf('mix')).toBeNull();
    expect(nameOf('  Road\n trip ')).toBe('Road trip');
    expect(nameOf('x'.repeat(NAME_MAX + 1))).toBeNull();
    expect(nameOf('')).toBeNull();
    expect(nameOf(3)).toBeNull();
    const before = [{ url: 'https://a.example/', title: null, addedAt: 5 }];
    expect(itemsOf([{ url: 'https://a.example' }, { url: 'https://b.example', title: ` ${'t'.repeat(TITLE_MAX + 10)}` }, { url: 'https://c.example', title: '  ' }], before, 9)).toEqual([
      { url: 'https://a.example/', title: null, addedAt: 5 },
      { url: 'https://b.example/', title: 't'.repeat(TITLE_MAX), addedAt: 9 },
      { url: 'https://c.example/', title: null, addedAt: 9 },
    ]);
    expect(itemsOf([{ url: 'https://a.example' }, { url: 'nope' }])).toEqual({ bad: 1 });
    expect(itemsOf([{ url: 'https://a.example', title: 4 }])).toEqual({ bad: 0 });
    expect(itemsOf([null])).toEqual({ bad: 0 });
    expect(itemsOf('x')).toEqual({ bad: -1 });
    expect(itemsOf(Array.from({ length: ITEMS_MAX + 1 }, () => ({ url: 'https://a.example' })))).toEqual({ bad: -1 });
  });

  it('what a history line names', () => {
    expect(historyRef('watch', 'dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(historyRef('watch', 'short')).toBeNull();
    expect(historyRef('link', 'https://a.example')).toBe('https://a.example/');
    expect(historyRef('link', 'x')).toBeNull();
  });
});
