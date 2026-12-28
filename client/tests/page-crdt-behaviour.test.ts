// D10-11-11 / D10-12-11: the shared text of a page, the copy that runs in the browser
// (client/js/core/workspace/page-crdt.ts). The same cases as server/tests/page-crdt.test.ts, run on this copy, so that
// both halves are checked by behaviour and not only by being the same text (page-crdt-mirror.test.ts).
import { describe, expect, it } from 'vitest';
import {
  CrdtError, MAX_CHARS, applyOp, compact, compareIds, decodeDoc, docFromText, emptyDoc, encodeDoc, idAt, indexOfId, localDelete,
  localInsert, opsToText, parseOp, parseOps, textOf, type CrdtDoc, type CrdtOp,
} from '../js/core/workspace/page-crdt.ts';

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

  it('finds where a character stands now, deleted or not (the caret after a reload)', () => {
    const doc = emptyDoc();
    localInsert(doc, 'aaaa', 0, 'Hello');
    localInsert(doc, 'bbbb', 5, ' world');
    const w = idAt(doc, 6)!;
    expect(indexOfId(doc, w)).toBe(6);
    localDelete(doc, 0, 2);
    expect(indexOfId(doc, w)).toBe(4);
    const h = ['aaaa', doc.runs[0]!.c] as [string, number];
    expect(indexOfId(doc, h)).toBe(0); // deleted: where it stood
    expect(indexOfId(doc, ['zzzz', 1])).toBe(-1);
  });
});
