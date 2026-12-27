// server/tests/mobilePush.test.ts
'use strict';

process.env.NODE_ENV   = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';

import { createMockDb, makeUser } from './helpers/mockDb';
import type { UserFixture } from './helpers/mockDb';
let db = createMockDb();
jest.mock('../db/index', () => { const { createMockDb } = require('./helpers/mockDb'); return createMockDb(); });
jest.mock('../db/loader', () => require('../db/index'));

import request from 'supertest';
import express from 'express';
import { BRIDGE_VERSION } from '../lib/version';
const jwt     = require('jsonwebtoken');
const router  = require('../routes/mobilePush');

function token(userId: string) {
  return jwt.sign({ id: userId, username: 'user', v: 0 }, 'test-jwt-secret-long-enough-32chars!!', { expiresIn: '1h' });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/mobile', router);
  app.use((err: Error & { status?: number }, _req: unknown, res: { status: (c: number) => { json: (b: unknown) => unknown } }, _next: unknown) => res.status(err.status || 500).json({ error: err.message }));
  return app;
}

let app: express.Express;
let user: UserFixture;

beforeEach(async () => {
  db = createMockDb();
  Object.assign(require('../db/loader'), db);
  Object.assign(require('../db/index'), db);
  user = makeUser({ username: 'mobileuser' });
  await db.users.insert(user);
  app = buildApp();
});

// ═══════════════════════════════════════════════════════
// GET /api/mobile/info
// ═══════════════════════════════════════════════════════
describe('GET /api/mobile/info', () => {
  it('sunucu bilgilerini döner (auth gerektirmez)', async () => {
    const res = await request(app).get('/api/mobile/info');
    expect(res.status).toBe(200);
    expect(res.body.serverVersion).toBe(BRIDGE_VERSION);
    expect(res.body.minAppVersion).toBeDefined();
    expect(res.body.features).toBeDefined();
    // A key-management API does not mean that clients encrypt messages.
    expect(res.body.features.e2ee).toBe(false);
    // WebRTC hop encryption is not app-level E2EE for SFU group voice.
    expect(res.body.features.voiceE2ee).toBe(false);
    expect(typeof res.body.features.federation).toBe('boolean');
  });

  it('does not advertise E2EE even when an operator opts into the incomplete server scaffold', async () => {
    const original = process.env.BRIDGE_E2EE_ENABLED;
    try {
      for (const value of [undefined, 'false', 'true']) {
        if (value === undefined) delete process.env.BRIDGE_E2EE_ENABLED;
        else process.env.BRIDGE_E2EE_ENABLED = value;
        const res = await request(app).get('/api/mobile/info');
        expect(res.status).toBe(200);
        expect(res.body.features.e2ee).toBe(false);
        expect(res.body.features.voiceE2ee).toBe(false);
      }
    } finally {
      if (original === undefined) delete process.env.BRIDGE_E2EE_ENABLED;
      else process.env.BRIDGE_E2EE_ENABLED = original;
    }
  });

  it('does not conflate SFU/WebRTC transport encryption with voice E2EE', async () => {
    const response = await request(app).get('/api/mobile/info');
    expect(response.status).toBe(200);
    expect(response.body.features).toEqual(expect.objectContaining({
      voiceE2ee: false,
      e2ee: false,
    }));
    // Keep the field's boolean API contract rather than removing it.
    expect(typeof response.body.features.voiceE2ee).toBe('boolean');
  });
});

// ═══════════════════════════════════════════════════════
// POST /api/mobile/push/register
// ═══════════════════════════════════════════════════════
describe('POST /api/mobile/push/register', () => {
  it('iOS token kaydeder', async () => {
    const res = await request(app)
      .post('/api/mobile/push/register')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ birthDate: '1990-01-01', token: 'ios-device-token-abc123', platform: 'ios' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('Android token kaydeder', async () => {
    const res = await request(app)
      .post('/api/mobile/push/register')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ birthDate: '1990-01-01', token: 'fcm-token-xyz789', platform: 'android' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('mevcut token\'ı günceller (upsert)', async () => {
    const userId = user._id;
    await db.nativePushTokens?.insert({
      _id: `npt_${userId}_ios`, userId, platform: 'ios',
      token: 'old-token', createdAt: Date.now(), updatedAt: Date.now(),
    });

    const res = await request(app)
      .post('/api/mobile/push/register')
      .set('Authorization', `Bearer ${token(userId)}`)
      .send({ birthDate: '1990-01-01', token: 'new-ios-token', platform: 'ios' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('token eksikse 400 döner', async () => {
    const res = await request(app)
      .post('/api/mobile/push/register')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ birthDate: '1990-01-01', platform: 'ios' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/token/i);
  });

  it('geçersiz platform 400 döner', async () => {
    const res = await request(app)
      .post('/api/mobile/push/register')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ birthDate: '1990-01-01', token: 'abc', platform: 'windows' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/platform/i);
  });

  it('token olmadan 401 döner', async () => {
    const res = await request(app)
      .post('/api/mobile/push/register')
      .send({ birthDate: '1990-01-01', token: 'abc', platform: 'ios' });
    expect(res.status).toBe(401);
  });
});

// ═══════════════════════════════════════════════════════
// DELETE /api/mobile/push/unregister
// ═══════════════════════════════════════════════════════
describe('DELETE /api/mobile/push/unregister', () => {
  it('kaydı siler', async () => {
    await db.nativePushTokens?.insert({
      _id: `npt_${user._id}_android`, userId: user._id, platform: 'android',
      token: 'fcm-token', createdAt: Date.now(), updatedAt: Date.now(),
    });

    const res = await request(app)
      .delete('/api/mobile/push/unregister')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ platform: 'android' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('token olmadan 401 döner', async () => {
    const res = await request(app)
      .delete('/api/mobile/push/unregister')
      .send({ platform: 'android' });
    expect(res.status).toBe(401);
  });

  // Platform eksikse silme sorgusu BELIRSIZ kalirdi: depo katmanina
  // `platform: undefined` gidiyor ve hangi kaydin silindigi tanimsiz oluyordu.
  // Artik acikca reddedilir.
  it('platform eksikse 400 döner ve hiçbir kayıt silinmez', async () => {
    await db.nativePushTokens?.insert({
      _id: `npt_${user._id}_ios`, userId: user._id, platform: 'ios',
      token: 'apns-token', createdAt: Date.now(), updatedAt: Date.now(),
    });

    const res = await request(app)
      .delete('/api/mobile/push/unregister')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({});
    expect(res.status).toBe(400);
    expect(await db.nativePushTokens?.findOne({ _id: `npt_${user._id}_ios` })).not.toBeNull();
  });

  it('geçersiz platform 400 döner', async () => {
    const res = await request(app)
      .delete('/api/mobile/push/unregister')
      .set('Authorization', `Bearer ${token(user._id)}`)
      .send({ platform: 'symbian' });
    expect(res.status).toBe(400);
  });
});
