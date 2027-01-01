// What the stores of the media library, channel forms, Continuity offers, Labs switches and personal notes do with what
// the database answers: how rows are read back, which answer means full, changed, gone or taken, and what is written
// with what. The statements themselves run against real PostgreSQL in tests/pg-integration (media-library, channel-forms,
// handoff, labs, workspace, automation, channel-pages); here a stand-in answers each statement so every outcome can be reached.
type Result = { rows: Array<Record<string, unknown>>; rowCount?: number | null };
type Answer = (sql: string, params: unknown[]) => Result | Promise<Result> | undefined;
let mockAnswer: Answer = () => undefined;
const mockSeen: Array<[string, unknown[]]> = [];
const mockQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
  mockSeen.push([sql.replace(/\s+/g, ' ').trim(), params]);
  return (await mockAnswer(sql, params)) ?? { rows: [], rowCount: 0 };
});
const mockClient = { query: mockQuery, release: jest.fn() };
const mockPool = { query: mockQuery, connect: jest.fn(async () => mockClient) };

jest.mock('../db/postgres/pool', () => ({ pool: mockPool }));
jest.mock('../db/loader', () => ({ __esModule: true, default: { get _pool() { return mockPool; } } }));
jest.mock('../db/postgres/transaction', () => ({ withTransaction: async (fn: (c: unknown) => unknown) => fn(mockClient) }));

import { MediaLibrary } from '../db/repositories/MediaLibraryRepository';
import { ChannelForms } from '../db/repositories/ChannelFormRepository';
import { Handoffs } from '../db/repositories/HandoffRepository';
import { Labs } from '../db/repositories/LabsRepository';
import { PersonalNotes, NOTES_MAX, NOTE_VERSIONS_KEPT } from '../db/repositories/PersonalNoteRepository';
import { Automations, KEEP_RUNS } from '../db/repositories/AutomationRepository';
import ChannelPages, { PAGES_MAX, TASKS_MAX, VERSIONS_KEPT } from '../db/repositories/ChannelPageRepository';
import { COLLECTIONS_MAX, HISTORY_MAX } from '../lib/mediaLibrary';
import { FORMS_PER_CHANNEL, FORM_VERSIONS_KEPT } from '../lib/channelForms';
import { PENDING_MAX } from '../lib/handoff';

const rows = (...r: Array<Record<string, unknown>>): Result => ({ rows: r, rowCount: r.length });
const when = (map: Array<[RegExp, Result | ((params: unknown[]) => Result)]>): Answer => (sql, params) => {
  for (const [re, out] of map) if (re.test(sql)) return typeof out === 'function' ? out(params) : out;
  return undefined;
};
const sqlOf = (re: RegExp) => mockSeen.filter(([s]) => re.test(s));

beforeEach(() => {
  mockAnswer = () => undefined;
  mockSeen.length = 0;
  jest.clearAllMocks();
});

