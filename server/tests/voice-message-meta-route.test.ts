// server/tests/voice-message-meta-route.test.ts
// P8-07: GET /api/voice-messages/:vmId and /by-message/:messageId (waveform + duration),
// and the realtime broadcast of a newly uploaded voice message.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.NODE_ENV   = 'test';

import path from 'path';
const os   = require('os');
const fs   = require('fs');

// Fixture dosyasi icin gecici dizin. ROTA buraya YAZMAZ; rota kendi
// `server/uploads` dizinine yazar (asagiya bak).
const UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-vm-test-'));

// ── KALDIRILAN MULTER MOCK'U ───────────────────────────────────────────────
// Burada eskiden `jest.mock('multer', ...)` vardi ve multer'i diskStorage'a
// ZORLUYORDU. Iki ayri sekilde YANLISTI:
//
//  1) `memoryStorage` FORWARD EDILMIYORDU. Rota guvenlik gerekcesiyle
//     `multer.memoryStorage()` kullanmaya gecince mock'ta o alan olmadigi
//     icin sadece "TypeError: multer_1.default.memoryStorage is not a
//     function" firlatiyordu ve SUIT HIC CALISMIYORDU. Yani bu dosyadaki 14
//     testin tamami sessizce OLU idi.
//
//  2) Duzeltilmis olsa bile `{...opts, storage}` rotanin secimini EZIYORDU.
//     Rotanin bellek depolamayi secme NEDENI bir guvenlik ozelligi:
//     "kanal yetkisi dogrulanmadan diske dosya YAZILMAZ". diskStorage'a
//     zorlamak, test edilmesi gereken ozelligi tam olarak ORTADAN
//     KALDIRIYORDU.
//
// Gercek multer kullanilir; rotanin yazdigi dosyalar afterAll'da temizlenir.
const ROUTE_UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
function voiceFilesOnDisk() {
  try { return fs.readdirSync(ROUTE_UPLOAD_DIR).filter((f: string) => /^vm_\d+_/.test(f)); }
  catch { return []; }
}

import { createMockDb } from './helpers/mockDb';
const mockDb = createMockDb();
jest.mock('../db/index', () => mockDb);
jest.mock('../db/loader', () => require('../db/index'));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (
    req: { headers: { authorization?: string }; user?: unknown },
    res: { status: (c: number) => { json: (b: unknown) => unknown } },
    next: () => void,
  ) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
    const jwt = require('jsonwebtoken');
    try {
      const decoded = jwt.verify(h.slice(7), 'test-jwt-secret-long-enough-32chars!!');
      req.user = { id: decoded.id, username: decoded.username, displayName: decoded.displayName, avatarColor: decoded.avatarColor };
      next();
    } catch { res.status(401).json({ error: 'Invalid token' }); }
  },
}));

import request from 'supertest';
import express, { type Request, type Response, type NextFunction } from 'express';
const jwt     = require('jsonwebtoken');
const router  = require('../routes/voicemsg');

const app = express();
app.use(express.json());
app.use((req: Request, _res: Response, next: NextFunction) => {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(h.slice(7), 'test-jwt-secret-long-enough-32chars!!');
      req.user = { id: decoded.id, username: decoded.username, displayName: decoded.displayName, avatarColor: decoded.avatarColor, v: 0 };
    } catch {}
  }
  next();
});
app.use('/api/voice-messages', router);
app.use((err: Error & { status?: number }, _req: unknown, res: { status: (c: number) => { json: (b: unknown) => unknown } }, _next: unknown) => res.status(err.status || 500).json({ error: err.message }));

function token(id: string, extra = {}) {
  return jwt.sign({ id, username: 'speaker', displayName: 'Speaker', avatarColor: '#abc', v: 0, ...extra }, 'test-jwt-secret-long-enough-32chars!!', { expiresIn: '1h' });
}

const USER_ID   = 'vmu1';
const SERVER_ID = 'vsrv1';
const CHAN_ID   = 'vch1';

// Create a tiny valid webm-like file (not a real webm, but passes multer's size check)
const FAKE_AUDIO = path.join(UPLOAD_DIR, 'fake.webm');

