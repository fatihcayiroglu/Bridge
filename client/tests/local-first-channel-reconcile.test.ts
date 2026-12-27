import { dropPageDraftsOutside, keepPageDraft, readPageDraft } from '../js/core/local-first/page-drafts.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OutboxEntry } from '../js/core/outbox-store.ts';
import type { LocalHistorySnapshot } from '../js/core/local-first/history.ts';
import {
  reconcileLocalChannels,
  staleLocalChannels,
} from '../js/core/local-first/channel-reconcile.ts';
import {
  hydrateLocalFirstDraft,
  localFirstChannelDraftIds,
  persistLocalFirstDraftText,
  flushLocalFirstDraft,
  purgeLocalFirstDraft,
  resetLocalFirstDraftRuntimeForTests,
} from '../js/core/local-first/draft-runtime.ts';
import { writeDraft, readDraft } from '../js/core/draft-store.ts';
import {
  listLocalFirstHistory,
  replaceLocalFirstHistory,
  resetLocalFirstHistoryRuntimeForTests,
  clearLocalFirstHistoryChannel,
} from '../js/core/local-first/history-runtime.ts';

// jsdom has no IndexedDB: the same encrypted store over memory that outlives its handles (the browser tests use the real one).
vi.mock('../js/core/local-first/indexeddb.ts', async (original) => {
  const { EncryptedLocalStore, MemoryKeyProvider, MemoryRecordBackend } = await import('../js/core/local-first/store.ts');
  const [records, keys] = [new MemoryRecordBackend(), new MemoryKeyProvider()];
  const store = (user: string) => Object.assign(new EncryptedLocalStore(user, records, keys), { close: () => undefined });
  return { ...await original<object>(), createBrowserLocalFirstStore: async (user: string) => ({ store: store(user), durable: true, backend: 'indexeddb' }), openExistingBrowserLocalFirstStore: async (user: string) => store(user) };
});

const snapshot = (channelId: string, serverId?: string): LocalHistorySnapshot => ({
  v: 1,
  channelId,
  savedAt: 1,
  messages: serverId ? [{ _id: channelId + '-m', channelId, serverId, content: 'secret', createdAt: 1 }] : [],
  tombstones: [],
});
const queued = (ackId: string, channelId: string, serverId: string, draftKind: OutboxEntry['draftKind'] = 'channel') =>
  ({ ackId, channelId, serverId, draftKind }) as OutboxEntry;

describe('P7 D2 staleLocalChannels', () => {
  it('selects only this server\'s cached channels that the authorized list dropped', () => {
    const stale = staleLocalChannels('s1', ['live'], [
      snapshot('live', 's1'),
      snapshot('expired', 's1'),
      snapshot('other-server', 's2'),
      snapshot('empty'),
    ], [
      queued('a1', 'expired', 's1'),
      queued('a2', 'live', 's1'),
      queued('a3', 'other-server', 's2'),
      queued('a4', 'dm-channel', 's1', 'dm'),
    ]);
    expect(stale).toEqual({ history: ['expired'], outbox: ['a1'], drafts: [] });
  });

  it('does nothing without a server id', () => {
    expect(staleLocalChannels('', [], [snapshot('x', 's1')], [queued('a', 'x', 's1')], ['x'])).toEqual({ history: [], outbox: [], drafts: [] });
  });

  it('selects drafts of channels the list dropped', () => {
    expect(staleLocalChannels('s1', ['live'], [], [], ['live', 'gone', 'gone', ''])).toEqual({ history: [], outbox: [], drafts: ['gone'] });
  });
});

