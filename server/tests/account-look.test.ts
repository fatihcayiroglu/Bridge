// server/tests/account-look.test.ts — the look of the interface that a person keeps in the account.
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

import router, { LARGEST_LOOK, parseSavedLook } from '../routes/accountLook';

const told: unknown[] = [];
const app = express();
app.use(express.json({ limit: '1mb' }));
app.set('io', { to: (room: string) => ({ emit: (event: string, data: unknown) => told.push([room, event, data]) }) });
app.use('/look', router);
const as = (id: string) => ({ 'x-test-user': id });
const look = (name: string) => ({ format: 'bridge-appearance', version: 1, name });
const put = (id: string, body: object) => request(app).put('/look').set(as(id)).send(body);
const read = async (id: string) => (await request(app).get('/look').set(as(id))).body;

beforeEach(() => {
  broken = false;
  told.length = 0;
  users.clear();
  users.set('ada', { _id: 'ada' });
  users.set('ben', { _id: 'ben' });
});

it('keeps a look for its owner alone and tells their devices', async () => {
  expect((await request(app).get('/look')).status).toBe(401);
  expect(await read('ada')).toEqual({ revision: 0, look: null });
  expect((await put('ada', { revision: 0, look: look('Night') })).body).toEqual({ revision: 1 });
  expect(told).toEqual([['user:ada', 'account:look', { revision: 1 }]]);
  expect(await read('ada')).toEqual({ revision: 1, look: look('Night') });
  expect(await read('ben')).toEqual({ revision: 0, look: null });
});

it('tells the slower of two devices, and loses nothing', async () => {
  await put('ada', { revision: 0, look: look('One') });
  const late = await put('ada', { revision: 0, look: look('Two') });
  expect([late.status, late.body]).toEqual([409, { error: 'LOOK_CHANGED', revision: 1 }]);
  expect((await read('ada')).look).toEqual(look('One'));
  expect((await put('ada', { revision: 1, look: look('Two') })).body).toEqual({ revision: 2 });
  // After it was removed a device that knows an old revision hears that there is none.
  expect((await request(app).delete('/look').set(as('ada'))).status).toBe(200);
  expect((await put('ada', { revision: 2, look: look('Three') })).body.revision).toBe(0);
});

it.each([
  ['nothing', {}], ['a list', { revision: 0, look: [] }], ['text', { revision: 0, look: 'x' }],
  ['something else', { revision: 0, look: { format: 'x' } }], ['no revision', { look: look('a') }],
  ['a wrong revision', { revision: -1, look: look('a') }],
])('refuses %s', async (_name, body) => {
  expect((await put('ada', body)).status).toBe(400);
  expect(users.get('ada')).toEqual({ _id: 'ada' });
});

it('refuses what is too large', async () => {
  expect((await put('ada', { revision: 0, look: look('x'.repeat(LARGEST_LOOK)) })).status).toBe(413);
  expect(told).toEqual([]);
});

it('says that it failed and not what', async () => {
  broken = true;
  for (const res of [await request(app).get('/look').set(as('ada')), await put('ada', { revision: 0, look: look('a') }), await request(app).delete('/look').set(as('ada'))]) {
    expect([res.status, res.body]).toEqual([500, { error: 'LOOK_FAILED' }]);
  }
});

it('takes what makes no sense in the database for nothing', () => {
  for (const bad of [null, 'x', { revision: 1 }, { revision: 0, look: {} }, { revision: '1', look: {} }]) expect(parseSavedLook(bad)).toBeNull();
});
