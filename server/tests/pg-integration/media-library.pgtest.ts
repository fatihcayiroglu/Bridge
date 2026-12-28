// A person's own playlists, albums and play history, and playlists shared to a channel, over the real routes on real
// PostgreSQL (migration 136): only the owner sees and changes theirs; a change from an old revision is refused with
// what is there now; a shared playlist is read by whoever reads the channel, passes its rules, and shows only while its
// owner is in the community; the history is kept only when turned on, and off clears it; everything goes with the person.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';
import type { TransactionRunner } from '../../lib/accountDeletion';

const db = require('../../db/loader').default;
const { default: accountMediaRouter } = require('../../routes/mediaLibrary');
const { default: channelPlaylistsRouter } = require('../../routes/channelPlaylists');
const { MediaLibrary } = require('../../db/repositories/MediaLibraryRepository');
const { eraseAccountData } = require('../../lib/accountDeletion');
const { PERMS } = require('../../lib/permissions');
const { HISTORY_MAX, COLLECTIONS_MAX } = require('../../lib/mediaLibrary');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-media-';
const [OWNER, ANNA, BEN, MOD, OUTSIDE, S, OPEN, HIDDEN] = ['owner', 'anna', 'ben', 'mod', 'outside', 's', 'open', 'hidden'].map((n) => P + n) as
  [string, string, string, string, string, string, string, string];
const SONGS = [{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'First' }, { url: 'https://soundcloud.com/a/b' }];

