// server/lib/pageCrdt.ts — typing together in a channel's page (D10-11-11, D10-12-11; docs/ADR-0020-pages-typed-together.md).
//
// A page's text as a sequence CRDT (RGA, a replicated growable array). Every character has an id: the editing session
// that typed it (a random word, never a person's id) and a Lamport counter. An insertion names the character it follows;
// two insertions after the same character are ordered by their ids, the same way on every device, so everybody ends with
// the same text whatever order the edits reach them in. A deletion marks characters, and the marks are cleared out when
// the server compacts the page. Characters typed one after another by one session are kept as one run, so a page of
// 50 000 characters is not 50 000 entries.
//
// client/js/core/workspace/page-crdt.ts is the same code for the web: the test page-crdt-mirror checks that the two match.
// MIRROR-START

/** The id of one character: who typed it in which session, and its Lamport counter. */
export type CharId = [replica: string, counter: number];

/** Characters typed in one go by one session: ids (r, c), (r, c + 1), … for the letters of `s`. */
export interface Run { r: string; c: number; s: string; d: boolean }

export interface CrdtDoc { runs: Run[]; clock: number }

export type CrdtOp =
  /** `s` goes after the character `o` (null: at the start); its characters get the ids (r, c), (r, c + 1), … */
  | { t: 'ins'; r: string; c: number; o: CharId | null; s: string }
  /** The characters (r, c) … (r, c + n - 1) are deleted. */
  | { t: 'del'; r: string; c: number; n: number };

export const REPLICA = /^[A-Za-z0-9_-]{4,32}$/;
export const MAX_CHARS = 200_000;
export const MAX_OP_TEXT = 20_000;

export class CrdtError extends Error {
  constructor(public readonly code: 'unknown_char' | 'bad_op' | 'too_big') { super(code); }
}

export function emptyDoc(): CrdtDoc { return { runs: [], clock: 0 }; }

/** A page that has text already: one run of it, typed by `replica`, so that every device starts from the same ids. */
export function docFromText(text: string, replica: string): CrdtDoc {
  return text ? { runs: [{ r: replica, c: 1, s: text, d: false }], clock: text.length } : emptyDoc();
}

export function textOf(doc: CrdtDoc): string {
  let out = '';
  for (const run of doc.runs) if (!run.d) out += run.s;
  return out;
}

/** a before b: the order of two ids, by counter and then by session. */
export function compareIds(ar: string, ac: number, br: string, bc: number): number {
  if (ac !== bc) return ac - bc;
  return ar < br ? -1 : ar > br ? 1 : 0;
}

/** Where the character (r, c) is: the run and the place in it, or null. */
function locate(doc: CrdtDoc, r: string, c: number): { at: number; offset: number } | null {
  for (let at = 0; at < doc.runs.length; at += 1) {
    const run = doc.runs[at]!;
    if (run.r === r && c >= run.c && c < run.c + run.s.length) return { at, offset: c - run.c };
  }
  return null;
}

/** Splits a run so that a run starts at `offset`; returns the index of that run. */
function splitAt(doc: CrdtDoc, at: number, offset: number): number {
  const run = doc.runs[at]!;
  if (offset <= 0) return at;
  if (offset >= run.s.length) return at + 1;
  const right: Run = { r: run.r, c: run.c + offset, s: run.s.slice(offset), d: run.d };
  run.s = run.s.slice(0, offset);
  doc.runs.splice(at + 1, 0, right);
  return at + 1;
}

/** The exclusive end must also be representable: deletion walks to it one run at a time. */
function validRange(c: number, n: number): boolean {
  return Number.isSafeInteger(c) && c > 0 && Number.isSafeInteger(n) && n > 0
    && c <= Number.MAX_SAFE_INTEGER - n;
}

function overlapOf(run: Run, r: string, c: number, n: number): [number, number] | null {
  if (run.r !== r) return null;
  const from = Math.max(run.c, c);
  const to = Math.min(run.c + run.s.length, c + n);
  return from < to ? [from, to] : null;
}

/** A retry must cover exactly the already known characters with the same contents.
 * A partially reused range would make lookup and subsequent deletion ambiguous. */
function isReplay(doc: CrdtDoc, op: Extract<CrdtOp, { t: 'ins' }>): boolean {
  let covered = 0;
  for (const run of doc.runs) {
    const overlap = overlapOf(run, op.r, op.c, op.s.length);
    if (!overlap) continue;
    const [from, to] = overlap;
    if (run.s.slice(from - run.c, to - run.c) !== op.s.slice(from - op.c, to - op.c)) {
      throw new CrdtError('bad_op');
    }
    covered += to - from;
  }
  if (covered === 0) return false;
  if (covered !== op.s.length) throw new CrdtError('bad_op');
  return true;
}

function charCount(doc: CrdtDoc): number { return doc.runs.reduce((n, run) => n + run.s.length, 0); }

