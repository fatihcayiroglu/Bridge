// server/jobs/statusExpiry.ts — status words, emoji and intent go when their time is up (D10-22-16).
//
// Each one goes through changePresence, so the person's own devices and those who may see them hear of it as of any
// other change. A row changed meanwhile (a new status with a new end) is not cleared: changePresence reads it again.
import { Users } from '../db/repositories';
import { changePresence } from '../lib/presenceChoice';
import logger from '../lib/logger';

const POLL_MS = 60_000;
const BATCH = 200;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

type Io = Parameters<typeof changePresence>[2] extends infer O ? O extends { io?: infer I } ? I : never : never;

export async function runStatusExpiryTick(io: Io | null, now = Date.now()): Promise<number> {
  if (running) return 0;
  running = true;
  let cleared = 0;
  try {
    for (const id of await Users.findExpiredStatus(now, BATCH)) {
      try {
        const fresh = await Users.findById(id) as { statusExpiresAt?: number | null } | null;
        const end = Number(fresh?.statusExpiresAt ?? 0);
        if (!fresh || !end || end > now) continue;
        await changePresence(id, { statusText: '', statusEmoji: '', intent: null, statusExpiresAt: null }, { io });
        cleared += 1;
      } catch (error) {
        logger.warn({ userId: id, err: error, event: 'presence.expiry.failed' }, 'A status whose time was up could not be cleared');
      }
    }
  } catch (error) {
    logger.error({ err: error, event: 'presence.expiry.tick_failed' }, 'Status expiry job failed');
  } finally {
    running = false;
  }
  return cleared;
}

export function startStatusExpiryJob(io: Io | null): void {
  if (timer) return;
  void runStatusExpiryTick(io);
  timer = setInterval(() => { void runStatusExpiryTick(io); }, POLL_MS);
  timer.unref?.();
}

export function stopStatusExpiryJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
