
import os from 'os';
import path from 'path';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import request from 'supertest';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-chunk-digest-'));
process.env.NODE_ENV = 'test';
process.env.BRIDGE_UPLOAD_ROOT = ROOT;
process.env.MAX_FILE_SIZE_MB = '2048';
delete process.env.WEBP_CONVERT;
delete process.env.REDIS_URL;

const MB = 1024 * 1024;

const mockGetHighestActiveTier = jest.fn().mockResolvedValue(0);
const mockUploadFile = jest.fn(async (_p: string, key: string) => ({ url: `/public/${key}`, key: null, provider: 'local' }));
const mockLuaEvalAuthoritative = jest.fn();
const mockRedisAuthoritativeCommand = jest.fn();
const mockLoggerWarn = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, res: any, next: any) => {
    const value = String(req.headers.authorization || '');
    if (!value.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
    req.user = { id: value.slice(7), username: `user-${value.slice(7)}` };
    next();
  },
}));
jest.mock('../lib/adminAuthority', () => ({
  hasCapability: jest.fn(async () => false),
  capabilityOnly: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../lib/contentScanner', () => ({ scanFile: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../lib/svgSanitizer', () => ({ sanitizeSvgFile: jest.fn().mockResolvedValue({ safe: true }) }));
jest.mock('../lib/uploadFileSafety', () => ({
  canonicalExtensionForMime: () => '.txt',
  checkMagicBytes: () => true,
}));
jest.mock('../lib/storageAdapter', () => ({
  getStorageAdapter: () => ({ uploadFile: mockUploadFile, deleteFile: jest.fn() }),
  getPrivateStorageAdapter: () => ({ uploadFile: mockUploadFile, deleteFile: jest.fn() }),
  getProvider: () => 'local',
  getPrivateStorageProvider: () => 'local',
}));
jest.mock('../db/postgres', () => ({ db: { _pool: { query: jest.fn(async () => ({ rows: [] })) } } }));
jest.mock('../db/repositories', () => ({
  Boosts: { getHighestActiveTierForUser: (...args: unknown[]) => mockGetHighestActiveTier(...args) },
}));
jest.mock('../db/loader', () => ({
  __esModule: true,
  default: { uploads: { insert: jest.fn().mockResolvedValue({}), findOne: jest.fn(), remove: jest.fn() } },
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: (...a: unknown[]) => mockLoggerWarn(...a), error: jest.fn(), debug: jest.fn(), fatal: jest.fn() },
}));

// X-P8-G: end-to-end chunk integrity (x-chunk-sha256), black-box over HTTP with the real route, quota and safety.
import crypto from 'crypto';
import { chunkFileName, parseChunkDigest } from '../lib/chunkUploadSafety';

function loadApp() {
  let router: express.Router;
  jest.isolateModules(() => { router = require('../routes/upload').default; });
  const app = express();
  app.use('/api/upload', router!);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).json({ error: err.message }));
  return app;
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

function chunk(app: express.Express, user: string, uploadId: string, index: number, total: number, body: Buffer, digest?: string | string[], fileSha256?: string) {
  let r = request(app)
    .post('/api/upload/chunk')
    .set('Authorization', `Bearer ${user}`)
    .set('Content-Type', 'application/octet-stream')
    .set('x-upload-id', uploadId)
    .set('x-chunk-index', String(index))
    .set('x-total-chunks', String(total))
    .set('x-file-name', 'file.txt')
    .set('x-file-type', 'text/plain');
  if (digest !== undefined) r = r.set('x-chunk-sha256', digest as string);
  if (fileSha256 !== undefined) r = r.set('x-file-sha256', fileSha256);
  return r.send(body);
}

function sessionDir(user: string, uploadId: string): string {
  const { chunkSessionKey } = jest.requireActual('../lib/chunkUploadSafety') as typeof import('../lib/chunkUploadSafety');
  return path.join(ROOT, '_chunks', chunkSessionKey(user, uploadId));
}
const committed = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^chunk_\d+$/.test(n)) : []);

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
beforeEach(() => { mockGetHighestActiveTier.mockResolvedValue(0); mockUploadFile.mockClear(); mockLoggerWarn.mockClear(); });

