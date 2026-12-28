// The rules of the routes for a person's own notes (D10-12-01/03, D10-11-02) and for finding pages and files across a
// community (D10-11-08, D10-11-15, D10-12-13): what is refused before anything is written, and what may be found is only
// what may be read now. That the database keeps to them is shown by tests/pg-integration/workspace.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockNotes = {
  list: jest.fn(), linkMap: jest.fn(), create: jest.fn(), find: jest.fn(), change: jest.fn(), remove: jest.fn(),
  backlinks: jest.fn(), versions: jest.fn(), version: jest.fn(),
};
const mockSearch = jest.fn();
const mockQuery = jest.fn();
const mockLive = jest.fn();
const mockEncrypted = new Set<string>();
let mockChannels: Array<{ _id: string; name?: string; type?: string }> = [];

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
jest.mock('../db/repositories/PersonalNoteRepository', () => ({ get PersonalNotes() { return mockNotes; } }));
jest.mock('../db/repositories', () => ({
  ChannelPages: { search: (...a: unknown[]) => mockSearch(...a) },
  Channels: { findByServer: async () => mockChannels, findById: async () => null },
  Members: { findOne: async (id: string) => (id === 'stranger' ? null : { userId: id }) },
  Users: { findById: async () => null },
}));
jest.mock('../db/postgres/pool', () => ({ pool: { query: (...a: unknown[]) => mockQuery(...a) } }));
jest.mock('../lib/channelE2EE', () => ({ getChannelKeyPackage: async (id: string) => (mockEncrypted.has(id) ? {} : null) }));
jest.mock('../lib/channelLiveReadSet', () => {
  class ChannelAvailabilityUnverifiable extends Error {}
  return { ChannelAvailabilityUnverifiable, liveReadableChannelIds: (...a: unknown[]) => mockLive(...a) };
});

import notes from '../routes/notes';
import workspace, { FILES_MAX } from '../routes/workspace';
import { ChannelAvailabilityUnverifiable } from '../lib/channelLiveReadSet';
import { BODY_MAX, TITLE_MAX } from '../routes/channelPages';

const app = express();
app.use(express.json());
app.use('/notes', notes);
app.use('/servers', workspace);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: unknown, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body as object);
};
const NOTE = { id: 'n', title: 'Ideas', body: 'See [[Plans]]', tags: ['x'], links: ['plans'], version: 1 };

beforeEach(() => {
  jest.resetAllMocks();
  mockEncrypted.clear();
  mockChannels = [];
});

describe('a person\'s own notes', () => {
  it('lists and searches them, refusing a search that cannot be', async () => {
    mockNotes.list.mockResolvedValue([NOTE]);
    expect((await call('get', '/notes?q=idea&tag=x')).body.notes).toEqual([NOTE]);
    expect(mockNotes.list).toHaveBeenCalledWith('anna', 'idea', 'x');
    expect((await call('get', `/notes?q=${'x'.repeat(101)}`)).status).toBe(400);
  });

  it('draws the graph of what links to what', async () => {
    mockNotes.linkMap.mockResolvedValue([{ id: 'n', title: 'Ideas', links: ['plans'] }, { id: 'p', title: 'Plans', links: [] }]);
    const { body } = await call('get', '/notes/graph');
    expect(mockNotes.linkMap).toHaveBeenCalledWith('anna');
    expect(body).toEqual(expect.objectContaining({ nodes: expect.any(Array), edges: expect.any(Array) }));
  });

  it('makes one, with its links read from the text, and refuses what cannot be', async () => {
    for (const body of [{ title: ' ', body: 'x' }, { title: 'x'.repeat(TITLE_MAX + 1), body: 'x' }, { title: 'T' }, { title: 'T', body: 'x'.repeat(BODY_MAX + 1) },
      { title: 'T', body: 'a\u0000b' }, { title: 'T', body: 'x', tags: 'nope' }, [1]]) {
      expect((await call('post', '/notes', body)).status).toBe(400);
    }
    expect(mockNotes.create).not.toHaveBeenCalled();
    mockNotes.create.mockResolvedValueOnce({ ok: true, value: NOTE });
    const made = await call('post', '/notes', { title: ' Ideas\u0007 ', body: 'See [[Plans]]' });
    expect(made.status).toBe(201);
    expect(mockNotes.create).toHaveBeenCalledWith('anna', { title: 'Ideas', body: 'See [[Plans]]', tags: [], links: ['plans'] });
    for (const [why, code] of [['title_taken', 'TITLE_TAKEN'], ['full', 'FULL']] as const) {
      mockNotes.create.mockResolvedValueOnce({ ok: false, why });
      expect((await call('post', '/notes', { title: 'T', body: 'x', tags: ['a'] })).body.code).toBe(code);
    }
  });

  it('reads, changes from the version it was made from, and removes', async () => {
    mockNotes.find.mockResolvedValueOnce(null).mockResolvedValueOnce(NOTE);
    expect((await call('get', '/notes/x')).status).toBe(404);
    expect((await call('get', '/notes/n')).body).toEqual(NOTE);

    for (const body of [{ title: 'T', body: 'x' }, { title: 'T', body: 'x', version: 0 }, { title: '', body: 'x', version: 1 }]) {
      expect((await call('put', '/notes/n', body)).status).toBe(400);
    }
    mockNotes.change.mockResolvedValueOnce({ ok: false, why: 'changed', value: { ...NOTE, version: 4 } });
    const stale = await call('put', '/notes/n', { title: 'T', body: 'x', version: 1 });
    expect(stale.body).toEqual(expect.objectContaining({ code: 'CHANGED', current: expect.objectContaining({ version: 4 }) }));
    mockNotes.change.mockResolvedValueOnce({ ok: false, why: 'gone' });
    expect((await call('put', '/notes/n', { title: 'T', body: 'x', version: 1 })).status).toBe(404);
    mockNotes.change.mockResolvedValueOnce({ ok: true, value: { ...NOTE, version: 2 } });
    expect((await call('put', '/notes/n', { title: 'T', body: 'x', version: 1, tags: ['a'] })).body.version).toBe(2);
    expect(mockNotes.change).toHaveBeenLastCalledWith('anna', 'n', 1, { title: 'T', body: 'x', tags: ['a'], links: [] });

    mockNotes.remove.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await call('delete', '/notes/n')).status).toBe(404);
    expect((await call('delete', '/notes/n')).body).toEqual({ ok: true });
  });

  it('says which of the person\'s notes link to one, not counting itself', async () => {
    mockNotes.find.mockResolvedValueOnce(null);
    expect((await call('get', '/notes/n/backlinks')).status).toBe(404);
    mockNotes.find.mockResolvedValue(NOTE);
    mockNotes.backlinks.mockResolvedValue([{ id: 'n', title: 'Ideas' }, { id: 'p', title: 'Plans' }]);
    expect((await call('get', '/notes/n/backlinks')).body.notes).toEqual([{ id: 'p', title: 'Plans' }]);
    expect(mockNotes.backlinks).toHaveBeenCalledWith('anna', 'Ideas');
  });

  it('lists the versions and reads one by its number only', async () => {
    mockNotes.versions.mockResolvedValue([{ version: 1 }]);
    expect((await call('get', '/notes/n/versions')).body.versions).toEqual([{ version: 1 }]);
    mockNotes.version.mockResolvedValueOnce({ version: 1, body: 'old' }).mockResolvedValue(null);
    expect((await call('get', '/notes/n/versions/1')).body.body).toBe('old');
    expect((await call('get', '/notes/n/versions/abc')).status).toBe(404);
    expect(mockNotes.version).toHaveBeenLastCalledWith('anna', 'n', 0);
  });
});

