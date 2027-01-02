// client/js/core/workspace/live-page.ts — typing together in a channel's page (D10-11-11, D10-12-11).
//
// The page's shared text lives here as well as on the server (page-crdt.ts). What the person types is turned into
// changes of that text at once, so the screen never waits; the changes go to the server in small batches, in order,
// one batch at a time. The server puts everybody's changes in one order and says so to the channel's room; this device
// then asks for what it has not seen and takes it in. Changes of the shared text agree whatever order they are taken
// in, so what somebody else typed meanwhile is never lost and nobody waits for anybody.
//
// When the server has compacted changes this device still needs, the device loads the shared text again and puts back
// on top of it what the person typed and the server did not have yet: the same changes where they still apply, and
// where they named letters that are gone, next to the nearest letter that is still there. Words the rules of the
// channel refuse are taken out, and the person is told.

import { applyOp, decodeDoc, idAt, indexOfId, opsToText, textOf, type CharId, type CrdtDoc, type CrdtOp } from './page-crdt.ts';

export type Answer = { status: number; body: Record<string, unknown> };
export type LiveStatus = 'loading' | 'saved' | 'sending' | 'offline' | 'refused' | 'too_long' | 'title_taken' | 'gone' | 'error';

export interface LivePageOptions {
  pageId: string;
  ask(method: 'GET' | 'POST', path: string, body?: object): Promise<Answer>;
  /** The text changed by somebody else (or by loading); `caret` is where the person's caret is now. */
  onText(text: string, caret: number | null): void;
  onStatus(status: LiveStatus): void;
  /** The title, the tags or the version of the page changed (by somebody else, or as the server took them). */
  onMeta?(meta: LiveMeta): void;
  replica?: string;
  /** How long typing waits before a batch goes, in ms. */
  delay?: number;
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}

export interface LiveMeta { version: number; title: string; tags: string[] }

export interface LivePage {
  start(): Promise<boolean>;
  /** The textarea now reads `text`, with the caret at `caret`. */
  edit(text: string, caret?: number | null): void;
  /** The person changed the title or the tags: they go with the next batch, after the changes typed before. */
  retitle(title: string, tags?: string[]): void;
  /** The channel's room said that the page changed, now at `seq`. */
  heard(seq: number): Promise<void>;
  flush(): Promise<void>;
  stop(): void;
  /** D10-04-05: the letter a caret at `index` follows, as the changes name letters; null at the start. */
  anchorOf(index: number): CharId | null;
  /** Where a caret that follows `anchor` is in the text now; null when this device does not know that letter yet. */
  placeOf(anchor: CharId | null): number | null;
  readonly text: string;
  readonly seq: number;
  readonly replica: string;
  readonly pending: number;
  readonly meta: LiveMeta;
}

const MAX_BATCH = 200;

/** A random name for this editing session: it says nothing about the person. */
export function newReplica(): string {
  const bytes = new Uint8Array(9);
  globalThis.crypto?.getRandomValues?.(bytes);
  let out = '';
  for (const b of bytes) out += 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'[b % 64];
  return out.length >= 4 ? out : `s${Date.now().toString(36)}`;
}

/** The ids of `doc` in order, up to `id`; null when it is not there. */
function idsUpTo(doc: CrdtDoc, id: CharId): CharId[] | null {
  const ids: CharId[] = [];
  for (const run of doc.runs) {
    for (let i = 0; i < run.s.length; i += 1) {
      ids.push([run.r, run.c + i]);
      if (run.r === id[0] && run.c + i === id[1]) return ids;
    }
  }
  return null;
}

/**
 * The changes still waiting on this device, made to apply to `loaded`, a newer shared text from the server: each one as
 * it is where it still applies; an insertion next to the nearest letter before it that `loaded` still has; a deletion
 * of the letters that are still there. Applies them to `loaded` and answers with what is to be sent.
 */
export function rebase(local: CrdtDoc, loaded: CrdtDoc, ops: CrdtOp[]): CrdtOp[] {
  const kept: CrdtOp[] = [];
  const known = (id: CharId): boolean => indexOfId(loaded, id) >= 0;
  for (const op of ops) {
    if (op.t === 'ins') {
      let moved: CrdtOp = op;
      if (op.o && !known(op.o)) {
        const before = idsUpTo(local, op.o) ?? [];
        let origin: CharId | null = null;
        for (let i = before.length - 1; i >= 0 && !origin; i -= 1) if (known(before[i]!)) origin = before[i]!;
        moved = { ...op, o: origin };
      }
      try { applyOp(loaded, moved); kept.push(moved); } catch { /* cannot be: its letter is there now */ }
      continue;
    }
    for (let c = op.c; c < op.c + op.n; c += 1) {
      if (!known([op.r, c])) continue;
      const one: CrdtOp = { t: 'del', r: op.r, c, n: 1 };
      applyOp(loaded, one);
      kept.push(one);
    }
  }
  return kept;
}

