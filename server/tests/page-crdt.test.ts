// D10-11-11 / D10-12-11: the shared text of a page (server/lib/pageCrdt.ts).
import {
  CrdtError, MAX_CHARS, applyOp, compact, compareIds, decodeDoc, docFromText, emptyDoc, encodeDoc, idAt, localDelete,
  localInsert, opsToText, parseOp, parseOps, textOf, type CrdtDoc, type CrdtOp,
} from '../lib/pageCrdt';

const clone = (doc: CrdtDoc): CrdtDoc => ({ clock: doc.clock, runs: doc.runs.map((r) => ({ ...r })) });

/** A small random generator, so that a failure can be run again with its seed. */
function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

describe('the shared text of a page', () => {
  it('types, deletes and keeps one run for a session typing on', () => {
    const doc = emptyDoc();
    localInsert(doc, 'aaaa', 0, 'Hello');
    localInsert(doc, 'aaaa', 5, ' world');
    expect(textOf(doc)).toBe('Hello world');
    expect(doc.runs).toHaveLength(1);
    localDelete(doc, 0, 6);
    expect(textOf(doc)).toBe('world');
    localInsert(doc, 'aaaa', 0, 'The ');
    expect(textOf(doc)).toBe('The world');
    expect(idAt(doc, 0)).toEqual(['aaaa', doc.runs.find((r) => r.s === 'The ')!.c]);
    expect(idAt(doc, 99)).toBeNull();
    expect(idAt(doc, -1)).toBeNull();
    expect(localInsert(doc, 'aaaa', 0, '')).toBeNull();
    expect(localDelete(doc, 3, 0)).toEqual([]);
  });

  it('ends with the same text on every device, whatever order the edits come in', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = rng(seed);
      const base = docFromText('The quick brown fox', 'seed');
      const sessions = ['ann1', 'ben2', 'cem3'].map((r) => ({ r, doc: clone(base), ops: [] as CrdtOp[] }));
      for (const s of sessions) {
        for (let k = 0; k < 8; k += 1) {
          const len = textOf(s.doc).length;
          if (random() < 0.6 || len === 0) {
            const op = localInsert(s.doc, s.r, Math.floor(random() * (len + 1)), ['x', 'yy', ' z', 'ğü'][Math.floor(random() * 4)]!);
            if (op) s.ops.push(op);
          } else {
            const at = Math.floor(random() * len);
            s.ops.push(...localDelete(s.doc, at, Math.min(len - at, 1 + Math.floor(random() * 3))));
          }
        }
      }
      // Each device takes in the others' edits in its own order, its own first, each session's in the order typed.
      const results = sessions.map((s, i) => {
        const doc = clone(base);
        const order = [i, (i + 1) % 3, (i + 2) % 3];
        if (seed % 2) order.reverse();
        for (const j of order) for (const op of sessions[j]!.ops) applyOp(doc, op);
        return textOf(doc);
      });
      // Delivery can also interleave sessions at every operation, provided each one's order is kept.
      for (let order = 0; order < 5; order += 1) {
        const doc = clone(base);
        const offsets = sessions.map(() => 0);
        while (true) {
          const remaining = offsets.flatMap((from, i) => from < sessions[i]!.ops.length ? [i] : []);
          if (!remaining.length) break;
          const i = remaining[Math.floor(random() * remaining.length)]!;
          applyOp(doc, sessions[i]!.ops[offsets[i]!]!);
          offsets[i] = offsets[i]! + 1;
        }
        expect(decodeDoc(encodeDoc(doc))).toEqual(doc);
        expect(textOf(compact(doc))).toBe(textOf(doc));
        results.push(textOf(doc));
      }
      expect(new Set(results).size).toBe(1);
    }
  });

  it('takes an operation twice as once, and refuses one about characters it has not seen', () => {
    const doc = docFromText('abc', 'seed');
    const op = localInsert(clone(doc), 'ann1', 1, 'X')!;
    applyOp(doc, op);
    applyOp(doc, op);
    expect(textOf(doc)).toBe('aXbc');
    expect(() => applyOp(doc, { t: 'ins', r: 'ann1', c: 50, o: ['nobody', 9], s: 'q' })).toThrow(CrdtError);
    expect(() => applyOp(doc, { t: 'del', r: 'nobody', c: 1, n: 1 })).toThrow('unknown_char');
    applyOp(doc, { t: 'ins', r: 'ann1', c: 60, o: null, s: '' });
    expect(textOf(doc)).toBe('aXbc');
  });

  it('rejects colliding character ranges without changing the document', () => {
    const doc = docFromText('abc', 'seed');
    const inserted = { t: 'ins', r: 'ann1', c: 4, o: ['seed', 1], s: 'XY' } as CrdtOp;
    applyOp(doc, inserted);
    // A later insertion splits the run, and a later deletion marks one of its characters.
    localInsert(doc, 'ben2', 2, '!');
    localDelete(doc, 1, 1);
    const before = encodeDoc(doc);
    applyOp(doc, inserted);
    expect(encodeDoc(doc)).toBe(before);
    for (const op of [
      { t: 'ins', r: 'ann1', c: 4, o: null, s: 'ZZ' },
      { t: 'ins', r: 'ann1', c: 3, o: null, s: 'aX' },
      { t: 'ins', r: 'ann1', c: 5, o: null, s: 'YZ' },
    ] as CrdtOp[]) {
      expect(() => applyOp(doc, op)).toThrow('bad_op');
      expect(encodeDoc(doc)).toBe(before);
    }
  });

  it('rejects an unknown tail of a deletion without deleting its known prefix', () => {
    const doc = docFromText('abc', 'seed');
    const before = encodeDoc(doc);
    expect(() => applyOp(doc, { t: 'del', r: 'seed', c: 2, n: 3 })).toThrow('unknown_char');
    expect(encodeDoc(doc)).toBe(before);
    expect(() => applyOp(doc, { t: 'ins', r: 'ann1', c: 2, o: ['seed', 3], s: 'a' })).toThrow('bad_op');
    expect(() => applyOp(doc, { t: 'ins', r: 'ann1', c: MAX_CHARS + 4, o: null, s: 'a' })).toThrow('bad_op');
    expect(encodeDoc(doc)).toBe(before);
  });

  it('rejects unsafe counter ends and corrupt persisted character identities', () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(parseOp({ t: 'ins', r: 'ann1', c: max - 1, o: null, s: 'ab' })).toBeNull();
    expect(parseOp({ t: 'del', r: 'ann1', c: max, n: 2 })).toBeNull();
    expect(parseOp({ t: 'ins', r: 'ann1', c: 3, o: ['seed', 3], s: 'a' })).toBeNull();
    for (const raw of [
      { v: 1, clock: 3, sessions: ['seed'], runs: [[0, 1, 'ab'], [0, 2, 'bc']] },
      { v: 1, clock: 1, sessions: ['seed'], runs: [[0, 1, 'ab']] },
      { v: 1, clock: max, sessions: ['seed'], runs: [[0, max, 'x']] },
      { v: 1, clock: 2, sessions: ['seed', 'seed'], runs: [[0, 1, 'a'], [1, 1, 'b']] },
    ]) expect(decodeDoc(JSON.stringify(raw))).toBeNull();
  });

  it('orders two insertions at one place by their ids, the later first', () => {
    const doc = docFromText('ab', 'seed');
    const a = { t: 'ins', r: 'ann1', c: 5, o: ['seed', 1], s: 'A' } as CrdtOp;
    const b = { t: 'ins', r: 'ben2', c: 5, o: ['seed', 1], s: 'B' } as CrdtOp;
    const one = clone(doc); applyOp(one, a); applyOp(one, b);
    const two = clone(doc); applyOp(two, b); applyOp(two, a);
    expect(textOf(one)).toBe(textOf(two));
    expect(textOf(one)).toBe('aBAb');
    expect(compareIds('a', 1, 'b', 1)).toBeLessThan(0);
    expect(compareIds('b', 1, 'a', 1)).toBeGreaterThan(0);
    expect(compareIds('a', 2, 'a', 2)).toBe(0);
  });

  it('becomes the text it is told to, by the changed middle only', () => {
    const doc = docFromText('Meeting on Monday at 10', 'seed');
    const ops = opsToText(doc, 'ann1', 'Meeting on Tuesday at 11');
    expect(textOf(doc)).toBe('Meeting on Tuesday at 11');
    expect(ops.map((o) => o.t)).toEqual(['del', 'ins']);
    const other = docFromText('Meeting on Monday at 10', 'seed');
    for (const op of ops) applyOp(other, op);
    expect(textOf(other)).toBe('Meeting on Tuesday at 11');
    expect(opsToText(doc, 'ann1', 'Meeting on Tuesday at 11')).toEqual([]);
    const long = emptyDoc();
    const parts = opsToText(long, 'ann1', 'x'.repeat(45_000));
    expect(parts.length).toBe(3);
    expect(textOf(long).length).toBe(45_000);
  });

  it('is compacted without the deleted characters and keeps its text and clock', () => {
    const doc = docFromText('hello world', 'seed');
    localDelete(doc, 5, 6);
    localInsert(doc, 'ann1', 5, '!');
    const small = compact(doc);
    expect(textOf(small)).toBe('hello!');
    expect(small.runs.every((r) => !r.d)).toBe(true);
    expect(small.clock).toBe(doc.clock);
    const joined = compact({ clock: 4, runs: [{ r: 'seed', c: 1, s: 'ab', d: false }, { r: 'seed', c: 3, s: 'cd', d: false }] });
    expect(joined.runs).toEqual([{ r: 'seed', c: 1, s: 'abcd', d: false }]);
  });

  it('refuses a text past its size', () => {
    const doc = docFromText('x'.repeat(MAX_CHARS - 1), 'seed');
    expect(() => applyOp(doc, { t: 'ins', r: 'ann1', c: MAX_CHARS + 5, o: null, s: 'ab' })).toThrow('too_big');
  });

  it('checks every operation that comes from outside', () => {
    expect(parseOp({ t: 'ins', r: 'ann1', c: 3, o: null, s: 'hi' })).toEqual({ t: 'ins', r: 'ann1', c: 3, o: null, s: 'hi' });
    expect(parseOp({ t: 'ins', r: 'ann1', c: 3, o: ['seed', 2], s: 'hi' })).toEqual({ t: 'ins', r: 'ann1', c: 3, o: ['seed', 2], s: 'hi' });
    expect(parseOp({ t: 'del', r: 'ann1', c: 3, n: 2 })).toEqual({ t: 'del', r: 'ann1', c: 3, n: 2 });
    for (const bad of [null, 'x', { t: 'ins', r: 'a', c: 3, o: null, s: 'hi' }, { t: 'ins', r: 'ann1', c: 0, o: null, s: 'hi' },
      { t: 'ins', r: 'ann1', c: 3, o: null, s: '' }, { t: 'ins', r: 'ann1', c: 3, o: null, s: 'a\u0000' }, { t: 'ins', r: 'ann1', c: 3, o: ['seed'], s: 'a' },
      { t: 'ins', r: 'ann1', c: 3, o: ['bad id!', 1], s: 'a' }, { t: 'ins', r: 'ann1', c: 3, o: ['seed', 0], s: 'a' }, { t: 'ins', r: 'ann1', c: 3, o: null, s: 'x'.repeat(20_001) },
      { t: 'del', r: 'ann1', c: 3, n: 0 }, { t: 'del', r: 'ann1', c: 3, n: MAX_CHARS + 1 }, { t: 'move', r: 'ann1', c: 3 }, { t: 'ins', r: 7, c: 1 }]) {
      expect(parseOp(bad)).toBeNull();
    }
    expect(parseOps([{ t: 'del', r: 'ann1', c: 3, n: 2 }])).toHaveLength(1);
    expect(parseOps([])).toBeNull();
    expect(parseOps('x')).toBeNull();
    expect(parseOps([{ t: 'del', r: 'ann1', c: 3, n: 2 }, { t: 'bad' }])).toBeNull();
    expect(parseOps(new Array(3).fill({ t: 'del', r: 'ann1', c: 3, n: 2 }), 2)).toBeNull();
  });

  it('is kept in a compact form and read back the same', () => {
    const doc = docFromText('abc', 'seed');
    localInsert(doc, 'ann1', 1, 'XY');
    localDelete(doc, 0, 1);
    const back = decodeDoc(encodeDoc(doc))!;
    expect(back).toEqual(doc);
    expect(JSON.parse(encodeDoc(doc)).sessions).toEqual(['seed', 'ann1']);
    for (const bad of ['{', '{"v":2}', '{"v":1,"clock":-1,"sessions":[],"runs":[]}', '{"v":1,"clock":0,"sessions":["!"],"runs":[]}',
      '{"v":1,"clock":0,"sessions":["seed"],"runs":[[1,1,"a"]]}', '{"v":1,"clock":0,"sessions":["seed"],"runs":[[0,0,"a"]]}',
      '{"v":1,"clock":0,"sessions":["seed"],"runs":[[0,1,""]]}', '{"v":1,"clock":0,"sessions":["seed"],"runs":["x"]}',
      `{"v":1,"clock":0,"sessions":["seed"],"runs":[[0,1,"${'x'.repeat(MAX_CHARS + 1)}"]]}`]) {
      expect(decodeDoc(bad)).toBeNull();
    }
    expect(textOf(docFromText('', 'seed'))).toBe('');
  });
});
