// The rules of the routes for a person's own playlists, albums and play history, and for playlists shared to a channel
// (D10-21-04/05/06/08): what is refused before anything is written, who may share and take out, and what the channel
// is told. That the database keeps to them as well is shown by tests/pg-integration/media-library.pgtest.ts.
import express from 'express';
import request from 'supertest';

let mockRefusal: object | null = null;
let mockLive = true;
const mockPerms = new Map<string, number>();
const mockLib = {
  list: jest.fn(), create: jest.fn(), get: jest.fn(), change: jest.fn(), remove: jest.fn(), share: jest.fn(), unshareFrom: jest.fn(),
  sharedTo: jest.fn(), historyOn: jest.fn(), setHistory: jest.fn(), history: jest.fn(), clearHistory: jest.fn(),
};
const mockCheck = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
jest.mock('../db/repositories/MediaLibraryRepository', () => ({ get MediaLibrary() { return mockLib; } }));
jest.mock('../db/repositories', () => ({
  ChannelPages: {},
  Channels: { findById: async (id: string) => (['c', 'd'].includes(id) ? { _id: id, serverId: 's' } : null) },
  Members: { findOne: async (id: string) => (id === 'stranger' ? null : { userId: id, roles: [], timeoutUntil: null, nickname: null }) },
  Users: { findById: async () => ({ displayName: 'Anna' }) },
}));
jest.mock('../lib/channelE2EE', () => ({ getChannelKeyPackage: async () => null }));
jest.mock('../lib/requireLiveChannelContent', () => ({
  requireLiveChannelContent: async (_c: string, _s: string, res: { status(n: number): { json(b: object): void } }) => { if (!mockLive) res.status(410).json({}); return mockLive; },
}));
jest.mock('../lib/messageContentPolicy', () => ({
  checkMessageContent: async () => mockRefusal,
  checkEditedContent: async (said: { content: string; channelId: string }) => { mockCheck(said.channelId, said.content); return mockRefusal; },
  contentRefusalHttp: () => ({ status: 422, body: { code: 'AUTOMOD_BLOCKED' } }),
}));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return { ...real, resolvePermissions: async (id: string) => mockPerms.get(id) ?? mockAll, canViewChannel: async () => true };
});

import accountMedia from '../routes/mediaLibrary';
import channelPlaylists from '../routes/channelPlaylists';
import { PERMS } from '../lib/permissions';

const mockAll = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.SEND_MESSAGES;
const said = jest.fn();
const app = express();
app.use(express.json());
app.use('/account/media', accountMedia);
app.use('/channels', channelPlaylists);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: unknown, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body as object);
};
const SONG = { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'First' };
const LIST = { id: 'l', userId: 'anna', kind: 'playlist', name: 'Road trip', items: [SONG], channelId: null as string | null, revision: 1, createdAt: 1, updatedAt: 1 };

beforeEach(() => {
  jest.resetAllMocks();
  mockRefusal = null; mockLive = true;
  mockPerms.clear();
  app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => said(room, event, payload) }) });
});

