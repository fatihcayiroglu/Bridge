// Typing together in a page (D10-11-11, D10-12-11): what each device sends, what it takes in, and what it does when the
// server says no, has thrown changes away or cannot be reached. The server here is a small one with the same rules.
import { describe, expect, it, vi } from 'vitest';
import { createLivePage, newReplica, rebase, type Answer, type LiveMeta, type LiveStatus } from '../js/core/workspace/live-page.ts';
import { applyOp, compact, docFromText, encodeDoc, localDelete, localInsert, textOf, type CrdtDoc, type CrdtOp } from '../js/core/workspace/page-crdt.ts';

class Server {
  doc: CrdtDoc;
  seq = 0;
  compacted = 0;
  version = 1;
  title = 'Notes';
  tags: string[] = [];
  log: Array<{ seq: number; replica: string; ops: CrdtOp[] }> = [];
  down = false;
  refuse: ((text: string) => boolean) | null = null;
  limit = 1000;
  posts: Array<Record<string, unknown>> = [];
  hold: Promise<void> | null = null;
  constructor(text: string) { this.doc = docFromText(text, 'bridge-server'); }
  meta() { return { version: this.version, title: this.title, tags: this.tags }; }
  compact() { this.compacted = this.seq; this.log = []; }
  async ask(method: string, path: string, body?: Record<string, unknown>): Promise<Answer> {
    if (this.hold) await this.hold;
    if (this.down) return { status: 0, body: {} };
    if (method === 'GET' && path.endsWith('/live')) return { status: 200, body: { seq: this.seq, state: encodeDoc(this.doc), ...this.meta() } };
    if (method === 'GET') {
      const since = Number(new URL(`http://x/${path}`).searchParams.get('since'));
      if (since < this.compacted || since > this.seq) return { status: 409, body: { code: 'RESYNC' } };
      return { status: 200, body: { seq: this.seq, changes: this.log.filter((c) => c.seq > since), ...this.meta() } };
    }
    this.posts.push(body!);
    const { replica, since, ops, title, tags } = body as { replica: string; since: number; ops: CrdtOp[]; title?: string; tags?: string[] };
    if (since < this.compacted || since > this.seq) return { status: 409, body: { code: 'RESYNC' } };
    const next: CrdtDoc = JSON.parse(JSON.stringify(this.doc));
    for (const op of ops) applyOp(next, op);
    if (textOf(next).length > this.limit) return { status: 413, body: { code: 'TOO_LONG' } };
    if (this.refuse?.(textOf(next))) return { status: 422, body: { code: 'AUTOMOD_BLOCKED' } };
    if (title === 'Taken') return { status: 409, body: { code: 'TITLE_TAKEN' } };
    this.doc = next;
    this.seq += 1;
    this.version += 1;
    if (title !== undefined) this.title = title;
    if (tags !== undefined) this.tags = tags;
    this.log.push({ seq: this.seq, replica, ops });
    return { status: 200, body: { seq: this.seq, missed: this.log.filter((c) => c.seq > since && c.seq < this.seq), ...this.meta() } };
  }
}

function device(server: Server, replica: string) {
  const seen: { text: string; caret: number | null; statuses: LiveStatus[]; meta: LiveMeta | null } = { text: '', caret: null, statuses: [], meta: null };
  const page = createLivePage({
    pageId: 'p/1', replica, delay: 0,
    ask: (method, path, body) => server.ask(method, path, body as Record<string, unknown>),
    onText: (text, caret) => { seen.text = text; seen.caret = caret; },
    onStatus: (status) => { seen.statuses.push(status); },
    onMeta: (meta) => { seen.meta = meta; },
    timers: { set: () => null, clear: () => undefined },
  });
  return { page, seen };
}