describe('the media library store', () => {
  const ROW = { _id: 'l', userId: 'u', kind: 'playlist', name: 'Trip', items: [{ url: 'https://a.example' }], channelId: 'c', revision: '2', createdAt: '1', updatedAt: '3' };

  it('reads collections back, with no items or channel when there are none', async () => {
    mockAnswer = when([[/FROM media_collections WHERE "userId"/, rows(ROW, { ...ROW, _id: 'm', items: null, channelId: null })]]);
    expect(await MediaLibrary.list('u')).toEqual([
      { id: 'l', userId: 'u', kind: 'playlist', name: 'Trip', items: [{ url: 'https://a.example' }], channelId: 'c', revision: 2, createdAt: 1, updatedAt: 3 },
      expect.objectContaining({ id: 'm', items: [], channelId: null }),
    ]);
    mockAnswer = () => rows();
    expect(await MediaLibrary.get('u', 'x')).toBeNull();
  });

  it('makes one within the limit, in a transaction, and undoes it when a statement fails', async () => {
    mockAnswer = when([[/COUNT\(\*\)/, rows({ n: COLLECTIONS_MAX })]]);
    expect(await MediaLibrary.create('u', 'album', 'A', [])).toEqual({ ok: false, why: 'full' });
    expect(sqlOf(/^ROLLBACK/)).toHaveLength(1);
    mockSeen.length = 0;
    mockAnswer = when([[/COUNT\(\*\)/, rows({ n: 0 })], [/INSERT INTO media_collections/, rows(ROW)]]);
    expect(await MediaLibrary.create('u', 'playlist', 'Trip', ROW.items as never)).toEqual({ ok: true, value: expect.objectContaining({ id: 'l' }) });
    expect(sqlOf(/INSERT INTO media_collections/)[0]![1]![4]).toBe(JSON.stringify(ROW.items));
    expect(sqlOf(/^COMMIT/)).toHaveLength(1);
    mockAnswer = when([[/COUNT\(\*\)/, rows()]]);
    await expect(MediaLibrary.create('u', 'album', 'A', [])).rejects.toThrow();
    mockAnswer = (sql) => { if (/^ROLLBACK/.test(sql)) throw new Error('gone'); if (/COUNT/.test(sql)) throw new Error('down'); return undefined; };
    await expect(MediaLibrary.create('u', 'album', 'A', [])).rejects.toThrow('down');
    expect(mockClient.release).toHaveBeenCalledTimes(4);
  });

  it('changes one only from its revision, saying whether it changed meanwhile or is gone', async () => {
    mockAnswer = when([[/^UPDATE media_collections SET name/, rows(ROW)]]);
    expect(await MediaLibrary.change('u', 'l', 1, 'Trip', [])).toEqual({ ok: true, value: expect.objectContaining({ revision: 2 }) });
    mockAnswer = when([[/^SELECT \* FROM media_collections WHERE _id/, rows(ROW)]]);
    expect(await MediaLibrary.change('u', 'l', 1, 'Trip', [])).toEqual({ ok: false, why: 'changed', current: expect.objectContaining({ id: 'l' }) });
    mockAnswer = () => rows();
    expect(await MediaLibrary.change('u', 'l', 1, 'Trip', [])).toEqual({ ok: false, why: 'missing' });
  });

  it('removes, shares and takes out', async () => {
    mockAnswer = () => ({ rows: [], rowCount: 1 });
    expect(await MediaLibrary.remove('u', 'l')).toBe(true);
    expect(await MediaLibrary.unshareFrom('c', 'l')).toBe(true);
    mockAnswer = () => ({ rows: [], rowCount: 0 });
    expect(await MediaLibrary.remove('u', 'l')).toBe(false);
    expect(await MediaLibrary.unshareFrom('c', 'l')).toBe(false);
    expect(await MediaLibrary.share('u', 'l', 'c')).toBeNull();
    mockAnswer = () => rows(ROW);
    expect(await MediaLibrary.share('u', 'l', 'c')).toEqual(expect.objectContaining({ channelId: 'c' }));
    mockAnswer = () => rows({ ...ROW, ownerName: 'Ann' }, { ...ROW, _id: 'm', ownerName: null });
    expect((await MediaLibrary.sharedTo('c', 's')).map((c) => c.ownerName)).toEqual(['Ann', '']);
  });

  it('keeps a history only for those who turned it on, clears it when turned off, and keeps at most so many lines', async () => {
    mockAnswer = () => rows();
    expect(await MediaLibrary.historyOn('u')).toBe(false);
    mockAnswer = () => rows({ history: true });
    expect(await MediaLibrary.historyOn('u')).toBe(true);
    await MediaLibrary.setHistory('u', true);
    expect(sqlOf(/DELETE FROM media_history/)).toHaveLength(0);
    await MediaLibrary.setHistory('u', false);
    expect(sqlOf(/DELETE FROM media_history/)).toHaveLength(1);
    mockAnswer = () => rows({ source: 'watch', ref: 'r', title: null, at: '5' }, { source: 'watch', ref: 's', title: 'T', at: 4 });
    expect(await MediaLibrary.history('u')).toEqual([{ source: 'watch', ref: 'r', title: null, at: 5 }, { source: 'watch', ref: 's', title: 'T', at: 4 }]);

    mockSeen.length = 0;
    expect(await MediaLibrary.record([], 'watch', 'r', null)).toBe(0);
    expect(mockSeen).toEqual([]);
    mockAnswer = when([[/INSERT INTO media_history/, rows()]]);
    expect(await MediaLibrary.record(['u'], 'watch', 'r', null, 1)).toBe(0);
    expect(sqlOf(/DELETE FROM media_history h/)).toHaveLength(0);
    mockAnswer = when([[/INSERT INTO media_history/, rows({ userId: 'u' }, { userId: 'v' })]]);
    expect(await MediaLibrary.record(['u', 'v', 'w'], 'watch', 'r', null, 1)).toBe(2);
    expect(sqlOf(/DELETE FROM media_history h/)[0]![1]).toEqual([['u', 'v'], HISTORY_MAX]);
    await MediaLibrary.clearHistory('u');
    expect(sqlOf(/DELETE FROM media_history WHERE "userId"/)).toEqual([[expect.any(String), ["u"]]]);
  });
});