describe('a person\'s own collections', () => {
  it('lists, reads and makes them, refusing what cannot be and one more than there is room for', async () => {
    mockLib.list.mockResolvedValue([LIST]);
    expect((await call('get', '/account/media/collections')).body.collections[0]).toEqual(expect.objectContaining({ id: 'l', name: 'Road trip' }));
    mockLib.get.mockResolvedValueOnce(null).mockResolvedValueOnce(LIST);
    expect((await call('get', '/account/media/collections/x')).status).toBe(404);
    expect((await call('get', '/account/media/collections/l')).body.id).toBe('l');

    for (const body of [{ kind: 'mixtape', name: 'x' }, { kind: 'album', name: ' ' }, [1]]) expect((await call('post', '/account/media/collections', body)).body.code).toBe('INVALID');
    const bad = await call('post', '/account/media/collections', { kind: 'album', name: 'A', items: [SONG, { url: 'javascript:alert(1)' }] });
    expect(bad.body).toEqual(expect.objectContaining({ code: 'ITEM_INVALID', at: 1 }));
    expect(mockLib.create).not.toHaveBeenCalled();

    mockLib.create.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, value: { ...LIST, kind: 'album', items: [] } });
    expect((await call('post', '/account/media/collections', { kind: 'album', name: 'A' })).body.code).toBe('FULL');
    const made = await call('post', '/account/media/collections', { kind: 'album', name: 'A' });
    expect(made.status).toBe(201);
    expect(mockLib.create).toHaveBeenLastCalledWith('anna', 'album', 'A', []);
  });

  it('changes one only from the revision it was read at, keeping what is not sent', async () => {
    mockLib.get.mockResolvedValue(LIST);
    for (const body of [{ name: '' }, { revision: 0 }, { revision: 'x' }]) expect((await call('put', '/account/media/collections/l', body)).body.code).toBe('INVALID');
    expect((await call('put', '/account/media/collections/l', { revision: 1, items: [{ url: 'ftp://x' }] })).body.code).toBe('ITEM_INVALID');
    mockLib.change.mockResolvedValueOnce({ ok: false, why: 'changed', current: { ...LIST, revision: 3 } });
    const stale = await call('put', '/account/media/collections/l', { revision: 1, name: 'New' });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual(expect.objectContaining({ code: 'CHANGED', current: expect.objectContaining({ revision: 3 }) }));
    mockLib.change.mockResolvedValueOnce({ ok: false, why: 'changed', current: null });
    expect((await call('put', '/account/media/collections/l', { revision: 1 })).body.current).toBeNull();
    mockLib.change.mockResolvedValueOnce({ ok: false, why: 'gone' });
    expect((await call('put', '/account/media/collections/l', { revision: 1 })).status).toBe(404);
    mockLib.change.mockResolvedValueOnce({ ok: true, value: { ...LIST, revision: 2 } });
    const kept = await call('put', '/account/media/collections/l', { revision: 1 });
    expect(kept.body.revision).toBe(2);
    expect(mockLib.change).toHaveBeenLastCalledWith('anna', 'l', 1, 'Road trip', [SONG]);
    expect(said).not.toHaveBeenCalled();
    mockLib.get.mockResolvedValue(null);
    expect((await call('put', '/account/media/collections/l', { revision: 1 })).status).toBe(404);
  });

  it('a shared playlist that changes passes the rules of its channel and the channel hears of it', async () => {
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    mockRefusal = { kind: 'blocked' };
    expect((await call('put', '/account/media/collections/l', { revision: 1, name: 'Bad words' })).body.code).toBe('AUTOMOD_BLOCKED');
    expect(mockCheck).toHaveBeenCalledWith('c', expect.stringContaining('Bad words'));
    expect(mockLib.change).not.toHaveBeenCalled();
    mockRefusal = null;
    mockLib.change.mockResolvedValue({ ok: true, value: { ...LIST, channelId: 'c', name: 'Good' } });
    expect((await call('put', '/account/media/collections/l', { revision: 1, name: 'Good' })).status).toBe(200);
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'playlist', id: 'l' });
  });

  it('a playlist shared where its owner may no longer read leaves that channel and stays theirs', async () => {
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'gone' });
    mockLib.change.mockResolvedValue({ ok: true, value: { ...LIST, channelId: null } });
    expect((await call('put', '/account/media/collections/l', { revision: 1, name: 'New' })).status).toBe(200);
    expect(mockLib.share).toHaveBeenCalledWith('anna', 'l', null);
    expect(mockCheck).not.toHaveBeenCalled();
    expect(said).not.toHaveBeenCalled();
  });

  it('removes one, telling the channel it was shared to', async () => {
    mockLib.get.mockResolvedValueOnce(null);
    expect((await call('delete', '/account/media/collections/l')).status).toBe(404);
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    mockLib.remove.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect((await call('delete', '/account/media/collections/l')).status).toBe(404);
    expect((await call('delete', '/account/media/collections/l')).status).toBe(204);
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'playlist', id: 'l' });
    said.mockClear();
    mockLib.get.mockResolvedValue(LIST);
    expect((await call('delete', '/account/media/collections/l')).status).toBe(204);
    expect(said).not.toHaveBeenCalled();
  });
});

describe('the play history', () => {
  it('shows lines only while it is on, turns on or off, and clears', async () => {
    mockLib.historyOn.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockLib.history.mockResolvedValue([{ source: 'watch', ref: 'dQw4w9WgXcQ', title: null, at: 1 }]);
    expect((await call('get', '/account/media/history')).body).toEqual({ on: false, lines: [] });
    expect(mockLib.history).not.toHaveBeenCalled();
    expect((await call('get', '/account/media/history')).body.lines).toHaveLength(1);
    expect((await call('put', '/account/media/history', { on: 'yes' })).body.code).toBe('INVALID');
    expect(mockLib.setHistory).not.toHaveBeenCalled();
    expect((await call('put', '/account/media/history', { on: true })).body).toEqual({ on: true });
    expect(mockLib.setHistory).toHaveBeenCalledWith('anna', true);
    expect((await call('delete', '/account/media/history')).status).toBe(204);
    expect(mockLib.clearHistory).toHaveBeenCalledWith('anna');
  });
});

