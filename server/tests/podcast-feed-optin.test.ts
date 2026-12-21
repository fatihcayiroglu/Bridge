import type { Express } from 'express';
process.env.NODE_ENV       = 'test';
process.env.JWT_SECRET     = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';

jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());

// The @everyone resolution is controlled per test; every other permission function stays real.
const mockEveryone = jest.fn();
// Default: a public channel (@everyone has VIEW_CHANNELS, bit value taken from the real PERMS in beforeEach below).
beforeEach(() => { mockEveryone.mockReset(); mockEveryone.mockResolvedValue({ permissions: jest.requireActual('../lib/permissions').PERMS.VIEW_CHANNELS }); });
jest.mock('../lib/permissions', () => {
  const actual = jest.requireActual('../lib/permissions');
  return { ...actual, resolveRolePermissionResolution: (...a: unknown[]) => mockEveryone(...a) };
});

// podcast.js route'ları admin yetkisi için authMiddleware kullanıyor — test için basit JWT doğrulama mock'u yapıyoruz
jest.mock('../middleware/auth', () => {
  const jwt = require('jsonwebtoken');
  return {
    authMiddleware: (
    req: { headers: { authorization?: string }; user?: unknown },
    res: { status: (c: number) => { json: (b: unknown) => unknown } },
    next: () => void,
  ) => {
      const h = req.headers.authorization;
      if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
      try {
        req.user = jwt.verify(h.slice(7), process.env.JWT_SECRET);
        return next();
      } catch {
        return res.status(401).json({ error: 'Invalid token' });
      }
    },
    // The public episode list resolves an optional bearer token itself (drafts for channel managers).
    verifyAccessToken: async (token: string) => { try { return jwt.verify(token, process.env.JWT_SECRET); } catch { return null; } },
  };
});

const request      = require('supertest');
const express      = require('express');
const jwt          = require('jsonwebtoken');
import podcastRouter from '../routes/podcast';
const db           = require('../db/loader');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/podcast', podcastRouter);
  return app;
}

// X-P9-I: the public, login-free podcast feeds answer only for channels that opted into podcasting.
// Before 2026-11-25 any channel id answered with the channel's name (private channel names leaked).
describe('public podcast feeds only for opted-in channels', () => {
  let app: Express;
  beforeEach(async () => {
    db._reset?.();
    app = buildApp();
    await db.servers.insert({ _id: 'srv', name: 'S', ownerId: 'owner' });
    await db.channels.insert({ _id: 'private-ch', serverId: 'srv', name: 'yonetim-gizli', type: 'text' });
  });
  const feeds = (id: string) => Promise.all([
    request(app).get(`/api/podcast/${id}/rss`),
    request(app).get(`/api/podcast/${id}/feed.json`),
  ]);

  test('a channel that never published or configured a podcast is indistinguishable from a missing one', async () => {
    const [rss, json] = await feeds('private-ch');
    const [missingRss, missingJson] = await feeds('no-such-channel');
    expect(rss.status).toBe(404);
    expect(json.status).toBe(404);
    expect(rss.text).toBe(missingRss.text);
    expect(json.body).toEqual(missingJson.body);
    expect(rss.text + JSON.stringify(json.body)).not.toContain('yonetim-gizli');
  });

  test('only unpublished drafts still means no public feed', async () => {
    await db.podcastEpisodes.insert({ _id: 'd1', channelId: 'private-ch', serverId: 'srv', title: 'Draft', filename: 'd.mp3', mimeType: 'audio/mpeg', published: false });
    const [rss, json] = await feeds('private-ch');
    expect(rss.status).toBe(404);
    expect(json.status).toBe(404);
  });

  test('a published episode opts the channel in', async () => {
    await db.podcastEpisodes.insert({ _id: 'p1', channelId: 'private-ch', serverId: 'srv', title: 'Ep', filename: 'p.mp3', mimeType: 'audio/mpeg', published: true, publishedAt: Date.now() });
    const [rss, json] = await feeds('private-ch');
    expect(rss.status).toBe(200);
    expect(rss.text).toContain('<rss');
    expect(json.status).toBe(200);
    expect(json.body.items).toHaveLength(1);
  });

  test('saved podcast settings opt the channel in even before the first episode', async () => {
    await db.podcastSettings.insert({ _id: 's1', channelId: 'private-ch', title: 'Our show', createdAt: Date.now() });
    const [rss, json] = await feeds('private-ch');
    expect(rss.status).toBe(200);
    expect(rss.text).toContain('Our show');
    expect(json.status).toBe(200);
    expect(json.body.items).toEqual([]);
  });
});

