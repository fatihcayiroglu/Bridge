// What the store does when a page is typed together (D10-11-11, D10-12-11): the shared text and its changes are kept,
// one change at a time, under the page's own lock; what a device missed comes back with its answer; old changes are
// cleared out; a page saved whole is followed. The statements run on real PostgreSQL in
// tests/pg-integration/channel-pages-live.pgtest.ts; here a small stand-in keeps the rows so that every outcome is reached.
type Row = Record<string, unknown>;
type Result = { rows: Row[]; rowCount?: number | null };
const mockDb = { pages: new Map<string, Row>(), live: new Map<string, Row>(), ops: [] as Row[], versions: [] as Row[], pruned: [] as unknown[][], fail: null as null | ((sql: string) => void) };
const mockQuery = jest.fn(async (sql: string, params: unknown[] = []): Promise<Result> => {
  const s = sql.replace(/\s+/g, ' ').trim();
  mockDb.fail?.(s);
  const [id] = params as [string];
  const out = (rows: Row[]): Result => ({ rows, rowCount: rows.length });
  if (/^SELECT \* FROM channel_pages WHERE _id = \$1 AND "channelId" = \$2/.test(s)) {
    const page = mockDb.pages.get(id);
    return out(page && page.channelId === params[1] ? [{ ...page }] : []);
  }
  if (/^SELECT seq, "compactedSeq", state, "historyAt" FROM channel_page_live/.test(s)) return out(mockDb.live.has(id) ? [{ ...mockDb.live.get(id)! }] : []);
  if (/^INSERT INTO channel_page_live/.test(s)) { mockDb.live.set(id, { seq: 0, compactedSeq: 0, state: params[1], historyAt: params[2] }); return out([]); }
  if (/^UPDATE channel_page_live/.test(s)) { mockDb.live.set(id, { seq: params[1], compactedSeq: params[2], state: params[3], historyAt: params[4] }); return out([]); }
  if (/^INSERT INTO channel_page_ops/.test(s)) { mockDb.ops.push({ pageId: id, seq: params[1], replica: params[2], ops: params[3] }); return out([]); }
  if (/^DELETE FROM channel_page_ops/.test(s)) { mockDb.ops = mockDb.ops.filter((o) => o.pageId !== id || Number(o.seq) > Number(params[1])); return out([]); }
  if (/^SELECT seq, replica, ops FROM channel_page_ops .* seq < \$3/.test(s)) return out(mockDb.ops.filter((o) => o.pageId === id && Number(o.seq) > Number(params[1]) && Number(o.seq) < Number(params[2])));
  if (/^SELECT seq, replica, ops FROM channel_page_ops/.test(s)) return out(mockDb.ops.filter((o) => o.pageId === id && Number(o.seq) > Number(params[1])));
  if (/^INSERT INTO channel_page_versions/.test(s)) { mockDb.versions.push({ pageId: id, version: params[1], body: params[3] }); return out([]); }
  if (/^DELETE FROM channel_page_versions/.test(s)) { mockDb.pruned.push(params); return out([]); }
  if (/^SELECT l.seq, l."compactedSeq", p.version, p.title, p.tags FROM channel_pages p LEFT JOIN/.test(s)) {
    const page = mockDb.pages.get(id);
    if (!page || page.channelId !== params[1]) return out([]);
    const live = mockDb.live.get(id);
    return out([{ seq: live?.seq ?? null, compactedSeq: live?.compactedSeq ?? null, version: page.version, title: page.title, tags: page.tags }]);
  }
  if (/^UPDATE channel_pages SET title = \$2, body = \$3/.test(s)) {
    const page = mockDb.pages.get(id)!;
    const tags = /links = \$6::jsonb, tags = \$7/.test(s) ? params[6] : params[5];
    const links = /links = \$6::jsonb, tags = \$7/.test(s) ? params[5] : params[6];
    Object.assign(page, { title: params[1], body: params[2], updatedBy: params[3], updatedAt: params[4], version: Number(page.version) + 1, tags: JSON.parse(String(tags)), links: JSON.parse(String(links)) });
    return out([{ ...page }]);
  }
  return out([]);
});
const mockClient = { query: mockQuery, release: jest.fn() };
jest.mock('../db/postgres/pool', () => ({ pool: { query: mockQuery, connect: jest.fn(async () => mockClient) } }));
jest.mock('../db/postgres/transaction', () => ({ withTransaction: async (fn: (c: unknown) => unknown) => fn(mockClient) }));

import ChannelPages, { OPS_KEPT, SERVER_REPLICA, LIVE_HISTORY_EVERY_MS, VERSIONS_KEPT } from '../db/repositories/ChannelPageRepository';
import { applyOp, decodeDoc, localInsert, opsToText, textOf, type CrdtOp } from '../lib/pageCrdt';