describe('the channel forms store', () => {
  const ROW = { _id: 'f', serverId: 's', channelId: 'c', title: 'T', description: null, questions: null, anonymous: true, closed: false, createdBy: null, createdAt: '1', updatedAt: '2' };

  it('reads forms back with what is missing made plain', async () => {
    mockAnswer = () => rows(ROW);
    expect(await ChannelForms.get('f', 'c')).toEqual({ id: 'f', serverId: 's', channelId: 'c', title: 'T', description: '', questions: [], anonymous: true, closed: false, createdBy: null, createdAt: 1, updatedAt: 2 });
    mockAnswer = () => rows({ ...ROW, responses: '3', answered: true }, { ...ROW, _id: 'g', responses: 0, answered: null, anonymous: 'yes', closed: true, createdBy: 'ann', description: 'D' });
    expect((await ChannelForms.list('c', 'u')).map((f) => [f.id, f.responses, f.answered, f.anonymous, f.closed, f.createdBy, f.description]))
      .toEqual([['f', 3, true, true, false, null, ''], ['g', 0, false, false, true, 'ann', 'D']]);
    mockAnswer = () => rows();
    expect(await ChannelForms.get('x', 'c')).toBeNull();
  });

  it('makes one only while the channel has room', async () => {
    mockAnswer = () => rows();
    expect(await ChannelForms.create({ serverId: 's', channelId: 'c', title: 'T', description: '', questions: [], anonymous: false, createdBy: 'u' })).toBeNull();
    expect(mockSeen[0]![1].slice(-1)).toEqual([FORMS_PER_CHANNEL]);
    mockAnswer = () => rows(ROW);
    expect(await ChannelForms.create({ serverId: 's', channelId: 'c', title: 'T', description: '', questions: [], anonymous: true, createdBy: null })).toEqual(expect.objectContaining({ id: 'f' }));
  });

  it('changes only what is given; questions and a form made named again wait for nobody to have answered', async () => {
    mockAnswer = () => rows(ROW);
    await ChannelForms.update('f', 'c', { title: 'New', closed: true }, 9);
    expect(mockSeen[0]![0]).toContain('SET title = $4, closed = $5, "updatedAt" = $3');
    expect(mockSeen[0]![0]).not.toContain('NOT EXISTS');
    expect(mockSeen[0]![1]).toEqual(['f', 'c', 9, 'New', true]);
    mockSeen.length = 0;
    await ChannelForms.update('f', 'c', { description: 'D', questions: [], anonymous: false });
    expect(mockSeen[0]![0]).toContain('questions = $5::jsonb');
    expect(mockSeen[0]![0]).toContain('NOT EXISTS');

    mockAnswer = when([[/^SELECT/, rows(ROW)]]);
    expect(await ChannelForms.update('f', 'c', { questions: [] })).toBe('answered');
    mockAnswer = () => rows();
    expect(await ChannelForms.update('f', 'c', { anonymous: false })).toBeNull();
    expect(await ChannelForms.update('f', 'c', { anonymous: true })).toBeNull();
    expect(mockSeen.filter(([s]) => /^SELECT/.test(s))).toHaveLength(2);
  });

  it('keeps the form as it was when what it asks or how changes, in the same statement; opening or closing keeps nothing', async () => {
    mockAnswer = () => rows(ROW);
    mockSeen.length = 0;
    await ChannelForms.update('f', 'c', { closed: true }, 9);
    expect(mockSeen[0]![0]).toMatch(/^UPDATE channel_forms/);
    mockSeen.length = 0;
    await ChannelForms.update('f', 'c', { title: 'New', closed: true }, 9);
    const [sql, params] = mockSeen[0]!;
    expect(sql).toMatch(/^WITH b AS/);
    expect(sql).toContain('INSERT INTO channel_form_versions');
    expect(sql).toContain('WHERE (b.title IS DISTINCT FROM $4)');
    expect(sql).toContain(`version <= (SELECT version FROM kept) - ${FORM_VERSIONS_KEPT}`);
    expect(sql).not.toContain('closed IS DISTINCT');
    expect(sql).not.toContain('NOT EXISTS');
    expect(params).toEqual(['f', 'c', 9, 'New', true]);
    mockSeen.length = 0;
    // New questions, and a form made named again, keep a version only when the change itself is made.
    await ChannelForms.update('f', 'c', { questions: [], anonymous: false });
    expect(mockSeen[0]![0]).toContain('b.questions IS DISTINCT FROM $4::jsonb OR b.anonymous IS DISTINCT FROM $5');
    expect(mockSeen[0]![0].match(/NOT EXISTS/g)).toHaveLength(2);
  });

  it('lists the earlier versions of a form of the channel and reads one as it was', async () => {
    mockAnswer = () => rows();
    expect(await ChannelForms.versions('f', 'c')).toBeNull();
    expect(await ChannelForms.version('f', 'c', 1)).toBeNull();
    mockAnswer = () => rows({ _id: 'f', version: null, title: null, questions: null, savedAt: null });
    expect(await ChannelForms.versions('f', 'c')).toEqual([]);
    mockAnswer = () => rows({ _id: 'f', version: 2, title: 'Old', questions: '3', savedAt: '7' });
    expect(await ChannelForms.versions('f', 'c')).toEqual([{ version: 2, title: 'Old', questions: 3, savedAt: 7 }]);
    expect(mockSeen.at(-1)![1]).toEqual(['f', 'c', FORM_VERSIONS_KEPT]);
    mockAnswer = () => rows({ version: '2', title: 'Old', description: null, questions: null, anonymous: true, savedAt: '7' });
    expect(await ChannelForms.version('f', 'c', 2)).toEqual({ version: 2, title: 'Old', description: '', questions: [], anonymous: true, savedAt: 7 });
    expect(mockSeen.at(-1)![1]).toEqual(['f', 'c', 2]);
  });

  it('removes, reads, keeps and withdraws an answer, and lists every answer with the name the person has now', async () => {
    mockAnswer = () => ({ rows: [], rowCount: null });
    expect(await ChannelForms.remove('f', 'c')).toBe(false);
    expect(await ChannelForms.answer('f', 'u', {})).toBe(false);
    expect(await ChannelForms.withdraw('f', 'u')).toBe(false);
    expect(await ChannelForms.answersOf('f', 'u')).toBeNull();
    mockAnswer = () => rows({ n: 0 });
    expect(await ChannelForms.remove('f', 'c')).toBe(false);
    mockAnswer = () => rows({ n: 1 });
    expect(await ChannelForms.remove('f', 'c')).toBe(true);
    // The form and its earlier versions go in one statement, those of this channel only.
    expect(mockSeen.at(-1)![0]).toMatch(/^WITH gone AS \(DELETE FROM channel_forms WHERE _id = \$1 AND "channelId" = \$2 RETURNING _id\)/);
    expect(mockSeen.at(-1)![0]).toContain('DELETE FROM channel_form_versions WHERE "formId" IN (SELECT _id FROM gone) AND "channelId" = $2');
    expect(mockSeen.at(-1)![1]).toEqual(['f', 'c']);
    mockAnswer = () => ({ rows: [{ answers: { a: 'x' }, updatedAt: '4', userId: 'u', name: null }], rowCount: 1 });
    expect(await ChannelForms.answer('f', 'u', { a: 'x' })).toBe(true);
    expect(await ChannelForms.withdraw('f', 'u')).toBe(true);
    expect(await ChannelForms.answersOf('f', 'u')).toEqual({ answers: { a: 'x' }, updatedAt: 4 });
    expect(await ChannelForms.responses('f')).toEqual([{ userId: 'u', name: null, answers: { a: 'x' }, updatedAt: 4 }]);
    mockAnswer = () => rows({ userId: 'u', name: 'Ann', answers: {}, updatedAt: 1 });
    expect((await ChannelForms.responses('f'))[0]!.name).toBe('Ann');
  });
});

