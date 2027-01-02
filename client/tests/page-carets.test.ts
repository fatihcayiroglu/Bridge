// Where the others are writing in a page typed together (D10-04-05): a caret is told as the letter it follows, at most
// twice a second and only when it moved; the others are shown by their line and column wherever text comes in before
// them, a caret unheard of for half a minute fades, and leaving the page says so.
import { describe, expect, it } from 'vitest';
import { createLivePage, type Answer } from '../js/core/workspace/live-page.ts';
import { createCarets, CARET_FADES_MS } from '../js/core/workspace/page-carets.ts';
import { applyOp, docFromText, encodeDoc, textOf, type CrdtDoc, type CrdtOp } from '../js/core/workspace/page-crdt.ts';

/** A server that keeps the shared text and answers as the real one does. */
class Server {
  doc: CrdtDoc;
  seq = 0;
  log: Array<{ seq: number; replica: string; ops: CrdtOp[] }> = [];
  constructor(text: string) { this.doc = docFromText(text, 'bridge-server'); }
  async ask(method: string, path: string, body?: Record<string, unknown>): Promise<Answer> {
    const meta = { version: 1, title: 'Notes', tags: [] };
    if (method === 'GET' && path.endsWith('/live')) return { status: 200, body: { seq: this.seq, state: encodeDoc(this.doc), ...meta } };
    if (method === 'GET') {
      const since = Number(new URL(`http://x/${path}`).searchParams.get('since'));
      return { status: 200, body: { seq: this.seq, changes: this.log.filter((c) => c.seq > since), ...meta } };
    }
    const { replica, since, ops } = body as { replica: string; since: number; ops: CrdtOp[] };
    for (const op of ops) applyOp(this.doc, op);
    this.seq += 1;
    this.log.push({ seq: this.seq, replica, ops });
    return { status: 200, body: { seq: this.seq, missed: this.log.filter((c) => c.seq > since && c.seq < this.seq), ...meta } };
  }
}

function writer(server: Server, replica: string) {
  const page = createLivePage({
    pageId: 'p', replica, delay: 0, ask: (m, p, b) => server.ask(m, p, b as Record<string, unknown>),
    onText: () => undefined, onStatus: () => undefined, timers: { set: () => null, clear: () => undefined },
  });
  return page;
}

function clock() {
  let at = 1_000;
  const due: Array<{ fn: () => void; when: number }> = [];
  return {
    now: () => at,
    timers: { set: (fn: () => void, ms: number) => { const h = { fn, when: at + ms }; due.push(h); return h; }, clear: (h: unknown) => { due.splice(due.indexOf(h as never), 1); } },
    pass(ms: number) { at += ms; for (const h of [...due]) if (h.when <= at) { due.splice(due.indexOf(h), 1); h.fn(); } },
  };
}

describe('page carets', () => {
  it('tells where the caret is by the letter it follows, only when it moved, at most once per wait', async () => {
    const server = new Server('ab\ncd');
    const page = writer(server, 'annann');
    await page.start();
    const sent: unknown[] = [];
    const time = clock();
    const carets = createCarets({ live: page, send: (b) => sent.push(b), now: time.now, timers: time.timers });
    carets.moved(0);
    carets.moved(4);
    expect(sent).toEqual([]);
    time.pass(500);
    expect(sent).toEqual([{ replica: 'annann', at: page.anchorOf(4) }]);
    expect(page.anchorOf(4)).toEqual(['bridge-server', 4]);
    carets.moved(4);
    time.pass(500);
    expect(sent).toHaveLength(1);
    carets.moved(0);
    time.pass(500);
    expect(sent[1]).toEqual({ replica: 'annann', at: null });
    for (const bad of [null, -1, 1.5]) carets.moved(bad);
    time.pass(500);
    expect(sent).toHaveLength(2);
    carets.stop();
    expect(sent[2]).toEqual({ replica: 'annann', gone: true });
    carets.moved(3);
    time.pass(500);
    carets.stop();
    expect(sent).toHaveLength(3);
  });

  it('shows the others by line and column, keeps a caret with its letter as text comes before it, and lets it fade', async () => {
    const server = new Server('one\ntwo');
    const mine = writer(server, 'annann');
    const theirs = writer(server, 'bobbob');
    await mine.start();
    await theirs.start();
    const time = clock();
    const carets = createCarets({ live: mine, send: () => undefined, now: time.now, timers: time.timers });
    // Bob's caret is after the "w" of "two".
    carets.heard({ id: 'p', userId: 'bob', name: 'Bob', replica: 'bobbob', at: theirs.anchorOf(6) });
    expect(carets.others()).toEqual([{ replica: 'bobbob', userId: 'bob', name: 'Bob', line: 2, column: 3 }]);
    // Somebody writes a line above: Bob's caret goes down with its letter.
    theirs.edit('zero\none\ntwo');
    await theirs.flush();
    await mine.heard(server.seq);
    expect(mine.text).toBe('zero\none\ntwo');
    expect(carets.others()[0]).toMatchObject({ line: 3, column: 3 });
    // The letter is deleted: the caret stays where it was.
    theirs.edit('zero\none\nto');
    await theirs.flush();
    await mine.heard(server.seq);
    expect(carets.others()[0]).toMatchObject({ line: 3, column: 2 });
    // A letter this device has not heard of yet, my own replica, and what is not a caret are not shown.
    carets.heard({ id: 'p', userId: 'cem', name: 'Cem', replica: 'cemcem', at: ['cemcem', 99] });
    carets.heard({ id: 'p', userId: 'ann', name: 'Ann', replica: 'annann', at: null });
    for (const bad of [null, {}, { replica: 'x', userId: 'x', name: 'x', at: null }, { replica: 'dandan', userId: 'dan', name: 'Dan', at: 'x' },
      { replica: 'dandan', userId: 7, name: 'Dan', at: null }, { replica: 'dandan', userId: 'dan', name: 'Dan', at: ['x'] }]) carets.heard(bad);
    expect(carets.others().map(o => o.name)).toEqual(['Bob']);
    // Eve at the start, first in the list; Bob leaves; Eve fades.
    time.pass(CARET_FADES_MS - 1000);
    carets.heard({ id: 'p', userId: 'eve', name: 'Eve', replica: 'eveeve', at: null });
    expect(carets.others().map(o => [o.name, o.line, o.column])).toEqual([['Eve', 1, 1], ['Bob', 3, 2]]);
    carets.heard({ id: 'p', userId: 'bob', name: 'Bob', replica: 'bobbob', gone: true });
    expect(carets.others().map(o => o.name)).toEqual(['Eve']);
    time.pass(CARET_FADES_MS + 1);
    expect(carets.others()).toEqual([]);
    carets.stop();
    carets.heard({ id: 'p', userId: 'eve', name: 'Eve', replica: 'eveeve', at: null });
    expect(carets.others()).toEqual([]);
  });
});