beforeAll(async () => {
  fs.writeFileSync(FAKE_AUDIO, Buffer.alloc(512, 0));
  // ── EKSIK FIXTURE: `servers` SATIRI ───────────────────────────────────────
  // `resolvePermissionResolution` ILK IS olarak `Servers.findById(serverId)`
  // yapar ve satir yoksa `missing_server` -> 0 izin doner. Bu fixture'da sunucu
  // satiri HIC yoktu; rota kanonik izin denetimine baglandiginda (VIEW_CHANNELS
  // + SEND_MESSAGES + ATTACH_FILES) mutlu yol da 403 olacakti. Suit zaten
  // multer mock'u yuzunden hic calismadigi icin bu gorunmedi.
  //
  // NOT: sahiplik VERILMEZ (ownerId baskasi). Boylece testler `ownerId ===
  // userId` kestirmesini degil, GERCEK uye izin cozumunu (DEFAULT_PERMISSIONS)
  // olcer.
  await mockDb.servers.insert({
    _id: SERVER_ID, name: 'Voice Test Server', icon: '🎙️',
    ownerId: 'baska-sahip', createdAt: Date.now(),
  });
  // `roles` PostgreSQL'de JSONB'dir; `pg` surucusu GERCEK DIZI dondurur.
  // Burada string ('[]') yazmak `resolvePermissionResolution` icinde
  // `roleIds.length === 2` (stringin uzunlugu!) yapar, kod rol dalina girer,
  // hicbir rol bulunamaz ve izinler DEFAULT_PERMISSIONS yerine 0 cikar.
  // Yani uye, sessizce IZINSIZ bir kullaniciya donusur.
  await mockDb.members.insert({ userId: USER_ID, serverId: SERVER_ID, roles: [], joinedAt: Date.now() });
  await mockDb.channels.insert({ _id: CHAN_ID, serverId: SERVER_ID, name: 'general', type: 'text', createdAt: Date.now() });
});

afterAll(() => {
  // Fixture temp dizini
  try { fs.rmSync(UPLOAD_DIR, { recursive: true }); } catch {}
  // Rotanin GERCEKTEN yazdigi dosyalar (yalniz bu testin urettigi ad kalibi).
  for (const f of voiceFilesOnDisk()) {
    try { fs.unlinkSync(path.join(ROUTE_UPLOAD_DIR, f)); } catch {}
  }
});

const FAKE = FAKE_AUDIO;
const post = (extra: Record<string, string> = {}, who = USER_ID) => {
  let r = request(app).post('/api/voice-messages').set('Authorization', `Bearer ${token(who)}`)
    .attach('audio', FAKE, { contentType: 'audio/webm' }).field('channelId', CHAN_ID).field('serverId', SERVER_ID).field('duration', '4');
  for (const [k, v] of Object.entries(extra)) r = r.field(k, v);
  return r;
};
const get = (url: string, who: string | null = USER_ID) => {
  const r = request(app).get(url);
  return who ? r.set('Authorization', `Bearer ${token(who)}`) : r;
};