RUN('the media library', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const told: Array<{ room: string; payload: unknown }> = [];
  const app = express();
  const clean = async () => {
    await q('DELETE FROM automod_rules WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM media_collections WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM media_history WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM media_settings WHERE "userId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM roles WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channels WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => request(app)[method](path).set('x-as', who).send(body);
  const make = async (who: string, over: object = {}) => (await as(who, 'post', '/account/media/collections', { kind: 'playlist', name: 'Road trip', items: SONGS, ...over }).expect(201)).body;

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: (room: string) => ({ emit: (_event: string, payload: unknown) => { told.push({ room, payload }); } }) });
    app.use('/account/media', accountMediaRouter);
    app.use('/channels', channelPlaylistsRouter);
    for (const id of [OWNER, ANNA, BEN, MOD, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    for (const c of [OPEN, HIDDEN]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [c, S]);
    await q('INSERT INTO roles (_id, "serverId", name, permissions, position, "createdAt") VALUES ($1, $2, \'mods\', $3, 1, 1)', [`${P}mods`, S, PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES | PERMS.READ_HISTORY | PERMS.MANAGE_MESSAGES]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 1)', [MOD, S, JSON.stringify([`${P}mods`])]);
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}o`, HIDDEN, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => { told.length = 0; await q('DELETE FROM media_collections WHERE "userId" LIKE $1', [`${P}%`]); });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('a playlist and an album are made, listed and changed by their owner only, from the revision read', async () => {
    const list = await make(ANNA);
    expect(list).toMatchObject({ kind: 'playlist', name: 'Road trip', revision: 1, channelId: null, items: [
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'First', addedAt: expect.any(Number) }, { url: 'https://soundcloud.com/a/b', title: null, addedAt: expect.any(Number) }] });
    const album = await make(ANNA, { kind: 'album', name: 'Summer', items: [{ url: '/uploads/a/photo.jpg' }] });
    expect(album.items[0].url).toBe('/uploads/a/photo.jpg');
    expect((await as(ANNA, 'get', '/account/media/collections').expect(200)).body.collections.map((c: { name: string }) => c.name).sort()).toEqual(['Road trip', 'Summer']);
    expect((await as(BEN, 'get', '/account/media/collections').expect(200)).body.collections).toEqual([]);
    await as(BEN, 'get', `/account/media/collections/${list.id}`).expect(404);
    await as(BEN, 'put', `/account/media/collections/${list.id}`, { name: 'Mine', revision: 1 }).expect(404);
    await as(BEN, 'delete', `/account/media/collections/${list.id}`).expect(404);
    const firstAdded = list.items[0].addedAt;
    const changed = (await as(ANNA, 'put', `/account/media/collections/${list.id}`, { revision: 1, items: [SONGS[1], { url: SONGS[0]!.url, title: 'First again' }, { url: 'https://example.com/x' }] }).expect(200)).body;
    expect(changed).toMatchObject({ name: 'Road trip', revision: 2 });
    expect(changed.items.map((i: { title: string | null }) => i.title)).toEqual([null, 'First again', null]);
    expect(changed.items[1].addedAt).toBe(firstAdded);
    const stale = (await as(ANNA, 'put', `/account/media/collections/${list.id}`, { revision: 1, name: 'Old' }).expect(409)).body;
    expect(stale).toMatchObject({ code: 'CHANGED', current: { revision: 2 } });
    for (const bad of [{ kind: 'mixtape', name: 'x' }, { kind: 'playlist', name: '' }, { kind: 'playlist', name: 'x', items: [{ url: 'javascript:alert(1)' }] },
      { kind: 'playlist', name: 'x', items: [{ url: 'https://u:p@example.com' }] }, { kind: 'playlist', name: 'x', items: [{ url: '/uploads/../etc' }] },
      { kind: 'playlist', name: 'x', items: Array.from({ length: 201 }, () => ({ url: 'https://example.com' })) }]) {
      await as(ANNA, 'post', '/account/media/collections', bad).expect(400);
    }
    await as(ANNA, 'delete', `/account/media/collections/${album.id}`).expect(204);
    await as(ANNA, 'delete', `/account/media/collections/${album.id}`).expect(404);
  });

  test('at most so many collections a person', async () => {
    await q(`INSERT INTO media_collections (_id, "userId", kind, name, "createdAt", "updatedAt") SELECT $1 || g, $2, 'album', 'a', 1, 1 FROM generate_series(1, $3) g`, [`${P}many-`, BEN, COLLECTIONS_MAX]);
    expect((await as(BEN, 'post', '/account/media/collections', { kind: 'album', name: 'one more' }).expect(409)).body.code).toBe('FULL');
  });

  test('a playlist shared to a channel is read there, passes its rules, and leaves with its owner or a moderator', async () => {
    const list = await make(ANNA);
    await as(OUTSIDE, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(403);
    await as(BEN, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(404);
    expect((await as(ANNA, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(200)).body.channelId).toBe(OPEN);
    expect(told).toEqual([{ room: `channel:${OPEN}`, payload: { channelId: OPEN, kind: 'playlist', id: list.id } }]);
    const seen = (await as(BEN, 'get', `/channels/${OPEN}/playlists`).expect(200)).body;
    expect(seen).toMatchObject({ moderate: false, playlists: [{ id: list.id, name: 'Road trip', ownerId: ANNA, ownerName: ANNA, mine: false }] });
    await as(BEN, 'get', `/channels/${HIDDEN}/playlists`).expect(403);
    await as(OUTSIDE, 'get', `/channels/${OPEN}/playlists`).expect(403);
    await as(BEN, 'delete', `/channels/${OPEN}/playlists/${list.id}`).expect(403);
    // An album is not shared.
    const album = await make(ANNA, { kind: 'album', name: 'Pics' });
    await as(ANNA, 'put', `/channels/${OPEN}/playlists/${album.id}`).expect(404);
    // The rules of the channel read the words, here and when they change.
    await db.automodRules.insert({ _id: `${P}r`, serverId: S, type: 'blocked_words', enabled: true, config: { words: ['forbidden'], action: 'delete' }, createdBy: OWNER, createdAt: 1 });
    const rude = await make(ANNA, { name: 'forbidden mix' });
    await as(ANNA, 'put', `/channels/${OPEN}/playlists/${rude.id}`).expect(422);
    await as(ANNA, 'put', `/account/media/collections/${list.id}`, { revision: 1, name: 'now forbidden' }).expect(422);
    expect((await as(ANNA, 'get', `/account/media/collections/${list.id}`)).body.name).toBe('Road trip');
    await q('DELETE FROM automod_rules WHERE "serverId" = $1', [S]);
    // A moderator takes it out; it stays Anna's.
    await as(MOD, 'delete', `/channels/${OPEN}/playlists/${list.id}`).expect(204);
    expect((await as(BEN, 'get', `/channels/${OPEN}/playlists`)).body.playlists).toEqual([]);
    expect((await as(ANNA, 'get', `/account/media/collections/${list.id}`)).body.channelId).toBeNull();
    // Shared again, then Anna leaves the community: it no longer shows, and her next change takes it out of the channel.
    await as(ANNA, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(200);
    await as(ANNA, 'delete', `/channels/${OPEN}/playlists/${list.id}`).expect(204);
    await as(ANNA, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(200);
    await q('DELETE FROM members WHERE "userId" = $1 AND "serverId" = $2', [ANNA, S]);
    expect((await as(BEN, 'get', `/channels/${OPEN}/playlists`)).body.playlists).toEqual([]);
    const now = (await as(ANNA, 'get', `/account/media/collections/${list.id}`)).body;
    expect((await as(ANNA, 'put', `/account/media/collections/${list.id}`, { revision: now.revision, name: 'Still mine' }).expect(200)).body).toMatchObject({ name: 'Still mine', channelId: null });
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [ANNA, S]);
  });

  test('the play history is kept only when on, holds at most so many lines, and off clears it', async () => {
    expect((await as(ANNA, 'get', '/account/media/history').expect(200)).body).toEqual({ on: false, lines: [] });
    expect(await MediaLibrary.record([ANNA, BEN], 'watch', 'dQw4w9WgXcQ', null, 1)).toBe(0);
    await as(ANNA, 'put', '/account/media/history', { on: 'yes' }).expect(400);
    expect((await as(ANNA, 'put', '/account/media/history', { on: true }).expect(200)).body).toEqual({ on: true });
    expect(await MediaLibrary.record([ANNA, BEN], 'watch', 'dQw4w9WgXcQ', null, 10)).toBe(1);
    await MediaLibrary.record([ANNA], 'watch', 'aaaaaaaaaaa', 'Later', 20);
    expect((await as(ANNA, 'get', '/account/media/history')).body).toEqual({ on: true, lines: [
      { source: 'watch', ref: 'aaaaaaaaaaa', title: 'Later', at: 20 }, { source: 'watch', ref: 'dQw4w9WgXcQ', title: null, at: 10 }] });
    expect((await as(BEN, 'get', '/account/media/history')).body.lines).toEqual([]);
    await q(`INSERT INTO media_history ("userId", source, ref, at) SELECT $1, 'watch', 'bbbbbbbbbbb', g FROM generate_series(100, 100 + $2) g`, [ANNA, HISTORY_MAX]);
    await MediaLibrary.record([ANNA], 'watch', 'ccccccccccc', null, 10_000);
    expect(await q('SELECT COUNT(*)::int AS n, MIN(at)::int AS oldest FROM media_history WHERE "userId" = $1', [ANNA])).toEqual([{ n: HISTORY_MAX, oldest: 102 }]);
    await as(ANNA, 'delete', '/account/media/history').expect(204);
    expect((await as(ANNA, 'get', '/account/media/history')).body).toEqual({ on: true, lines: [] });
    await MediaLibrary.record([ANNA], 'watch', 'dQw4w9WgXcQ', null, 30);
    await as(ANNA, 'put', '/account/media/history', { on: false }).expect(200);
    expect(await q('SELECT COUNT(*)::int AS n FROM media_history WHERE "userId" = $1', [ANNA])).toEqual([{ n: 0 }]);
  });

  test('everything goes with the person', async () => {
    const list = await make(BEN);
    await as(BEN, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(200);
    await as(BEN, 'put', '/account/media/history', { on: true }).expect(200);
    await MediaLibrary.record([BEN], 'watch', 'dQw4w9WgXcQ', null, 1);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, BEN);
    for (const table of ['media_collections', 'media_settings', 'media_history']) expect(await q(`SELECT 1 FROM ${table} WHERE "userId" = $1`, [BEN])).toEqual([]);
  });

  // Last, because it deletes the community: a playlist shared there is kept by its owner, only unshared; the
  // community's own automations, their runs and its forms go with it.
  test('when the community is deleted, a shared playlist stays its owner\'s and its automations and forms go', async () => {
    const list = await make(ANNA);
    await as(ANNA, 'put', `/channels/${OPEN}/playlists/${list.id}`).expect(200);
    await q(`INSERT INTO automation_workflows (_id, "serverId", name, definition, "triggerType", "createdAt", "updatedAt")
             VALUES ($1, $2, 'w', '{}'::jsonb, 'manual', 1, 1)`, [`${P}flow`, S]);
    await q(`INSERT INTO automation_runs (_id, "workflowId", "serverId", version, "triggerType", status, state, context, "startedAt")
             VALUES ($1, $2, $3, 1, 'manual', 'waiting', '{}'::jsonb, '{}'::jsonb, 1)`, [`${P}run`, `${P}flow`, S]);
    await q(`INSERT INTO channel_forms (_id, "serverId", "channelId", title, questions, "createdAt", "updatedAt")
             VALUES ($1, $2, $3, 'f', '[]'::jsonb, 1, 1)`, [`${P}form`, S, OPEN]);
    expect(await require('../../db/repositories').Servers.deleteGraphAtomic(S)).toBe('deleted');
    expect(await q('SELECT "userId", "channelId" FROM media_collections WHERE _id = $1', [list.id])).toEqual([{ userId: ANNA, channelId: null }]);
    expect(await q('SELECT 1 FROM automation_workflows WHERE "serverId" = $1', [S])).toEqual([]);
    expect(await q('SELECT 1 FROM automation_runs WHERE "serverId" = $1', [S])).toEqual([]);
    expect(await q('SELECT 1 FROM channel_forms WHERE "serverId" = $1', [S])).toEqual([]);
  });
});
