// server/tests/account-age-route.test.ts
// GET/POST /api/account/age — an account made before the age policy declares its age once.
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const rows = new Map<string, Record<string, unknown>>();
const users = {
  findById: jest.fn(async (id: string) => rows.get(id) ?? null),
  declareAge: jest.fn(async (id: string, age: { adultOn: string | null; assurance: string; teen: boolean }) => {
    const row = rows.get(id);
    if (!row || row.ageAssurance) return false;
    Object.assign(row, { adultOn: age.adultOn, ageAssurance: age.assurance }, age.teen ? { dmPrivacy: 'friends', friendSuggestions: false } : {});
    return true;
  }),
};
const error = jest.fn();

jest.mock('../db/repositories', () => ({ Users: users }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.headers['x-user'] || 'me' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next() } }));

import ageRouter from '../routes/accountAge';

const app = express();
app.use(express.json());
app.use('/api/account/age', ageRouter);

const yearsAgo = (years: number): string => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
};

beforeEach(() => {
  rows.clear();
  rows.set('me', { _id: 'me', dmPrivacy: 'everyone', friendSuggestions: true });
  jest.clearAllMocks();
});

describe('/api/account/age', () => {
  it('says that an old account is undeclared, and the minimum age', async () => {
    const res = await request(app).get('/api/account/age');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ band: 'undeclared', assurance: null, minimumAge: 13 });
  });

  it('a teen who declares gets the protective defaults; the answer says self-declared, never verified', async () => {
    const res = await request(app).post('/api/account/age').send({ birthDate: yearsAgo(14) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ band: 'teen', assurance: 'self_declared', minimumAge: 13 });
    expect(rows.get('me')).toMatchObject({ dmPrivacy: 'friends', friendSuggestions: false });
    expect(JSON.stringify(rows.get('me'))).not.toContain(yearsAgo(14));
  });

  it('is declared once: nobody makes themselves older afterwards', async () => {
    await request(app).post('/api/account/age').send({ birthDate: yearsAgo(14) });
    const again = await request(app).post('/api/account/age').send({ birthDate: yearsAgo(40) });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'AGE_DECLARED', band: 'teen' });
  });

  it('refuses a date that is not one, and a person under the minimum age', async () => {
    expect((await request(app).post('/api/account/age').send({ birthDate: 'soon' })).status).toBe(400);
    expect((await request(app).post('/api/account/age').send({})).status).toBe(400);
    const young = await request(app).post('/api/account/age').send({ birthDate: yearsAgo(10) });
    expect(young.status).toBe(403);
    expect(young.body).toEqual({ error: 'AGE_TOO_YOUNG', minimumAge: 13 });
    expect(users.declareAge).not.toHaveBeenCalled();
  });

  it('fails closed and says so when the store fails', async () => {
    users.declareAge.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app).post('/api/account/age').send({ birthDate: yearsAgo(30) });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'AGE_FAILED' });
    expect(error).toHaveBeenCalled();
  });
});
