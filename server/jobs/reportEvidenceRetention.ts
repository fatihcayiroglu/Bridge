// server/jobs/reportEvidenceRetention.ts
//
// P7 B5 / B3: a message report's evidence snapshot (migration 085) is another
// person's message, kept so moderators review what was reported. It is kept while
// the report is open and for MESSAGE_REPORT_EVIDENCE_RETENTION_DAYS (default 90)
// after it is resolved or dismissed; then this job clears it. The report row
// itself (reason, status, timestamps) stays, as before.
//
// The words of an appeal against moderation (migration 110) are cleared after the same time.
//
// The default UPDATE is idempotent on every node. With Redis-backed job leases
// enabled, PostgreSQL checks the writer's fence in the same transaction.

import { randomUUID } from 'node:crypto';
import { Appeals, MessageReports } from '../db/repositories';
import { evidenceRetentionMs, REPORT_EVIDENCE_RETENTION_RESOURCE } from '../lib/reportEvidence';
import { jobLeasesEnabled, raiseJobTokenFloor, runScheduledJob } from '../lib/leasedJob';
import { FenceError } from '../lib/pgFencing';
import logger from '../lib/logger';

const POLL_MS = 60 * 60 * 1000;
const LEASE_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function runReportEvidenceRetentionTick(now = Date.now()): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    const cutoff = now - evidenceRetentionMs();
    let scrubbed = 0;
    // Process-local lease counters reset on restart and cannot back a durable fence.
    if (jobLeasesEnabled() && process.env.REDIS_URL) {
      await runScheduledJob(REPORT_EVIDENCE_RETENTION_RESOURCE, LEASE_MS, async ctx => {
        if (ctx && !ctx.isLeaseLost()) {
          scrubbed = await MessageReports.scrubEvidenceResolvedBefore(cutoff, now, ctx.lease);
        }
      }, `report-retention-${randomUUID()}`);
    } else {
      scrubbed = await MessageReports.scrubEvidenceResolvedBefore(cutoff, now);
    }
    if (scrubbed > 0) {
      logger.info({ event: 'moderation.report_evidence.scrubbed', count: scrubbed }, 'Expired report evidence cleared');
    }
    return scrubbed;
  } catch (error) {
    if (error instanceof FenceError) {
      logger.warn({ error, event: 'moderation.report_evidence.fence_refused' }, 'PostgreSQL refused a stale report evidence retention writer');
      // Liveness after a Redis failover: if the counter fell behind the durable fence every later owner would be
      // refused too. Raise it (never lower it) past the stored token; the refusal itself stands.
      try {
        const fence = await MessageReports.retentionFence();
        if (fence) {
          const counter = await raiseJobTokenFloor(REPORT_EVIDENCE_RETENTION_RESOURCE, fence.token);
          logger.warn({ fenceToken: fence.token, counter, event: 'moderation.report_evidence.token_floor_raised' }, 'Job token counter raised past the durable fence');
        }
      } catch (repairError) {
        logger.error({ error: repairError, event: 'moderation.report_evidence.token_floor_failed' }, 'Job token counter repair failed');
      }
      return 0;
    }
    logger.error({ error, event: 'moderation.report_evidence.scrub_failed' }, 'Report evidence retention failed');
    return 0;
  } finally {
    running = false;
  }
}

/** Apart from the reports, so that neither keeps the other from being cleared. Clearing twice is clearing once. */
export async function forgetAppealWords(now = Date.now()): Promise<number> {
  try {
    const cleared = await Appeals.forgetWordsBefore(now - evidenceRetentionMs());
    if (cleared > 0) logger.info({ event: 'moderation.appeals.scrubbed', count: cleared }, 'Words of ended appeals cleared');
    return cleared;
  } catch (error) {
    logger.error({ error, event: 'moderation.appeals.scrub_failed' }, 'Words of ended appeals could not be cleared');
    return 0;
  }
}

export function startReportEvidenceRetentionJob(): void {
  if (timer) return;
  // Reads the setting once at start: an invalid value fails startup, not a later tick.
  evidenceRetentionMs();
  const run = (): void => { void runReportEvidenceRetentionTick(); void forgetAppealWords(); };
  run();
  timer = setInterval(run, POLL_MS);
  timer.unref?.();
}

export function stopReportEvidenceRetentionJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