describe('GET voice-message metadata', () => {
  let withWf: { vmId: string; msgId: string };
  let noWf: { vmId: string; msgId: string };
  beforeAll(async () => {
    const a = await post({ waveform: '0,50,255' });
    const b = await post();
    withWf = { vmId: a.body.vmId, msgId: a.body.msg._id };
    noWf = { vmId: b.body.vmId, msgId: b.body.msg._id };
  });

  it('by message id: waveform, duration and transcript status, and nothing identifying', async () => {
    const res = await get(`/api/voice-messages/by-message/${withWf.msgId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      vmId: withWf.vmId, messageId: withWf.msgId, duration: 4,
      waveform: Buffer.from([0, 50, 255]).toString('base64'), transcriptStatus: 'pending',
    });
    expect(JSON.stringify(res.body)).not.toMatch(/uploads|userId|vmu1/);
  });

  it('by voice-message id returns the same metadata', async () => {
    const res = await get(`/api/voice-messages/${withWf.vmId}`);
    expect(res.status).toBe(200);
    expect(res.body.waveform).toBe(Buffer.from([0, 50, 255]).toString('base64'));
    expect(res.body.duration).toBe(4);
  });

  it('a message uploaded without a waveform reports null, not silence', async () => {
    const res = await get(`/api/voice-messages/by-message/${noWf.msgId}`);
    expect(res.status).toBe(200);
    expect(res.body.waveform).toBeNull();
  });

  it('a corrupted stored waveform is reported as null rather than passed through', async () => {
    await mockDb.voiceMessages.update({ _id: withWf.vmId }, { $set: { waveform: '!!not-base64!!' } });
    const res = await get(`/api/voice-messages/${withWf.vmId}`);
    expect(res.body.waveform).toBeNull();
    await mockDb.voiceMessages.update({ _id: withWf.vmId }, { $set: { waveform: Buffer.from([0, 50, 255]).toString('base64') } });
  });

  it('reports transcript status done once a transcript exists', async () => {
    await mockDb.voiceMessages.update({ _id: noWf.vmId }, { $set: { transcript: 'merhaba' } });
    const res = await get(`/api/voice-messages/${noWf.vmId}`);
    expect(res.body.transcriptStatus).toBe('done');
    expect(JSON.stringify(res.body)).not.toContain('merhaba');
  });

  it('401 without a token', async () => {
    expect((await get(`/api/voice-messages/${withWf.vmId}`, null)).status).toBe(401);
    expect((await get(`/api/voice-messages/by-message/${withWf.msgId}`, null)).status).toBe(401);
  });

  it('403 for a signed-in user who is not a member of the server', async () => {
    expect((await get(`/api/voice-messages/${withWf.vmId}`, 'stranger')).status).toBe(403);
    expect((await get(`/api/voice-messages/by-message/${withWf.msgId}`, 'stranger')).status).toBe(403);
  });

  it('404 for unknown ids, a non-voice message, and a voice row whose message is gone', async () => {
    expect((await get('/api/voice-messages/nope')).status).toBe(404);
    expect((await get('/api/voice-messages/by-message/nope')).status).toBe(404);
    const plain = await mockDb.messages.insert({ _id: 'plain-1', channelId: CHAN_ID, serverId: SERVER_ID, userId: USER_ID, content: 'x', type: 'text', createdAt: Date.now() });
    expect((await get(`/api/voice-messages/by-message/${plain._id ?? 'plain-1'}`)).status).toBe(404);
    const orphan = await mockDb.messages.insert({ _id: 'orphan-1', channelId: CHAN_ID, serverId: SERVER_ID, userId: USER_ID, content: '', type: 'voice_message', fileUrl: '/uploads/none.webm', createdAt: Date.now() });
    expect((await get(`/api/voice-messages/by-message/${orphan._id ?? 'orphan-1'}`)).status).toBe(404);
  });

  it('a voice message in another server is not readable through this server membership', async () => {
    await mockDb.servers.insert({ _id: 'other-srv', name: 'O', ownerId: 'x', createdAt: Date.now() });
    await mockDb.channels.insert({ _id: 'other-ch', serverId: 'other-srv', name: 'g', type: 'text', createdAt: Date.now() });
    await mockDb.voiceMessages.insert({ _id: 'vm-other', channelId: 'other-ch', serverId: 'other-srv', userId: 'x', displayName: 'X', url: '/uploads/o.webm', duration: 1, createdAt: Date.now() });
    expect((await get('/api/voice-messages/vm-other')).status).toBe(403);
  });
});

describe('a new voice message is published like every other message', () => {
  it('broadcasts message:new to the channel room, with the stored message', async () => {
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    app.set('io', { to });
    try {
      const res = await post({ waveform: '1,2' });
      expect(res.status).toBe(200);
      expect(to).toHaveBeenCalledWith(`channel:${CHAN_ID}`);
      expect(emit).toHaveBeenCalledWith('message:new', expect.objectContaining({ _id: res.body.msg._id, type: 'voice_message' }));
    } finally { app.set('io', undefined); }
  });

  it('a broadcast fault does not fail the upload', async () => {
    app.set('io', { to: () => { throw new Error('socket down'); } });
    try { expect((await post()).status).toBe(200); }
    finally { app.set('io', undefined); }
  });
});

describe('idempotent upload (ackId) — a retry after a lost response posts one message', () => {
  const KEY = 'ack-key-0001-abcd';
  it('the same key returns the stored message and writes no second row or file', async () => {
    const first = await post({ ackId: KEY });
    expect(first.status).toBe(200);
    expect(first.body.duplicate).toBeUndefined();
    expect(JSON.stringify(first.body.msg)).not.toContain(KEY); // the key is never echoed
    const rowsBefore = (await mockDb.voiceMessages.find({ channelId: CHAN_ID })).length;
    const filesBefore = voiceFilesOnDisk().length;

    const again = await post({ ackId: KEY });
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.msg._id).toBe(first.body.msg._id);
    expect(again.body.vmId).toBe(first.body.vmId);
    expect((await mockDb.voiceMessages.find({ channelId: CHAN_ID })).length).toBe(rowsBefore);
    expect(voiceFilesOnDisk().length).toBe(filesBefore);
  });

  it('is not broadcast again on a duplicate', async () => {
    const emit = jest.fn();
    await post({ ackId: 'ack-key-0002-abcd' });
    app.set('io', { to: () => ({ emit }) });
    try { await post({ ackId: 'ack-key-0002-abcd' }); expect(emit).not.toHaveBeenCalled(); }
    finally { app.set('io', undefined); }
  });

  it.each(['short', 'has space in it 123', 'x'.repeat(65), '../../etc/passwd'])('rejects a malformed key %s', async (key) => {
    const before = voiceFilesOnDisk().length;
    expect((await post({ ackId: key })).status).toBe(400);
    expect(voiceFilesOnDisk().length).toBe(before);
  });

  it('a key already used for a different kind of message is refused, not reused', async () => {
    await mockDb.messages.insert({ _id: 'text-ack', channelId: CHAN_ID, serverId: SERVER_ID, userId: USER_ID, content: 'hi', type: 'text', ackId: 'ack-key-0003-abcd', createdAt: Date.now() });
    expect((await post({ ackId: 'ack-key-0003-abcd' })).status).toBe(409);
  });

  it('the key does not bypass authorization: a non-member gets 403 even with a known key', async () => {
    expect((await post({ ackId: KEY }, 'stranger')).status).toBe(403);
  });
});
