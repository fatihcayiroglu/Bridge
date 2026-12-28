// A channel page to and from a Markdown or text file (D10-19-07): what leaves comes back the same; front matter,
// a first heading or the file's name gives the title; nothing is cut silently.
import { describe, expect, it } from 'vitest';
import { pageFromFile, pageToMarkdown, PAGE_BODY_MAX, PAGE_FILE_MAX_BYTES } from '../js/core/workspace/page-files.ts';

describe('page files', () => {
  it('a page leaves as Markdown and comes back the same', () => {
    for (const page of [
      { title: 'Kurallar: Önce Saygı', body: '## Genel\n\n**Kibar** olun.\n- bir\n- iki\n\n```\nkod # değil başlık\n```', tags: ['rehber', 'kurallar'] },
      { title: 'Plain', body: 'one line', tags: [] },
      { title: '"Quoted" title', body: 'x\n', tags: ['a-b', 'c_d'] },
    ]) {
      const file = pageToMarkdown(page);
      expect(file.name).toMatch(/^[a-z0-9-]+\.md$/);
      expect(pageFromFile(file.name, file.text.length, file.text)).toEqual({ ...page, body: page.body.replace(/\s+$/, '') });
    }
    expect(pageToMarkdown({ title: 'Kurallar: Önce Saygı', body: 'a' })).toEqual({ name: 'kurallar-once-saygi.md', text: '# Kurallar: Önce Saygı\n\na\n' });
    expect(pageToMarkdown({ title: '日本語', body: 'a' }).name).toBe('page.md');
  });

  it('takes the title from front matter, else the first heading, else the file name', () => {
    expect(pageFromFile('x.md', 10, '\uFEFF---\r\ntitle: \'It\'\'s here\'\r\ntags: a, "b"\r\nother: 1\r\n---\r\n# Not the title\r\nBody')).toEqual({ title: "It's here", body: '# Not the title\nBody', tags: ['a', 'b'] });
    expect(pageFromFile('x.markdown', 10, '\n\n#   Heading  ##\n\ntext\n\n')).toEqual({ title: 'Heading', body: 'text', tags: [] });
    expect(pageFromFile('meeting_notes-2027.txt', 10, 'just text')).toEqual({ title: 'meeting notes 2027', body: 'just text', tags: [] });
    expect(pageFromFile('x.md', 10, '---\ntags: [one\n---\nbody')).toEqual({ title: 'x', body: 'body', tags: ['one'] });
    expect(pageFromFile('x.md', 10, `# ${'t'.repeat(200)}\nb`)).toMatchObject({ title: 't'.repeat(120) });
    expect(pageFromFile('x.md', 10, '---\ntitle: "bad\n---\nb')).toMatchObject({ title: '"bad' });
  });

  it('refuses what is not text, too large, too long or empty, instead of cutting it', () => {
    expect(pageFromFile('a.pdf', 10, 'x')).toEqual({ refused: 'not_text' });
    expect(pageFromFile('a.md', PAGE_FILE_MAX_BYTES + 1, 'x')).toEqual({ refused: 'too_large' });
    expect(pageFromFile('a.md', 10, `# T\n${'x'.repeat(PAGE_BODY_MAX + 1)}`)).toEqual({ refused: 'too_long' });
    expect(pageFromFile('.md', 10, '   \n')).toEqual({ refused: 'empty' });
    expect(pageFromFile('a.md', 10, 'a\u0000b')).toMatchObject({ body: 'ab' });
  });
});
