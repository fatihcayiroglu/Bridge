// A person's own notes as they were last read (D10-12-10): kept encrypted on this device, so that the list of notes and
// the notes one opened can still be read without a connection. Only what the server showed this person is kept, at most
// NOTES_KEPT notes, the one read longest ago going first; a note goes when the server says it is gone or it is deleted,
// and everything goes with the account. What is written is kept apart, in page-drafts.ts.
import { createBrowserLocalFirstStore, openExistingBrowserLocalFirstStore } from './indexeddb.ts';
import { isLocalAccountErased } from './erased-accounts.ts';

const NAMESPACE = 'note-cache';
/** One record for all of a person's notes. */
const RECORD = 'notes';
export const NOTES_KEPT = 30;

export interface CachedNoteHead { id: string; title: string; tags: string[]; version: number; updatedAt: number; snippet?: string }
export interface CachedNote extends CachedNoteHead { body: string }
interface Kept { listAt: number | null; list: CachedNoteHead[]; notes: Array<CachedNote & { readAt: number }> }

let last: Promise<unknown> = Promise.resolve();
function next<T>(run: () => Promise<T>): Promise<T | null> {
  const done = last.then(run).catch(() => null);
  last = done;
  return done;
}
const isHead = (v: unknown): v is CachedNoteHead => {
  const h = v as CachedNoteHead | null;
  return !!h && typeof h.id === 'string' && typeof h.title === 'string' && Number.isSafeInteger(h.version) && Number.isFinite(h.updatedAt);
};
const isNote = (v: unknown): v is CachedNote & { readAt: number } => isHead(v) && typeof (v as CachedNote).body === 'string' && Number.isFinite((v as unknown as { readAt: number }).readAt);
const headOf = (h: CachedNoteHead): CachedNoteHead => ({
  id: h.id, title: h.title, version: h.version, updatedAt: h.updatedAt,
  tags: Array.isArray(h.tags) ? h.tags.filter((t) => typeof t === 'string') : [],
  ...(typeof h.snippet === 'string' ? { snippet: h.snippet } : {}),
});

async function change(userId: string, edit: (kept: Kept) => void): Promise<unknown> {
  return next(async () => {
    if (!userId || isLocalAccountErased(userId)) return;
    const { store, durable } = await createBrowserLocalFirstStore(userId);
    try {
      if (!durable) return;
      const before = await store.getJson<Kept>(NAMESPACE, RECORD);
      const kept: Kept = before && Array.isArray(before.list) && Array.isArray(before.notes)
        ? { listAt: before.listAt ?? null, list: before.list.filter(isHead), notes: before.notes.filter(isNote) }
        : { listAt: null, list: [], notes: [] };
      edit(kept);
      await store.putJson(NAMESPACE, RECORD, kept);
    } finally { store.close(); }
  });
}

/** The whole list of notes as the server just gave it; notes no longer in it are let go. */
export function keepNoteList(userId: string, list: readonly CachedNoteHead[], at = Date.now()): Promise<unknown> {
  return change(userId, (kept) => {
    kept.list = list.filter(isHead).map(headOf);
    kept.listAt = at;
    const there = new Set(kept.list.map((h) => h.id));
    kept.notes = kept.notes.filter((n) => there.has(n.id));
  });
}

/** A note as it was just read or saved; past NOTES_KEPT the one read longest ago goes. */
export function keepNote(userId: string, note: CachedNote, at = Date.now()): Promise<unknown> {
  if (!isHead(note) || typeof note.body !== 'string') return Promise.resolve(null);
  return change(userId, (kept) => {
    const one = { ...headOf(note), body: note.body, readAt: at };
    kept.notes = [one, ...kept.notes.filter((n) => n.id !== note.id)].slice(0, NOTES_KEPT);
    // The list says what the note says now.
    kept.list = kept.list.map((h) => (h.id === note.id ? { ...headOf(note), ...(h.snippet ? { snippet: h.snippet } : {}) } : h));
  });
}

/** A note the server says is gone, or that was deleted, is not kept. */
export function dropCachedNote(userId: string, id: string): Promise<unknown> {
  return change(userId, (kept) => {
    kept.notes = kept.notes.filter((n) => n.id !== id);
    kept.list = kept.list.filter((h) => h.id !== id);
  });
}

async function readKept(userId: string): Promise<Kept | null> {
  const store = userId ? await openExistingBrowserLocalFirstStore(userId) : null;
  if (!store) return null;
  try { return await store.getJson<Kept>(NAMESPACE, RECORD); } finally { store.close(); }
}

/** The list as it was last read, and when; null when there is none. */
export function readNoteList(userId: string): Promise<{ list: CachedNoteHead[]; at: number } | null> {
  return next(async () => {
    const kept = await readKept(userId);
    return kept && kept.listAt !== null && Array.isArray(kept.list) ? { list: kept.list.filter(isHead).map(headOf), at: kept.listAt } : null;
  });
}

/** A note as it was last read, and when; null when it was not read here. */
export function readCachedNote(userId: string, id: string): Promise<{ note: CachedNote; at: number } | null> {
  return next(async () => {
    const kept = await readKept(userId);
    const one = Array.isArray(kept?.notes) ? kept!.notes.filter(isNote).find((n) => n.id === id) : undefined;
    if (!one) return null;
    const { readAt, ...note } = one;
    return { note, at: readAt };
  });
}