export function createLivePage(opts: LivePageOptions): LivePage {
  const replica = opts.replica ?? newReplica();
  const delay = opts.delay ?? 250;
  const timers = opts.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const base = `pages/${encodeURIComponent(opts.pageId)}`;
  let doc: CrdtDoc = { runs: [], clock: 0 };
  let seq = 0;
  let queue: CrdtOp[] = [];
  let sending = false;
  let stopped = false;
  let timer: unknown = null;
  let retry = 0;
  let caret: number | null = null;
  let heardAhead = false;
  /** Nothing typed counts until the shared text is there: it would be made from an empty one. */
  let ready = false;
  let meta: LiveMeta = { version: 0, title: '', tags: [] };
  let wanted: { title?: string; tags?: string[] } | null = null;

  const status = (s: LiveStatus) => { if (!stopped) opts.onStatus(s); };
  const tagsOf = (raw: unknown): string[] => Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : meta.tags;
  /** What the server says the page is now; a title or tags the person changed and did not send yet stay theirs. */
  function took(body: Record<string, unknown>): void {
    const next: LiveMeta = {
      version: Number.isSafeInteger(body.version) ? body.version as number : meta.version,
      title: typeof body.title === 'string' ? body.title : meta.title,
      tags: tagsOf(body.tags),
    };
    if (next.version === meta.version && next.title === meta.title && next.tags.join('\n') === meta.tags.join('\n')) return;
    meta = next;
    if (!stopped) opts.onMeta?.({ ...meta, ...(wanted?.title !== undefined ? { title: wanted.title } : {}), ...(wanted?.tags ? { tags: wanted.tags } : {}) });
  }

  /** Where the caret is, as the character before it, so it stays next to the same letter when others type. */
  function anchor(): CharId | null { return caret === null || caret <= 0 ? null : idAt(doc, caret - 1); }
  function place(at: CharId | null, was: number | null): number | null {
    if (was === null) return null;
    if (!at) return was <= 0 ? 0 : Math.min(was, textOf(doc).length);
    const i = indexOfId(doc, at);
    return i < 0 ? Math.min(was, textOf(doc).length) : i + 1;
  }

  function takeIn(changes: unknown): void {
    if (!Array.isArray(changes)) return;
    const at = anchor();
    let changed = false;
    for (const change of changes as Array<{ replica?: unknown; ops?: unknown }>) {
      if (change.replica === replica || !Array.isArray(change.ops)) continue;
      for (const op of change.ops as CrdtOp[]) applyOp(doc, op);
      changed = true;
    }
    if (changed) { caret = place(at, caret); opts.onText(textOf(doc), caret); }
  }

  /** Loads the shared text again, and puts back what the person typed that the server did not have. */
  async function reload(keep: CrdtDoc | null): Promise<boolean> {
    const a = await opts.ask('GET', `${base}/live`);
    if (stopped) return false;
    if (a.status === 403 || a.status === 404) { status('gone'); return false; }
    const loaded = a.status >= 200 && a.status < 300 && typeof a.body.state === 'string' ? decodeDoc(a.body.state) : null;
    if (!loaded || !Number.isSafeInteger(a.body.seq)) { status(a.status === 0 ? 'offline' : 'error'); return false; }
    doc = loaded;
    seq = a.body.seq as number;
    took(a.body);
    queue = keep === null ? [] : rebase(keep, doc, queue);
    opts.onText(textOf(doc), caret === null ? null : Math.min(caret, textOf(doc).length));
    return true;
  }

  function schedule(ms = delay): void {
    if (timer !== null || stopped) return;
    timer = timers.set(() => { timer = null; void flush(); }, ms);
  }

  /** The batch on its way, if one is: true when it was taken, so that what is left may follow at once. */
  let inflight: Promise<boolean> | null = null;
  /**
   * Sends what is waiting and answers once all of it was taken, or once it cannot be sent now (the status says why).
   * Asked while a batch is on its way, it waits for that one and then sends the rest: Done and leaving a page rely on it.
   */
  async function flush(): Promise<void> {
    for (;;) {
      if (inflight) { if (!await inflight) return; continue; }
      if (stopped || !ready || (queue.length === 0 && !wanted)) return;
      inflight = sendOnce();
      const taken = await inflight;
      inflight = null;
      if (!taken) return;
    }
  }

  async function sendOnce(): Promise<boolean> {
    // Sent now: a later try waits as long as this one says.
    if (timer !== null) { timers.clear(timer); timer = null; }
    sending = true;
    const batch = queue.slice(0, MAX_BATCH);
    // The title and the tags go with the last batch of what was typed before them.
    const along = batch.length === queue.length ? wanted : null;
    status('sending');
    const a = await opts.ask('POST', `${base}/changes`, { replica, since: seq, ops: batch, ...(along ?? {}) });
    sending = false;
    if (stopped) return false;
    if (a.status >= 200 && a.status < 300) {
      retry = 0;
      queue = queue.slice(batch.length);
      if (along && wanted === along) wanted = null;
      takeIn(a.body.missed);
      seq = Number(a.body.seq);
      took(a.body);
      if (!queue.length && !wanted) status('saved');
      if (heardAhead) { heardAhead = false; void heard(seq + 1); }
      return true;
    }
    if (a.status === 0 || a.status === 429 || a.status >= 500) {
      // Kept and sent again: later, and later still, while there is no connection.
      retry = Math.min(retry + 1, 6);
      status('offline');
      schedule(Math.min(30_000, 500 * 2 ** retry));
      return false;
    }
    if (a.status === 409 && a.body.code === 'RESYNC') {
      if (await reload(doc)) { if (!queue.length && !wanted) status('saved'); return true; }
      return false;
    }
    if (a.status === 422 || a.status === 413) {
      // The server keeps nothing of a refused batch: the text goes back to what it has, and the person is told.
      wanted = null;
      await reload(null);
      status(a.status === 422 ? 'refused' : 'too_long');
      return false;
    }
    if (a.status === 409 && a.body.code === 'TITLE_TAKEN') {
      // The text that came with the title was not kept either: it is sent again, without the title.
      wanted = null;
      status('title_taken');
      if (queue.length) schedule(0);
      opts.onMeta?.({ ...meta });
      return false;
    }
    if (a.status === 403 || a.status === 404) { status('gone'); return false; }
    status('error');
    return false;
  }

  async function heard(at: number): Promise<void> {
    if (stopped || !ready || at <= seq) return;
    // While a batch is on its way, its answer brings what was missed; asking now would take in the same twice.
    if (sending) { heardAhead = true; return; }
    const a = await opts.ask('GET', `${base}/changes?since=${seq}`);
    if (stopped || sending) return;
    if (a.status >= 200 && a.status < 300) {
      // Changes of this device that are still waiting go on top of what came: the shared text agrees either way.
      takeIn(a.body.changes);
      seq = Math.max(seq, Number(a.body.seq));
      took(a.body);
      return;
    }
    if (a.status === 409) { await reload(doc); if (queue.length || wanted) schedule(0); return; }
    if (a.status === 403 || a.status === 404) status('gone');
  }

  return {
    async start() {
      status('loading');
      ready = await reload(null);
      if (ready) status('saved');
      return ready;
    },
    edit(text, at = null) {
      if (stopped || !ready) return;
      caret = at;
      const ops = opsToText(doc, replica, text);
      if (!ops.length) return;
      queue.push(...ops);
      schedule();
    },
    retitle(title, tags) {
      if (stopped || !ready) return;
      wanted = { ...(wanted ?? {}), title, ...(tags ? { tags } : {}) };
      schedule();
    },
    heard,
    flush,
    stop() {
      stopped = true;
      if (timer !== null) timers.clear(timer);
      timer = null;
    },
    anchorOf(index) { return index > 0 ? idAt(doc, index - 1) : null; },
    placeOf(anchor) {
      if (anchor === null) return 0;
      const at = indexOfId(doc, anchor);
      if (at < 0) return null;
      // A letter that was deleted leaves the caret where it stood; one that is there has the caret after it.
      return idAt(doc, at)?.[0] === anchor[0] && idAt(doc, at)?.[1] === anchor[1] ? at + 1 : at;
    },
    get text() { return textOf(doc); },
    get seq() { return seq; },
    get replica() { return replica; },
    get pending() { return queue.length + (wanted ? 1 : 0); },
    get meta() { return { ...meta }; },
  };
}