describe('the Continuity store', () => {
  const ROW = { _id: 'o', userId: 'u', fromSession: 'a', fromClient: null, toSession: 'b', kind: 'link', payload: { kind: 'link', url: 'https://x.example/' }, createdAt: '1', expiresAt: '2' };

  it('removes offers past their minute before making one, and makes none past the limit', async () => {
    mockAnswer = when([[/^INSERT/, rows()]]);
    expect(await Handoffs.create({ id: 'o', userId: 'u', fromSession: 'a', fromClient: null, toSession: 'b', kind: 'link', payload: ROW.payload as never }, 100)).toBeNull();
    expect(mockSeen[0]).toEqual(['DELETE FROM handoffs WHERE "expiresAt" <= $1', [100]]);
    expect(mockSeen[1]![1].slice(-1)).toEqual([PENDING_MAX]);
    mockAnswer = when([[/^INSERT/, rows({ ...ROW, fromClient: 'web' })]]);
    expect(await Handoffs.create({ id: 'o', userId: 'u', fromSession: 'a', fromClient: 'web', toSession: 'b', kind: 'link', payload: ROW.payload as never })).toEqual(expect.objectContaining({ fromClient: 'web', createdAt: 1, expiresAt: 2 }));
  });

  it('an offer is taken or dropped once, and what waits is listed', async () => {
    mockAnswer = () => rows();
    expect(await Handoffs.take('u', 'o', 'b')).toBeNull();
    expect(await Handoffs.drop('u', 'o', 'b')).toBeNull();
    expect(await Handoffs.waiting('u', 'b')).toEqual([]);
    mockAnswer = () => rows(ROW);
    expect(await Handoffs.take('u', 'o', 'b')).toEqual(expect.objectContaining({ id: 'o', fromClient: null }));
    expect(await Handoffs.drop('u', 'o', 'a')).toEqual(expect.objectContaining({ id: 'o' }));
    expect(await Handoffs.waiting('u', 'b')).toHaveLength(1);
  });
});

describe('the Labs store', () => {
  it('reads switches and their history, for one feature or all, and writes both together', async () => {
    mockAnswer = () => rows({ id: 'automation', killed: true, note: null, updatedBy: null, updatedAt: '5', signature: 'sig' }, { id: 'x', killed: 'no', note: 'n', updatedBy: 'op', updatedAt: 6, signature: 's' });
    expect(await Labs.switches()).toEqual([
      { id: 'automation', killed: true, note: '', updatedBy: null, updatedAt: 5, signature: 'sig' },
      { id: 'x', killed: false, note: 'n', updatedBy: 'op', updatedAt: 6, signature: 's' },
    ]);
    mockAnswer = () => rows({ _id: 'h', featureId: 'automation', killed: true, note: null, changedBy: null, changedAt: '7', signature: 's' }, { _id: 'i', featureId: 'x', killed: false, note: 'n', changedBy: 'op', changedAt: 8, signature: 's' });
    expect(await Labs.history('automation', 5)).toEqual([
      { _id: 'h', featureId: 'automation', killed: true, note: '', changedBy: null, changedAt: 7, signature: 's' },
      expect.objectContaining({ changedBy: 'op', note: 'n' }),
    ]);
    expect(mockSeen[1]![1]).toEqual(['automation', 5]);
    await Labs.history(null, 3);
    expect(mockSeen[2]![1]).toEqual([3]);
    mockSeen.length = 0;
    await Labs.set({ id: 'automation', killed: true, note: 'n', updatedBy: 'op', updatedAt: 9, signature: 's' });
    expect(mockSeen.map(([s]) => s.slice(0, 30))).toEqual(['INSERT INTO lab_switches (id, ', 'INSERT INTO lab_switch_history']);
  });
});

