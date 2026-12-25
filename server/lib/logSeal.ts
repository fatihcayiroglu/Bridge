// server/lib/logSeal.ts
//
// Logs that show when they were changed: what administrators did (admin_logs) and what happened in each community
// (audit_logs, one chain for every community). Every row gets a number and a seal over its content and the seal before
// it (HMAC-SHA256). The key is not in the database: whoever can write there can neither change, remove, insert nor
// reorder a row without breaking the chain.
//
// What a chain does not show by itself: rows cut off at the END, or all of it taken away. For that the heads are kept
// outside the database (lib/logHeads.ts) and compared. Nothing here helps against somebody who has the key, and
// nothing keeps a log from being destroyed: it only shows.
//
// Old rows may be let go for the sake of the people in them: a cut says up to where, sealed with the same key.

import crypto from 'crypto';

export interface AdminLogRow {
  _id: string; adminId: string; action: string; target: string | null; detail: string | null; createdAt: number;
}
export interface AuditLogRow {
  _id: string; serverId: string; channelId: string | null; actorId: string; actorName: string; action: string;
  target: string | null; targetId: string | null; targetName: string | null;
  old: unknown; new: unknown; extra: unknown; detail: string; createdAt: number;
}
export type Sealed<Row> = Row & { seq: number; seal: string; sealKey: string };
export interface LogHead { seq: number; seal: string }
export interface LogCut extends LogHead { cutSeal: string; cutKey: string }

export type LogProblem = 'changed' | 'missing' | 'other_key' | 'unsealed' | 'head_missing' | 'cut_changed';
export interface LogReport {
  /** Nothing contradicts the log. Rows from before there were seals are counted, not vouched for. */
  intact: boolean;
  sealed: number;
  beforeSeals: number;
  /** Rows that were let go because of their age. */
  letGo: number;
  /** Heads from outside the database that were compared. With none, nobody can say that the end is still there. */
  headsCompared: number;
  head: LogHead | null;
  /** The first ones, at most MAX_PROBLEMS. */
  problems: Array<{ problem: LogProblem; seq: number | null; id: string | null }>;
  problemCount: number;
}

export const FIRST_SEAL = '0'.repeat(64);
const MAX_PROBLEMS = 20;

/** Sorted all the way down, as JSONB does not keep the order of names. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sorted(v)]));
}

interface Kind<Row> { label: string; said(row: Row): unknown[] }
export const ADMIN_LOG: Kind<AdminLogRow> = {
  label: 'bridge/admin-log/v1',
  said: (row) => [row._id, row.adminId, row.action, row.target, row.detail, row.createdAt],
};
export const AUDIT_LOG: Kind<AuditLogRow> = {
  label: 'bridge/audit-log/v1',
  said: (row) => [
    row._id, row.serverId, row.channelId, row.actorId, row.actorName, row.action, row.target, row.targetId, row.targetName,
    sorted(row.old), sorted(row.new), sorted(row.extra), row.detail, row.createdAt,
  ],
};

interface Key { key: Buffer; id: string }
function keyFrom(secret: string, label: string): Key {
  const key = crypto.createHmac('sha256', secret).update(label).digest();
  return { key, id: crypto.createHmac('sha256', key).update('id').digest('hex').slice(0, 16) };
}

/** The key new rows are sealed with: from AUDIT_LOG_KEY, or from JWT_SECRET where that is not set. */
export function logKey(kind: { label: string }, env: NodeJS.ProcessEnv = process.env): Key {
  const secret = env.AUDIT_LOG_KEY || env.JWT_SECRET;
  if (!secret) throw new Error('AUDIT_LOG_KEY or JWT_SECRET is required to seal the logs');
  return keyFrom(secret, kind.label);
}

/** All keys rows may be sealed with: AUDIT_LOG_PREVIOUS_KEYS holds the secrets used before, separated by commas. */
function knownKeys(kind: { label: string }, env: NodeJS.ProcessEnv = process.env): Map<string, Buffer> {
  const before = (env.AUDIT_LOG_PREVIOUS_KEYS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => keyFrom(s, kind.label));
  return new Map([...before, logKey(kind, env)].map(({ id, key }) => [id, key]));
}