/** Takes one operation in. An operation already taken in changes nothing, so it may arrive twice. */
export function applyOp(doc: CrdtDoc, op: CrdtOp): void {
  if (op.t === 'ins') {
    if (!op.s) return;
    // A Lamport id cannot precede its own origin or jump an unbounded distance beyond the known clock.
    if (!validRange(op.c, op.s.length) || op.s.length > MAX_OP_TEXT
        || (op.o && op.c <= op.o[1]) || op.c - doc.clock > MAX_CHARS) throw new CrdtError('bad_op');
    if (isReplay(doc, op)) return;
    if (charCount(doc) + op.s.length > MAX_CHARS) throw new CrdtError('too_big');
    let pos = 0;
    let after: Run | null = null;
    if (op.o) {
      const found = locate(doc, op.o[0], op.o[1]);
      if (!found) throw new CrdtError('unknown_char');
      pos = splitAt(doc, found.at, found.offset + 1);
      after = doc.runs[pos - 1] ?? null;
    }
    const start = pos;
    // RGA: insertions made later after the same character come first; skip them and everything inserted after them.
    while (pos < doc.runs.length && compareIds(doc.runs[pos]!.r, doc.runs[pos]!.c, op.r, op.c) > 0) pos += 1;
    if (pos === start && after && !after.d && after.r === op.r && after.c + after.s.length === op.c
        && op.o && op.o[0] === after.r && op.o[1] === after.c + after.s.length - 1) {
      after.s += op.s; // the same session typing on: one run
    } else {
      doc.runs.splice(pos, 0, { r: op.r, c: op.c, s: op.s, d: false });
    }
    doc.clock = Math.max(doc.clock, op.c + op.s.length - 1);
    return;
  }
  // A deletion: every character of the range must be here (it was seen by whoever deleted it).
  if (!validRange(op.c, op.n) || op.n > MAX_CHARS) throw new CrdtError('bad_op');
  // Check the whole range before splitting or marking any runs. A rejected deletion must be atomic.
  let covered = 0;
  for (const run of doc.runs) {
    const overlap = overlapOf(run, op.r, op.c, op.n);
    if (overlap) covered += overlap[1] - overlap[0];
  }
  if (covered !== op.n) throw new CrdtError('unknown_char');
  let c = op.c;
  const end = op.c + op.n;
  while (c < end) {
    const found = locate(doc, op.r, c);
    if (!found) throw new CrdtError('unknown_char');
    const first = splitAt(doc, found.at, found.offset);
    const run = doc.runs[first]!;
    const take = Math.min(run.s.length, end - c);
    splitAt(doc, first, take);
    doc.runs[first]!.d = true;
    c += take;
  }
  doc.clock = Math.max(doc.clock, op.c + op.n - 1);
}

/** The id of the visible character at `index` (0-based), or null outside the text. */
export function idAt(doc: CrdtDoc, index: number): CharId | null {
  if (index < 0) return null;
  let left = index;
  for (const run of doc.runs) {
    if (run.d) continue;
    if (left < run.s.length) return [run.r, run.c + left];
    left -= run.s.length;
  }
  return null;
}

/** How many visible characters come before the character `id` (deleted or not): where a caret next to it is now. */
export function indexOfId(doc: CrdtDoc, id: CharId): number {
  let index = 0;
  for (const run of doc.runs) {
    if (run.r === id[0] && id[1] >= run.c && id[1] < run.c + run.s.length) return index + (run.d ? 0 : id[1] - run.c);
    if (!run.d) index += run.s.length;
  }
  return -1;
}

/** Inserts `s` where the visible text has `index` characters before it; returns the operation to send. */
export function localInsert(doc: CrdtDoc, replica: string, index: number, s: string): CrdtOp | null {
  if (!s) return null;
  const op: CrdtOp = { t: 'ins', r: replica, c: doc.clock + 1, o: index > 0 ? idAt(doc, index - 1) : null, s };
  applyOp(doc, op);
  return op;
}

/** Deletes `n` visible characters from `index`; returns the operations to send, one for each run they were in. */
export function localDelete(doc: CrdtDoc, index: number, n: number): CrdtOp[] {
  const ops: CrdtOp[] = [];
  let skip = index;
  let left = n;
  for (const run of doc.runs) {
    if (left <= 0) break;
    if (run.d) continue;
    if (skip >= run.s.length) { skip -= run.s.length; continue; }
    const take = Math.min(run.s.length - skip, left);
    ops.push({ t: 'del', r: run.r, c: run.c + skip, n: take });
    left -= take;
    skip = 0;
  }
  for (const op of ops) applyOp(doc, op);
  return ops;
}

