// The incident, creator-listing and personal AI key repositories (migrations 137, 138, 139) against a scripted pool: which statement each
// call sends with which values, and how each answer is read. Their SQL itself runs on real PostgreSQL in
// pg-integration/incidents.pgtest.ts and pg-integration/discover-events-creators.pgtest.ts.
const mockSql = { query: jest.fn() };
jest.mock('../db/postgres/pool', () => ({ pool: mockSql }));

import { Incidents } from '../db/repositories/IncidentsRepository';
import { CreatorDiscovery } from '../db/repositories/CreatorDiscoveryRepository';
import { PersonalAiKeys } from '../db/repositories/PersonalAiKeyRepository';
import { SHOWN_FOR_MS, UPDATES_MAX } from '../lib/incidents';

const answer = (rows: unknown[], rowCount = rows.length) => ({ rows, rowCount });
const stored = (over: Record<string, unknown> = {}) => ({
  _id: 'i1', title: 'Late', severity: 'major', stage: 'investigating', parts: ['messaging'], maintenance: false,
  updates: [{ at: 1, stage: 'investigating', text: 'Looking' }], postmortem: null, createdBy: 'staff',
  startedAt: '1', resolvedAt: null, updatedAt: '1', ...over,
});
const sent = (n = 0) => mockSql.query.mock.calls[n] as [string, unknown[]];

beforeEach(() => { mockSql.query.mockReset(); });

describe('Incidents', () => {
  test('open writes the first update with it and reads the row back without who wrote it', async () => {
    mockSql.query.mockResolvedValueOnce(answer([stored()]));
    const i = await Incidents.open('staff', { title: 'Late', severity: 'major', parts: ['messaging'], maintenance: false, stage: 'investigating', text: 'Looking' }, 1);
    expect(i).toEqual({ id: 'i1', title: 'Late', severity: 'major', stage: 'investigating', parts: ['messaging'], maintenance: false,
      updates: [{ at: 1, stage: 'investigating', text: 'Looking' }], postmortem: null, startedAt: 1, resolvedAt: null, updatedAt: 1 });
    const [, values] = sent();
    expect(JSON.parse(values[6] as string)).toEqual([{ at: 1, stage: 'investigating', text: 'Looking' }]);
    expect(values[7]).toBe('staff');
  });

  test('a damaged row is read safely, and get, shown and list ask for the right window', async () => {
    mockSql.query.mockResolvedValueOnce(answer([stored({ parts: null, updates: 'x', postmortem: 5, maintenance: 'yes', resolvedAt: '9' })]));
    expect(await Incidents.get('i1')).toMatchObject({ parts: [], updates: [], postmortem: null, maintenance: false, resolvedAt: 9 });
    mockSql.query.mockResolvedValueOnce(answer([]));
    expect(await Incidents.get('nope')).toBeNull();
    mockSql.query.mockResolvedValueOnce(answer([stored()]));
    expect(await Incidents.shown(SHOWN_FOR_MS + 10)).toHaveLength(1);
    expect(sent(2)[1]).toEqual([10]);
    mockSql.query.mockResolvedValue(answer([]));
    await Incidents.list();
    expect(sent(3)[1]).toEqual([50]);
    await Incidents.list(5, 100);
    expect(sent(4)[1]).toEqual([100, 5]);
  });

  test('an update that could not be added says whether the incident is missing, resolved or full', async () => {
    mockSql.query.mockResolvedValueOnce(answer([stored({ stage: 'resolved', resolvedAt: '3' })]));
    expect(await Incidents.addUpdate('i1', 'resolved', 'Back', 3)).toMatchObject({ ok: true, value: { stage: 'resolved', resolvedAt: 3 } });
    expect(sent()[1]).toEqual(['i1', JSON.stringify([{ at: 3, stage: 'resolved', text: 'Back' }]), 'resolved', 3, UPDATES_MAX]);
    mockSql.query.mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer([]));
    expect(await Incidents.addUpdate('gone', 'identified', 'x')).toEqual({ ok: false, why: 'missing' });
    mockSql.query.mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer([stored({ stage: 'resolved' })]));
    expect(await Incidents.addUpdate('i1', 'identified', 'x')).toEqual({ ok: false, why: 'resolved' });
    mockSql.query.mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer([stored()]));
    expect(await Incidents.addUpdate('i1', 'identified', 'x')).toEqual({ ok: false, why: 'full' });
  });

  test('a postmortem goes only on a resolved incident', async () => {
    mockSql.query.mockResolvedValueOnce(answer([stored({ stage: 'resolved', postmortem: 'Disk' })]));
    expect(await Incidents.setPostmortem('i1', 'Disk', 4)).toMatchObject({ ok: true, value: { postmortem: 'Disk' } });
    mockSql.query.mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer([stored()]));
    expect(await Incidents.setPostmortem('i1', 'Disk')).toEqual({ ok: false, why: 'resolved' });
    mockSql.query.mockResolvedValueOnce(answer([])).mockResolvedValueOnce(answer([]));
    expect(await Incidents.setPostmortem('gone', null)).toEqual({ ok: false, why: 'missing' });
  });

  test('subscriptions are asked, kept, dropped and walked page by page', async () => {
    mockSql.query.mockResolvedValueOnce(answer([{ '?column?': 1 }])).mockResolvedValueOnce(answer([]));
    expect(await Incidents.subscribed('a')).toBe(true);
    expect(await Incidents.subscribed('b')).toBe(false);
    mockSql.query.mockResolvedValue(answer([]));
    await Incidents.subscribe('a', 7);
    expect(sent(2)[1]).toEqual(['a', 7]);
    await Incidents.unsubscribe('a');
    expect(sent(3)[1]).toEqual(['a']);
    mockSql.query.mockResolvedValueOnce(answer([{ userId: 'a' }, { userId: 'b' }]));
    expect(await Incidents.subscribers('', 2)).toEqual(['a', 'b']);
    mockSql.query.mockResolvedValueOnce(answer([]));
    await Incidents.subscribers();
    expect(sent(5)[1]).toEqual(['', 1000]);
  });
});

