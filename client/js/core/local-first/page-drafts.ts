// A page of a channel (ChannelPagesPanel.svelte) that somebody is still writing. It is kept encrypted on this device, one for
// each channel, until it is saved or thrown away: a reload, a crash or a lost connection takes nothing with it.
import { createBrowserLocalFirstStore, openExistingBrowserLocalFirstStore } from './indexeddb.ts';
import { isLocalAccountErased } from './erased-accounts.ts';

const NAMESPACE = 'page-draft';

export interface PageDraft {
  /** The page it changes; null: a new one. */
  id: string | null;
  title: string;
  body: string;
  /** The version it was made from. */
  version: number;
  /** What it was when the writing began. */
  was: string;
  /** Its tags as typed, separated by commas (D10-12-06), and as they were when the writing began. */
  tags?: string;
  tagsWas?: string;
}
interface Kept extends PageDraft { serverId: string }

/** One after the other: an older text never lands after a newer one. */
let last: Promise<unknown> = Promise.resolve();
function next<T>(run: () => Promise<T>): Promise<T | null> {
  const done = last.then(run).catch(() => null);
  last = done;
  return done;
}

const valid = (value: Kept | null): value is Kept => !!value && (value.id === null || typeof value.id === 'string')
  && [value.title, value.body, value.was].every((text) => typeof text === 'string') && Number.isSafeInteger(value.version);

export function keepPageDraft(userId: string, serverId: string, channelId: string, draft: PageDraft): Promise<unknown> {
  const { id, title, body, version, was, tags, tagsWas } = draft;
  return next(async () => {
    if (!userId || !channelId || isLocalAccountErased(userId)) return;
    const { store, durable } = await createBrowserLocalFirstStore(userId);
    try { if (durable) await store.putJson(NAMESPACE, channelId, { id, title, body, version, was, serverId, ...(typeof tags === 'string' ? { tags } : {}), ...(typeof tagsWas === 'string' ? { tagsWas } : {}) }); } finally { store.close(); }
  });
}

async function existing<T>(userId: string, run: (store: NonNullable<Awaited<ReturnType<typeof openExistingBrowserLocalFirstStore>>>) => Promise<T>): Promise<T | null> {
  const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
  if (!store) return null;
  try { return await run(store); } finally { store.close(); }
}

export function readPageDraft(userId: string, channelId: string): Promise<PageDraft | null> {
  return next(() => existing(userId, async (store) => {
    const kept = await store.getJson<Kept>(NAMESPACE, channelId);
    return valid(kept)
      ? { id: kept.id, title: kept.title, body: kept.body, version: kept.version, was: kept.was, ...(typeof kept.tags === 'string' ? { tags: kept.tags } : {}),
        ...(typeof kept.tagsWas === 'string' ? { tagsWas: kept.tagsWas } : {}) }
      : null;
  }));
}

export function dropPageDraft(userId: string, channelId: string): Promise<unknown> {
  return next(() => existing(userId, (store) => store.delete(NAMESPACE, channelId)));
}

/** Of the channels of a server that are gone, or no longer to be seen, nothing stays. */
export function dropPageDraftsOutside(userId: string, serverId: string, live: readonly string[]): Promise<unknown> {
  return next(() => existing(userId, async (store) => {
    for (const { recordId, value } of await store.list<Kept>(NAMESPACE)) {
      if (value?.serverId === serverId && !live.includes(recordId)) await store.delete(NAMESPACE, recordId);
    }
  }));
}