describe('playlists shared to a channel', () => {
  it('are read by whoever reads the channel, with whose each is', async () => {
    mockPerms.set('new', PERMS.VIEW_CHANNELS);
    expect((await call('get', '/channels/c/playlists', undefined, 'new')).status).toBe(403);
    mockLive = false;
    expect((await call('get', '/channels/c/playlists')).status).toBe(410);
    mockLive = true;
    mockLib.sharedTo.mockResolvedValue([{ ...LIST, channelId: 'c', ownerName: 'Anna' }, { ...LIST, id: 'm', userId: 'ben', channelId: 'c', ownerName: 'Ben' }]);
    const { body } = await call('get', '/channels/c/playlists');
    expect(mockLib.sharedTo).toHaveBeenCalledWith('c', 's');
    expect(body.moderate).toBe(false);
    expect(body.playlists.map((p: { id: string; mine: boolean; ownerName: string }) => [p.id, p.mine, p.ownerName])).toEqual([['l', true, 'Anna'], ['m', false, 'Ben']]);
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
    expect((await call('get', '/channels/c/playlists', undefined, 'mod')).body.moderate).toBe(true);
  });

  it('a person shares only a playlist of their own whose words pass the rules, and both channels hear of a move', async () => {
    mockPerms.set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    expect((await call('put', '/channels/c/playlists/l', undefined, 'reader')).status).toBe(403);
    mockLib.get.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...LIST, kind: 'album' });
    expect((await call('put', '/channels/c/playlists/l')).status).toBe(404);
    expect((await call('put', '/channels/c/playlists/l')).status).toBe(404);
    mockLib.get.mockResolvedValue(LIST);
    mockRefusal = { kind: 'blocked' };
    expect((await call('put', '/channels/c/playlists/l')).body.code).toBe('AUTOMOD_BLOCKED');
    mockRefusal = null;
    mockLib.share.mockResolvedValueOnce(null);
    expect((await call('put', '/channels/c/playlists/l')).status).toBe(404);
    expect(said).not.toHaveBeenCalled();
    mockLib.share.mockResolvedValue({ ...LIST, channelId: 'c' });
    expect((await call('put', '/channels/c/playlists/l')).body.channelId).toBe('c');
    expect(said.mock.calls.map((c) => c[0])).toEqual(['channel:c']);
    said.mockClear();
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'd' });
    await call('put', '/channels/c/playlists/l');
    expect(said.mock.calls.map((c) => c[0])).toEqual(['channel:d', 'channel:c']);
    said.mockClear();
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    await call('put', '/channels/c/playlists/l');
    expect(said.mock.calls.map((c) => c[0])).toEqual(['channel:c']);
  });

  it('is taken out by its owner, or by someone who manages messages; it stays its owner\'s', async () => {
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    mockLib.share.mockResolvedValue({ ...LIST });
    expect((await call('delete', '/channels/c/playlists/l')).status).toBe(204);
    expect(mockLib.share).toHaveBeenCalledWith('anna', 'l', null);
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'playlist', id: 'l' });

    mockLib.get.mockResolvedValue(null);
    expect((await call('delete', '/channels/c/playlists/m', undefined, 'ben')).status).toBe(403);
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
    mockLib.unshareFrom.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await call('delete', '/channels/c/playlists/m', undefined, 'mod')).status).toBe(404);
    expect((await call('delete', '/channels/c/playlists/m', undefined, 'mod')).status).toBe(204);
    expect(mockLib.unshareFrom).toHaveBeenCalledWith('c', 'm');

    // A playlist of the caller's own that is shared elsewhere is not theirs to take out here.
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'd' });
    expect((await call('delete', '/channels/c/playlists/l')).status).toBe(404);
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    mockLib.share.mockResolvedValue(null);
    expect((await call('delete', '/channels/c/playlists/l')).status).toBe(404);
  });

  it('works without a socket server to tell', async () => {
    app.set('io', undefined);
    mockLib.get.mockResolvedValue({ ...LIST, channelId: 'c' });
    mockLib.remove.mockResolvedValue(true);
    expect((await call('delete', '/account/media/collections/l')).status).toBe(204);
    mockLib.share.mockResolvedValue({ ...LIST });
    expect((await call('delete', '/channels/c/playlists/l')).status).toBe(204);
  });
});