describe('parseChunkDigest', () => {
  test('absent is null, one lowercase hex digest passes, anything else is invalid', () => {
    expect(parseChunkDigest(undefined)).toBeNull();
    expect(parseChunkDigest('a'.repeat(64))).toBe('a'.repeat(64));
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), '', ['a'.repeat(64), 'b'.repeat(64)]]) {
      expect(parseChunkDigest(bad as string)).toBe('invalid');
    }
  });
});

describe('whole-file SHA-256 identity', () => {
  test('binds the upload id to the original digest across out-of-order writes, status and completion replay', async () => {
    const app = loadApp();
    const a = Buffer.from('one');
    const b = Buffer.from('two');
    const fileSha256 = sha(Buffer.concat([a, b]));
    const id = 'file-bound';
    const user = 'file-owner';
    expect((await chunk(app, user, id, 1, 2, b, sha(b), fileSha256)).body.done).toBe(false);
    const unrelated = await chunk(app, user, id, 0, 2, a, sha(a), sha(Buffer.from('different')));
    expect(unrelated.status).toBe(409);
    expect((await chunk(app, user, id, 0, 2, a, sha(a))).status).toBe(409);
    const progress = await request(app).get(`/api/upload/chunk/${id}`).set('Authorization', `Bearer ${user}`);
    expect(progress.body).toMatchObject({ state: 'partial', received: [1], fileSha256 });
    const done = await chunk(app, user, id, 0, 2, a, sha(a), fileSha256);
    expect(done.body).toMatchObject({ done: true, fileSha256 });
    const replay = await chunk(app, user, id, 1, 2, b, sha(b), fileSha256);
    expect(replay.body).toEqual(done.body);
    const doneStatus = await request(app).get(`/api/upload/chunk/${id}`).set('Authorization', `Bearer ${user}`);
    expect(doneStatus.body).toMatchObject({ state: 'done', result: { fileSha256 } });
  });

  test('purges chunks and releases the slot when the assembled bytes fail the declared digest', async () => {
    const app = loadApp();
    const a = Buffer.from('one');
    const b = Buffer.from('two');
    const id = 'file-wrong';
    const user = 'file-owner';
    const fileSha256 = sha(Buffer.from('onetwo-original'));
    expect((await chunk(app, user, id, 0, 2, a, sha(a), fileSha256)).status).toBe(200);
    const r = await chunk(app, user, id, 1, 2, b, sha(b), fileSha256);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('FILE_DIGEST_MISMATCH');
    expect(fs.existsSync(sessionDir(user, id))).toBe(false);
    expect(mockUploadFile).not.toHaveBeenCalled();
    const fresh = await chunk(app, user, id, 0, 1, a, sha(a), sha(a));
    expect(fresh.body).toMatchObject({ done: true, fileSha256: sha(a) });
  });

  test('rejects malformed file digests before establishing a session', async () => {
    const app = loadApp();
    const bytes = Buffer.from('test');
    const r = await chunk(app, 'file-owner', 'file-invalid', 0, 2, bytes, sha(bytes), 'bad-digest');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('FILE_DIGEST_INVALID');
    expect(fs.existsSync(sessionDir('file-owner', 'file-invalid'))).toBe(false);
  });
});

describe('POST /api/upload/chunk with x-chunk-sha256', () => {
  test('matching digests: every chunk is verified and the upload completes', async () => {
    const app = loadApp();
    const a = Buffer.from('hello '); const b = Buffer.from('world');
    const r1 = await chunk(app, 'u1', 'dg-ok', 0, 2, a, sha(a));
    expect(r1.status).toBe(200);
    expect(r1.body.done).toBe(false);
    const r2 = await chunk(app, 'u1', 'dg-ok', 1, 2, b, sha(b));
    expect(r2.status).toBe(200);
    expect(r2.body.done).toBe(true);
    expect(mockUploadFile).toHaveBeenCalledTimes(1);
  });

  test('a body that differs from its digest is refused with 422 and never committed; the corrected retry is accepted', async () => {
    const app = loadApp();
    const good = Buffer.from('original bytes');
    const tampered = Buffer.from('tampered bytes');
    const bad = await chunk(app, 'u2', 'dg-bad', 0, 2, tampered, sha(good));
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('CHUNK_DIGEST_MISMATCH');
    expect(committed(sessionDir('u2', 'dg-bad'))).toEqual([]);
    expect(fs.readdirSync(sessionDir('u2', 'dg-bad')).filter((n) => n.includes('.part_'))).toEqual([]);
    expect(mockLoggerWarn).toHaveBeenCalledWith(expect.objectContaining({ event: 'upload.chunk_digest_mismatch', chunkIndex: 0 }), expect.any(String));
    const retry = await chunk(app, 'u2', 'dg-bad', 0, 2, good, sha(good));
    expect(retry.status).toBe(200);
    expect(committed(sessionDir('u2', 'dg-bad'))).toEqual([chunkFileName(0)]);
  });

  test('a malformed digest header is refused before any session state is created', async () => {
    const app = loadApp();
    for (const [i, bad] of ['ABC', 'A'.repeat(64), 'z'.repeat(64)].entries()) {
      const id = `dg-inv-${i}`;
      const res = await chunk(app, 'u3', id, 0, 1, Buffer.from('x'), bad);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CHUNK_DIGEST_INVALID');
      expect(fs.existsSync(sessionDir('u3', id))).toBe(false);
    }
  });

  test('older clients without the header keep working', async () => {
    const app = loadApp();
    const res = await chunk(app, 'u4', 'dg-none', 0, 1, Buffer.from('legacy'));
    expect(res.status).toBe(200);
    expect(res.body.done).toBe(true);
  });
});

