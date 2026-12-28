// client/js/core/workspace/page-files.ts — a channel page to and from a Markdown or text file (D10-19-07).
//
// A page leaves as Markdown: its tags in a short front matter, its title as the first heading, its text as written
// (a page's text is already Markdown-like: headings, bold, lists, code, quotes, [[links]]). A file comes in the same
// way: a front matter's title and tags, else the first heading, else the file's name. Nothing is cut silently: a
// file too long for a page is refused, and only text files are read.

export const PAGE_TITLE_MAX = 120;
export const PAGE_BODY_MAX = 50_000;
export const PAGE_FILE_MAX_BYTES = 256 * 1024;
const TEXT_NAME = /\.(md|markdown|txt|text)$/i;

export type PageFileRefusal = 'not_text' | 'too_large' | 'too_long' | 'empty';
export interface PageFromFile { title: string; body: string; tags: string[] }

const quoted = (v: string): string => (/^[\w .,!?'()&+-]*$/u.test(v) && v.trim() === v && !/^[-?!]/.test(v) ? v : JSON.stringify(v));
const unquote = (v: string): string => {
  const s = v.trim();
  if (s.startsWith('"') && s.endsWith('"')) { try { return String(JSON.parse(s)); } catch { return s.slice(1, -1); } }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
};

/** The page as a Markdown file: the name to save it under and its text. */
export function pageToMarkdown(page: { title: string; body: string; tags?: string[] }): { name: string; text: string } {
  const head = page.tags?.length ? `---\ntags: [${page.tags.map(quoted).join(', ')}]\n---\n` : '';
  const body = page.body.replace(/\r\n?/g, '\n');
  const slug = page.title.replace(/ı/g, 'i').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return { name: `${slug || 'page'}.md`, text: `${head}# ${page.title}\n\n${body}${body.endsWith('\n') ? '' : '\n'}` };
}

/** A page made from a file's name and text, or why the file cannot be one. */
export function pageFromFile(name: string, size: number, text: string): PageFromFile | { refused: PageFileRefusal } {
  if (!TEXT_NAME.test(name)) return { refused: 'not_text' };
  if (size > PAGE_FILE_MAX_BYTES) return { refused: 'too_large' };
  let rest = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  let title = ''; let tags: string[] = [];
  const front = /^---\n([\s\S]*?)\n---\n/.exec(rest);
  if (front) {
    for (const line of front[1]!.split('\n')) {
      const kv = /^(\w+):\s*(.*)$/.exec(line);
      if (!kv) continue;
      if (kv[1] === 'title') title = unquote(kv[2]!);
      if (kv[1] === 'tags') {
        const list = kv[2]!.trim();
        tags = (list.startsWith('[') ? list.slice(1, list.endsWith(']') ? -1 : undefined) : list).split(',').map(unquote).filter(Boolean);
      }
    }
    rest = rest.slice(front[0].length);
  }
  if (!title) {
    const first = /^\s*# +(.+?)\s*#*\s*(?:\n|$)/.exec(rest);
    if (first) { title = first[1]!; rest = rest.slice(first[0].length); }
  }
  rest = rest.replace(/^\n+/, '').replace(/\s+$/, '');
  if (!title) title = name.replace(TEXT_NAME, '').replace(/[_-]+/g, ' ').trim();
  title = title.replace(/\s+/g, ' ').trim().slice(0, PAGE_TITLE_MAX);
  if (!title && !rest) return { refused: 'empty' };
  if (rest.length > PAGE_BODY_MAX) return { refused: 'too_long' };
  return { title, body: rest, tags };
}