describe('live page', () => {
  it('names a session with letters only, never the person', () => {
    const one = newReplica();
    expect(one).toMatch(/^[A-Za-z0-9_-]{4,32}$/);
    expect(newReplica()).not.toBe(one);
  });

  it('two people typing at once see the same text, and the caret stays next to its letter', async () => {
    const server = new Server('Shopping list');
    const ann = device(server, 'annann');
    const ben = device(server, 'benben');
    expect(await ann.page.start()).toBe(true);
    expect(await ben.page.start()).toBe(true);
    expect(ann.seen.text).toBe('Shopping list');
    ann.page.edit('Shopping list: milk', 19);
    ben.page.edit('Our Shopping list', 4);
    await ann.page.flush();
    // Ben's own change goes out after Ann's: the answer brings Ann's along, and both agree.
    await ben.page.flush();
    expect(textOf(server.doc)).toBe('Our Shopping list: milk');
    expect(ben.page.text).toBe('Our Shopping list: milk');
    await ann.page.heard(server.seq);
    expect(ann.page.text).toBe('Our Shopping list: milk');
    // Ann's caret was after "milk": four letters came before it, so it moved by four.
    expect(ann.seen.caret).toBe(23);
    expect(ann.seen.statuses).toContain('saved');
    // Nobody's own change comes back to them twice.
    await ben.page.heard(server.seq + 1);
    expect(ben.page.text).toBe('Our Shopping list: milk');
  });

  it('what is typed before the shared text is there counts for nothing, and sends nothing', async () => {
    const server = new Server('abc');
    const one = device(server, 'oneone');
    one.page.edit('xyz');
    await one.page.flush();
    expect(server.posts).toHaveLength(0);
    await one.page.start();
    expect(one.page.pending).toBe(0);
  });

  it('sends a long change in batches, in order, and the title and tags with the last one', async () => {
    const server = new Server('');
    server.limit = 100_000;
    const one = device(server, 'oneone');
    await one.page.start();
    let text = '';
    for (let i = 0; i < 250; i += 1) { text = `${text}${i % 10}`; one.page.edit(text); }
    one.page.retitle('Numbers', ['math']);
    expect(one.page.pending).toBe(251);
    await one.page.flush(); await one.page.flush();
    expect(server.posts).toHaveLength(2);
    expect(server.posts[0]!.title).toBeUndefined();
    expect(server.posts[1]).toMatchObject({ title: 'Numbers', tags: ['math'] });
    expect(textOf(server.doc)).toBe(text);
    expect(one.seen.meta).toMatchObject({ title: 'Numbers', tags: ['math'] });
    // A title alone goes with no change of the text.
    one.page.retitle('Digits');
    await one.page.flush();
    expect(server.posts[2]).toMatchObject({ ops: [], title: 'Digits' });
    expect(one.page.pending).toBe(0);
  });

  it('what somebody else named the page shows, but not over a title one is still sending', async () => {
    const server = new Server('a');
    const ann = device(server, 'annann');
    const ben = device(server, 'benben');
    await ann.page.start(); await ben.page.start();
    ben.page.retitle('From Ben');
    await ben.page.flush();
    ann.page.retitle('From Ann');
    await ann.page.heard(server.seq);
    expect(ann.seen.meta?.title).toBe('From Ann');
    await ann.page.flush();
    expect(server.title).toBe('From Ann');
  });

  it('without a connection it keeps everything and sends it once there is one', async () => {
    const server = new Server('a');
    const set = vi.fn();
    const one = createLivePage({
      pageId: 'p/1', replica: 'oneone', delay: 0,
      ask: (m, p, b) => server.ask(m, p, b as Record<string, unknown>), onText: () => undefined, onStatus: () => undefined,
      timers: { set, clear: () => undefined },
    });
    await one.start();
    server.down = true;
    one.edit('ab');
    await one.flush();
    expect(one.pending).toBe(1);
    // Asked again later, and later still.
    const waits = set.mock.calls.map((call) => call[1] as number);
    expect(waits.at(-1)).toBeGreaterThan(500);
    server.down = false;
    await one.flush();
    expect(textOf(server.doc)).toBe('ab');
    expect(one.pending).toBe(0);
  });

  it('when the server threw the changes away it loads the text again and puts back what was typed', async () => {
    const server = new Server('base');
    const ann = device(server, 'annann');
    const ben = device(server, 'benben');
    await ann.page.start(); await ben.page.start();
    ben.page.edit('base and more');
    await ben.page.flush();
    server.compact();
    ann.page.edit('my base');
    await ann.page.flush();
    await ann.page.flush();
    expect(textOf(server.doc)).toBe('my base and more');
    expect(ann.page.text).toBe('my base and more');
    // Hearing of a change it can no longer be told about: it loads the text again.
    ben.page.edit('base and more!');
    await ben.page.flush();
    server.compact();
    await ann.page.heard(server.seq);
    expect(ann.page.text).toBe('my base and more!');
  });

  it('refused words go away, the person is told, and the text is what the server has', async () => {
    const server = new Server('fine');
    server.refuse = (text) => text.includes('bad');
    const one = device(server, 'oneone');
    await one.page.start();
    one.page.edit('fine bad');
    await one.page.flush();
    expect(one.seen.statuses.at(-1)).toBe('refused');
    expect(one.seen.text).toBe('fine');
    expect(one.page.pending).toBe(0);
    server.limit = 6;
    one.page.edit('fine and long');
    await one.page.flush();
    expect(one.seen.statuses.at(-1)).toBe('too_long');
    expect(one.page.text).toBe('fine');
  });

  it('a title that is taken is not kept, but the words typed with it are', async () => {
    const server = new Server('x');
    const one = device(server, 'oneone');
    await one.page.start();
    one.page.edit('xy');
    one.page.retitle('Taken');
    await one.page.flush();
    expect(one.seen.statuses.at(-1)).toBe('title_taken');
    expect(one.seen.meta?.title).toBe('Notes');
    await one.page.flush();
    expect(textOf(server.doc)).toBe('xy');
    expect(server.title).toBe('Notes');
  });

  it('a page that is gone or may no longer be read says so', async () => {
    const one = createLivePage({
      pageId: 'p', replica: 'oneone', ask: async () => ({ status: 404, body: {} }), onText: () => undefined,
      onStatus: (s) => statuses.push(s), timers: { set: () => null, clear: () => undefined },
    });
    const statuses: LiveStatus[] = [];
    expect(await one.start()).toBe(false);
    expect(statuses.at(-1)).toBe('gone');
    const broken = createLivePage({
      pageId: 'p', replica: 'oneone', ask: async () => ({ status: 200, body: { seq: 1, state: 'not a document' } }), onText: () => undefined,
      onStatus: (s) => statuses.push(s), timers: { set: () => null, clear: () => undefined },
    });
    expect(await broken.start()).toBe(false);
    expect(statuses.at(-1)).toBe('error');
  });

  it('a session name is made even without a random source, and a server that says little keeps what was known', async () => {
    const crypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    try { expect(newReplica()).toMatch(/^[A-Za-z0-9_-]{4,32}$/); } finally { Object.defineProperty(globalThis, 'crypto', { configurable: true, value: crypto }); }
    const metas: LiveMeta[] = [];
    let body: Record<string, unknown> = { seq: 0, state: encodeDoc(docFromText('a', 'bridge-server')), version: 3, title: 'Notes', tags: ['x'] };
    // No session name and no timers given: the page makes its own and uses the real clock.
    const one = createLivePage({
      pageId: 'p/1', delay: 0, ask: async () => ({ status: 200, body }), onText: () => undefined, onStatus: () => undefined,
      onMeta: (m) => metas.push(m),
    });
    expect(one.replica).toMatch(/^[A-Za-z0-9_-]{4,32}$/);
    expect(await one.start()).toBe(true);
    expect(metas.at(-1)).toEqual({ version: 3, title: 'Notes', tags: ['x'] });
    // A later answer without a version, a title or tags that are lists changes nothing that was known.
    body = { seq: 1, changes: [{ replica: 'other', ops: 'not a list' }, 'nothing'], version: 'x', title: 5, tags: 'y' };
    await one.heard(1);
    expect(metas).toHaveLength(1);
    body = { seq: 2, changes: 'nothing', version: 4, tags: ['x', 7, 'z'] };
    await one.heard(2);
    expect(metas.at(-1)).toEqual({ version: 4, title: 'Notes', tags: ['x', 'z'] });
    one.stop();
  });

  it('putting waiting changes back on a reloaded text: deletes of letters the server no longer has are left out', () => {
    const local = docFromText('abc', 'aaaa');
    const loaded = docFromText('abc', 'aaaa');
    localInsert(local, 'mine', 3, 'X');
    const delMine = localDelete(local, 3, 1);
    const delServer = localDelete(local, 0, 1);
    // The server's text never had the letter this device typed, so its delete goes; the delete of a letter the server
    // has stays; an insert after a letter the server never had lands at the start.
    const kept = rebase(local, loaded, [...delMine, ...delServer, { t: 'ins', r: 'mine', c: 9, o: ['ghost', 1], s: 'Y' } as CrdtOp]);
    expect(kept.filter((op) => op.t === 'del')).toHaveLength(1);
    expect(textOf(loaded)).toBe('Ybc');
  });

  it('a page that goes away or may no longer be read while it is open says so, on sending and on hearing', async () => {
    const server = new Server('a');
    const statuses: LiveStatus[] = [];
    let after: Answer | null = null;
    const one = createLivePage({
      pageId: 'p/1', replica: 'oneone', delay: 0,
      ask: (m, p, b) => (after ? Promise.resolve(after) : server.ask(m, p, b as Record<string, unknown>)),
      onText: () => undefined, onStatus: (st) => statuses.push(st), timers: { set: () => null, clear: () => undefined },
    });
    expect(await one.start()).toBe(true);
    after = { status: 403, body: {} };
    one.edit('ab');
    await one.flush();
    expect(statuses.at(-1)).toBe('gone');
    statuses.length = 0;
    after = { status: 404, body: {} };
    await one.heard(5);
    expect(statuses).toEqual(['gone']);
    // Anything else the server says that is none of these is an error, and the words stay waiting.
    after = { status: 400, body: { code: 'BAD' } };
    await one.flush();
    expect(statuses.at(-1)).toBe('error');
    expect(one.pending).toBeGreaterThan(0);
    // A stopped page says nothing more and asks nothing.
    one.stop();
    statuses.length = 0;
    await one.heard(9);
    await one.flush();
    expect(statuses).toEqual([]);
  });

  it('a page whose live text cannot be read without a connection says it is offline, and a resync after that saves', async () => {
    const server = new Server('a');
    server.down = true;
    const statuses: LiveStatus[] = [];
    const one = createLivePage({
      pageId: 'p/1', replica: 'oneone', delay: 0,
      ask: (m, p, b) => server.ask(m, p, b as Record<string, unknown>),
      onText: () => undefined, onStatus: (st) => statuses.push(st), timers: { set: () => null, clear: () => undefined },
    });
    expect(await one.start()).toBe(false);
    expect(statuses.at(-1)).toBe('offline');
    server.down = false;
    expect(await one.start()).toBe(true);
    // The server threw its log away: a batch that is answered with RESYNC loads the text again.
    one.edit('ab');
    server.compact();
    server.seq += 1;
    server.compacted = server.seq;
    await one.flush();
    await one.flush();
    expect(textOf(server.doc)).toBe('ab');
    expect(statuses.at(-1)).toBe('saved');
  });

  it('hearing of a change while a batch is on its way asks once the answer is in, and a stopped page asks nothing', async () => {
    const server = new Server('a');
    const ann = device(server, 'annann');
    const ben = device(server, 'benben');
    await ann.page.start(); await ben.page.start();
    let open!: () => void;
    server.hold = new Promise((resolve) => { open = resolve; });
    ann.page.edit('ab');
    const going = ann.page.flush();
    await ann.page.heard(5);
    server.hold = null; open();
    await going;
    ben.page.edit('ba');
    await ben.page.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ann.page.seq).toBeGreaterThanOrEqual(1);
    ann.page.stop();
    const before = server.posts.length;
    ann.page.edit('abc');
    await ann.page.flush();
    await ann.page.heard(99);
    expect(server.posts.length).toBe(before);
  });

  it('Done while a batch is on its way waits for it and sends what was typed since, so nothing is left behind', async () => {
    const server = new Server('a');
    const ann = device(server, 'annann');
    await ann.page.start();
    let open!: () => void;
    server.hold = new Promise((resolve) => { open = resolve; });
    ann.page.edit('ab');
    const typing = ann.page.flush();
    // Typed while the first batch is still on its way, then Done.
    ann.page.edit('abcd');
    const done = ann.page.flush();
    server.hold = null; open();
    await done;
    await typing;
    expect(ann.page.pending).toBe(0);
    expect(textOf(server.doc)).toBe('abcd');
    expect(server.posts).toHaveLength(2);
    expect(ann.seen.statuses.at(-1)).toBe('saved');
  });

  it('Done without a connection answers with what is still waiting, and the status says it is offline', async () => {
    const server = new Server('a');
    const ann = device(server, 'annann');
    await ann.page.start();
    server.down = true;
    ann.page.edit('ab');
    await ann.page.flush();
    expect(ann.page.pending).toBeGreaterThan(0);
    expect(ann.seen.statuses.at(-1)).toBe('offline');
    server.down = false;
    await ann.page.flush();
    expect(ann.page.pending).toBe(0);
    expect(textOf(server.doc)).toBe('ab');
  });

  it('what was typed next to a letter somebody else deleted, after the server cleared it out, stays where it was', () => {
    const server = docFromText('abcd', 'bridge-server');
    const mine: CrdtDoc = JSON.parse(JSON.stringify(server));
    const typed = [localInsert(mine, 'mine', 2, 'X')!, ...localDelete(mine, 3, 1)];
    expect(textOf(mine)).toBe('abXd');
    // Meanwhile on the server: "b" and "c" are deleted, and deleted letters are cleared out.
    localDelete(server, 1, 2);
    const loaded = compact(server);
    const sent = rebase(mine, loaded, typed);
    // The X goes after "a", the nearest letter before it that is still there; "c" was deleted already.
    expect(textOf(loaded)).toBe('aXd');
    expect(sent.some((op) => op.t === 'ins')).toBe(true);
    const insert = sent.find((op) => op.t === 'ins') as Extract<CrdtOp, { t: 'ins' }>;
    expect(insert.o).toEqual(['bridge-server', 1]);
    expect(sent.filter((op) => op.t === 'del')).toHaveLength(0);
  });
});