describe('GET /api/upload/chunk/:uploadId (resume state)', () => {
  const status = (app: express.Express, user: string, id: string) =>
    request(app).get(`/api/upload/chunk/${id}`).set('Authorization', `Bearer ${user}`);

  test('reports the committed chunks of a partial upload, so a client can resume at the first gap', async () => {
    const app = loadApp();
    const c0 = Buffer.from('aa'); const c2 = Buffer.from('cc');
    expect((await chunk(app, 'r1', 'rs-part', 0, 3, c0, sha(c0))).status).toBe(200);
    expect((await chunk(app, 'r1', 'rs-part', 2, 3, c2, sha(c2))).status).toBe(200);
    const res = await status(app, 'r1', 'rs-part');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ state: 'partial', totalChunks: 3, fileName: 'file.txt', fileType: 'text/plain', received: [0, 2], digests: { 0: sha(c0), 2: sha(c2) } });
  });

  test('a finished upload answers with its result', async () => {
    const app = loadApp();
    const only = Buffer.from('whole');
    const done = await chunk(app, 'r2', 'rs-done', 0, 1, only, sha(only));
    expect(done.body.done).toBe(true);
    const res = await status(app, 'r2', 'rs-done');
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('done');
    expect(res.body.result).toEqual(done.body);
  });

  test('unknown sessions, other users and malformed ids reveal nothing', async () => {
    const app = loadApp();
    const c0 = Buffer.from('mine');
    await chunk(app, 'owner', 'rs-private', 0, 2, c0, sha(c0));
    expect((await status(app, 'owner', 'rs-never')).status).toBe(404);
    const other = await status(app, 'intruder', 'rs-private');
    expect(other.status).toBe(404);
    expect(other.body).toEqual({ state: 'unknown' });
    expect((await status(app, 'owner', '-bad-start')).status).toBe(400);
    expect((await status(app, 'owner', 'x'.repeat(65))).status).toBe(400);
    expect((await request(app).get('/api/upload/chunk/rs-private')).status).toBe(401);
  });

  test('a corrupt manifest is treated as an unknown session', async () => {
    const app = loadApp();
    const c0 = Buffer.from('zz');
    await chunk(app, 'r3', 'rs-corrupt', 0, 2, c0, sha(c0));
    fs.writeFileSync(path.join(sessionDir('r3', 'rs-corrupt'), 'manifest.json'), '{"totalChunks":"x"}');
    expect((await status(app, 'r3', 'rs-corrupt')).status).toBe(404);
  });
});