/** The operations that turn the document's text into `next`: what changed between the same start and the same end. */
export function opsToText(doc: CrdtDoc, replica: string, next: string): CrdtOp[] {
  const now = textOf(doc);
  if (now === next) return [];
  let start = 0;
  while (start < now.length && start < next.length && now[start] === next[start]) start += 1;
  let endNow = now.length;
  let endNext = next.length;
  while (endNow > start && endNext > start && now[endNow - 1] === next[endNext - 1]) { endNow -= 1; endNext -= 1; }
  const ops = localDelete(doc, start, endNow - start);
  const inserted = next.slice(start, endNext);
  for (let at = 0; at < inserted.length; at += MAX_OP_TEXT) {
    const op = localInsert(doc, replica, start + at, inserted.slice(at, at + MAX_OP_TEXT));
    if (op) ops.push(op);
  }
  return ops;
}

/** Clears out deleted characters and joins runs that follow on. Operations made before this may no longer apply. */
export function compact(doc: CrdtDoc): CrdtDoc {
  const runs: Run[] = [];
  for (const run of doc.runs) {
    if (run.d) continue;
    const last = runs[runs.length - 1];
    if (last && last.r === run.r && last.c + last.s.length === run.c) last.s += run.s;
    else runs.push({ ...run });
  }
  return { runs, clock: doc.clock };
}

// ── What goes over the wire and into the database ──────────────────────────

/** One operation from outside, checked; null when it is not one. */
export function parseOp(raw: unknown): CrdtOp | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const counter = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? v as number : null);
  if (typeof o.r !== 'string' || !REPLICA.test(o.r)) return null;
  const c = counter(o.c);
  if (c === null) return null;
  if (o.t === 'ins') {
    if (typeof o.s !== 'string' || o.s.length > MAX_OP_TEXT || !validRange(c, o.s.length) || o.s.includes('\u0000')) return null;
    let origin: CharId | null = null;
    if (o.o !== null) {
      if (!Array.isArray(o.o) || o.o.length !== 2 || typeof o.o[0] !== 'string' || !REPLICA.test(o.o[0]) || counter(o.o[1]) === null) return null;
      origin = [o.o[0], o.o[1] as number];
      if (c <= origin[1]) return null;
    }
    return { t: 'ins', r: o.r, c, o: origin, s: o.s };
  }
  if (o.t === 'del') {
    const n = counter(o.n);
    if (n === null || n > MAX_CHARS || !validRange(c, n)) return null;
    return { t: 'del', r: o.r, c, n };
  }
  return null;
}

export function parseOps(raw: unknown, max = 200): CrdtOp[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return null;
  const ops: CrdtOp[] = [];
  for (const one of raw) {
    const op = parseOp(one);
    if (!op) return null;
    ops.push(op);
  }
  return ops;
}

/** The document in a compact form: the sessions once, then each run as [session, counter, text, deleted]. */
export function encodeDoc(doc: CrdtDoc): string {
  const sessions: string[] = [];
  const index = new Map<string, number>();
  const runs = doc.runs.map((run) => {
    let i = index.get(run.r);
    if (i === undefined) { i = sessions.length; sessions.push(run.r); index.set(run.r, i); }
    return run.d ? [i, run.c, run.s, 1] : [i, run.c, run.s];
  });
  return JSON.stringify({ v: 1, clock: doc.clock, sessions, runs });
}

export function decodeDoc(text: string): CrdtDoc | null {
  try {
    const raw = JSON.parse(text) as { v?: unknown; clock?: unknown; sessions?: unknown; runs?: unknown };
    if (raw.v !== 1 || !Number.isSafeInteger(raw.clock) || (raw.clock as number) < 0 || !Array.isArray(raw.sessions) || !Array.isArray(raw.runs)) return null;
    const sessions = raw.sessions as unknown[];
    if (!sessions.every((s) => typeof s === 'string' && REPLICA.test(s)) || new Set(sessions).size !== sessions.length) return null;
    let chars = 0;
    const runs: Run[] = [];
    const ranges = new Map<number, Array<[number, number]>>();
    for (const one of raw.runs as unknown[]) {
      if (!Array.isArray(one) || one.length < 3) return null;
      const [i, c, s, d] = one as [unknown, unknown, unknown, unknown];
      if (!Number.isSafeInteger(i) || (i as number) < 0 || (i as number) >= sessions.length) return null;
      if (typeof s !== 'string' || !validRange(c as number, s.length) || (c as number) + s.length - 1 > (raw.clock as number)
          || (d !== undefined && d !== 1)) return null;
      const range: [number, number] = [c as number, (c as number) + s.length];
      const seen = ranges.get(i as number);
      if (seen) seen.push(range); else ranges.set(i as number, [range]);
      chars += s.length;
      if (chars > MAX_CHARS) return null;
      runs.push({ r: sessions[i as number] as string, c: c as number, s, d: d === 1 });
    }
    for (const seen of ranges.values()) {
      seen.sort((a, b) => a[0] - b[0]);
      for (let j = 1; j < seen.length; j += 1) if (seen[j]![0] < seen[j - 1]![1]) return null;
    }
    return { runs, clock: raw.clock as number };
  } catch {
    return null;
  }
}
// MIRROR-END
