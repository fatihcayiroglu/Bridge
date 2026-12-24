// server/lib/adminLogSeal.ts
//
// The log of what administrators did, so that a later change shows. Every row gets a number and a seal over its
// content and the seal before it (HMAC-SHA256). The key is not in the database: whoever can write there can
// neither change, remove, insert nor reorder a row without breaking the chain.
//
// What it does not show by itself: rows cut off at the END, or all seals taken away, unless somebody kept a head.
// Each head is therefore also written to the server's own log, and can be given when verifying. Nor does it show
// anything against an attacker who has the key.

import crypto from 'crypto';

export interface AdminLogRow {
  _id: string; adminId: string; action: string; target: string | null; detail: string | null; createdAt: number;
}
export interface SealedAdminLogRow extends AdminLogRow { seq: number; seal: string; sealKey: string }
export interface AdminLogHead { seq: number; seal: string }

export type AdminLogProblem = 'changed' | 'missing' | 'other_key' | 'unsealed' | 'head_missing';
export interface AdminLogReport {
  /** Nothing contradicts the log. Rows from before there were seals are counted, not vouched for. */
  intact: boolean;
  sealed: number;
  beforeSeals: number;
  head: AdminLogHead | null;
  /** The first ones, at most MAX_PROBLEMS. */
  problems: Array<{ problem: AdminLogProblem; seq: number | null; id: string | null }>;
  problemCount: number;
}

export const FIRST_SEAL = '0'.repeat(64);
const MAX_PROBLEMS = 20;
const LABEL = 'bridge/admin-log/v1';

function keyFrom(secret: string): { key: Buffer; id: string } {
  const key = crypto.createHmac('sha256', secret).update(LABEL).digest();
  return { key, id: crypto.createHmac('sha256', key).update('id').digest('hex').slice(0, 16) };
}

/** The key new rows are sealed with: from AUDIT_LOG_KEY, or from JWT_SECRET where that is not set. */
export function adminLogKey(env: NodeJS.ProcessEnv = process.env): { key: Buffer; id: string } {
  const secret = env.AUDIT_LOG_KEY || env.JWT_SECRET;
  if (!secret) throw new Error('AUDIT_LOG_KEY or JWT_SECRET is required to seal the administration log');
  return keyFrom(secret);
}

/** All keys rows may be sealed with: AUDIT_LOG_PREVIOUS_KEYS holds the secrets used before, separated by commas. */
function knownKeys(env: NodeJS.ProcessEnv = process.env): Map<string, Buffer> {
  const before = (env.AUDIT_LOG_PREVIOUS_KEYS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(keyFrom);
  return new Map([...before, adminLogKey(env)].map(({ id, key }) => [id, key]));
}

export function sealOf(key: Buffer, row: AdminLogRow, seq: number, before: string): string {
  // JSON of a list: no two different rows read the same.
  const said = JSON.stringify([seq, before, row._id, row.adminId, row.action, row.target, row.detail, row.createdAt]);
  return crypto.createHmac('sha256', key).update(said).digest('hex');
}

const same = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Reads the sealed rows in the order of their numbers, page by page, and says what does not fit. */
export class AdminLogCheck {
  private readonly keys = knownKeys();
  private before = FIRST_SEAL;
  private next = 1;
  private sealed = 0;
  private count = 0;
  private found: AdminLogReport['problems'] = [];
  private headSeen = false;

  constructor(private readonly expected: AdminLogHead | null = null) {}

  private say(problem: AdminLogProblem, seq: number | null, id: string | null): void {
    this.count += 1;
    if (this.found.length < MAX_PROBLEMS) this.found.push({ problem, seq, id });
  }

  read(rows: readonly SealedAdminLogRow[]): void {
    for (const row of rows) {
      if (row.seq !== this.next) this.say('missing', this.next, null);
      const key = this.keys.get(row.sealKey);
      if (!key) this.say('other_key', row.seq, row._id);
      // After a gap the seal before is not known; the gap has been said, and this row cannot be vouched for.
      else if (!same(row.seal, sealOf(key, row, row.seq, this.before))) {
        if (row.seq === this.next) this.say('changed', row.seq, row._id);
      }
      if (this.expected && row.seq === this.expected.seq && same(row.seal, this.expected.seal)) this.headSeen = true;
      this.before = row.seal;
      this.next = row.seq + 1;
      this.sealed += 1;
    }
  }

  /** `unsealed`: rows without a seal although there were seals already when they were written. */
  end(beforeSeals: number, unsealed: ReadonlyArray<{ _id: string }>): AdminLogReport {
    for (const row of unsealed) this.say('unsealed', null, row._id);
    if (this.expected && !this.headSeen) this.say('head_missing', this.expected.seq, null);
    return {
      intact: this.count === 0, sealed: this.sealed, beforeSeals,
      head: this.sealed ? { seq: this.next - 1, seal: this.before } : null,
      problems: this.found, problemCount: this.count,
    };
  }
}
