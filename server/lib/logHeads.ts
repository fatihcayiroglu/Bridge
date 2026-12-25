// server/lib/logHeads.ts
//
// The heads of the sealed logs (lib/logSeal.ts), kept outside the database: one line of JSON for every sealed row in the
// file AUDIT_LOG_HEADS_FILE. A log whose end was cut off, or that is gone altogether, no longer has them. The file holds
// numbers and seals, nothing anybody did. It is worth as much as its distance from the database: on another disk, in a
// store that only takes additions, or copied away.

import { createReadStream } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { LogHead } from './logSeal';
import logger from './logger';

/** The name of the administration log among the communities. No community has it: theirs are UUIDs. */
export const ADMIN_LOG_NAME = 'admin';

const file = (): string => (process.env.AUDIT_LOG_HEADS_FILE ?? '').trim();
let last: Promise<void> = Promise.resolve();

/** After the row is committed. A file that cannot be written is said loudly and does not undo what was done. */
export function keepHead(log: string, head: LogHead): Promise<void> {
  const path = file();
  if (!path) return Promise.resolve();
  const line = `${JSON.stringify({ log, seq: head.seq, seal: head.seal, at: Date.now() })}\n`;
  last = last.then(() => appendFile(path, line, { mode: 0o600 })).catch((err: Error) => {
    logger.error({ event: 'log.head.not_kept', log, seq: head.seq, err: err.message }, 'Head of a sealed log could not be written to AUDIT_LOG_HEADS_FILE');
  });
  return last;
}

export interface KeptHeads { of(log: string): LogHead[]; logs(): string[] }

/** Lines that cannot be read are said and passed over: the last one may have been half written. */
export async function keptHeads(only?: string, path = file()): Promise<KeptHeads> {
  const all = new Map<string, LogHead[]>();
  if (path) {
    await last;
    let odd = 0;
    try {
      for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
        if (!line) continue;
        let one: { log?: unknown; seq?: unknown; seal?: unknown } | null;
        try { one = JSON.parse(line); } catch { one = null; }
        if (typeof one?.log !== 'string' || !Number.isSafeInteger(one.seq) || typeof one.seal !== 'string') { odd += 1; continue; }
        if (only !== undefined && one.log !== only) continue;
        const head = { seq: one.seq as number, seal: one.seal };
        const there = all.get(one.log);
        if (there) there.push(head); else all.set(one.log, [head]);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; // Nothing sealed yet.
    }
    if (odd) logger.warn({ event: 'log.heads.unreadable', lines: odd }, 'Lines of AUDIT_LOG_HEADS_FILE could not be read');
  }
  return { of: (log) => all.get(log) ?? [], logs: () => [...all.keys()] };
}

/** The head somebody gives with `?seq=…&seal=…`, null without one, or what is wrong with it. */
export function headAsked(query: Record<string, unknown>): LogHead | null | string {
  const { seq, seal } = query;
  if (seq === undefined && seal === undefined) return null;
  if (seq === undefined || seal === undefined) return 'seq and seal belong together';
  const number = typeof seq === 'string' && /^[1-9]\d{0,15}$/.test(seq) ? Number(seq) : NaN;
  if (!Number.isSafeInteger(number) || typeof seal !== 'string' || !/^[0-9a-f]{64}$/.test(seal)) {
    return 'seq must be a positive integer and seal 64 hexadecimal digits';
  }
  return { seq: number, seal };
}
