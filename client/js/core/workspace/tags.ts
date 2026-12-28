// client/js/core/workspace/tags.ts — tags as the server keeps them (server/lib/pageLinks.ts tagsOf): lower case, letters,
// digits, - and _, at most ten of 32 characters. What cannot be a tag is left out here, and said.

export const TAGS_MAX = 10;
export const TAG_MAX = 32;

/** The tags in what was typed (commas or spaces between them), and whether any had to be left out. */
export function parseTags(typed: string): { tags: string[]; dropped: boolean } {
  const out: string[] = [];
  let dropped = false;
  for (const raw of typed.split(/[,\s]+/)) {
    const tag = raw.trim().toLowerCase().replace(/^#/, '');
    if (!tag) continue;
    if (tag.length > TAG_MAX || !/^[\p{L}\p{N}_-]+$/u.test(tag) || out.length >= TAGS_MAX) { dropped = true; continue; }
    if (!out.includes(tag)) out.push(tag);
  }
  return { tags: out, dropped };
}

export const showTags = (tags: readonly string[] | undefined): string => (tags ?? []).join(', ');
