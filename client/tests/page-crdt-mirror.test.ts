// The web's copy of the shared text of a page is the server's, line for line (D10-11-11): both must agree on every change.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyOp, docFromText, encodeDoc, decodeDoc, indexOfId, idAt, localDelete, localInsert, opsToText, textOf } from '../js/core/workspace/page-crdt.ts';

const between = (path: string): string => {
  const text = readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
  const start = text.indexOf('// MIRROR-START');
  const end = text.indexOf('// MIRROR-END');
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
};

describe('page-crdt mirror', () => {
  it('is the same code as the server’s', () => {
    expect(between('../js/core/workspace/page-crdt.ts')).toBe(between('../../server/lib/pageCrdt.ts'));
  });

  it('works in the browser’s copy too: two people type at once and see the same text', () => {
    const a = docFromText('Hello', 'srv1');
    const b = decodeDoc(encodeDoc(a))!;
    const fromA = opsToText(a, 'aaaa', 'Hello world');
    const fromB = opsToText(b, 'bbbb', 'Hi, Hello');
    for (const op of fromB) applyOp(a, op);
    for (const op of fromA) applyOp(b, op);
    expect(textOf(a)).toBe(textOf(b));
    expect(textOf(a)).toContain('world');
    expect(textOf(a)).toContain('Hi, ');
  });

  it('knows where a letter is after others typed before it, and after it was deleted', () => {
    const doc = docFromText('abc', 'srv1');
    const c = idAt(doc, 2)!;
    expect(indexOfId(doc, c)).toBe(2);
    localInsert(doc, 'xxxx', 0, 'zz');
    expect(indexOfId(doc, c)).toBe(4);
    expect(localDelete(doc, 4, 1)).toHaveLength(1);
    // Deleted: where it was, which is where a caret after it now stands, less one.
    expect(indexOfId(doc, c)).toBe(4);
    expect(indexOfId(doc, ['nobody', 1])).toBe(-1);
  });
});