describe('CreatorDiscovery', () => {
  const facets = { creator: { name: 'Studio', headline: 'Pixel', bio: '', links: [], fields: [], audience: 'everyone' } };
  const person = (id: string, at: number, over: Record<string, unknown> = {}) =>
    ({ _id: id, username: id, displayName: id, avatarUrl: null, avatarColor: null, facets, creatorListedAt: String(at), creatorHeldAt: null, ...over });

  test('the state reads the listing and the hold as numbers, or nothing for no account', async () => {
    mockSql.query.mockResolvedValueOnce(answer([person('a', 5, { creatorHeldAt: '9' })]));
    expect(await CreatorDiscovery.state('a')).toMatchObject({ listedAt: 5, heldAt: 9 });
    mockSql.query.mockResolvedValueOnce(answer([person('a', 0, { creatorListedAt: null })]));
    expect(await CreatorDiscovery.state('a')).toMatchObject({ listedAt: null, heldAt: null });
    mockSql.query.mockResolvedValueOnce(answer([]));
    expect(await CreatorDiscovery.state('nobody')).toBeNull();
  });

  test('listing, leaving, holding and releasing say whether a row changed', async () => {
    mockSql.query.mockResolvedValueOnce(answer([], 1)).mockResolvedValueOnce(answer([], 0));
    expect(await CreatorDiscovery.list('a', 3)).toBe(true);
    expect(sent()[1]).toEqual(['a', 3]);
    expect(await CreatorDiscovery.list('held')).toBe(false);
    mockSql.query.mockResolvedValue(answer([], 1));
    await CreatorDiscovery.unlist('a');
    expect(sent(2)[1]).toEqual(['a']);
    expect(await CreatorDiscovery.hold('a', true, 4)).toBe(true);
    expect(sent(3)[1]).toEqual(['a', 4]);
    expect(await CreatorDiscovery.hold('a', false)).toBe(true);
    expect(sent(4)[1]).toEqual(['a']);
    mockSql.query.mockResolvedValueOnce({ rows: [] });
    expect(await CreatorDiscovery.hold('nobody', true)).toBe(false);
  });

  test('a page skips whom it may not show, matches the search, adds their communities and says where to go on', async () => {
    mockSql.query
      .mockResolvedValueOnce(answer([
        person('a', 9), person('teen', 8, { adultOn: '2999-01-01', ageAssurance: 'self_declared' }),
        person('narrow', 7, { facets: { creator: { ...facets.creator, audience: 'friends' } } }), person('b', 6),
        person('c', 5, { facets: { creator: { ...facets.creator, name: 'Other', headline: '' } } }),
      ]))
      .mockResolvedValueOnce(answer([
        { ownerId: 'a', _id: 's1', name: 'One', iconUrl: '', memberCount: 9 }, { ownerId: 'a', _id: 's2', name: 'Two', iconUrl: '/i.png', memberCount: 5 },
        { ownerId: 'a', _id: 's3', name: 'Three', iconUrl: null, memberCount: 4 }, { ownerId: 'a', _id: 's4', name: 'Four', iconUrl: null, memberCount: 1 },
      ]));
    const page = await CreatorDiscovery.page('viewer', { after: null, limit: 2, query: 'pixel' });
    expect(page.creators.map((c) => c.id)).toEqual(['a', 'b']);
    expect(page.creators[0]!.communities.map((c) => c._id)).toEqual(['s1', 's2', 's3']);
    expect(page.creators[0]!.communities[0]!.iconUrl).toBeNull();
    expect(page.creators[1]!.communities).toEqual([]);
    expect(page.next).toEqual({ at: 6, id: 'b' });
    expect(sent()[1]).toEqual(['viewer', null, '', 200]);
    expect(sent(1)[1]).toEqual([['a', 'b']]);
  });

  test('a page goes on reading rounds until it is full or the list ends, and says nothing more when it ended', async () => {
    const round = (from: number) => Array.from({ length: 200 }, (_, i) => person(`p${from + i}`, 10_000 - from - i, { facets: {} }));
    mockSql.query.mockResolvedValueOnce(answer(round(0))).mockResolvedValueOnce(answer([person('z', 1)])).mockResolvedValueOnce(answer([]));
    const page = await CreatorDiscovery.page('viewer', { after: { at: 50_000, id: 'x' }, limit: 5, query: '' });
    expect(page.creators.map((c) => c.id)).toEqual(['z']);
    expect(page.next).toBeNull();
    expect(sent()[1]).toEqual(['viewer', 50_000, 'x', 200]);
    expect(sent(1)[1]).toEqual(['viewer', 9801, 'p199', 200]);

    mockSql.query.mockReset();
    for (let r = 0; r < 5; r += 1) mockSql.query.mockResolvedValueOnce(answer(round(r * 200)));
    const empty = await CreatorDiscovery.page('viewer', { after: null, limit: 5, query: '' });
    expect(mockSql.query).toHaveBeenCalledTimes(5);
    expect(empty).toEqual({ creators: [], next: { at: 10_000 - 999, id: 'p999' } });
  });
});