describe('finding across a community', () => {
  const CHANNELS = [{ _id: 'a', name: 'general' }, { _id: 'b', name: 'secret' }, { _id: 'e', name: 'locked' }, { _id: 'v', name: 'voice', type: 'voice' }, { _id: 'k', type: 'category' }, { _id: 'u' }];

  it('is for members only, and asks again which channels may be read now', async () => {
    expect((await call('get', '/servers/s/workspace/search?q=x', undefined, 'stranger')).status).toBe(403);
    expect((await call('get', '/servers/s/workspace/files', undefined, 'stranger')).status).toBe(403);
    expect((await call('get', '/servers/s/workspace/search')).status).toBe(400);
    mockLive.mockRejectedValueOnce(new ChannelAvailabilityUnverifiable());
    expect((await call('get', '/servers/s/workspace/search?q=x')).status).toBe(503);
    mockLive.mockRejectedValueOnce(new Error('boom'));
    expect((await call('get', '/servers/s/workspace/search?q=x')).status).toBe(500);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('searches pages only where they may be read and are not encrypted, naming each channel', async () => {
    mockChannels = CHANNELS;
    mockLive.mockResolvedValue(new Set(['a', 'e', 'u']));
    mockEncrypted.add('e');
    mockSearch.mockResolvedValue([{ id: 'p', channelId: 'a', title: 'Rules' }, { id: 'q', channelId: 'zz', title: 'Old' }]);
    const { body } = await call('get', '/servers/s/workspace/search?tag=rules');
    expect(mockLive).toHaveBeenCalledWith('anna', 's', ['a', 'b', 'e', 'u']);
    expect(mockSearch).toHaveBeenCalledWith(['a', 'u'], null, 'rules', 50);
    expect(body.pages).toEqual([{ id: 'p', channelId: 'a', title: 'Rules', channelName: 'general' }, { id: 'q', channelId: 'zz', title: 'Old', channelName: '' }]);
  });

  it('lists the files of the channels that may be read, newest first, from before a time', async () => {
    mockChannels = CHANNELS;
    mockLive.mockResolvedValue(new Set());
    expect((await call('get', '/servers/s/workspace/files')).body).toEqual({ files: [] });
    expect(mockQuery).not.toHaveBeenCalled();

    mockLive.mockResolvedValue(new Set(['a']));
    mockQuery.mockResolvedValue({ rows: [
      { _id: 'm1', channelId: 'a', fileUrl: '/uploads/a.png', fileName: 'a.png', fileType: 'image/png', displayName: 'Anna', createdAt: '5' },
      { _id: 'm2', channelId: 'gone', fileUrl: '/uploads/b', fileName: null, fileType: null, displayName: null, createdAt: 4 },
    ] });
    const { body } = await call('get', '/servers/s/workspace/files?before=100');
    expect(mockQuery.mock.calls[0]![1]).toEqual([['a'], 's', 100, FILES_MAX]);
    expect(body.files).toEqual([
      { messageId: 'm1', channelId: 'a', channelName: 'general', url: '/uploads/a.png', name: 'a.png', type: 'image/png', from: 'Anna', at: 5 },
      { messageId: 'm2', channelId: 'gone', channelName: '', url: '/uploads/b', name: '', type: '', from: '', at: 4 },
    ]);
    await call('get', '/servers/s/workspace/files?before=-1');
    expect(mockQuery.mock.calls[1]![1]![2]).toBeNull();
    mockQuery.mockRejectedValueOnce(new Error('down'));
    expect((await call('get', '/servers/s/workspace/files')).status).toBe(503);
  });
});
