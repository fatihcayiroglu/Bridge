// server/tests/voice-message-waveform-route.test.ts
// P8-07: optional waveform field on POST /api/voice-messages.
// Own file on purpose: routes/voicemsg.ts is limited to 20 uploads/min per user
// (middleware/rateLimit upload), and voiceMessages.test.ts already uses that budget.
import type { Request, Response, NextFunction } from 'express';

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
import express from 'express';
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

// P8-07: optional waveform on upload (lib/voiceWaveform.ts). Untrusted input, validated before any byte is written.
describe('POST /api/voice-messages — waveform', () => {
  const post = (waveform?: string, identity = token(USER_ID)) => {
    const r = request(app).post('/api/voice-messages')
      .set('Authorization', `Bearer ${identity}`)
      .attach('audio', FAKE_AUDIO, { contentType: 'audio/webm' })
      .field('channelId', CHAN_ID).field('serverId', SERVER_ID).field('duration', '2');
    return waveform === undefined ? r : r.field('waveform', waveform);
  };

  it('stores a valid comma-list waveform as base64 bytes and echoes it', async () => {
    const res = await post('0,12,255');
    expect(res.status).toBe(200);
    expect(res.body.waveform).toBe(Buffer.from([0, 12, 255]).toString('base64'));
    const row = await mockDb.voiceMessages.findOne({ _id: res.body.vmId });
    expect(row?.waveform).toBe(res.body.waveform);
  });

  it('uses the authenticated username for both persisted rows when the claim omits a display name', async () => {
    const res = await post('0,12,255', token(USER_ID, { displayName: undefined }));
    expect(res.status).toBe(200);
    expect(res.body.msg.displayName).toBe('speaker');
    const row = await mockDb.voiceMessages.findOne({ _id: res.body.vmId });
    expect(row?.displayName).toBe('speaker');
  });

  it('accepts a JSON-array waveform', async () => {
    const res = await post('[1,2,3,4]');
    expect(res.status).toBe(200);
    expect(res.body.waveform).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
  });

  it('no waveform field and a blank one both store none (null, not silence)', async () => {
    for (const w of [undefined, '   ']) {
      const res = await post(w);
      expect(res.status).toBe(200);
      expect(res.body.waveform).toBeUndefined();
      const row = await mockDb.voiceMessages.findOne({ _id: res.body.vmId });
      expect(row).toMatchObject({ waveform: null });
    }
  });

  it.each([
    ['256', 'out_of_range'], ['-1', 'not_integer'], ['1.5', 'not_integer'],
    ['abc', 'not_integer'], ['{"a":1}', 'not_integer'], ['[1,"x"]', 'not_integer'],
    [Array.from({ length: 65 }, () => '1').join(','), 'too_long'],
  ])('rejects waveform %s with 400 %s and writes no bytes', async (waveform, reason) => {
    const before = voiceFilesOnDisk().length;
    const res = await post(waveform);
    expect(res.status).toBe(400);
    expect(res.body.reason).toBe(reason);
    expect(voiceFilesOnDisk().length).toBe(before);
  });
});

describe('channel voice messages accept Safari audio/mp4 too', () => {
  it('stores an mp4 channel voice message as .m4a', async () => {
    const res = await request(app).post('/api/voice-messages').set('Authorization', `Bearer ${token(USER_ID)}`)
      .attach('audio', FAKE_AUDIO, { contentType: 'audio/mp4', filename: 'v.m4a' })
      .field('channelId', CHAN_ID).field('serverId', SERVER_ID).field('duration', '2');
    expect(res.status).toBe(200);
    expect(res.body.msg.fileUrl).toMatch(/.m4a$/);
    expect(res.body.msg.fileType).toBe('audio/mp4');
  });
});