describe('the personal notes store', () => {
  const ROW = { _id: 'n', title: 'Ideas', tags: ['a', 5], version: '2', updatedAt: '3', body: 'See [[Plans]]', links: null, createdAt: '1' };

  it('lists, searches and reads notes back, with only text tags and links', async () => {
    mockAnswer = () => rows({ ...ROW, snippet: 'See' }, { ...ROW, _id: 'm', tags: null, snippet: null });
    expect(await PersonalNotes.list('u', 'ide%', 'a')).toEqual([
      { id: 'n', title: 'Ideas', tags: ['a'], version: 2, updatedAt: 3, snippet: 'See' },
      expect.objectContaining({ id: 'm', tags: [], snippet: '' }),
    ]);
    expect(mockSeen[0]![1]).toEqual(['u', 'ide\\%', 'a', 500, 'ide%'].map((v) => (v === 'ide\\%' ? expect.stringContaining('ide') : v)));
    await PersonalNotes.list('u');
    expect(mockSeen[1]![1]).toEqual(['u', null, null, 500, null]);
    mockAnswer = () => rows(ROW);
    expect(await PersonalNotes.find('u', 'n')).toEqual({ id: 'n', title: 'Ideas', tags: ['a'], version: 2, updatedAt: 3, body: 'See [[Plans]]', links: [], createdAt: 1 });
    expect((await PersonalNotes.allOf('u'))[0]!.id).toBe('n');
    expect(await PersonalNotes.backlinks('u', 'Plans')).toEqual([{ id: 'n', title: 'Ideas', tags: ['a'], version: 2, updatedAt: 3 }]);
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['u', 'plans']);
    mockAnswer = () => rows({ ...ROW, links: ['plans'] });
    expect(await PersonalNotes.linkMap('u')).toEqual([{ id: 'n', title: 'Ideas', tags: ['a'], links: ['plans'] }]);
    mockAnswer = () => rows();
    expect(await PersonalNotes.find('u', 'x')).toBeNull();
  });

  it('makes one within the limit; a title taken is said, anything else is not hidden', async () => {
    mockAnswer = when([[/count\(\*\)/, rows({ n: NOTES_MAX })]]);
    expect(await PersonalNotes.create('u', { title: 'T', body: 'b', tags: [], links: [] })).toEqual({ ok: false, why: 'full' });
    mockAnswer = when([[/count\(\*\)/, rows({ n: 0 })], [/^INSERT/, rows(ROW)]]);
    expect(await PersonalNotes.create('u', { title: 'T', body: 'b', tags: ['a'], links: [] })).toEqual({ ok: true, value: expect.objectContaining({ id: 'n' }) });
    mockAnswer = (sql) => { if (/^INSERT/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); return /count/.test(sql) ? rows({ n: 0 }) : undefined; };
    expect(await PersonalNotes.create('u', { title: 'T', body: 'b', tags: [], links: [] })).toEqual({ ok: false, why: 'title_taken' });
    mockAnswer = (sql) => { if (/^INSERT/.test(sql)) throw new Error('down'); return /count/.test(sql) ? rows({ n: 0 }) : undefined; };
    await expect(PersonalNotes.create('u', { title: 'T', body: 'b', tags: [], links: [] })).rejects.toThrow('down');
  });

  it('changes one from its version, keeping the old one and only so many; nothing changed writes nothing', async () => {
    mockAnswer = () => rows();
    expect(await PersonalNotes.change('u', 'n', 2, { title: 'T', body: 'b', links: [] })).toEqual({ ok: false, why: 'not_found' });
    mockAnswer = when([[/FOR UPDATE/, rows(ROW)]]);
    expect(await PersonalNotes.change('u', 'n', 1, { title: 'T', body: 'b', links: [] })).toEqual({ ok: false, why: 'changed', value: expect.objectContaining({ version: 2 }) });
    mockSeen.length = 0;
    expect(await PersonalNotes.change('u', 'n', 2, { title: 'Ideas', body: 'See [[Plans]]', links: [] })).toEqual({ ok: true, value: expect.objectContaining({ id: 'n' }) });
    expect(mockSeen).toHaveLength(1);
    mockAnswer = when([[/FOR UPDATE/, rows(ROW)], [/^UPDATE personal_notes/, rows({ ...ROW, version: 3, title: 'New' })]]);
    expect(await PersonalNotes.change('u', 'n', 2, { title: 'New', body: 'b', tags: ['z'], links: ['x'] })).toEqual({ ok: true, value: expect.objectContaining({ version: 3 }) });
    expect(sqlOf(/^DELETE FROM personal_note_versions/)[0]![1]).toEqual(['n', 2 - NOTE_VERSIONS_KEPT]);
    expect(sqlOf(/^UPDATE personal_notes/)[0]![1]![3]).toBe(JSON.stringify(['z']));
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); return /FOR UPDATE/.test(sql) ? rows(ROW) : undefined; };
    expect(await PersonalNotes.change('u', 'n', 2, { title: 'Taken', body: 'b', links: [] })).toEqual({ ok: false, why: 'title_taken' });
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw new Error('down'); return /FOR UPDATE/.test(sql) ? rows(ROW) : undefined; };
    await expect(PersonalNotes.change('u', 'n', 2, { title: 'Other', body: 'b', links: [] })).rejects.toThrow('down');
  });

  it('removes one, and lists and reads its versions', async () => {
    mockAnswer = () => ({ rows: [], rowCount: null });
    expect(await PersonalNotes.remove('u', 'n')).toBe(false);
    expect(await PersonalNotes.version('u', 'n', 1)).toBeNull();
    mockAnswer = () => ({ rows: [{ version: '1', title: 'Old', savedAt: '9', body: 'was' }], rowCount: 1 });
    expect(await PersonalNotes.remove('u', 'n')).toBe(true);
    expect(await PersonalNotes.versions('u', 'n')).toEqual([{ version: 1, title: 'Old', savedAt: 9 }]);
    expect(await PersonalNotes.version('u', 'n', 1)).toEqual({ title: 'Old', body: 'was' });
  });
});