// JSON of a list: no two different rows read the same.
const sealed = (key: Buffer, said: unknown[]): string => crypto.createHmac('sha256', key).update(JSON.stringify(said)).digest('hex');

export function sealOf<Row>(kind: Kind<Row>, key: Buffer, row: Row, seq: number, before: string): string {
  return sealed(key, [seq, before, ...kind.said(row)]);
}

/** Of `log`: the community, so that a cut cannot be used for another one. */
export function cutSealOf(key: Buffer, log: string, at: LogHead): string {
  return sealed(key, ['cut', log, at.seq, at.seal]);
}

const same = (a: string, b: string): boolean => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Reads the sealed rows in the order of their numbers, page by page, and says what does not fit. */
export class LogCheck<Row extends { _id: string }> {
  private readonly keys: Map<string, Buffer>;
  private before = FIRST_SEAL;
  private next = 1;
  private sealed = 0;
  private letGo = 0;
  private count = 0;
  private found: LogReport['problems'] = [];
  private readonly heads = new Map<number, Set<string>>();
  private headsCompared = 0;

  constructor(private readonly kind: Kind<Row>, heads: Iterable<LogHead> = []) {
    this.keys = knownKeys(kind);
    for (const { seq, seal } of heads) {
      const there = this.heads.get(seq);
      if (there) there.add(seal); else this.heads.set(seq, new Set([seal]));
    }
  }

  private say(problem: LogProblem, seq: number | null, id: string | null): void {
    this.count += 1;
    if (this.found.length < MAX_PROBLEMS) this.found.push({ problem, seq, id });
  }

  /** Two different heads kept for one number: one of them is gone. */
  private compare(seq: number, seal: string): void {
    const kept = this.heads.get(seq);
    if (!kept) return;
    this.heads.delete(seq);
    this.headsCompared += kept.size;
    for (const one of kept) if (!same(one, seal)) this.say('head_missing', seq, null);
  }

  /** Before the first row. Without a good seal it counts for nothing, and the rows before are missing. */
  cut(log: string, cut: LogCut): void {
    const key = this.keys.get(cut.cutKey);
    if (!key || !same(cut.cutSeal, cutSealOf(key, log, cut))) {
      this.say(key ? 'cut_changed' : 'other_key', cut.seq, null);
      return;
    }
    this.before = cut.seal;
    this.next = cut.seq + 1;
    this.letGo = cut.seq;
    this.compare(cut.seq, cut.seal);
    for (const seq of [...this.heads.keys()]) if (seq < cut.seq) this.heads.delete(seq);
  }

  read(rows: ReadonlyArray<Sealed<Row>>): void {
    for (const row of rows) {
      if (row.seq !== this.next) this.say('missing', this.next, null);
      const key = this.keys.get(row.sealKey);
      if (!key) this.say('other_key', row.seq, row._id);
      // After a gap the seal before is not known; the gap has been said, and this row cannot be vouched for.
      else if (!same(row.seal, sealOf(this.kind, key, row, row.seq, this.before))) {
        if (row.seq === this.next) this.say('changed', row.seq, row._id);
      }
      this.compare(row.seq, row.seal);
      this.before = row.seal;
      this.next = row.seq + 1;
      this.sealed += 1;
    }
  }

  /** `unsealed`: rows without a seal although there were seals already when they were written. */
  end(beforeSeals: number, unsealed: ReadonlyArray<{ _id: string }>): LogReport {
    for (const row of unsealed) this.say('unsealed', null, row._id);
    for (const [seq, kept] of this.heads) {
      this.headsCompared += kept.size;
      this.say('head_missing', seq, null);
    }
    this.heads.clear();
    return {
      intact: this.count === 0, sealed: this.sealed, beforeSeals, letGo: this.letGo, headsCompared: this.headsCompared,
      head: this.next > 1 ? { seq: this.next - 1, seal: this.before } : null,
      problems: this.found, problemCount: this.count,
    };
  }
}
