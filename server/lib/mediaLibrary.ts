// server/lib/mediaLibrary.ts — the rules of a person's own media library (D10-21-04/05/06/08).
//
// A playlist is an ordered list of links to play (YouTube, SoundCloud, or any other http(s) page); an album is a list
// of pictures and videos, either files of Bridge or links. Bridge keeps the links only: nothing is downloaded,
// copied or played around a provider's own player, and a provider's rules stay with the provider.

export const COLLECTIONS_MAX = 100;
export const ITEMS_MAX = 200;
export const NAME_MAX = 80;
export const TITLE_MAX = 200;
export const URL_MAX = 2000;
export const HISTORY_MAX = 500;
export type CollectionKind = 'playlist' | 'album';
export interface MediaItem { url: string; title: string | null; addedAt: number }

const CONTROL = /[\u0000-\u001f\u007f]/g;

export const kindOf = (v: unknown): CollectionKind | null => (v === 'playlist' || v === 'album' ? v : null);

export function nameOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const name = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return name && name.length <= NAME_MAX ? name : null;
}

/** An http(s) address with no name or password in it, or a path to a file of this Bridge (/uploads/…). */
export function linkOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > URL_MAX || CONTROL.test(s)) { CONTROL.lastIndex = 0; return null; }
  if (/^\/uploads\/[A-Za-z0-9._\-/]+$/.test(s) && !s.includes('..')) return s;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || !u.hostname) return null;
  return u.toString();
}

/** The items as given, or the index of the first that cannot be. Each keeps the time it was first added. */
export function itemsOf(v: unknown, before: MediaItem[] = [], now = Date.now()): MediaItem[] | { bad: number } {
  if (!Array.isArray(v) || v.length > ITEMS_MAX) return { bad: -1 };
  const added = new Map(before.map((i) => [i.url, i.addedAt]));
  const out: MediaItem[] = [];
  for (const [index, raw] of v.entries()) {
    const item = (raw && typeof raw === 'object' ? raw : {}) as { url?: unknown; title?: unknown };
    const url = linkOf(item.url);
    if (!url) return { bad: index };
    let title: string | null = null;
    if (item.title !== undefined && item.title !== null) {
      if (typeof item.title !== 'string') return { bad: index };
      title = item.title.replace(CONTROL, ' ').trim().slice(0, TITLE_MAX) || null;
    }
    out.push({ url, title, addedAt: added.get(url) ?? now });
  }
  return out;
}

/** What a history line names: a Watch Together video by its id, or a link. */
export function historyRef(source: 'watch' | 'link', ref: string): string | null {
  if (source === 'watch') return /^[A-Za-z0-9_-]{11}$/.test(ref) ? ref : null;
  return linkOf(ref);
}

/** The words of a collection that people of a channel read: its name and its titles. */
export const wordsIn = (name: string, items: Array<{ title: string | null }>): string => [name, ...items.map((i) => i.title ?? '')].join('\n');
