// server/tests/feedback-route.test.ts — feedback to the operators (routes/feedback.ts, directive 43).
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const kept: any[] = [];
const feedback = {
  add: jest.fn(async (entry: any) => { const row = { _id: `f${kept.length + 1}`, createdAt: 1, closedAt: null, ...entry }; kept.push(row); return row; }),
  list: jest.fn(async () => kept),
  close: jest.fn(async (id: string) => kept.some((r) => r._id === id)),
};
const allowed = new Set<string>();

jest.mock('../db/repositories/FeedbackRepository', () => ({ Feedback: feedback }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.headers['x-user'] || 'me' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: () => (_req: any, _res: any, next: () => void) => next() }));
jest.mock('../lib/adminAuthority', () => ({
  capabilityOnly: (cap: string) => (req: any, res: any, next: () => void) => (allowed.has(`${req.user.id}:${cap}`) ? next() : res.status(403).json({ error: 'forbidden' })),
}));

import router, { readFeedback } from '../routes/feedback';

const app = express();
app.use(express.json());
app.use('/api/feedback', router);

beforeEach(() => { kept.length = 0; allowed.clear(); jest.clearAllMocks(); });

describe('readFeedback', () => {
  it('takes a kind, text, an area of the list and the named diagnostics only', () => {
    expect(readFeedback({ kind: 'idea', text: ' more themes ', area: 'settings', diagnostics: { platform: 'web', locale: 'tr-TR', screen: 'small' } }))
      .toEqual({ ok: true, kind: 'idea', area: 'settings', text: 'more themes', diagnostics: { platform: 'web', locale: 'tr-TR', screen: 'small' }, mayAnswer: false });
    expect(readFeedback({ kind: 'rant', text: 'x' })).toEqual({ ok: false, error: 'KIND_INVALID' });
    expect(readFeedback({ kind: 'idea', text: '   ' })).toEqual({ ok: false, error: 'TEXT_REQUIRED' });
    expect(readFeedback({ kind: 'idea', text: 'x'.repeat(2001) })).toEqual({ ok: false, error: 'TEXT_TOO_LONG' });
    expect(readFeedback({ kind: 'idea', text: 'x', area: 'billing' })).toEqual({ ok: false, error: 'AREA_INVALID' });
  });

  it('refuses any diagnostic that is not on the list or does not look as it should', () => {
    for (const diagnostics of [{ userId: 'u1' }, { platform: 'windows' }, { locale: 'en_US; DROP' }, { browser: 'Firefox <script>' }, ['platform'], { appVersion: 12 }]) {
      expect(readFeedback({ kind: 'problem', text: 'x', diagnostics })).toEqual({ ok: false, error: 'DIAGNOSTICS_INVALID' });
    }
  });
});

describe('/api/feedback', () => {
  it('keeps redacted text and no account unless the person allows an answer', async () => {
    const res = await request(app).post('/api/feedback').send({ kind: 'problem', text: 'login fails for ada@example.com with Bearer abcdefghijklmnop1234', area: 'sign-in' });
    expect(res.status).toBe(201);
    expect(res.body.removed).toEqual({ email: 1, token: 1 });
    expect(kept[0]).toMatchObject({ userId: null, kind: 'problem', area: 'sign-in', body: 'login fails for [email] with Bearer [token]' });
    await request(app).post('/api/feedback').send({ kind: 'idea', text: 'thanks', mayAnswer: true });
    expect(kept[1].userId).toBe('me');
  });

  it('refuses what it cannot read, and keeps nothing', async () => {
    expect((await request(app).post('/api/feedback').send({ kind: 'idea' })).status).toBe(400);
    expect((await request(app).post('/api/feedback').send({ kind: 'idea', text: 'x', diagnostics: { ip: '1.2.3.4' } })).status).toBe(400);
    expect(feedback.add).not.toHaveBeenCalled();
  });

  it('only those with feedback.read read and close it', async () => {
    await request(app).post('/api/feedback').send({ kind: 'praise', text: 'nice' });
    expect((await request(app).get('/api/feedback').set('x-user', 'someone')).status).toBe(403);
    allowed.add('helper:feedback.read');
    const list = await request(app).get('/api/feedback').set('x-user', 'helper');
    expect(list.status).toBe(200);
    expect(list.body.items[0]).toMatchObject({ kind: 'praise', body: 'nice', mayAnswer: false, userId: null });
    expect((await request(app).post('/api/feedback/f1/close').set('x-user', 'helper')).status).toBe(200);
    expect((await request(app).post('/api/feedback/nope/close').set('x-user', 'helper')).status).toBe(404);
    expect((await request(app).post('/api/feedback/f1/close').set('x-user', 'someone')).status).toBe(403);
  });

  it('says so when it cannot keep it', async () => {
    feedback.add.mockRejectedValueOnce(new Error('db down'));
    const res = await request(app).post('/api/feedback').send({ kind: 'idea', text: 'x' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'FEEDBACK_UNAVAILABLE' });
  });
});
