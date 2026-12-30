// GET /api/discover?sort=relevance — opt-in explainable ordering behind
// BRIDGE_DISCOVERY_RELEVANCE. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Harness mirrors
// discover-sort-members.test.ts.
'use strict';
process.env.JWT_SECRET     = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV       = 'test';

jest.mock('../lib/presenceCache', () => ({
  isUserOnline: jest.fn(() => Promise.resolve(false)),
}));
jest.mock('../db/loader', () => require('./helpers/mockDb').createMockDb());

import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';
const db  = require('../db/loader');
const jwt = require('jsonwebtoken');
import { authMiddleware } from '../middleware/auth';
import discoverRouter from '../routes/discover';

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/discover', authMiddleware, discoverRouter);
  return app;
}

function makeUser() {
  const id = uuidv4();
  return {
    _id: id, username: `user-${id.slice(0, 6)}`, email: `${id}@test.com`, passwordHash: 'x',
    displayName: `User-${id.slice(0, 6)}`, avatarColor: '#888', createdAt: Date.now(), v: 0,
  };
}

function makeServer(name: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: uuidv4(), name, discoverable: 1, description: 'Test server', tags: [], category: 'other',
    icon: null, banner: null, memberCount: 0, createdAt: Date.now(), ...overrides,
  };
}

async function addMembers(serverId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    const user = makeUser();
    await db.users.insert(user);
    await db.members.insert({ _id: uuidv4(), userId: user._id, serverId, roles: [], joinedAt: Date.now() });
  }
}

let app: Express;
let token: string;

beforeEach(async () => {
  db._reset?.();
  delete process.env.BRIDGE_DISCOVERY_RELEVANCE;
  app = buildApp();
  const user = makeUser();
  await db.users.insert(user);
  token = jwt.sign({ id: user._id, v: 0 }, process.env.JWT_SECRET, { expiresIn: '1h' });
});
afterAll(() => { delete process.env.BRIDGE_DISCOVERY_RELEVANCE; });

const list = async (query: string): Promise<Array<{ _id: string; name: string }>> => {
  const res = await request(app).get(`/api/discover?${query}`).set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return res.body;
};

async function seedChess() {
  // The weakest match gets the most members: relevance must not be a member-count sort.
  const contains = makeServer('The Chess Place');
  const prefix = makeServer('Chess Club');
  const exact = makeServer('chess');
  const privateExact = makeServer('Chess', { discoverable: 0 });
  const unrelated = makeServer('Gardening');
  for (const server of [contains, prefix, exact, privateExact, unrelated]) await db.servers.insert(server);
  await addMembers(contains._id, 5);
  await addMembers(prefix._id, 3);
  await addMembers(exact._id, 1);
  await addMembers(privateExact._id, 4);
  await addMembers(unrelated._id, 2);
  return { contains, prefix, exact, privateExact, unrelated };
}

