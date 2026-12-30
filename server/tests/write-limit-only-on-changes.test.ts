// server/tests/write-limit-only-on-changes.test.ts
// The write limit (30 changes a minute, then an automatic ban of the address after ten refusals) counts changes.
// A read that a page makes on every start must not be counted with them: the age and the look of an account
// are read by the web client each time it starts, and counted as writes, 31 reloads in a minute banned the address.
process.env.NODE_ENV = 'test';

import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';

const counted: string[] = [];
jest.mock('../db/repositories', () => ({
  Users: {
    findById: jest.fn(async () => ({ _id: 'me' })),
    keepLook: jest.fn(async () => true),
    update: jest.fn(async () => undefined),
    declareAge: jest.fn(async () => true),
  },
}));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: 'me' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: { write: () => (req: any, _res: any, next: () => void) => { counted.push(`${req.method} ${req.baseUrl}`); next(); } },
}));

import lookRouter from '../routes/accountLook';
import ageRouter from '../routes/accountAge';

const app = express();
app.use(express.json());
app.use('/api/account/look', lookRouter);
app.use('/api/account/age', ageRouter);

beforeEach(() => { counted.length = 0; });

describe('the write limit counts changes, not reads', () => {
  it('reading the look and the age of an account, as every start of the page does, is not counted', async () => {
    for (let reload = 0; reload < 40; reload += 1) {
      expect((await request(app).get('/api/account/look')).status).toBe(200);
      expect((await request(app).get('/api/account/age')).status).toBe(200);
    }
    expect(counted).toEqual([]);
  });

  it('every change of the look and of the age is counted, once', async () => {
    await request(app).put('/api/account/look').send({ revision: 0, look: { format: 'bridge-appearance' } });
    await request(app).delete('/api/account/look');
    await request(app).post('/api/account/age').send({ birthDate: '1990-01-01' });
    expect(counted).toEqual(['PUT /api/account/look', 'DELETE /api/account/look', 'POST /api/account/age']);
  });

  it('no router puts the write limit in front of all of its routes, reads included', () => {
    const dir = path.join(__dirname, '../routes');
    const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((one) => one.endsWith('.ts'));
    const wrong = files.filter((one) => /\.use\([^)]*limits\.write\(\)/.test(fs.readFileSync(path.join(dir, one), 'utf8')));
    expect(wrong).toEqual([]);
  });
});