describe('PersonalAiKeys', () => {
  test('describes without the sealed key, gives the sealed key only to sealedFor, keeps in place and forgets', async () => {
    mockSql.query.mockResolvedValueOnce(answer([{ provider: 'groq', model: 'm', lastFour: 'abcd', createdAt: '7' }])).mockResolvedValueOnce(answer([]));
    expect(await PersonalAiKeys.describe('a')).toEqual({ provider: 'groq', model: 'm', lastFour: 'abcd', createdAt: 7 });
    expect(sent()[0]).not.toContain('sealed');
    expect(await PersonalAiKeys.describe('b')).toBeNull();
    mockSql.query.mockResolvedValueOnce(answer([{ provider: 'groq', model: 'm', sealed: 'v1:x' }])).mockResolvedValueOnce(answer([]));
    expect(await PersonalAiKeys.sealedFor('a')).toEqual({ provider: 'groq', model: 'm', sealed: 'v1:x' });
    expect(await PersonalAiKeys.sealedFor('b')).toBeNull();
    mockSql.query.mockResolvedValue(answer([], 1));
    await PersonalAiKeys.keep('a', { provider: 'openai', model: 'gpt', sealed: 'v1:y', lastFour: 'wxyz' }, 9);
    expect(sent(4)[0]).toContain('ON CONFLICT ("userId") DO UPDATE');
    expect(sent(4)[1]).toEqual(['a', 'openai', 'gpt', 'v1:y', 'wxyz', 9]);
    expect(await PersonalAiKeys.remove('a')).toBe(true);
    mockSql.query.mockResolvedValueOnce({ rows: [] });
    expect(await PersonalAiKeys.remove('a')).toBe(false);
  });
});