describe('GET /api/discover?sort=relevance', () => {
  it('flag off (default): behaves exactly like an unknown sort value', async () => {
    await seedChess();
    const relevance = await list('sort=relevance&q=chess');
    const unknown = await list('sort=not-a-sort&q=chess');
    expect(relevance.map((s) => s._id)).toEqual(unknown.map((s) => s._id));
    expect(relevance).toHaveLength(3);
  });

  it('flag on: orders by match quality, not by member count', async () => {
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    const { contains, prefix, exact } = await seedChess();
    const result = await list('sort=relevance&q=chess');
    expect(result.map((s) => s._id)).toEqual([exact._id, prefix._id, contains._id]);
  });

  it('flag on: never lists a private server, even on an exact name match', async () => {
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    const { privateExact } = await seedChess();
    const result = await list('sort=relevance&q=chess');
    expect(result.map((s) => s._id)).not.toContain(privateExact._id);
  });

  it('flag on: the response shape is that of other sorts, with only why it ranks there (D10-14-05)', async () => {
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    await seedChess();
    const [byRelevance] = await list('sort=relevance&q=chess') as Array<Record<string, unknown>>;
    const [byName] = await list('sort=name&q=chess');
    expect(Object.keys(byRelevance ?? {}).sort()).toEqual([...Object.keys(byName ?? {}), 'relevance'].sort());
    const why = byRelevance!.relevance as { score: number; signals: Array<{ name: string; points: number }>; interests: string[] };
    expect(Object.keys(why).sort()).toEqual(['interests', 'score', 'signals']);
    expect(why.signals.map((x) => x.name)).toContain('queryMatch');
    for (const x of why.signals) {
      expect(Object.keys(x).sort()).toEqual(['name', 'points']);
      expect(x.points).toBeGreaterThan(0);
    }
    expect(why.score).toBeCloseTo(why.signals.reduce((n, x) => n + x.points, 0), 2);
    // Other sorts carry no reasons.
    expect((byName as Record<string, unknown>).relevance).toBeUndefined();
  });

  it('flag on: other sorts are unaffected', async () => {
    const { contains, prefix, exact } = await seedChess();
    const before = (await list('sort=members&q=chess')).map((s) => s._id);
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    const after = (await list('sort=members&q=chess')).map((s) => s._id);
    expect(after).toEqual(before);
    expect(after).toEqual([contains._id, prefix._id, exact._id]);
  });

  it('flag on without a query: ranks every listed server and drops none', async () => {
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    await seedChess();
    const result = await list('sort=relevance');
    expect(result).toHaveLength(4);
  });

  it('flag on: interests the viewer shares count, and the shared ones are named (D10-14-04, -06)', async () => {
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    const jazz = makeServer('Late Night', { tags: ['jazz', 'music'] });
    const rock = makeServer('Loud', { tags: ['rock'] });
    for (const server of [jazz, rock]) await db.servers.insert(server);
    // The bigger community has nothing in common with the viewer.
    await addMembers(jazz._id, 1);
    await addMembers(rock._id, 6);
    const plain = await list('sort=relevance') as unknown as Array<{ _id: string; relevance: { interests: string[] } }>;
    expect(plain.map((s) => s._id)).toEqual([rock._id, jazz._id]);
    const mine = await list('sort=relevance&interests=Jazz,%20piano,jazz') as unknown as Array<{ _id: string; relevance: { interests: string[]; signals: Array<{ name: string }> } }>;
    expect(mine.map((s) => s._id)).toEqual([jazz._id, rock._id]);
    expect(mine[0]!.relevance.interests).toEqual(['jazz']);
    expect(mine[0]!.relevance.signals.map((x) => x.name)).toContain('sharedInterests');
    expect(mine[1]!.relevance.interests).toEqual([]);
  });

  it('interests are words or short tags, at most eight, each once; anything else is left out', async () => {
    const { interestsOf, INTERESTS_MAX } = require('../routes/discover');
    expect(interestsOf(' Jazz , jazz,  Board  Games ,')).toEqual(['jazz', 'board games']);
    expect(interestsOf('<script>,a,'.concat('x'.repeat(33)))).toEqual(['a']);
    expect(interestsOf(Array.from({ length: 12 }, (_, i) => `t${i}`).join(','))).toHaveLength(INTERESTS_MAX);
    expect(interestsOf(['rock', 7, 'pop'])).toEqual(['rock', 'pop']);
    expect(interestsOf(undefined)).toEqual([]);
    expect(interestsOf({ a: 1 })).toEqual([]);
  });

  it('flag off: interests change nothing and carry no reasons', async () => {
    await seedChess();
    const before = await list('sort=relevance&q=chess');
    const after = await list('sort=relevance&q=chess&interests=chess') as Array<Record<string, unknown>>;
    expect(after.map((s) => s._id)).toEqual(before.map((s) => s._id));
    expect(after.every((s) => s.relevance === undefined)).toBe(true);
  });

  it('the options say whether relevance is on', async () => {
    const get = async () => (await request(app).get('/api/discover/options').set('Authorization', `Bearer ${token}`).expect(200)).body;
    expect(await get()).toEqual({ relevance: false });
    process.env.BRIDGE_DISCOVERY_RELEVANCE = '1';
    expect(await get()).toEqual({ relevance: true });
    await request(app).get('/api/discover/options').expect(401);
  });
});
