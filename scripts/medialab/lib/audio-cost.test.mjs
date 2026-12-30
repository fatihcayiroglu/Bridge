import assert from 'node:assert/strict';
import test from 'node:test';
import { chance, compare, eachSecond, heard, median } from './audio-cost.mjs';

const at = (t, more) => ({ t: t * 1000, concealed: 0, samples: t * 48_000, audioBytes: t * 5_000, lost: 0, packets: t * 50, probe: 0, ...more });

test('counts what was made up, the worst second and the bytes', () => {
  const got = heard([at(0), at(1), at(2, { concealed: 4_800, lost: 5, probe: 2_500 }), at(3, { concealed: 4_800, lost: 5, probe: 2_500 })]);
  assert.deepEqual(got, { seconds: 3, unusable: 0, concealedPct: 3.33, worstSecondPct: 10, badSeconds: 1, lostPct: 3.23, audioKbps: 40, probeKbps: 6.7 });
});

test('a second in which the stream was replaced, or nothing arrived to judge, is left out and counted', () => {
  const got = heard([at(5, { concealed: 100 }), { ...at(1), t: 6_000 }, { ...at(2), t: 7_000 }, { ...at(2), t: 8_000 }]);
  assert.equal(got.unusable, 2);
  assert.equal(got.seconds, 1);
});

test('says how often chance alone would do it', () => {
  assert.equal(chance([1, 2, 3, 4], [1, 2, 3, 4]), 1);
  assert.equal(chance([11, 12, 13, 14], [1, 2, 3, 4]), 0.029);
  assert.equal(chance([1, null], [1, 2]), null);
  assert.equal(median([4, 1, null, 3]), 3);
});

test('compares runs, and refuses a report of the other kind', () => {
  const report = (release, pct) => ({ measurements: { 'audio-cost.audiocost.windows': { value: [
    { profile: 'p', release, AtoB: { concealedPct: pct }, BtoA: { concealedPct: 0 } },
    { profile: 'p', release, AtoB: { concealedPct: pct + 2 }, BtoA: { concealedPct: 0 } },
  ] } } });
  const row = compare([report('on', 3)], [report('off', 1)]).find((r) => r.way === 'AtoB' && r.field === 'concealedPct');
  assert.deepEqual([row.on, row.off], [4, 2]);
  assert.throws(() => compare([report('off', 3)], [report('off', 1)]), /made otherwise/);
  assert.throws(() => compare([{}], [report('off', 1)]), /no audio-cost windows/);
});

test('every second of its own, and nothing where a stream was replaced', () => {
  const at = (concealed, samples) => ({ concealed, samples });
  assert.deepEqual(eachSecond([at(0, 0), at(0, 48_000), at(12_000, 96_000), at(0, 100)]), [0, 25, null]);
});