describe('GET /api/upload/chunk/:uploadId — authority and multi-node branches', () => {
  const mockReadFinalized = jest.fn();
  const mockReadStaging = jest.fn();
  function loadWithSession(env: Record<string, string | undefined>) {
    const saved = { REDIS_URL: process.env.REDIS_URL };
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    let router: express.Router;
    try {
      jest.isolateModules(() => {
        jest.doMock('../lib/chunkUploadSession', () => ({
          ...jest.requireActual('../lib/chunkUploadSession'),
          readFinalizedChunkUpload: (...a: unknown[]) => mockReadFinalized(...a),
          readChunkStagingNode: (...a: unknown[]) => mockReadStaging(...a),
        }));
        router = require('../routes/upload').default;
      });
    } finally {
      jest.dontMock('../lib/chunkUploadSession');
      if (saved.REDIS_URL === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = saved.REDIS_URL;
    }
    const app = express();
    app.use('/api/upload', router!);
    return app;
  }
  const get = (app: express.Express, id: string) => request(app).get(`/api/upload/chunk/${id}`).set('Authorization', 'Bearer m1');

  test('an unavailable session authority is a 503, never a guess', async () => {
    mockReadFinalized.mockRejectedValueOnce(new Error('redis down'));
    const res = await get(loadWithSession({}), 'rs-authority');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
  });

  test('with a staging authority: staged on another node is 409; staging lookup failure is 503; same node or none is 404', async () => {
    mockReadFinalized.mockResolvedValue(null);
    const app = loadWithSession({ REDIS_URL: 'redis://127.0.0.1:1' });
    mockReadStaging.mockResolvedValueOnce('node-elsewhere');
    const elsewhere = await get(app, 'rs-node');
    expect(elsewhere.status).toBe(409);
    expect(elsewhere.body).toMatchObject({ code: 'CHUNK_STAGED_ELSEWHERE', stagingNode: 'node-elsewhere' });
    mockReadStaging.mockRejectedValueOnce(new Error('down'));
    expect((await get(app, 'rs-node')).status).toBe(503);
    mockReadStaging.mockResolvedValueOnce(null);
    expect((await get(app, 'rs-node')).status).toBe(404);
  });
});

describe('chunk digests recorded for safe resume', () => {
  const status = (app: express.Express, user: string, id: string) =>
    request(app).get(`/api/upload/chunk/${id}`).set('Authorization', `Bearer ${user}`);

  test('only verified chunks get a recorded digest; a chunk sent without one has none', async () => {
    const app = loadApp();
    const a = Buffer.from('with digest'); const b = Buffer.from('legacy');
    await chunk(app, 'd1', 'dg-rec', 0, 3, a, sha(a));
    await chunk(app, 'd1', 'dg-rec', 1, 3, b);
    const res = await status(app, 'd1', 'dg-rec');
    expect(res.body.received).toEqual([0, 1]);
    expect(res.body.digests).toEqual({ 0: sha(a) });
  });

  test('a byte-identical retry WITH a digest records it for a chunk first sent without one', async () => {
    const app = loadApp();
    const a = Buffer.from('first legacy then verified');
    await chunk(app, 'd2', 'dg-late', 0, 2, a);
    expect((await chunk(app, 'd2', 'dg-late', 0, 2, a, sha(a))).status).toBe(200);
    expect((await status(app, 'd2', 'dg-late')).body.digests).toEqual({ 0: sha(a) });
  });

  test('different bytes for a committed chunk are refused and never change its digest', async () => {
    const app = loadApp();
    const a = Buffer.from('original'); const other = Buffer.from('somethingelse');
    await chunk(app, 'd3', 'dg-fixed', 0, 2, a, sha(a));
    expect((await chunk(app, 'd3', 'dg-fixed', 0, 2, other, sha(other))).status).toBe(409);
    expect((await status(app, 'd3', 'dg-fixed')).body.digests).toEqual({ 0: sha(a) });
  });

  test('digest files are not counted as chunks and do not block finalisation', async () => {
    const app = loadApp();
    const a = Buffer.from('aa'); const b = Buffer.from('bb');
    await chunk(app, 'd4', 'dg-final', 0, 2, a, sha(a));
    const done = await chunk(app, 'd4', 'dg-final', 1, 2, b, sha(b));
    expect(done.body.done).toBe(true);
    expect(mockUploadFile).toHaveBeenCalled();
  });

  test('recordChunkDigest refuses a malformed digest and keeps the first value', () => {
    const { recordChunkDigest, committedChunkDigests } = jest.requireActual('../lib/chunkUploadSafety') as typeof import('../lib/chunkUploadSafety');
    const dir = fs.mkdtempSync(path.join(ROOT, 'dg-unit-'));
    expect(() => recordChunkDigest(dir, 0, 'nope')).toThrow(TypeError);
    recordChunkDigest(dir, 0, 'a'.repeat(64));
    recordChunkDigest(dir, 0, 'b'.repeat(64));
    fs.writeFileSync(path.join(dir, 'digest_000001'), 'garbage');
    expect(committedChunkDigests(dir, [0, 1, 2])).toEqual({ 0: 'a'.repeat(64) });
  });
});
