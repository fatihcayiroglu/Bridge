// The pages of a channel as they were last read (D10-11-10, D10-11-13): kept encrypted on this device, so that a
// channel's list and the pages one opened can still be read without a connection. Only what this person was shown is
// kept, for at most PAGES_KEPT pages of a channel, and it goes when the channel is no longer theirs to see: on a refusal
// of the server, when the channel is gone from the community's list (channel-reconcile.ts), and with the account.
import { createBrowserLocalFirstStore, openExistingBrowserLocalFirstStore } from './indexeddb.ts';
import { isLocalAccountErased } from './erased-accounts.ts';

const NAMESPACE = 'page-cache';
export const PAGES_KEPT = 30;

export interface CachedHead { id: string; title: string; version: number; updatedAt: number; tags?: string[] }
export interface CachedPage extends CachedHead { body: string; createdBy: string | null }
interface Kept { serverId: string; listAt: number | null; list: CachedHead[]; pages: Array<CachedPage & { readAt: number }> }

let last: Promise<unknown> = Promise.resolve();
function next<T>(run: () => Promise<T>): Promise<T | null> {
  const done = last.then(run).catch(() => null);
  last = done;
  return done;
}
const isHead = (v: unknown): v is CachedHead => {
  const h = v as CachedHead | null;
  return !!h && typeof h.id === 'string' && typeof h.title === 'string' && Number.isSafeInteger(h.version) && Number.isFinite(h.updatedAt);
};
const isPage = (v: unknown): v is CachedPage & { readAt: number } => isHead(v) && typeof (v as CachedPage).body === 'string' && Number.isFinite((v as unknown as { readAt: number }).readAt);
const headOf = (h: CachedHead): CachedHead => ({ id: h.id, title: h.title, version: h.version, updatedAt: h.updatedAt, ...(Array.isArray(h.tags) ? { tags: h.tags.filter((t) => typeof t === 'string') } : {}) });

async function change(userId: string, serverId: string, channelId: string, edit: (kept: Kept) => void): Promise<unknown> {
  return next(async () => {
    if (!userId || !channelId || isLocalAccountErased(userId)) return;
    const { store, durable } = await createBrowserLocalFirstStore(userId);
    try {
      if (!durable) return;
      const before = await store.getJson<Kept>(NAMESPACE, channelId);
      const kept: Kept = before && before.serverId === serverId && Array.isArray(before.list) && Array.isArray(before.pages)
        ? { serverId, listAt: before.listAt ?? null, list: before.list.filter(isHead), pages: before.pages.filter(isPage) }
        : { serverId, listAt: null, list: [], pages: [] };
      edit(kept);
      await store.putJson(NAMESPACE, channelId, kept);
    } finally { store.close(); }
  });
}

/** The list of a channel's pages as the server just gave it; pages no longer in it are let go. */
export function keepPageList(userId: string, serverId: string, channelId: string, list: readonly CachedHead[], at = Date.now()): Promise<unknown> {
  return change(userId, serverId, channelId, (kept) => {
    kept.list = list.filter(isHead).map(headOf);
    kept.listAt = at;
    const there = new Set(kept.list.map((h) => h.id));
    kept.pages = kept.pages.filter((p) => there.has(p.id));
  });
}

/** A page as it was just read; the one read longest ago goes first past PAGES_KEPT. */
export function keepPage(userId: string, serverId: string, channelId: string, page: CachedPage, at = Date.now()): Promise<unknown> {
  if (!isHead(page) || typeof page.body !== 'string') return Promise.resolve(null);
  return change(userId, serverId, channelId, (kept) => {
    const one = { ...headOf(page), body: page.body, createdBy: typeof page.createdBy === 'string' ? page.createdBy : null, readAt: at };
    kept.pages = [one, ...kept.pages.filter((p) => p.id !== page.id)].slice(0, PAGES_KEPT);
  });
}

async function readKept(userId: string, channelId: string): Promise<Kept | null> {
  const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
  if (!store) return null;
  try { return await store.getJson<Kept>(NAMESPACE, channelId); } finally { store.close(); }
}

/** The list as it was last read, and when; null when there is none. */
export function readPageList(userId: string, channelId: string): Promise<{ list: CachedHead[]; at: number } | null> {
  return next(async () => {
    const kept = await readKept(userId, channelId);
    return kept && kept.listAt !== null && Array.isArray(kept.list) ? { list: kept.list.filter(isHead).map(headOf), at: kept.listAt } : null;
  });
}

/** A page as it was last read, and when; null when it was not read here. */
export function readCachedPage(userId: string, channelId: string, id: string): Promise<{ page: CachedPage; at: number } | null> {
  return next(async () => {
    const kept = await readKept(userId, channelId);
    const one = Array.isArray(kept?.pages) ? kept!.pages.filter(isPage).find((p) => p.id === id) : undefined;
    if (!one) return null;
    const { readAt, ...page } = one;
    return { page, at: readAt };
  });
}

/** What is kept of a channel goes: it may no longer be seen. */
export function dropChannelPages(userId: string, channelId: string): Promise<unknown> {
  return next(async () => {
    const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
    if (!store) return;
    try { await store.delete(NAMESPACE, channelId); } finally { store.close(); }
  });
}

/** Of the channels of a server that are gone, or no longer to be seen, nothing stays. */
export function dropPageCacheOutside(userId: string, serverId: string, live: readonly string[]): Promise<unknown> {
  return next(async () => {
    const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
    if (!store) return;
    try {
      for (const { recordId, value } of await store.list<Kept>(NAMESPACE)) {
        if (value?.serverId === serverId && !live.includes(recordId)) await store.delete(NAMESPACE, recordId);
      }
    } finally { store.close(); }
  });
}
