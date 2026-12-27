// Who meets whom: free passes, whoever leaves, whoever deleted their account, and the end.
import { type Decided, type Entrant, bracketOf, bracketSize, championOf } from '../lib/social-world/bracket';

const people = (n: number, out: number[] = []): Entrant[] => Array.from({ length: n }, (_, seed) => ({ userId: `p${seed}`, seed, inIt: !out.includes(seed) }));
const brief = (size: number, who: Entrant[], decided: Decided[] = []) => bracketOf(size, who, decided).map((p) => `${p.round}:${p.slot} ${p.a ?? '-'}/${p.b ?? '-'} ${p.state}${p.winner ? ` ${p.winner}` : ''}`);

it('has room for everybody and no more than twice as many places', () => {
  expect([2, 3, 4, 5, 8, 9, 16, 17].map(bracketSize)).toEqual([2, 4, 4, 8, 8, 16, 16, 32]);
});

it('everybody has one place, and the first two can meet only in the last round', () => {
  for (const size of [2, 4, 8, 16, 32]) {
    const first = bracketOf(size, people(size), []).filter((p) => p.round === 0);
    expect(new Set(first.flatMap((p) => [p.a, p.b])).size).toBe(size);
    const half = (id: string) => Math.floor(first.findIndex((p) => p.a === id || p.b === id) / (size / 4 || 1));
    if (size > 2) expect(half('p0')).not.toBe(half('p1'));
  }
});

it('with free places the first ones go on without playing', () => {
  expect(brief(4, people(3))).toEqual(['0:0 p0/- done p0', '0:1 p1/p2 ready', '1:0 p0/- waiting']);
  // Nobody has two free passes in a row while others play.
  for (const n of [3, 5, 6, 7, 9, 12, 17]) expect(bracketOf(bracketSize(n), people(n), []).filter((p) => p.round > 0 && p.state === 'done')).toEqual([]);
});

it('whoever wins goes on until one is left', () => {
  const won: Decided[] = [{ round: 0, slot: 0, winnerId: 'p3' }, { round: 0, slot: 1, winnerId: 'p1' }];
  expect(brief(4, people(4), won)).toEqual(['0:0 p0/p3 done p3', '0:1 p1/p2 done p1', '1:0 p3/p1 ready']);
  expect(championOf(bracketOf(4, people(4), won))).toBeUndefined();
  expect(championOf(bracketOf(4, people(4), [...won, { round: 1, slot: 0, winnerId: 'p1' }]))).toBe('p1');
});

it('whoever leaves loses what was not played yet, not what was won', () => {
  expect(brief(4, people(4, [0]))).toEqual(['0:0 p0/p3 done p3', '0:1 p1/p2 ready', '1:0 p3/- waiting']);
  const won: Decided[] = [{ round: 0, slot: 0, winnerId: 'p0' }, { round: 0, slot: 1, winnerId: 'p1' }];
  expect(brief(4, people(4, [0]), won).slice(1)).toEqual(['0:1 p1/p2 done p1', '1:0 p0/p1 done p1']);
  expect(championOf(bracketOf(4, people(4, [0]), won))).toBe('p1');
});

it('somebody whose account is gone leaves a free place', () => {
  expect(brief(4, people(4).slice(1))[0]).toBe('0:0 -/p3 done p3');
});

it('ends without a winner when nobody is left', () => {
  const none = bracketOf(4, people(4, [0, 1, 2, 3]), []);
  expect(none.map((p) => p.state)).toEqual(['empty', 'empty', 'empty']);
  expect(championOf(none)).toBeNull();
  expect(championOf([])).toBeUndefined();
});
