// uploadFile must not return (or throw) while its read stream can still emit.
// Full-suite run on 2026-11-04 (--maxWorkers=4): storage-outage-semantics failed with
// `ENOENT: open '/tmp/bridge-storage-*.txt'`. Mechanism: send() rejects quickly (connection refused) while the
// fs read stream is still opening; the SDK's checksum hasher has an 'error' listener on that stream whose promise
// nobody awaits any more. The caller then deletes its temp file (the test's `finally`), the deferred open() fails
// with ENOENT, and the hasher's rejection is unhandled in whatever test runs next. Under load the open is slow;
// here it is delayed on purpose so the race is deterministic.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildS3Adapter } from '../lib/storageAdapter';

const adapter = () => buildS3Adapter({
  provider: 'minio', bucket: 'bridge-uploads-test', region: 'us-east-1', endpoint: 'http://127.0.0.1:9',
  accessKeyId: 'test-access-key-not-a-real-credential', secretAccessKey: 'test-secret-key-not-a-real-credential', forcePathStyle: true,
} as Parameters<typeof buildS3Adapter>[0]);

describe('uploadFile read-stream lifecycle', () => {
  jest.setTimeout(30_000);

  it('a failed upload has finished with its file before it rejects, so the caller may delete it at once', async () => {
    const realOpen = fs.open;
    // Simulate a loaded libuv threadpool: opens of this test's files start 100 ms late.
    const spy = jest.spyOn(fs, 'open').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const cb = rest[rest.length - 1] as (...a: unknown[]) => void;
      const args = rest.slice(0, -1);
      if (!String(p).includes('bridge-upload-lifecycle-')) return (realOpen as (...a: unknown[]) => void)(p, ...args, cb);
      setTimeout(() => (realOpen as (...a: unknown[]) => void)(p, ...args, cb), 100);
      return undefined;
    }) as typeof fs.open);
    try {
      for (let i = 0; i < 5; i++) {
        const local = path.join(os.tmpdir(), `bridge-upload-lifecycle-${process.pid}-${i}-${Date.now()}.txt`);
        fs.writeFileSync(local, 'probe');
        const err = await adapter().uploadFile(local, `probe/lifecycle-${i}.txt`).catch((e: unknown) => e);
        expect(err).toBeTruthy(); // the storage failure still reaches the caller
        expect(fs.readFileSync(local, 'utf8')).toBe('probe'); // and the local file is kept (no data loss)
        fs.rmSync(local, { force: true }); // the caller cleans up immediately, as storage-outage-semantics does
      }
      await new Promise((r) => setTimeout(r, 400)); // any stray stream/hasher error would surface here
    } finally {
      spy.mockRestore();
    }
  });
});
