// The last server rail and channel lists kept for an offline reload (js/core/local-first/navigation-cache.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const records = new Map<string, unknown>();
const store = {
  putJson: vi.fn(async (ns: string, id: string, value: unknown) => { records.set(`${ns}/${id}`, value); }),
  getJson: vi.fn(async (ns: string, id: string) => records.get(`${ns}/${id}`) ?? null),
  delete: vi.fn(async (ns: string, id: string) => { records.delete(`${ns}/${id}`); }),
  close: vi.fn(),
};
const created = vi.hoisted(() => vi.fn());
const opened = vi.hoisted(() => vi.fn());
const erased = vi.hoisted(() => vi.fn((_id: string) => false));
vi.mock('../js/core/local-first/indexeddb.ts', () => ({ createBrowserLocalFirstStore: created, openExistingBrowserLocalFirstStore: opened }));
vi.mock('../js/core/local-first/erased-accounts.ts', () => ({ isLocalAccountErased: erased }));

import { forgetCachedServer, readCachedChannelList, readCachedServerList, saveCachedChannelList, saveCachedServerList } from '../js/core/local-first/navigation-cache.ts';

beforeEach(() => {
  records.clear();
  vi.clearAllMocks();
  created.mockResolvedValue({ store, durable: true });
  opened.mockResolvedValue(store);
  erased.mockReturnValue(false);
});

describe('the server rail', () => {
  it('is kept and read back, at most 500 of them', async () => {
    await saveCachedServerList('u1', Array.from({ length: 600 }, (_, i) => ({ id: i })));
    const back = await readCachedServerList('u1');
    expect(back).toHaveLength(500);
    expect(store.close).toHaveBeenCalledTimes(2);
  });

  it('is not kept where the store would not last', async () => {
    created.mockResolvedValue({ store, durable: false });
    await saveCachedServerList('u1', [{ id: 1 }]);
    expect(store.putJson).not.toHaveBeenCalled();
    expect(store.close).toHaveBeenCalled();
  });

  it('belongs to nobody without an account, or to an erased one', async () => {
    await saveCachedServerList('  ', [{ id: 1 }]);
    expect(created).not.toHaveBeenCalled();
    erased.mockReturnValue(true);
    await saveCachedServerList('u1', [{ id: 1 }]);
    expect(await readCachedServerList('u1')).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it('is nothing where nothing was kept, where it is not a list, or where the store breaks', async () => {
    opened.mockResolvedValueOnce(null);
    expect(await readCachedServerList('u1')).toBeNull();
    records.set('navigation/servers', { servers: 'many' });
    expect(await readCachedServerList('u1')).toBeNull();
    store.getJson.mockRejectedValueOnce(new Error('cannot decrypt'));
    expect(await readCachedServerList('u1')).toBeNull();
    expect(store.close).toHaveBeenCalledTimes(2);
  });
});

describe('the channels of a server', () => {
  it('are kept and read back, with their categories', async () => {
    await saveCachedChannelList('u1', 's1', { channels: [{ id: 'c' }], categories: [{ id: 'k' }] });
    expect(await readCachedChannelList('u1', 's1')).toEqual({ channels: [{ id: 'c' }], categories: [{ id: 'k' }] });
    records.set('navigation/channels:s2', { channels: [{ id: 'c' }], categories: 'none' });
    expect(await readCachedChannelList('u1', 's2')).toEqual({ channels: [{ id: 'c' }], categories: [] });
    records.set('navigation/channels:s3', { categories: [] });
    expect(await readCachedChannelList('u1', 's3')).toBeNull();
  });

  it('need a server', async () => {
    await saveCachedChannelList('u1', '', { channels: [], categories: [] });
    expect(await readCachedChannelList('u1', '')).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it('go with a server that left the rail', async () => {
    await saveCachedChannelList('u1', 's1', { channels: [{ id: 'c' }], categories: [] });
    await forgetCachedServer('u1', 's1');
    expect(await readCachedChannelList('u1', 's1')).toBeNull();
    await forgetCachedServer('u1', '');
    await forgetCachedServer('', 's1');
    opened.mockResolvedValueOnce(null);
    await forgetCachedServer('u1', 's1');
    expect(store.delete).toHaveBeenCalledTimes(1);
  });
});