describe('P7 D2 reconcileLocalChannels against the encrypted history runtime', () => {
  beforeEach(() => resetLocalFirstHistoryRuntimeForTests());
  afterEach(() => resetLocalFirstHistoryRuntimeForTests());

  it('purges an expired channel\'s history and queued sends, keeping live and foreign copies', async () => {
    const user = 'u-reconcile';
    await replaceLocalFirstHistory(user, 'live', [{ _id: 'm1', channelId: 'live', serverId: 's1', content: 'keep', createdAt: 1 }]);
    await replaceLocalFirstHistory(user, 'gone', [{ _id: 'm2', channelId: 'gone', serverId: 's1', content: 'expired secret', createdAt: 2 }]);
    await replaceLocalFirstHistory(user, 'elsewhere', [{ _id: 'm3', channelId: 'elsewhere', serverId: 's2', content: 'other', createdAt: 3 }]);
    let outbox = [queued('q-gone', 'gone', 's1'), queued('q-live', 'live', 's1')];
    const removed: string[] = [];

    const result = await reconcileLocalChannels(user, 's1', ['live'], {
      listHistory: listLocalFirstHistory,
      clearHistory: clearLocalFirstHistoryChannel,
      readOutbox: () => outbox,
      removeOutbox: (_user, ackId) => { removed.push(ackId); outbox = outbox.filter(e => e.ackId !== ackId); },
      listDraftChannels: async () => [],
      clearDraft: () => undefined,
      clearPageDrafts: async () => undefined,
    });

    expect(result).toEqual({ history: ['gone'], outbox: ['q-gone'], drafts: [] });
    expect(removed).toEqual(['q-gone']);
    const left = (await listLocalFirstHistory(user)).map(s => s.channelId).sort();
    expect(left).toEqual(['elsewhere', 'live']);
    expect(JSON.stringify(await listLocalFirstHistory(user))).not.toContain('expired secret');
  });
});

describe('P7 D2 reconcileLocalChannels purges drafts of vanished channels', () => {
  beforeEach(() => { resetLocalFirstDraftRuntimeForTests(); localStorage.clear(); });
  afterEach(() => { resetLocalFirstDraftRuntimeForTests(); localStorage.clear(); });

  it('clears encrypted and legacy plaintext drafts of the dropped channel only', async () => {
    const user = 'u-drafts';
    const id = (serverId: string, conversationId: string) => ({ userId: user, kind: 'channel' as const, serverId, conversationId });
    persistLocalFirstDraftText(id('s1', 'gone'), 'secret plan for the ephemeral room');
    persistLocalFirstDraftText(id('s1', 'live'), 'keep me');
    persistLocalFirstDraftText(id('s2', 'gone'), 'other server, same channel id');
    const page = { id: null, title: 'Plan', body: 'secret page', version: 0, was: '\n' };
    for (const [server, channel] of [['s1', 'gone'], ['s1', 'live'], ['s2', 'elsewhere']]) await keepPageDraft(user, server!, channel!, page);
    await flushLocalFirstDraft(id('s1', 'gone'));
    await flushLocalFirstDraft(id('s1', 'live'));
    await flushLocalFirstDraft(id('s2', 'gone'));
    // A legacy plaintext draft never migrated because the channel was never reopened.
    expect(writeDraft(id('s1', 'legacy-gone'), 'old plaintext draft')).toBe(true);

    expect(await localFirstChannelDraftIds(user, 's1')).toEqual(['gone', 'legacy-gone', 'live']);
    const result = await reconcileLocalChannels(user, 's1', ['live'], {
      listHistory: async () => [], clearHistory: async () => undefined,
      readOutbox: () => [], removeOutbox: () => undefined,
      listDraftChannels: localFirstChannelDraftIds,
      clearDraft: (userId, serverId, channelId) =>
        purgeLocalFirstDraft({ userId, kind: 'channel', serverId, conversationId: channelId }),
      clearPageDrafts: dropPageDraftsOutside,
    });
    expect(result.drafts).toEqual(['gone', 'legacy-gone']);
    await flushLocalFirstDraft(id('s1', 'gone'));

    expect(await hydrateLocalFirstDraft(id('s1', 'gone'))).toBeNull();
    expect(readDraft(id('s1', 'legacy-gone'))).toBe('');
    expect((await hydrateLocalFirstDraft(id('s1', 'live')))?.text).toBe('keep me');
    expect((await hydrateLocalFirstDraft(id('s2', 'gone')))?.text).toBe('other server, same channel id');
    expect(await localFirstChannelDraftIds(user, 's1')).toEqual(['live']);
    expect(await readPageDraft(user, 'gone')).toBeNull();
    expect(await readPageDraft(user, 'live')).toEqual(page);
    expect(await readPageDraft(user, 'elsewhere')).toEqual(page);
  });
});
