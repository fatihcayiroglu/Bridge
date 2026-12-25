// Opt-in object-storage chunk staging must let any node finalize a split
// upload. These tests use two isolated route modules with different local
// upload roots but one shared Redis/object boundary, then cover duplicate and
// conflicting retries, out-of-order completion, transient merge failure,
// terminal purge, finalization locking and sweeper reclaim.

import os from 'os';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Readable } from 'stream';
import express from 'express';
import request from 'supertest';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-object-staging-'));
process.env.NODE_ENV = 'test';
process.env.BRIDGE_UPLOAD_ROOT = ROOT;
process.env.MAX_FILE_SIZE_MB = '2048';
delete process.env.WEBP_CONVERT;

const sha = (value: string | Buffer): string => crypto.createHash('sha256').update(value).digest('hex');

const mockRedis = new Map<string, unknown>();
const mockHashes = new Map<string, Map<string, unknown>>();
const mockObjects = new Map<string, Buffer>();
const mockQuotaSessions = new Set<string>();

const mockUploadFileImpl = async (
  localPath: string,
  key: string,
  options?: { deleteLocal?: boolean },
): Promise<{ url: string; key: string; provider: string }> => {
  const data = fs.readFileSync(localPath);
  mockObjects.set(key, data);
  if (options?.deleteLocal) fs.unlinkSync(localPath);
  return { url: `https://cdn.example/${key}`, key, provider: 's3' };
};

const mockReadFileImpl = async (key: string): Promise<{ body: Readable; contentLength: number }> => {
  const data = mockObjects.get(key);
  if (!data) throw Object.assign(new Error('No such object'), { code: 'ENOENT' });
  return { body: Readable.from([data]), contentLength: data.length };
};

const mockUploadFile = jest.fn(mockUploadFileImpl);
const mockReadFile = jest.fn(mockReadFileImpl);
const mockDeleteFile = jest.fn(async (key: string): Promise<void> => {
  if (!mockObjects.delete(key)) throw Object.assign(new Error('No such object'), { code: 'ENOENT' });
});
const mockListFilesPrefix = jest.fn(async (prefix: string) =>
  [...mockObjects.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, body]) => ({ key, lastModifiedMs: body.length })),
);
const mockStorage = {
  uploadFile: mockUploadFile,
  readFile: mockReadFile,
  deleteFile: mockDeleteFile,
  listFilesPrefix: mockListFilesPrefix,
};

const mockSetIfAbsentAuthoritative = jest.fn(async (key: string, value: unknown): Promise<boolean> => {
  if (mockRedis.has(key)) return false;
  mockRedis.set(key, value);
  return true;
});
const mockSetAuthoritative = jest.fn(async (key: string, value: unknown): Promise<void> => {
  mockRedis.set(key, value);
});
const mockDelAuthoritative = jest.fn(async (key: string): Promise<void> => {
  mockRedis.delete(key);
});
const mockDelAuthoritativeIfField = jest.fn(async (key: string, field: string, value: unknown): Promise<void> => {
  const current = mockRedis.get(key);
  if (current && (current as Record<string, unknown>)[field] === value) mockRedis.delete(key);
});
const mockHSetNX = jest.fn(async (key: string, field: string, value: unknown): Promise<boolean> => {
  let hash = mockHashes.get(key);
  if (!hash) {
    hash = new Map();
    mockHashes.set(key, hash);
  }
  if (hash.has(field)) return false;
  hash.set(field, value);
  return true;
});
const mockHGet = jest.fn(async (key: string, field: string): Promise<unknown> => {
  return mockHashes.get(key)?.get(field) ?? null;
});
const mockHGetAll = jest.fn(async (key: string): Promise<Record<string, unknown>> => {
  const hash = mockHashes.get(key);
  return hash ? Object.fromEntries(hash) : {};
});
const mockHDel = jest.fn(async (key: string, field: string): Promise<number> => {
  const hash = mockHashes.get(key);
  return hash?.delete(field) ? 1 : 0;
});
const mockExpire = jest.fn(async (): Promise<boolean> => true);
const mockHExpire = jest.fn(async (): Promise<boolean> => true);

jest.mock('../lib/redisAdapter', () => ({
  cache: {
    getAuthoritative: async (key: string) => (mockRedis.has(key) ? mockRedis.get(key) : null),
    setAuthoritative: mockSetAuthoritative,
    setIfAbsentAuthoritative: mockSetIfAbsentAuthoritative,
    delAuthoritative: mockDelAuthoritative,
    delAuthoritativeIfField: mockDelAuthoritativeIfField,
    hSetNX: mockHSetNX,
    hget: mockHGet,
    hgetAll: mockHGetAll,
    hdel: mockHDel,
    expire: mockExpire,
    hExpire: mockHExpire,
  },
}));