describe('the automation store', () => {
  const WF = { _id: 'w', serverId: 's', name: 'N', createdBy: null, version: '2', definition: { trigger: { type: 'manual' } }, triggerType: 'manual', paused: true, pauseReason: null, failures: '1', nextRunAt: null, createdAt: '1', updatedAt: '2' };
  const RUN = { _id: 'r', workflowId: 'w', serverId: 's', version: 1, triggerType: 'manual', test: true, status: 'waiting', state: {}, context: {}, log: null, code: null, resumeAt: '5', startedBy: null, startedAt: '1', finishedAt: null };

  it('reads workflows and runs back, with what is missing made plain', async () => {
    mockAnswer = () => rows(WF, { ...WF, _id: 'x', createdBy: 'u', pauseReason: 'BY_PERSON', nextRunAt: '9', paused: 'no' });
    const [a, b] = await Automations.list('s');
    expect(a).toEqual({ _id: 'w', serverId: 's', name: 'N', createdBy: null, version: 2, definition: WF.definition, triggerType: 'manual', paused: true, pauseReason: null, failures: 1, nextRunAt: null, createdAt: 1, updatedAt: 2 });
    expect([b!.createdBy, b!.pauseReason, b!.nextRunAt, b!.paused]).toEqual(['u', 'BY_PERSON', 9, false]);
    expect(await Automations.active('s', 'manual')).toHaveLength(2);
    expect(await Automations.dueSchedules(10)).toHaveLength(2);
    expect(await Automations.get('w', 's')).toEqual(expect.objectContaining({ _id: 'w' }));
    mockAnswer = () => rows(RUN, { ...RUN, _id: 'q', log: [{ kind: 'stop' }], code: 'X', startedBy: 'u', finishedAt: '7', resumeAt: null, test: 'no' });
    const [r, q] = await Automations.runs('w', 0);
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['w', 1]);
    expect(r).toEqual(expect.objectContaining({ _id: 'r', log: [], code: null, resumeAt: 5, startedBy: null, finishedAt: null, test: true }));
    expect([q!.log, q!.code, q!.startedBy, q!.finishedAt, q!.resumeAt, q!.test]).toEqual([[{ kind: 'stop' }], 'X', 'u', 7, null, false]);
    await Automations.runs('w', 999);
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['w', KEEP_RUNS]);
    await Automations.runs('w');
    expect(await Automations.getRun('r', 'w')).toEqual(expect.objectContaining({ _id: 'r' }));
    expect(await Automations.claimWaiting(1, 'o', 10, 5)).toHaveLength(2);
    expect(mockSeen.slice(-1)[0]![1]).toEqual([1, 'o', 11, 5]);
    mockAnswer = () => rows();
    expect(await Automations.get('w', 's')).toBeNull();
    expect(await Automations.getRun('r', 'w')).toBeNull();
    expect(await Automations.count('s')).toBe(0);
    mockAnswer = () => rows({ n: '3' });
    expect(await Automations.count('s')).toBe(3);
  });

  it('a new workflow and every save keep a version; a save over another is refused', async () => {
    mockAnswer = when([[/^INSERT INTO automation_workflows/, rows(WF)]]);
    expect((await Automations.create({ serverId: 's', name: 'N', createdBy: 'u', definition: WF.definition as never }, 5))._id).toBe('w');
    expect(sqlOf(/^INSERT INTO automation_versions/)).toHaveLength(1);
    mockAnswer = () => rows();
    expect(await Automations.save('w', 's', { name: 'N', definition: WF.definition as never, savedBy: 'u' })).toBeNull();
    mockAnswer = when([[/FOR UPDATE/, rows({ version: 2 })], [/^UPDATE automation_workflows/, rows({ ...WF, version: 3 })]]);
    expect(await Automations.save('w', 's', { name: 'N', definition: WF.definition as never, savedBy: 'u', expectedVersion: 1 })).toBe('conflict');
    expect((await Automations.save('w', 's', { name: 'N', definition: WF.definition as never, savedBy: 'u', expectedVersion: 2 }) as { version: number }).version).toBe(3);
    expect((await Automations.save('w', 's', { name: 'N', definition: WF.definition as never, savedBy: 'u' }) as { version: number }).version).toBe(3);
    expect(sqlOf(/^INSERT INTO automation_versions/).slice(-1)[0]![1]![1]).toBe(3);
  });

  it('pauses with a reason and resumes from a time; a resumed workflow starts its failures again', async () => {
    mockAnswer = () => rows(WF);
    await Automations.setPaused('w', 's', true, 'BY_PERSON', 9, 1);
    expect(mockSeen[0]![1]).toEqual(['w', 's', true, 'BY_PERSON', null, 1]);
    await Automations.setPaused('w', 's', false, 'BY_PERSON', 9, 1);
    expect(mockSeen[1]![1]).toEqual(['w', 's', false, null, 9, 1]);
    mockAnswer = () => rows();
    expect(await Automations.setPaused('w', 's', true, null, null)).toBeNull();
  });

  it('reads versions back, one or all', async () => {
    mockAnswer = () => rows({ version: '2', name: 'N', definition: {}, savedBy: null, savedAt: '4' }, { version: 1, name: 'O', definition: {}, savedBy: 'u', savedAt: 3 });
    expect(await Automations.versions('w')).toEqual([{ version: 2, name: 'N', definition: {}, savedBy: null, savedAt: 4 }, { version: 1, name: 'O', definition: {}, savedBy: 'u', savedAt: 3 }]);
    expect(await Automations.version('w', 2)).toEqual({ version: 2, name: 'N', definition: {}, savedBy: null, savedAt: 4 });
    mockAnswer = () => rows({ version: 1, name: 'O', definition: {}, savedBy: 'u', savedAt: 3 });
    expect((await Automations.version('w', 1))!.savedBy).toBe('u');
    mockAnswer = () => rows();
    expect(await Automations.version('w', 9)).toBeNull();
  });

  it('a failure in a row pauses only when it is the one that reaches the limit', async () => {
    mockAnswer = () => rows({ paused: true, pauseReason: 'FAILURES' });
    expect(await Automations.recordOutcome('w', true, 5)).toEqual({ paused: true });
    expect(await Automations.recordOutcome('w', false, 5)).toEqual({ paused: false });
    mockAnswer = () => rows({ paused: true, pauseReason: 'BY_PERSON' });
    expect(await Automations.recordOutcome('w', true, 5)).toEqual({ paused: false });
    mockAnswer = () => rows();
    expect(await Automations.recordOutcome('w', true, 5)).toEqual({ paused: false });
  });

  it('counts what it removed, paused, cancelled, claimed and wrote', async () => {
    mockAnswer = () => ({ rows: [], rowCount: null });
    expect(await Automations.remove('w', 's')).toBe(false);
    expect(await Automations.pauseOf('s', 'u', 'AUTHOR_LOST_RIGHTS')).toBe(0);
    expect(await Automations.cancelRun('r', 'w')).toBe(false);
    expect(await Automations.claimSchedule('w', 1, 2)).toBe(false);
    expect(await Automations.updateRun('r', { status: 'done', state: {} as never, log: [] })).toBe(false);
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['r', 'done', '{}', '[]', null, null, null, null]);
    mockAnswer = () => ({ rows: [], rowCount: 2 });
    expect(await Automations.remove('w', 's')).toBe(true);
    expect(await Automations.pauseOf('s', 'u', 'X')).toBe(2);
    expect(await Automations.cancelRun('r', 'w')).toBe(true);
    expect(await Automations.claimSchedule('w', 1, null)).toBe(true);
    expect(await Automations.updateRun('r', { status: 'failed', state: {} as never, log: [], code: 'X', resumeAt: 1, finishedAt: 2 }, 'o')).toBe(true);
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['r', 'failed', '{}', '[]', 'X', 1, 2, 'o']);
    await Automations.prune('w');
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['w', KEEP_RUNS]);
    mockAnswer = () => rows(RUN);
    expect((await Automations.startRun({ workflowId: 'w', serverId: 's', version: 1, triggerType: 'manual', test: false, state: {} as never, context: {} as never, startedBy: null, startedAt: 1 }))._id).toBe('r');
  });
});

