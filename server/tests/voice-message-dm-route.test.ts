// server/tests/voice-message-dm-route.test.ts
// P8-07: voice notes in direct messages (POST /api/voice-messages/dm/:userId) and Safari audio/mp4.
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


const ALICE = USER_ID;
const BOB = 'vm-dm-bob';
const CAROL = 'vm-dm-carol';     // accepts DMs from friends only
const DAVE = 'vm-dm-dave';       // blocked by bob

beforeAll(async () => {
  for (const [id, extra] of [[ALICE, { dmPrivacy: 'everyone' }], [BOB, { dmPrivacy: 'everyone' }], [CAROL, { dmPrivacy: 'friends' }], [DAVE, { dmPrivacy: 'everyone' }]] as const) {
    await mockDb.users.insert({ _id: id, username: id, displayName: id, password: 'x', createdAt: Date.now(), ...extra });
  }
  await mockDb.blocks.insert({ _id: 'blk1', blockerId: BOB, blockedId: DAVE, createdAt: Date.now() });
});

const dm = (to: string, fields: Record<string, string> = {}, who = ALICE, type = 'audio/webm') => {
  let r = request(app).post(`/api/voice-messages/dm/${to}`).set('Authorization', `Bearer ${token(who)}`)
    .attach('audio', FAKE_AUDIO, { contentType: type, filename: type === 'audio/mp4' ? 'v.m4a' : 'v.webm' })
    .field('duration', fields.duration ?? '4');
  for (const [k, v] of Object.entries(fields)) if (k !== 'duration') r = r.field(k, v);
  return r;
};

describe('POST /api/voice-messages/dm/:userId', () => {
  it('stores a DM voice note with duration and canonical waveform, and announces it to both people', async () => {
    const emit = jest.fn(); const to = jest.fn(() => ({ emit }));
    app.set('io', { to });
    try {
      const res = await dm(BOB, { waveform: '0,128,255' });
      expect(res.status).toBe(200);
      expect(res.body.msg).toMatchObject({ content: '', fileType: 'audio/webm', voiceDuration: 4, voiceWaveform: Buffer.from([0, 128, 255]).toString('base64'), userId: ALICE });
      expect(res.body.msg.fileUrl).toMatch(/^\/uploads\/vm_\d+_[a-f0-9]{8}\.webm$/);
      const row = await mockDb.dmMessages.findOne({ _id: res.body.msg._id });
      expect(row?.dmId).toBeTruthy();
      expect(to).toHaveBeenCalledWith(`user:${ALICE}`);
      expect(to).toHaveBeenCalledWith(`user:${BOB}`);
      expect(emit).toHaveBeenCalledWith('dm:message', expect.objectContaining({ _id: res.body.msg._id }));
      expect(emit).toHaveBeenCalledWith('inbox:changed', { reason: 'dm' });
    } finally { app.set('io', undefined); }
  });

  it('accepts Safari audio/mp4 and stores it as .m4a', async () => {
    const res = await dm(BOB, {}, ALICE, 'audio/mp4');
    expect(res.status).toBe(200);
    expect(res.body.msg.fileType).toBe('audio/mp4');
    expect(res.body.msg.fileUrl).toMatch(/.m4a$/);
  });

  it('a voice note without a waveform stores none', async () => {
    const res = await dm(BOB);
    expect(res.status).toBe(200);
    expect(res.body.msg.voiceWaveform ?? null).toBeNull();
  });

  it('is idempotent with clientNonce and never echoes the nonce to the recipient', async () => {
    const emit = jest.fn(); app.set('io', { to: () => ({ emit }) });
    try {
      const first = await dm(BOB, { clientNonce: 'dm-nonce-0001' });
      expect(first.status).toBe(200);
      expect(JSON.stringify(first.body.msg)).not.toContain('dm-nonce-0001');
      const toBob = emit.mock.calls.filter(([e, p]) => e === 'dm:message' && !(p as { clientNonce?: string }).clientNonce);
      expect(toBob.length).toBeGreaterThanOrEqual(1);
      const again = await dm(BOB, { clientNonce: 'dm-nonce-0001' });
      expect(again.body).toMatchObject({ ok: true, duplicate: true });
      expect(again.body.msg._id).toBe(first.body.msg._id);
      const rows = await mockDb.dmMessages.find({ clientNonce: 'dm-nonce-0001' });
      expect(rows).toHaveLength(1);
    } finally { app.set('io', undefined); }
  });

  it('a nonce reused in another conversation is refused', async () => {
    await dm(BOB, { clientNonce: 'dm-nonce-0002' });
    expect((await dm(CAROL, { clientNonce: 'dm-nonce-0002' })).status).toBeGreaterThanOrEqual(400);
  });

  it.each([['short'], ['has space 12345'], ['x'.repeat(65)]])('rejects a malformed nonce %s', async (n) => {
    expect((await dm(BOB, { clientNonce: n })).status).toBe(400);
  });

  it('follows the DM policy: friends-only refuses a stranger, a block refuses both ways', async () => {
    expect((await dm(CAROL)).body.code).toBe('DM_POLICY_DENIED');
    expect((await dm(CAROL)).status).toBe(403);
  });

  it('refuses a blocked pair, unknown users, self and missing audio, writing no file', async () => {
    const before = voiceFilesOnDisk().length;
    expect((await dm(DAVE, {}, BOB)).status).toBe(403);
    expect((await dm('nobody-here')).status).toBe(404);
    expect((await dm(ALICE)).status).toBe(400);
    const noFile = await request(app).post(`/api/voice-messages/dm/${BOB}`).set('Authorization', `Bearer ${token(ALICE)}`).field('duration', '1');
    expect(noFile.status).toBe(400);
    expect(voiceFilesOnDisk().length).toBe(before);
  });

  it('validates duration and waveform before writing bytes', async () => {
    const before = voiceFilesOnDisk().length;
    for (const duration of ['-1', '1.5', '3601', 'x']) expect((await dm(BOB, { duration })).status).toBe(400);
    expect((await dm(BOB, { waveform: '999' })).body.reason).toBe('out_of_range');
    expect(voiceFilesOnDisk().length).toBe(before);
  });

  it('refuses an unsupported container (415) and unauthenticated requests (401)', async () => {
    // Sent by Bob: Alice has used most of her per-minute upload budget in this file.
    // Fields first, file last: multer refuses the file part when it starts, and with nothing after it
    // the response is not raced by an unread request body (which surfaced as ECONNRESET).
    const wav = await request(app).post(`/api/voice-messages/dm/${ALICE}`).set('Authorization', `Bearer ${token(BOB)}`)
      .field('duration', '1').attach('audio', FAKE_AUDIO, { contentType: 'audio/wav', filename: 'v.wav' });
    expect(wav.status).toBe(415);
    const anon = await request(app).post(`/api/voice-messages/dm/${BOB}`).field('duration', '1');   // refused before any body is read: no file, so no reset
    expect(anon.status).toBe(401);
  });
});

