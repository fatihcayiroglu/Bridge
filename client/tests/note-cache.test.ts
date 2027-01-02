// A person's own notes kept on this device to be read without a connection (D10-12-10): only what was shown, so many
// at most, nothing of a note that is gone, and nothing of anybody else's.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

import { NOTES_KEPT, dropCachedNote, keepNote, keepNoteList, readCachedNote, readNoteList } from '../js/core/local-first/note-cache.ts';

const head = (id: string, title = `T ${id}`) => ({ id, title, tags: ['a'], version: 1, updatedAt: 5 });
const note = (id: string) => ({ ...head(id), body: `body ${id}` });

describe('note cache', () => {
  beforeEach(async () => { await keepNoteList('me', [], 0); await keepNoteList('other', [], 0); });

  it('keeps the list and the notes read, and when; notes gone from the list go too', async () => {
    await keepNoteList('me', [head('a'), head('b')], 100);
    await keepNote('me', note('a'), 200);
    await keepNote('me', note('b'), 300);
    expect(await readNoteList('me')).toEqual({ list: [head('a'), head('b')], at: 100 });
    expect(await readCachedNote('me', 'a')).toEqual({ note: note('a'), at: 200 });
    await keepNoteList('me', [head('b')], 400);
    expect(await readCachedNote('me', 'a')).toBeNull();
    expect((await readCachedNote('me', 'b'))!.at).toBe(300);
    // Another person on this device has nothing of it.
    expect((await readNoteList('other'))!.list).toEqual([]);
    expect(await readCachedNote('other', 'b')).toBeNull();
  });

  it('keeps so many notes, the one read longest ago going first, and the list says what a saved note says', async () => {
    const ids = Array.from({ length: NOTES_KEPT + 2 }, (_, i) => `n${i}`);
    await keepNoteList('me', ids.map((id) => head(id)));
    for (const [i, id] of ids.entries()) await keepNote('me', note(id), i);
    expect(await readCachedNote('me', 'n0')).toBeNull();
    expect(await readCachedNote('me', 'n1')).toBeNull();
    expect(await readCachedNote('me', `n${NOTES_KEPT + 1}`)).not.toBeNull();
    await keepNote('me', { ...note('n5'), title: 'Renamed', version: 2 }, 999);
    const n5 = (await readNoteList('me'))!.list.find((h) => h.id === 'n5')!;
    expect([n5.title, n5.version]).toEqual(['Renamed', 2]);
  });

  it('a note that is gone goes from the list and the notes, and what is not a note is not kept', async () => {
    await keepNoteList('me', [head('a'), head('b')], 1);
    await keepNote('me', note('a'), 2);
    await dropCachedNote('me', 'a');
    expect(await readCachedNote('me', 'a')).toBeNull();
    expect((await readNoteList('me'))!.list.map((h) => h.id)).toEqual(['b']);
    await keepNote('me', { id: 'x' } as never);
    expect(await readCachedNote('me', 'x')).toBeNull();
    // Nothing is written for nobody.
    await keepNote('', note('z'));
    expect(await readCachedNote('', 'z')).toBeNull();
  });
});
