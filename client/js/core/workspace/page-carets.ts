// client/js/core/workspace/page-carets.ts — where the others are writing in a page typed together (D10-04-05).
//
// A caret is told as the letter it follows in the shared text ([replica, counter], as the changes name letters), never
// as what is written there: a caret stays with its letter whatever is typed before it. This device tells where its own
// caret is at most twice a second, and only when it moved to another letter; it hears where the others are, shows each
// by the line it is on, and forgets one it has not heard of for half a minute. Leaving the page says so.

import type { CharId } from './page-crdt.ts';

export interface CaretPlace { anchorOf(index: number): CharId | null; placeOf(anchor: CharId | null): number | null; readonly text: string; readonly replica: string }
export interface OtherCaret { replica: string; userId: string; name: string; line: number; column: number }
export interface CaretOptions {
  live: CaretPlace;
  /** Sends `{ replica, at }` or `{ replica, gone: true }`; what comes back does not matter. */
  send(body: { replica: string; at?: CharId | null; gone?: true }): void;
  now?: () => number;
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  /** How long moving waits before it is told, in ms. */
  delay?: number;
}
export interface Carets {
  /** The caret of this device is at `index` of the text now. */
  moved(index: number | null): void;
  /** What the room said: `{ id, userId, name, replica, at }` or `{ ..., gone: true }`, already for this page. */
  heard(payload: unknown): void;
  /** The others that are known, each with the line and column (from 1) their caret is at now. */
  others(): OtherCaret[];
  /** Leaves the page: the others are told if anything was told. */
  stop(): void;
}

/** How long a caret nobody hears of again is still shown. */
export const CARET_FADES_MS = 30_000;
const REPLICA = /^[A-Za-z0-9_-]{4,32}$/;

const sameId = (a: CharId | null, b: CharId | null): boolean => (a === null ? b === null : b !== null && a[0] === b[0] && a[1] === b[1]);
const anchorOf = (value: unknown): CharId | null | undefined => {
  if (value === null) return null;
  return Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && Number.isSafeInteger(value[1]) ? [value[0], value[1] as number] : undefined;
};

export function createCarets(opts: CaretOptions): Carets {
  const now = opts.now ?? Date.now;
  const timers = opts.timers ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const delay = opts.delay ?? 500;
  const seen = new Map<string, { userId: string; name: string; at: CharId | null; heardAt: number }>();
  let told: CharId | null | undefined;
  let wanted: number | null = null;
  let timer: unknown = null;
  let stopped = false;

  function tell(): void {
    timer = null;
    if (stopped || wanted === null) return;
    const at = opts.live.anchorOf(wanted);
    if (told !== undefined && sameId(told, at)) return;
    told = at;
    opts.send({ replica: opts.live.replica, at });
  }

  return {
    moved(index) {
      if (stopped || index === null || !Number.isSafeInteger(index) || index < 0) return;
      wanted = index;
      if (timer === null) timer = timers.set(tell, delay);
    },
    heard(payload) {
      const p = payload as { userId?: unknown; name?: unknown; replica?: unknown; at?: unknown; gone?: unknown } | null;
      if (stopped || !p || typeof p.replica !== 'string' || !REPLICA.test(p.replica) || p.replica === opts.live.replica) return;
      if (p.gone === true) { seen.delete(p.replica); return; }
      const at = anchorOf(p.at);
      if (at === undefined || typeof p.userId !== 'string' || typeof p.name !== 'string') return;
      seen.set(p.replica, { userId: p.userId, name: p.name, at, heardAt: now() });
    },
    others() {
      const text = opts.live.text;
      const out: OtherCaret[] = [];
      for (const [replica, c] of seen) {
        if (now() - c.heardAt > CARET_FADES_MS) { seen.delete(replica); continue; }
        const index = opts.live.placeOf(c.at);
        if (index === null) continue;
        const before = text.slice(0, index);
        const line = before.split('\n').length;
        out.push({ replica, userId: c.userId, name: c.name, line, column: index - before.lastIndexOf('\n') });
      }
      return out.sort((a, b) => a.line - b.line || a.column - b.column || a.name.localeCompare(b.name));
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) timers.clear(timer);
      timer = null;
      seen.clear();
      if (told !== undefined) opts.send({ replica: opts.live.replica, gone: true });
    },
  };
}
