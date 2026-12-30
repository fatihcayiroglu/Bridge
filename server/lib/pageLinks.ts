// server/lib/pageLinks.ts — what a page or a note links to and how it is tagged (D10-12-06, D10-12-07, D10-12-08).
//
// A link is the title of another page in double square brackets, [[like this]]; it is kept in lower case, the way
// titles are unique. The same rule is in migration 131 (for pages written before) and client/js/core/workspace/links.ts.

export const LINK_TITLE_MAX = 120;
export const LINKS_MAX = 200;
export const TAGS_MAX = 10;
export const TAG_MAX = 32;

const LINK = /\[\[([^[\]\n|]{1,120})\]\]/g;

export function linksOf(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(LINK)) {
    const title = (m[1] ?? '').trim().toLowerCase();
    if (title && title.length <= LINK_TITLE_MAX) out.add(title);
    if (out.size >= LINKS_MAX) break;
  }
  return [...out];
}

/** Tags as asked for, made plain: lower case, letters, digits, - and _; at most ten. Null when one cannot be a tag. */
export function tagsOf(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > TAGS_MAX) return null;
  const out = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') return null;
    const tag = raw.trim().toLowerCase().replace(/^#/, '');
    if (!tag || tag.length > TAG_MAX || !/^[\p{L}\p{N}_-]+$/u.test(tag)) return null;
    out.add(tag);
  }
  return [...out];
}

/** Text of a search: at most 100 characters, with % _ and \ taken as themselves in ILIKE. */
export function likePattern(q: string): string {
  return `%${q.slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface GraphNode { id: string; title: string; tags: string[] }
export interface Graph { nodes: GraphNode[]; edges: Array<{ from: string; to: string }>; missing: Array<{ from: string; title: string }> }

/** Who links to whom among `items`; a link to a title nobody wrote is listed as missing. */
export function graphOf(items: ReadonlyArray<{ id: string; title: string; tags: string[]; links: string[] }>): Graph {
  const byTitle = new Map(items.map((i) => [i.title.toLowerCase(), i.id]));
  const edges: Graph['edges'] = [];
  const missing: Graph['missing'] = [];
  for (const i of items) {
    for (const link of i.links) {
      const to = byTitle.get(link);
      if (to && to !== i.id) edges.push({ from: i.id, to });
      else if (!to) missing.push({ from: i.id, title: link });
    }
  }
  return { nodes: items.map(({ id, title, tags }) => ({ id, title, tags })), edges, missing };
}