// Visibility, permission and publication changes after a channel was a public podcast.
describe('a published podcast stops leaking as soon as it is no longer public', () => {
  let app: Express;
  const { PERMS } = jest.requireActual('../lib/permissions');
  const publicChannel = () => mockEveryone.mockResolvedValue({ permissions: PERMS.VIEW_CHANNELS });
  beforeEach(async () => {
    db._reset?.();
    app = buildApp();
    mockEveryone.mockReset();
    publicChannel();
    await db.servers.insert({ _id: 'srv', name: 'S', ownerId: 'owner' });
    await db.channels.insert({ _id: 'pod-ch', serverId: 'srv', name: 'was-public', type: 'text' });
    await db.podcastEpisodes.insert({ _id: 'ep1', channelId: 'pod-ch', serverId: 'srv', title: 'Secret plans', description: 'internal', filename: 'e.mp3', mimeType: 'audio/mpeg', published: true, publishedAt: Date.now() });
  });
  const all = async (channelId = 'pod-ch', episodeId = 'ep1') => {
    const [rss, json, embed, list] = await Promise.all([
      request(app).get(`/api/podcast/${channelId}/rss`),
      request(app).get(`/api/podcast/${channelId}/feed.json`),
      request(app).get(`/api/podcast/embed/${episodeId}`),
      request(app).get(`/api/podcast/${channelId}/episodes`),
    ]);
    return { rss, json, embed, list };
  };
  const leaked = (r: Awaited<ReturnType<typeof all>>) => [r.rss.text, JSON.stringify(r.json.body), r.embed.text, JSON.stringify(r.list.body)]
    .some((t) => t.includes('Secret plans') || t.includes('was-public'));

  test('while @everyone can view the channel, all four public surfaces work', async () => {
    const r = await all();
    expect([r.rss.status, r.json.status, r.embed.status, r.list.status]).toEqual([200, 200, 200, 200]);
    expect(r.list.body.episodes).toHaveLength(1);
    expect(mockEveryone).toHaveBeenCalledWith('__everyone__', 'srv', 'pod-ch');
  });

  test('made private (@everyone loses VIEW): every surface answers like a missing channel/episode', async () => {
    mockEveryone.mockResolvedValue({ permissions: 0 });
    const r = await all();
    const missing = await all('no-such-channel', 'no-such-episode');
    expect([r.rss.status, r.json.status, r.embed.status]).toEqual([404, 404, 404]);
    expect(r.rss.text).toBe(missing.rss.text);
    expect(r.json.body).toEqual(missing.json.body);
    expect(r.embed.text).toBe(missing.embed.text);
    expect(r.list.status).toBe(200);
    expect(r.list.body).toEqual(missing.list.body);
    expect(leaked(r)).toBe(false);
  });

  test('a permission resolution failure is treated as not public (fail closed)', async () => {
    mockEveryone.mockRejectedValue(new Error('db down'));
    const r = await all();
    expect([r.rss.status, r.json.status, r.embed.status]).toEqual([404, 404, 404]);
    expect(leaked(r)).toBe(false);
    mockEveryone.mockResolvedValue(null);
    expect((await all()).rss.status).toBe(404);
  });

  test('a deleted channel or a missing server stops every surface', async () => {
    await db.channels.remove({ _id: 'pod-ch' });
    const r = await all();
    expect([r.rss.status, r.json.status, r.embed.status]).toEqual([404, 404, 404]);
    expect(leaked(r)).toBe(false);
  });

  test('unpublishing the only episode removes it everywhere; the feed then needs saved settings to exist', async () => {
    await db.podcastEpisodes.update({ _id: 'ep1' }, { $set: { published: false } });
    const r = await all();
    expect([r.rss.status, r.json.status, r.embed.status]).toEqual([404, 404, 404]);
    expect(r.list.body.episodes).toEqual([]);
    expect(leaked(r)).toBe(false);
  });

  test('a channel manager still sees drafts of a private channel through the authenticated path', async () => {
    mockEveryone.mockResolvedValue({ permissions: 0 });
    await db.users.insert({ _id: 'owner', username: 'owner', displayName: 'O', tokenVersion: 0, isAdmin: 1 });
    const res = await request(app).get('/api/podcast/pod-ch/episodes?published=all').set('Authorization', `Bearer ${tok('owner')}`);
    expect(res.status).toBe(200);
    expect(res.body.episodes.map((e: { title: string }) => e.title)).toEqual(['Secret plans']);
  });
});

function tok(uid: string) {
  return jwt.sign({ id: uid }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

test('a synchronously throwing permission resolver is also treated as not public', async () => {
  db._reset?.();
  const app = buildApp();
  await db.servers.insert({ _id: 'srv', name: 'S', ownerId: 'owner' });
  await db.channels.insert({ _id: 'c', serverId: 'srv', name: 'n', type: 'text' });
  await db.podcastEpisodes.insert({ _id: 'e', channelId: 'c', serverId: 'srv', title: 'T', filename: 'e.mp3', mimeType: 'audio/mpeg', published: true, publishedAt: Date.now() });
  mockEveryone.mockImplementation(() => { throw new Error('sync failure'); });
  expect((await request(app).get('/api/podcast/c/rss')).status).toBe(404);
});
