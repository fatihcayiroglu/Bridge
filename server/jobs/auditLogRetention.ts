// server/jobs/auditLogRetention.ts
//
// AUDIT_LOG_RETENTION_DAYS: how long the logs of the communities keep who did what to whom. Not set: for good. What is let
// go leaves a sealed cut (lib/logSeal.ts), so the rest still verifies. A log that is not intact loses nothing.
// Harmless on several nodes at once: each community is locked, and what is gone is gone.

import { Auth } from '../db/repositories';
import logger from '../lib/logger';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Appeals against a decision need its record. */
export const FEWEST_DAYS = 180;
const POLL_MS = 6 * 60 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export function auditLogRetentionMs(env: NodeJS.ProcessEnv = process.env): number | null {
  const said = (env.AUDIT_LOG_RETENTION_DAYS ?? '').trim();
  if (!said) return null;
  const days = Number(said);
  if (!Number.isSafeInteger(days) || days < FEWEST_DAYS || days > 36_500) {
    throw new Error(`AUDIT_LOG_RETENTION_DAYS must be a whole number of days from ${FEWEST_DAYS} to 36500, or not set`);
  }
  return days * DAY_MS;
}

export async function runAuditLogRetentionTick(now = Date.now()): Promise<number> {
  const keep = auditLogRetentionMs();
  if (keep === null || running) return 0;
  running = true;
  try {
    const { gone, refused } = await Auth.letAuditLogsGo(now - keep);
    if (gone) logger.info({ event: 'audit.log.let_go', count: gone }, 'Old rows of community logs let go');
    if (refused.length) logger.error({ event: 'audit.log.not_intact', serverIds: refused.slice(0, 20), count: refused.length }, 'Community logs are not what was written; nothing of them was let go');
    return gone;
  } catch (error) {
    logger.error({ error, event: 'audit.log.retention_failed' }, 'Retention of community logs failed');
    return 0;
  } finally {
    running = false;
  }
}

export function startAuditLogRetentionJob(): void {
  // An invalid value fails startup, not a later tick.
  if (timer || auditLogRetentionMs() === null) return;
  void runAuditLogRetentionTick();
  timer = setInterval(() => { void runAuditLogRetentionTick(); }, POLL_MS);
  timer.unref?.();
}

export function stopAuditLogRetentionJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