describe('the channel pages store', () => {
  const PAGE = { _id: 'p', channelId: 'c', title: 'Rules', body: 'Be kind', version: '3', updatedBy: null, updatedAt: '4', createdBy: undefined, createdAt: '1', tags: ['a', 1], links: null };
  const TASK = { _id: 't', channelId: 'c', title: 'Do', done: false, status: 'doing', assigneeId: null, dueAt: null, version: '1', createdBy: 'u', createdAt: '1', updatedAt: '2' };
  const AT = { serverId: 's', channelId: 'c' };

  it('reads pages back with what is missing made plain', async () => {
    mockAnswer = () => rows(PAGE);
    expect(await ChannelPages.findPage('c', 'p')).toEqual({ id: 'p', channelId: 'c', title: 'Rules', body: 'Be kind', version: 3, updatedBy: null, updatedAt: 4, createdBy: null, createdAt: 1, tags: ['a'], links: [] });
    expect((await ChannelPages.listPages('c'))[0]).toEqual({ id: 'p', title: 'Rules', version: 3, updatedBy: null, updatedAt: 4, tags: ['a'] });
    expect((await ChannelPages.backlinks('c', 'Plans'))[0]!.id).toBe('p');
    expect(mockSeen.slice(-1)[0]![1]).toEqual(['c', 'plans']);
    mockAnswer = () => rows({ ...PAGE, links: ['x'], updatedBy: 'u' });
    expect(await ChannelPages.linkMap('c')).toEqual([{ id: 'p', title: 'Rules', tags: ['a'], links: ['x'] }]);
    mockAnswer = () => rows();
    expect(await ChannelPages.findPage('c', 'x')).toBeNull();
  });

  it('makes a page within the limit; a title taken is said, unless the same words of the same person came twice', async () => {
    mockAnswer = when([[/count\(\*\)/, rows({ n: PAGES_MAX })]]);
    expect(await ChannelPages.createPage(AT, 'u', 'T', 'b')).toEqual({ ok: false, why: 'full' });
    mockAnswer = when([[/count\(\*\)/, rows({ n: 0 })], [/^INSERT/, rows(PAGE)]]);
    expect(await ChannelPages.createPage(AT, 'u', 'T', 'b', ['a'], ['x'])).toEqual({ ok: true, value: expect.objectContaining({ id: 'p' }) });
    const taken = (again: Result) => (sql: string) => {
      if (/^INSERT/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' });
      if (/count/.test(sql)) return rows({ n: 0 });
      if (/version = 1/.test(sql)) return again;
      return undefined;
    };
    mockAnswer = taken(rows(PAGE));
    expect(await ChannelPages.createPage(AT, 'u', 'Rules', 'Be kind')).toEqual({ ok: true, value: expect.objectContaining({ id: 'p' }) });
    mockAnswer = taken(rows());
    expect(await ChannelPages.createPage(AT, 'u', 'Rules', 'Other')).toEqual({ ok: false, why: 'title_taken' });
    mockAnswer = (sql) => { if (/^INSERT/.test(sql)) throw new Error('down'); return /count/.test(sql) ? rows({ n: 0 }) : undefined; };
    await expect(ChannelPages.createPage(AT, 'u', 'T', 'b')).rejects.toThrow('down');
  });

  it('changes a page from its version, keeping the one before and only so many; nothing changed writes nothing', async () => {
    mockAnswer = () => rows();
    expect(await ChannelPages.changePage('c', 'p', 'u', 3, 'T', 'b')).toEqual({ ok: false, why: 'not_found' });
    mockAnswer = when([[/FOR UPDATE/, rows(PAGE)]]);
    expect(await ChannelPages.changePage('c', 'p', 'u', 2, 'T', 'b')).toEqual({ ok: false, why: 'changed', value: expect.objectContaining({ version: 3 }) });
    mockSeen.length = 0;
    expect(await ChannelPages.changePage('c', 'p', 'u', 3, 'Rules', 'Be kind')).toEqual({ ok: true, value: expect.objectContaining({ id: 'p' }) });
    expect(mockSeen).toHaveLength(1);
    mockAnswer = when([[/FOR UPDATE/, rows(PAGE)], [/^UPDATE channel_pages/, rows({ ...PAGE, version: 4 })]]);
    expect(await ChannelPages.changePage('c', 'p', 'u', 3, 'Rules', 'Be kind', ['b'])).toEqual({ ok: true, value: expect.objectContaining({ version: 4 }) });
    // Only so many are kept, counted by rows: the page number of a page typed together grows with every batch.
    expect(sqlOf(/^DELETE FROM channel_page_versions/)[0]![1]).toEqual(['p', VERSIONS_KEPT]);
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw Object.assign(new Error('dup'), { code: '23505' }); return /FOR UPDATE/.test(sql) ? rows(PAGE) : undefined; };
    expect(await ChannelPages.changePage('c', 'p', 'u', 3, 'Taken', 'b')).toEqual({ ok: false, why: 'title_taken' });
    mockAnswer = (sql) => { if (/^UPDATE/.test(sql)) throw new Error('down'); return /FOR UPDATE/.test(sql) ? rows(PAGE) : undefined; };
    await expect(ChannelPages.changePage('c', 'p', 'u', 3, 'Other', 'b')).rejects.toThrow('down');
  });

  it('removes pages and tasks, and reads earlier versions', async () => {
    mockAnswer = () => ({ rows: [], rowCount: null });
    expect(await ChannelPages.deletePage('c', 'p')).toBe(false);
    expect(await ChannelPages.deleteTask('c', 't')).toBe(false);
    expect(await ChannelPages.findVersion('c', 'p', 1)).toBeNull();
    mockAnswer = () => ({ rows: [{ version: '2', title: 'Old', savedBy: null, savedAt: '5', body: 'was' }, { version: 1, title: 'Older', savedBy: 'u', savedAt: 4, body: 'x' }], rowCount: 1 });
    expect(await ChannelPages.deletePage('c', 'p')).toBe(true);
    expect(await ChannelPages.deleteTask('c', 't')).toBe(true);
    expect(await ChannelPages.listVersions('c', 'p')).toEqual([{ version: 2, title: 'Old', savedBy: null, savedAt: 5 }, { version: 1, title: 'Older', savedBy: 'u', savedAt: 4 }]);
    expect(await ChannelPages.findVersion('c', 'p', 2)).toEqual({ title: 'Old', body: 'was' });
  });

  it('searches the pages of channels by words and a tag', async () => {
    expect(await ChannelPages.search([], 'x', null, 5)).toEqual([]);
    expect(mockSeen).toEqual([]);
    mockAnswer = () => rows({ ...PAGE, snippet: 'Be' }, { ...PAGE, _id: 'q', snippet: null });
    expect((await ChannelPages.search(['c'], 'kind', 'a', 5)).map((h) => [h.id, h.channelId, h.snippet])).toEqual([['p', 'c', 'Be'], ['q', 'c', '']]);
    expect(mockSeen[0]![1]!.slice(2)).toEqual(['a', 5, 'kind']);
    await ChannelPages.search(['c'], null, null, 5);
    expect(mockSeen[1]![1]!.slice(1)).toEqual([null, null, 5, null]);
  });

  it('reads tasks back; a task with no known column is in Done or To do by whether it is done', async () => {
    mockAnswer = () => rows(TASK, { ...TASK, _id: 'u', status: null, done: true, dueAt: '9', assigneeId: 'a' }, { ...TASK, _id: 'v', status: 'weird', done: false, createdBy: null });
    expect((await ChannelPages.listTasks('c')).map((t) => [t.id, t.status, t.done, t.dueAt, t.assigneeId, t.createdBy])).toEqual([
      ['t', 'doing', false, null, null, 'u'], ['u', 'done', true, 9, 'a', 'u'], ['v', 'todo', false, null, null, null],
    ]);
    mockAnswer = () => rows();
    expect(await ChannelPages.findTask('c', 'x')).toBeNull();
    mockAnswer = () => rows(TASK);
    expect((await ChannelPages.findTask('c', 't'))!.id).toBe('t');
  });

  it('makes a task within the limit', async () => {
    mockAnswer = when([[/count\(\*\)/, rows({ n: TASKS_MAX })]]);
    expect(await ChannelPages.createTask(AT, 'u', { title: 'Do', assigneeId: null, dueAt: null })).toEqual({ ok: false, why: 'full' });
    mockAnswer = when([[/count\(\*\)/, rows({ n: 0 })], [/^INSERT/, rows(TASK)]]);
    expect(await ChannelPages.createTask(AT, 'u', { title: 'Do', assigneeId: null, dueAt: null })).toEqual({ ok: true, value: expect.objectContaining({ id: 't' }) });
  });

  it('a task moved to Done is done, one taken out of it is not, and Done says where it goes', async () => {
    mockAnswer = () => rows();
    expect(await ChannelPages.changeTask('c', 't', 1, { title: 'x' })).toEqual({ ok: false, why: 'not_found' });
    let before: Record<string, unknown> = TASK;
    mockAnswer = when([[/FOR UPDATE/, () => rows(before)], [/^UPDATE channel_tasks/, (p) => rows({ ...TASK, title: p[1], done: p[2], status: p[6], version: 2 })]]);
    expect(await ChannelPages.changeTask('c', 't', 9, { title: 'x' })).toEqual({ ok: false, why: 'changed', value: expect.objectContaining({ version: 1 }) });
    const moved = async (change: Record<string, unknown>) => { const r = await ChannelPages.changeTask('c', 't', 1, change); return r.ok ? [r.value.status, r.value.done] : r; };
    expect(await moved({ status: 'done' })).toEqual(['done', true]);
    expect(await moved({ status: 'todo' })).toEqual(['todo', false]);
    expect(await moved({ done: true })).toEqual(['done', true]);
    expect(await moved({ done: false })).toEqual(['doing', false]);
    before = { ...TASK, status: 'done', done: true };
    expect(await moved({ done: false })).toEqual(['todo', false]);
    expect(await moved({ title: 'Renamed' })).toEqual(['done', true]);
  });
});
