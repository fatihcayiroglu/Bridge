// Pages kept on this device to be read without a connection (D10-11-10, D10-11-13): only what was shown, so many at
// most, and nothing of a channel that is no longer to be seen.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

import { PAGES_KEPT, dropChannelPages, dropPageCacheOutside, keepPage, keepPageList, readCachedPage, readPageList } from '../js/core/local-first/page-cache.ts';
import { reconcileLocalChannels } from '../js/core/local-first/channel-reconcile.ts';

const head = (id: string) => ({ id, title: `T ${id}`, version: 1, updatedAt: 5, tags: ['a'] });
const page = (id: string) => ({ ...head(id), body: `body ${id}`, createdBy: 'u' });

describe('page cache', () => {
  beforeEach(async () => { for (const c of ['c1', 'c2', 'c3']) await dropChannelPages('me', c); });

  it('keeps the list and the pages read, and when; pages gone from the list go too', async () => {
    expect(await readPageList('me', 'c1')).toBeNull();
    await keepPageList('me', 's', 'c1', [head('a'), head('b')], 100);
    await keepPage('me', 's', 'c1', page('a'), 200);
    await keepPage('me', 's', 'c1', page('b'), 300);
    expect(await readPageList('me', 'c1')).toEqual({ list: [head('a'), head('b')], at: 100 });
    expect(await readCachedPage('me', 'c1', 'a')).toEqual({ page: page('a'), at: 200 });
    await keepPageList('me', 's', 'c1', [head('b')], 400);
    expect(await readCachedPage('me', 'c1', 'a')).toBeNull();
    expect((await readCachedPage('me', 'c1', 'b'))!.at).toBe(300);
    // Another person on this device has nothing of it.
    expect(await readPageList('other', 'c1')).toBeNull();
  });

  it('keeps so many pages of a channel, the one read longest ago going first', async () => {
    const ids = Array.from({ length: PAGES_KEPT + 2 }, (_, i) => `p${i}`);
    await keepPageList('me', 's', 'c1', ids.map(head));
    for (const [i, id] of ids.entries()) await keepPage('me', 's', 'c1', page(id), i);
    expect(await readCachedPage('me', 'c1', 'p0')).toBeNull();
    expect(await readCachedPage('me', 'c1', 'p1')).toBeNull();
    expect(await readCachedPage('me', 'c1', `p${PAGES_KEPT + 1}`)).not.toBeNull();
    // Read again: it is the newest now.
    await keepPage('me', 's', 'c1', page('p2'), 999);
    await keepPage('me', 's', 'c1', page('x'), 1000);
    expect(await readCachedPage('me', 'c1', 'p2')).not.toBeNull();
    expect(await readCachedPage('me', 'c1', 'p3')).toBeNull();
  });

  it('what is not a page is not kept', async () => {
    await keepPage('me', 's', 'c1', { id: 'x' } as never);
    expect(await readCachedPage('me', 'c1', 'x')).toBeNull();
    await keepPageList('me', 's', 'c1', [head('a'), { id: 5 } as never]);
    expect((await readPageList('me', 'c1'))!.list).toEqual([head('a')]);
  });

  it('goes for the channels of a community that are gone, and for no other community', async () => {
    await keepPageList('me', 's', 'c1', [head('a')]);
    await keepPageList('me', 's', 'c2', [head('b')]);
    await keepPageList('me', 's2', 'c3', [head('c')]);
    await dropPageCacheOutside('me', 's', ['c2']);
    expect(await readPageList('me', 'c1')).toBeNull();
    expect(await readPageList('me', 'c2')).not.toBeNull();
    expect(await readPageList('me', 'c3')).not.toBeNull();
    // As part of the cleanup of a community's channels.
    await reconcileLocalChannels('me', 's', []);
    expect(await readPageList('me', 'c2')).toBeNull();
    expect(await readPageList('me', 'c3')).not.toBeNull();
  });

  it('keeps and reads nothing without a person or a channel, and keeps tags and who wrote a page only as they are', async () => {
    await keepPageList('', 's', 'c1', [head('a')], 1);
    await keepPage('me', 's', '', page('a'), 1);
    expect(await readPageList('', 'c1')).toBeNull();
    expect(await readCachedPage('', 'c1', 'a')).toBeNull();
    await dropChannelPages('', 'c1');
    await dropPageCacheOutside('', 's', []);
    expect(await readPageList('me', 'c1')).toBeNull();
    await keepPageList('me', 's', 'c1', [{ id: 'x', title: 'X', version: 1, updatedAt: 5 }], 10);
    await keepPage('me', 's', 'c1', { id: 'x', title: 'X', version: 1, updatedAt: 5, body: 'b', createdBy: 7 as unknown as string }, 20);
    expect(await readCachedPage('me', 'c1', 'x')).toEqual({ page: { id: 'x', title: 'X', version: 1, updatedAt: 5, body: 'b', createdBy: null }, at: 20 });
    expect((await readPageList('me', 'c1'))!.list[0]).not.toHaveProperty('tags');
  });
});