jest.mock('../lib/storageAdapter', () => ({
  getStorageAdapter: () => mockStorage,
  getPrivateStorageAdapter: () => mockStorage,
  getProvider: () => 'local',
  getPrivateStorageProvider: () => 's3',
}));

const mockReserve = jest.fn();
const mockRelease = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../lib/chunkUploadQuota', () => ({
  chunkQuotaConfig: () => ({
    maxSessions: 4,
    userMaxBytes: 400 * 1024 * 1024,
    sessionTtlMs: 60 * 60_000,
    leaseTtlMs: 15 * 60_000,
  }),
  reserveChunkQuota: async (args: { sessionKey: string }) => {
    mockReserve(args);
    const newSession = !mockQuotaSessions.has(args.sessionKey);
    mockQuotaSessions.add(args.sessionKey);
    return {
      ok: true,
      newSession,
      lease: {
        commit: async (): Promise<'committed' | 'gone'> => 'committed',
        refund: async (): Promise<void> => undefined,
        uncommit: async (): Promise<void> => undefined,
      },
    };
  },
  releaseChunkQuotaSession: (...args: unknown[]) => mockRelease(...args),
}));

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', username: 'u1' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: {
    upload: () => (_req: any, _res: any, next: any) => next(),
    uploadChunk: () => (_req: any, _res: any, next: any) => next(),
  },
}));
jest.mock('../lib/adminAuthority', () => ({
  hasCapability: jest.fn(async () => false),
  capabilityOnly: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../lib/contentScanner', () => ({ scanFile: jest.fn(async () => undefined) }));
jest.mock('../lib/svgSanitizer', () => ({ sanitizeSvgFile: jest.fn(async () => ({ safe: true })) }));
jest.mock('../lib/nodeLiveness', () => ({ isNodeAlive: jest.fn(async () => true) }));
jest.mock('../db/postgres', () => ({
  db: {
    _pool: {
      query: jest.fn(async (sql: string) => (sql.includes('boostTier') ? { rows: [{ boostTier: 0 }] } : { rows: [] })),
    },
  },
}));
jest.mock('../db/repositories', () => ({
  Boosts: { getHighestActiveTierForUser: jest.fn(async () => 0) },
}));
jest.mock('../db/loader', () => ({
  __esModule: true,
  default: { uploads: { insert: jest.fn(async () => ({})), findOne: jest.fn(async () => null) } },
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type UploadEnv = {
  INSTANCE_ID?: string;
  BRIDGE_UPLOAD_ROOT?: string;
  REDIS_URL?: string;
  BRIDGE_CHUNK_STAGING_BACKEND?: string;
  PRIVATE_STORAGE_PROVIDER?: string;
  CDN_PROVIDER?: string;
};

function withObjectEnv<T>(root: string, instanceId: string, fn: () => T): T {
  const saved: UploadEnv = {
    INSTANCE_ID: process.env.INSTANCE_ID,
    BRIDGE_UPLOAD_ROOT: process.env.BRIDGE_UPLOAD_ROOT,
    REDIS_URL: process.env.REDIS_URL,
    BRIDGE_CHUNK_STAGING_BACKEND: process.env.BRIDGE_CHUNK_STAGING_BACKEND,
    PRIVATE_STORAGE_PROVIDER: process.env.PRIVATE_STORAGE_PROVIDER,
    CDN_PROVIDER: process.env.CDN_PROVIDER,
  };
  process.env.INSTANCE_ID = instanceId;
  process.env.BRIDGE_UPLOAD_ROOT = root;
  process.env.REDIS_URL = 'redis://authority.test:6379';
  process.env.BRIDGE_CHUNK_STAGING_BACKEND = 'object';
  process.env.PRIVATE_STORAGE_PROVIDER = 's3';
  delete process.env.CDN_PROVIDER;
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function loadNode(instanceId: string, root: string): express.Express {
  let router: express.Router | undefined;
  withObjectEnv(root, instanceId, () => {
    jest.isolateModules(() => {
      router = require('../routes/upload').default;
    });
  });
  const app = express();
  app.use('/api/upload', router!);
  app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: err.message }));
  return app;
}

function chunk(
  app: express.Express,
  uploadId: string,
  index: number,
  total: number,
  body: string | Buffer,
  options: { fileName?: string; fileType?: string; fileSha256?: string } = {},
): any {
  let r = request(app)
    .post('/api/upload/chunk')
    .set('Authorization', 'Bearer u1')
    .set('Content-Type', 'application/octet-stream')
    .set('x-upload-id', uploadId)
    .set('x-chunk-index', String(index))
    .set('x-total-chunks', String(total))
    .set('x-file-name', options.fileName ?? 'file.txt')
    .set('x-file-type', options.fileType ?? 'text/plain');
  if (options.fileSha256) r = r.set('x-file-sha256', options.fileSha256);
  return r.send(Buffer.from(body));
}

function stagingKeys(): string[] {
  return [...mockObjects.keys()].filter((key) => key.startsWith('chunk-staging/')).sort();
}

function mkRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-object-staging-node-'));
  tempRoots.push(root);
  return root;
}

const tempRoots: string[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mockUploadFile.mockImplementation(mockUploadFileImpl);
  mockReadFile.mockImplementation(mockReadFileImpl);
  mockRedis.clear();
  mockHashes.clear();
  mockObjects.clear();
  mockQuotaSessions.clear();
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('object chunk staging', () => {
  it('finalizes a split upload on another node after the staging node lost its local directory', async () => {
    const rootA = mkRoot();
    const rootB = mkRoot();
    const a = loadNode('node-a', rootA);
    const b = loadNode('node-b', rootB);

    const first = await chunk(a, 'object-cross-node', 0, 2, 'hello ');
    expect(first.status).toBe(200);
    expect(first.body.done).toBe(false);
    expect(stagingKeys()).toHaveLength(1);

    fs.rmSync(path.join(rootA, '_chunks'), { recursive: true, force: true });

    const second = await chunk(b, 'object-cross-node', 1, 2, 'world\n');
    expect(second.status).toBe(200);
    expect(second.body.done).toBe(true);
    expect(second.body.fileName).toBe('file.txt');
    expect(second.body.fileType).toBe('text/plain');
    expect(second.body.size).toBe(12);
    expect(stagingKeys()).toEqual([]);
    expect(mockUploadFile).toHaveBeenCalledTimes(3);

    const retry = await chunk(a, 'object-cross-node', 1, 2, 'world\n');
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual(second.body);
    expect(mockUploadFile).toHaveBeenCalledTimes(3);
  });

  it('makes duplicate retries idempotent and rejects conflicting bytes without uploading them', async () => {
    const a = loadNode('node-a', mkRoot());
    const id = 'object-idempotent';

    const first = await chunk(a, id, 0, 2, 'alpha\n');
    expect(first.body.done).toBe(false);
    const uploadsBefore = mockUploadFile.mock.calls.length;

    const duplicate = await chunk(a, id, 0, 2, 'alpha\n');
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toMatchObject({ done: false, received: 0, duplicate: true });
    expect(mockUploadFile).toHaveBeenCalledTimes(uploadsBefore);

    const conflict = await chunk(a, id, 0, 2, 'ALPHA\n');
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CHUNK_CONFLICT');
    expect(mockUploadFile).toHaveBeenCalledTimes(uploadsBefore);

    const status = await request(a)
      .get(`/api/upload/chunk/${id}`)
      .set('Authorization', 'Bearer u1');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      state: 'partial',
      totalChunks: 2,
      received: [0],
      staging: 'object',
    });
    expect(status.body.digests['0']).toBe(sha('alpha\n'));

    const done = await chunk(a, id, 1, 2, 'beta\n');
    expect(done.status).toBe(200);
    expect(done.body.done).toBe(true);
    expect(stagingKeys()).toEqual([]);
  });

  it('finalizes out-of-order chunks and verifies the whole-file digest', async () => {
    const a = loadNode('node-a', mkRoot());
    const id = 'object-order';
    const parts = [Buffer.from('0123456789'), Buffer.from('abcdefghij'), Buffer.from('ABCDEFGHIJ')];
    const fileSha256 = sha(Buffer.concat(parts));

    expect((await chunk(a, id, 2, 3, parts[2], { fileSha256 })).body.done).toBe(false);
    expect((await chunk(a, id, 1, 3, parts[1], { fileSha256 })).body.done).toBe(false);
    const done = await chunk(a, id, 0, 3, parts[0], { fileSha256 });
    expect(done.status).toBe(200);
    expect(done.body.done).toBe(true);
    expect(done.body.fileSha256).toBe(fileSha256);
    expect(stagingKeys()).toEqual([]);
  });

  it('keeps staging on a transient merge failure and recovers on retry', async () => {
    const a = loadNode('node-a', mkRoot());
    const id = 'object-recover';
    expect((await chunk(a, id, 0, 2, 'alpha\n')).body.done).toBe(false);

    mockReadFile.mockRejectedValueOnce(new Error('transient object read failure'));
    const failed = await chunk(a, id, 1, 2, 'beta\n');
    expect(failed.status).toBe(500);
    expect(failed.body.error).toContain('Finalization failed');
    expect(stagingKeys()).toHaveLength(2);

    const retry = await chunk(a, id, 1, 2, 'beta\n');
    expect(retry.status).toBe(200);
    expect(retry.body.done).toBe(true);
    expect(stagingKeys()).toEqual([]);
  });

  it('purges object staging after a whole-file digest mismatch', async () => {
    const a = loadNode('node-a', mkRoot());
    const id = 'object-bad-digest';
    const wrongDigest = sha('different');

    expect((await chunk(a, id, 0, 2, 'alpha\n', { fileSha256: wrongDigest })).body.done).toBe(false);
    const failed = await chunk(a, id, 1, 2, 'beta\n', { fileSha256: wrongDigest });
    expect(failed.status).toBe(422);
    expect(failed.body.code).toBe('FILE_DIGEST_MISMATCH');
    expect(stagingKeys()).toEqual([]);
  });

  it('uses one finalization lease and recovers an expired lease', async () => {
    const staging = require('../lib/chunkStagingObjects') as typeof import('../lib/chunkStagingObjects');
    const lease = await staging.acquireObjectFinalizationLock('lock-session');
    expect(lease).not.toBeNull();
    expect(await staging.acquireObjectFinalizationLock('lock-session')).toBeNull();

    await lease!.release();
    const second = await staging.acquireObjectFinalizationLock('lock-session');
    expect(second).not.toBeNull();

    mockRedis.set('chunkobjfinalize:lock-session', {
      token: second!.token,
      startedAt: Date.now() - 25 * 60 * 60_000,
    });
    const recovered = await staging.acquireObjectFinalizationLock('lock-session');
    expect(recovered).not.toBeNull();
    expect(recovered!.token).not.toBe(second!.token);
    await recovered!.release();
  });

  it('reclaims expired object staging through the sweeper job', async () => {
    const root = mkRoot();
    const a = loadNode('node-a', root);
    expect((await chunk(a, 'object-sweep', 0, 2, 'alpha\n')).body.done).toBe(false);

    const stagingKey = stagingKeys()[0];
    expect(stagingKey).toBeDefined();
    const sessionKey = stagingKey.split('/')[1];
    const metaKey = `chunkobjmeta:${sessionKey}`;
    expect(mockRedis.has(metaKey)).toBe(true);
    mockRedis.delete(metaKey);

    let job: typeof import('../jobs/chunkSessionSweeper') | undefined;
    withObjectEnv(root, 'node-a', () => {
      jest.isolateModules(() => {
        job = require('../jobs/chunkSessionSweeper');
      });
    });
    expect(job).toBeDefined();
    if (!job) throw new Error('chunkSessionSweeper did not load');
    const sweeper = job;

    const savedEnv: UploadEnv = {
      BRIDGE_UPLOAD_ROOT: process.env.BRIDGE_UPLOAD_ROOT,
      REDIS_URL: process.env.REDIS_URL,
      BRIDGE_CHUNK_STAGING_BACKEND: process.env.BRIDGE_CHUNK_STAGING_BACKEND,
      PRIVATE_STORAGE_PROVIDER: process.env.PRIVATE_STORAGE_PROVIDER,
      CDN_PROVIDER: process.env.CDN_PROVIDER,
    };
    process.env.BRIDGE_UPLOAD_ROOT = root;
    process.env.REDIS_URL = 'redis://authority.test:6379';
    process.env.BRIDGE_CHUNK_STAGING_BACKEND = 'object';
    process.env.PRIVATE_STORAGE_PROVIDER = 's3';
    delete process.env.CDN_PROVIDER;
    let result: Awaited<ReturnType<typeof sweeper.runChunkSessionSweeperWithObjectStaging>> | undefined;
    try {
      result = await sweeper.runChunkSessionSweeperWithObjectStaging();
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(result).toMatchObject({ objectRemovedSessions: 1, objectRemovedObjects: 1 });
    expect(mockObjects.has(stagingKey)).toBe(false);
    expect(mockRedis.has(`chunkobjidx:${sessionKey}`)).toBe(false);
  });
});

afterAll(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ROOT, { recursive: true, force: true });
});
