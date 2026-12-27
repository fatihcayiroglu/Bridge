// server/lib/diskSpace.ts — what is left on the disk that uploads are written to (directive 10-33-08: full-disk handling).
//
// A full disk must not turn into half-written files and an opaque 500. Before an upload is taken, the free space is
// looked at (cached for a few seconds, so a burst of uploads does not ask the system each time); below the floor the
// upload is refused with 507 and a code the clients can say in words. An ENOSPC that happens anyway (another process
// filled the disk in between) is turned into the same answer by the error handler.
import { promises as fs } from 'node:fs';

const MB = 1024 * 1024;
const CACHE_MS = 5_000;

export interface DiskState { freeBytes: number; totalBytes: number; low: boolean }

/** The floor in bytes: DISK_MIN_FREE_MB, 512 MB when unset. 0 turns the check off. */
export function floorBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DISK_MIN_FREE_MB;
  if (raw === undefined || raw === '') return 512 * MB;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n * MB) : 512 * MB;
}

type StatFs = (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }>;
let statfs: StatFs = (path) => fs.statfs(path);
const cache = new Map<string, { at: number; state: DiskState | null }>();

/** For tests. */
export function useStatFs(fn: StatFs | null): void {
  statfs = fn ?? ((path) => fs.statfs(path));
  cache.clear();
}

/** `null` when the system does not tell; then nothing is refused because of it. */
export async function diskState(path: string, now = Date.now()): Promise<DiskState | null> {
  const known = cache.get(path);
  if (known && now - known.at < CACHE_MS) return known.state;
  let state: DiskState | null;
  try {
    const s = await statfs(path);
    const block = Number(s.bsize);
    const freeBytes = Number(s.bavail) * block;
    const totalBytes = Number(s.blocks) * block;
    state = { freeBytes, totalBytes, low: freeBytes < floorBytes() };
  } catch {
    state = null;
  }
  cache.set(path, { at: now, state });
  return state;
}

/** Errors that mean the disk, a quota or the database's disk is full. */
export function isStorageFull(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  // 53100 is PostgreSQL's disk_full.
  return code === 'ENOSPC' || code === 'EDQUOT' || code === '53100';
}

export const STORAGE_FULL = { error: 'Sunucuda yer kalmadı. Bir süre sonra tekrar deneyin.', code: 'STORAGE_FULL' } as const;