const yes = async () => true;
const page = (body = 'Be kind', extra: Row = {}) => {
  mockDb.pages.set('p', { _id: 'p', channelId: 'c', title: 'Rules', body, version: 1, updatedBy: 'u', updatedAt: 1, createdBy: 'u', createdAt: 1, tags: [], links: [], ...extra });
};
/** What a device would send to turn the shared text it has into `next`. */
const typed = async (replica: string, next: string) => {
  const live = await ChannelPages.liveOf('c', 'p');
  const doc = decodeDoc(live!.state)!;
  return { since: live!.seq, ops: opsToText(doc, replica, next) };
};

beforeEach(() => {
  mockDb.pages.clear(); mockDb.live.clear(); mockDb.ops = []; mockDb.versions = []; mockDb.pruned = []; mockDb.fail = null;
  jest.clearAllMocks();
});

describe('the shared text of a page', () => {
  it('is made from the page the first time it is asked for, and read back after', async () => {
    expect(await ChannelPages.liveOf('c', 'p')).toBeNull();
    page('Be kind', { tags: ['a'] });
    const first = await ChannelPages.liveOf('c', 'p');
    expect(first).toMatchObject({ seq: 0, compactedSeq: 0, version: 1, title: 'Rules', tags: ['a'] });
    expect(textOf(decodeDoc(first!.state)!)).toBe('Be kind');
    expect(mockQuery.mock.calls.filter(([s]) => /^INSERT INTO channel_page_live/.test(s))).toHaveLength(1);
    expect(await ChannelPages.liveOf('c', 'p')).toEqual(first);
    expect(mockQuery.mock.calls.filter(([s]) => /^INSERT INTO channel_page_live/.test(s))).toHaveLength(1);
    expect(await ChannelPages.liveOf('other', 'p')).toBeNull();
  });

  it('takes a change in, writes it into the page, and gives a device what it missed meanwhile', async () => {
    page('Be kind');
    const ann = await typed('annann', 'Be kind, always');
    const ben = await typed('benben', 'Please: Be kind');
    const one = await ChannelPages.applyLive('c', 'p', 'ann', 'annann', ann.since, ann.ops, 1000, yes);
    expect(one).toMatchObject({ ok: true, seq: 1, missed: [], page: { body: 'Be kind, always', version: 2, links: [] } });
    // Ben typed from the same text: his change goes on top of Ann's, and he is given hers.
    const two = await ChannelPages.applyLive('c', 'p', 'ben', 'benben', ben.since, ben.ops, 1000, yes);
    expect(two).toMatchObject({ ok: true, seq: 2, page: { body: 'Please: Be kind, always', version: 3, updatedBy: 'ben' } });
    expect(two.ok && two.missed).toEqual([{ seq: 1, replica: 'annann', ops: ann.ops }]);
    expect(await ChannelPages.changesSince('c', 'p', 0)).toEqual({ seq: 2, changes: [expect.objectContaining({ seq: 1 }), expect.objectContaining({ seq: 2, replica: 'benben' })], version: 3, title: 'Rules', tags: [] });
  });

  it('changes the title and the tags with the text, and keeps the links it now has', async () => {
    page('x');
    const { since, ops } = await typed('annann', 'see [[Plan]]');
    const done = await ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 1000, yes, 'House rules', ['home']);
    expect(done).toMatchObject({ ok: true, page: { title: 'House rules', tags: ['home'], links: ['plan'] } });
    // A title alone, with no change of the text.
    const again = await ChannelPages.applyLive('c', 'p', 'ann', 'annann', 1, [], 1000, yes, 'Rules again');
    expect(again).toMatchObject({ ok: true, seq: 2, page: { title: 'Rules again', tags: ['home'], body: 'see [[Plan]]' } });
  });

  it('keeps nothing of a change that is refused, too long, made from a text it cannot have, or under a title taken', async () => {
    page('abc');
    const { since, ops } = await typed('annann', 'abc and words');
    const nothingKept = () => { expect(mockDb.ops).toHaveLength(0); expect(mockDb.pages.get('p')!.body).toBe('abc'); };
    const check = jest.fn(async () => false);
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 1000, check, 'T')).toEqual({ ok: false, why: 'refused' });
    expect(check).toHaveBeenCalledWith('abc and words', 'T');
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 5, yes)).toEqual({ ok: false, why: 'too_long' });
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', 7, ops, 1000, yes)).toEqual({ ok: false, why: 'resync' });
    const stranger: CrdtOp[] = [{ t: 'del', r: 'nobody', c: 9, n: 1 }];
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', 0, stranger, 1000, yes)).toEqual({ ok: false, why: 'resync' });
    const huge: CrdtOp[] = [{ t: 'ins', r: 'annann', c: 50, o: null, s: 'x'.repeat(20_000) }];
    const many = Array.from({ length: 11 }, (_, i) => ({ ...huge[0]!, c: 50 + i * 20_000 })) as CrdtOp[];
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', 0, many, 1_000_000, yes)).toEqual({ ok: false, why: 'too_long' });
    expect(await ChannelPages.applyLive('c', 'nope', 'ann', 'annann', 0, ops, 1000, yes)).toEqual({ ok: false, why: 'not_found' });
    nothingKept();
    mockDb.fail = (sql) => { if (/^UPDATE channel_pages/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); };
    expect(await ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 1000, yes, 'Taken')).toEqual({ ok: false, why: 'title_taken' });
    mockDb.fail = (sql) => { if (/^UPDATE channel_pages/.test(sql)) throw new Error('down'); };
    await expect(ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 1000, yes)).rejects.toThrow('down');
  });

  it('keeps the text from before typing together, then a version every few minutes and when somebody else begins', async () => {
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000);
      page('a');
      let text = 'a';
      const type = async (more: string, who = 'ann', replica = 'annann') => {
        text += more;
        const { since, ops } = await typed(replica, text);
        return ChannelPages.applyLive('c', 'p', who, replica, since, ops, 1000, yes);
      };
      await type('b');
      // What was there before anybody typed together is kept at once.
      expect(mockDb.versions).toEqual([expect.objectContaining({ body: 'a' })]);
      await type('c');
      expect(mockDb.versions).toHaveLength(1);
      now.mockReturnValue(1_000 + LIVE_HISTORY_EVERY_MS);
      await type('d');
      expect(mockDb.versions).toHaveLength(2);
      expect(mockDb.versions[1]).toMatchObject({ body: 'abc' });
      await type('e');
      expect(mockDb.versions).toHaveLength(2);
      // Somebody else begins: what Ann wrote is kept as it was.
      await type('f', 'ben', 'benben');
      expect(mockDb.versions).toHaveLength(3);
      expect(mockDb.versions[2]).toMatchObject({ body: 'abcde' });
      await type('g', 'ben', 'benben');
      expect(mockDb.versions).toHaveLength(3);
      expect(mockDb.pruned.length).toBe(3);
      expect(mockDb.pruned.every((params) => params[1] === VERSIONS_KEPT)).toBe(true);
    } finally { now.mockRestore(); }
  });

  it('clears out old changes past so many, and a device that needed them loads the text again', async () => {
    page('');
    let text = '';
    for (let i = 0; i <= OPS_KEPT; i += 1) {
      text += String(i % 10);
      const { since, ops } = await typed('annann', text);
      expect((await ChannelPages.applyLive('c', 'p', 'ann', 'annann', since, ops, 100_000, yes)).ok).toBe(true);
    }
    const live = mockDb.live.get('p')!;
    expect(live).toMatchObject({ seq: OPS_KEPT + 1, compactedSeq: OPS_KEPT + 1 });
    expect(mockDb.ops).toHaveLength(0);
    expect(textOf(decodeDoc(String(live.state))!)).toBe(text);
    expect(await ChannelPages.changesSince('c', 'p', 3)).toBeNull();
    expect(await ChannelPages.changesSince('c', 'p', OPS_KEPT + 1)).toMatchObject({ seq: OPS_KEPT + 1, changes: [] });
    expect(await ChannelPages.changesSince('c', 'p', OPS_KEPT + 2)).toBeNull();
  });

  it('answers for a page that is not typed together yet, and says when there is no page', async () => {
    expect(await ChannelPages.changesSince('c', 'p', 0)).toBe('not_found');
    page('words', { tags: ['t'] });
    expect(await ChannelPages.changesSince('c', 'p', 0)).toEqual({ seq: 0, changes: [], version: 1, title: 'Rules', tags: ['t'] });
  });

  it('follows a page saved whole while it is typed together, as a change of the server’s own', async () => {
    page('Be kind');
    // Not typed together: saving whole writes no change.
    expect((await ChannelPages.changePage('c', 'p', 'u', 1, 'Rules', 'Be nice')).ok).toBe(true);
    expect(mockDb.ops).toHaveLength(0);
    await ChannelPages.liveOf('c', 'p');
    const doc = decodeDoc(String(mockDb.live.get('p')!.state))!;
    const mine = localInsert(doc, 'annann', 7, '!')!;
    expect(textOf(doc)).toBe('Be nice!');
    expect((await ChannelPages.changePage('c', 'p', 'u', 2, 'Rules', 'Be very nice')).ok).toBe(true);
    expect(mockDb.ops).toEqual([expect.objectContaining({ seq: 1, replica: SERVER_REPLICA })]);
    // A device typing meanwhile takes the server's change in and agrees.
    for (const op of JSON.parse(String(mockDb.ops[0]!.ops)) as CrdtOp[]) applyOp(doc, op);
    const later = await ChannelPages.applyLive('c', 'p', 'ann', 'annann', 0, [mine], 1000, yes);
    expect(later).toMatchObject({ ok: true, seq: 2, page: { body: 'Be very nice!' } });
    expect(textOf(doc)).toBe('Be very nice!');
    // The same text again changes nothing of the shared text.
    expect((await ChannelPages.changePage('c', 'p', 'u', 4, 'Rules 2', 'Be very nice!')).ok).toBe(true);
    expect(mockDb.ops).toHaveLength(2);
  });
});
