// server/tests/disk-space.test.ts — a full disk is said as such, and uploads stop before they are written (D10-33-08).
import express from 'express';
import request from 'supertest';
import { diskState, floorBytes, isStorageFull, useStatFs } from '../lib/diskSpace';
import { errorHandler } from '../middleware/errorHandler';

const MB = 1024 * 1024;
const fake = (freeMB: number, totalMB = 10_000) => async () => ({ bavail: freeMB, bsize: MB, blocks: totalMB });

afterEach(() => { useStatFs(null); delete process.env.DISK_MIN_FREE_MB; });

describe('free disk', () => {
  it('is low below the floor, which defaults to 512 MB and can be turned off', async () => {
    expect(floorBytes({})).toBe(512 * MB);
    expect(floorBytes({ DISK_MIN_FREE_MB: '0' })).toBe(0);
    expect(floorBytes({ DISK_MIN_FREE_MB: 'lots' })).toBe(512 * MB);
    useStatFs(fake(100));
    expect(await diskState('/a')).toEqual({ freeBytes: 100 * MB, totalBytes: 10_000 * MB, low: true });
    useStatFs(fake(2_000));
    expect((await diskState('/a'))?.low).toBe(false);
    process.env.DISK_MIN_FREE_MB = '0';
    useStatFs(fake(0));
    expect((await diskState('/a'))?.low).toBe(false);
  });

  it('is asked again only after a few seconds', async () => {
    const ask = jest.fn(fake(100));
    useStatFs(ask);
    await diskState('/b', 1_000);
    await diskState('/b', 3_000);
    expect(ask).toHaveBeenCalledTimes(1);
    await diskState('/b', 7_000);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('refuses nothing when the system does not tell', async () => {
    useStatFs(async () => { throw new Error('ENOSYS'); });
    expect(await diskState('/c')).toBeNull();
  });

  it('knows the errors of a full disk, a quota and a full database disk', () => {
    expect(isStorageFull({ code: 'ENOSPC' })).toBe(true);
    expect(isStorageFull({ code: 'EDQUOT' })).toBe(true);
    expect(isStorageFull({ code: '53100' })).toBe(true);
    expect(isStorageFull({ code: 'ECONNRESET' })).toBe(false);
    expect(isStorageFull(null)).toBe(false);
  });

  it('turns a full disk during a request into 507 with a time to try again, not a 500', async () => {
    const app = express();
    app.get('/x', (_req, _res, next) => next(Object.assign(new Error('write failed'), { code: 'ENOSPC' })));
    app.use(errorHandler);
    const res = await request(app).get('/x');
    expect(res.status).toBe(507);
    expect(res.body.code).toBe('STORAGE_FULL');
    expect(res.headers['retry-after']).toBe('300');
    expect(JSON.stringify(res.body)).not.toContain('write failed');
  });
});
