// Optional authentication on GET /api/podcast/:channelId/episodes?published=all decides draft visibility.
// It must accept only what authMiddleware accepts: an unrevoked ACCESS token. A media token (purpose 'media',
// scoped to /uploads) or a token whose version was revoked (logout-all, password change) must not reveal drafts.
// Uses the real middleware/auth (no mock) so the token rules under test are the production ones.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.NODE_ENV = 'test';
delete process.env.REDIS_URL;

import { createMockDb } from './helpers/mockDb';
const mockDb = createMockDb();
jest.mock('../db/index', () => mockDb);
jest.mock('../db/loader', () => require('../db/index'));

import request from 'supertest';
import express from 'express';
import podcastRouter from '../routes/podcast';
import { makeToken, makeMediaToken, _invalidateTokenCache } from '../middleware/auth';

const app = express();
app.use(express.json());
app.use('/api/podcast', podcastRouter);

const OWNER = 'pod-owner-1';
const SRV = 'srv-pod-scope';
const CH = 'ch-pod-scope';
const DRAFT = 'ep-draft-scope';

beforeAll(async () => {
  await mockDb.users.insert({ _id: OWNER, username: OWNER, displayName: 'Owner', tokenVersion: 1 });
  await mockDb.servers.insert({ _id: SRV, name: 'P', ownerId: OWNER, createdAt: 1 });
  await mockDb.channels.insert({ _id: CH, serverId: SRV, name: 'podcast', type: 'text', createdAt: 1 });
  await mockDb.podcastEpisodes.insert({ _id: 'ep-pub-scope', channelId: CH, title: 'Published', filename: 'p.mp3', published: true, publishedAt: 1 });
  await mockDb.podcastEpisodes.insert({ _id: DRAFT, channelId: CH, title: 'Draft', filename: 'd.mp3', published: false, publishedAt: 2 });
});
beforeEach(() => _invalidateTokenCache(OWNER));

const ids = async (token: string) => {
  const res = await request(app).get(`/api/podcast/${CH}/episodes?published=all`).set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.episodes as Array<{ _id: string }>).map((e) => e._id);
};

describe('podcast draft visibility honours token scope and revocation', () => {
  it('positive control: the owner\'s current access token sees the draft', async () => {
    expect(await ids(makeToken({ _id: OWNER, username: OWNER, tokenVersion: 1 }))).toContain(DRAFT);
  });

  it('the owner\'s media token does not reveal the draft', async () => {
    const list = await ids(makeMediaToken({ _id: OWNER, username: OWNER, tokenVersion: 1 }));
    expect(list).not.toContain(DRAFT);
    expect(list).toContain('ep-pub-scope');
  });

  it('a revoked access token (older version) does not reveal the draft', async () => {
    const list = await ids(makeToken({ _id: OWNER, username: OWNER, tokenVersion: 0 }));
    expect(list).not.toContain(DRAFT);
    expect(list).toContain('ep-pub-scope');
  });
});
