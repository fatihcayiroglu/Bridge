// server/tests/account-spaces.test.ts — the spaces a person keeps in the account (D10-16).
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const users = new Map<string, Record<string, unknown>>();
let broken = false;
const fail = () => { if (broken) throw new Error('down'); };

jest.mock('../db/loader', () => ({
  __esModule: true,
  default: {
    users: {
      findOne: async ({ _id }: { _id: string }) => { fail(); return users.get(_id) ?? null; },
      update: async ({ _id }: { _id: string }, { $set }: { $set: Record<string, unknown> }) => { fail(); Object.assign(users.get(_id)!, $set); },
    },
  },
}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    req.user = { id, username: id };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next() } }));

import router, { LARGEST_SPACES, MOST_REMOVED, MOST_SPACES, parseSavedSpaces, validSpaces } from '../routes/accountSpaces';

const told: unknown[] = [];
const app = express();
app.use(express.json({ limit: '1mb' }));
app.set('io', { to: (room: string) => ({ emit: (event: string, data: unknown) => told.push([room, event, data]) }) });
app.use('/spaces', router);
const as = (id: string) => ({ 'x-test-user': id });
const space = (id: string, name = id) => ({ id: `sp_${id}`, name, kind: 'focus', widgets: ['timer'] });
const put = (id: string, body: object) => request(app).put('/spaces').set(as(id)).send(body);
const read = async (id: string) => (await request(app).get('/spaces').set(as(id))).body;

beforeEach(() => {
  broken = false;
  told.length = 0;
  users.clear();
  users.set('ada', { _id: 'ada' });
  users.set('ben', { _id: 'ben' });
});

it('keeps the spaces for their owner alone and tells their devices', async () => {
  expect((await request(app).get('/spaces')).status).toBe(401);
  expect(await read('ada')).toEqual({ version: 0, spaces: [], removed: [] });
  const removed = [{ id: 'sp_old', at: 5 }];
  expect((await put('ada', { version: 0, spaces: [space('one', 'Study')], removed })).body).toEqual({ version: 1 });
  expect(told).toEqual([['user:ada', 'account:spaces', { revision: 1 }]]);
  expect(await read('ada')).toEqual({ version: 1, spaces: [space('one', 'Study')], removed });
  expect(await read('ben')).toEqual({ version: 0, spaces: [], removed: [] });
  // Without a list of removals the list is taken as having none.
  expect((await put('ada', { version: 1, spaces: [] })).body).toEqual({ version: 2 });
  expect((await read('ada')).removed).toEqual([]);
});

it('tells the slower of two devices, and loses nothing', async () => {
  await put('ada', { version: 0, spaces: [space('a')] });
  const late = await put('ada', { version: 0, spaces: [space('b')] });
  expect([late.status, late.body]).toEqual([409, { error: 'SPACES_CHANGED', version: 1 }]);
  expect((await read('ada')).spaces).toEqual([space('a')]);
  expect((await put('ada', { version: 1, spaces: [space('a'), space('b')] })).body).toEqual({ version: 2 });
  expect((await request(app).delete('/spaces').set(as('ada'))).status).toBe(200);
  expect((await put('ada', { version: 2, spaces: [] })).body.version).toBe(0);
});

it.each([
  ['nothing', {}],
  ['no version', { spaces: [] }],
  ['a wrong version', { version: -1, spaces: [] }],
  ['not a list', { version: 0, spaces: {} }],
  ['too many spaces', { version: 0, spaces: Array.from({ length: MOST_SPACES + 1 }, (_, i) => space(`n${i}`)) }],
  ['a space without a name', { version: 0, spaces: [{ id: 'sp_x', name: '  ' }] }],
  ['a name too long', { version: 0, spaces: [space('x', 'n'.repeat(41))] }],
  ['a strange id', { version: 0, spaces: [{ id: 'a b', name: 'x' }] }],
  ['the same id twice', { version: 0, spaces: [space('x'), space('x')] }],
  ['a space that is not an object', { version: 0, spaces: ['x'] }],
  ['removals that are not a list', { version: 0, spaces: [], removed: {} }],
  ['too many removals', { version: 0, spaces: [], removed: Array.from({ length: MOST_REMOVED + 1 }, (_, i) => ({ id: `sp_r${i}`, at: 1 })) }],
  ['a removal without a time', { version: 0, spaces: [], removed: [{ id: 'sp_r' }] }],
])('refuses %s', async (_name, body) => {
  expect((await put('ada', body)).status).toBe(400);
  expect(users.get('ada')).toEqual({ _id: 'ada' });
});

it('refuses what is too large', async () => {
  const big = Array.from({ length: MOST_SPACES }, (_, i) => ({ ...space(`b${i}`), note: 'x'.repeat(LARGEST_SPACES / MOST_SPACES) }));
  expect((await put('ada', { version: 0, spaces: big })).status).toBe(413);
  expect(told).toEqual([]);
});

it('says that it failed and not what', async () => {
  broken = true;
  for (const res of [await request(app).get('/spaces').set(as('ada')), await put('ada', { version: 0, spaces: [] }), await request(app).delete('/spaces').set(as('ada'))]) {
    expect([res.status, res.body]).toEqual([500, { error: 'SPACES_FAILED' }]);
  }
});

it('takes what makes no sense in the database for nothing', () => {
  for (const bad of [null, 'x', { revision: 1 }, { revision: 0, spaces: [] }, { revision: '1', spaces: [] }, { revision: 1, spaces: {} }]) {
    expect(parseSavedSpaces(bad)).toBeNull();
  }
  expect(parseSavedSpaces({ revision: 3, spaces: [], removed: 'x' })).toEqual({ revision: 3, spaces: [], removed: [] });
  expect(validSpaces([], [])).toBe(true);
});
