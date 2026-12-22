// P10 explainable discovery ranking. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). These tests pin the scoring rules;
// they are not a ranking-quality measurement.
import {
  DEFAULT_DISCOVERY_WEIGHTS,
  DISCOVERY_RANKING_VERSION,
  rankDiscoveryCandidates,
  type DiscoveryCandidate,
} from '../lib/discoveryRanking';

function candidate(id: string, overrides: Partial<DiscoveryCandidate> = {}): DiscoveryCandidate {
  return { id, name: id, description: '', tags: [], listed: true, safetyHold: false, memberCount: 100, onlineCount: 0, ...overrides };
}

const signal = (ranking: ReturnType<typeof rankDiscoveryCandidates>, id: string, name: string) =>
  ranking.ranked.find((item) => item.id === id)?.signals.find((item) => item.name === name);

describe('rankDiscoveryCandidates: exclusions', () => {
  it('excludes unlisted, held, empty and (with a query) non-matching communities, with the reason', () => {
    const ranking = rankDiscoveryCandidates([
      candidate('listed'),
      candidate('private', { listed: false }),
      candidate('held', { safetyHold: true }),
      candidate('empty', { memberCount: 0 }),
      candidate('nan', { memberCount: Number.NaN }),
      candidate('other'),
    ], { query: 'listed' });
    expect(ranking.version).toBe(DISCOVERY_RANKING_VERSION);
    expect(ranking.ranked.map((item) => item.id)).toEqual(['listed']);
    expect(ranking.excluded).toEqual([
      { id: 'private', reason: 'not_listed' },
      { id: 'held', reason: 'safety_hold' },
      { id: 'empty', reason: 'no_members' },
      { id: 'nan', reason: 'no_members' },
      { id: 'other', reason: 'no_query_match' },
    ]);
  });

  it('fails closed on a missing opt-in or hold flag', () => {
    const missingListed = { ...candidate('a'), listed: undefined } as unknown as DiscoveryCandidate;
    const missingHold = { ...candidate('b'), safetyHold: undefined } as unknown as DiscoveryCandidate;
    expect(rankDiscoveryCandidates([missingListed, missingHold]).excluded).toEqual([
      { id: 'a', reason: 'not_listed' },
      { id: 'b', reason: 'safety_hold' },
    ]);
  });

  it('a private community is excluded even when it matches the query exactly', () => {
    const ranking = rankDiscoveryCandidates([candidate('secret', { listed: false })], { query: 'secret' });
    expect(ranking.ranked).toEqual([]);
  });
});

describe('rankDiscoveryCandidates: explanation', () => {
  it('every score is the sum of its named contributions', () => {
    const ranking = rankDiscoveryCandidates(
      [candidate('chess club', { tags: ['chess', 'games'], memberCount: 500, onlineCount: 100 })],
      { query: 'chess', interests: ['chess', 'music'] },
    );
    const [entry] = ranking.ranked;
    expect(entry?.signals.map((item) => item.name)).toEqual(['queryMatch', 'sharedInterests', 'size', 'activity']);
    for (const item of entry?.signals ?? []) {
      expect(item.weight).toBe(DEFAULT_DISCOVERY_WEIGHTS[item.name]);
      expect(item.contribution).toBeCloseTo(item.value * item.weight, 12);
      expect(item.value).toBeGreaterThanOrEqual(0);
      expect(item.value).toBeLessThanOrEqual(1);
    }
    expect(entry?.score).toBeCloseTo((entry?.signals ?? []).reduce((sum, item) => sum + item.contribution, 0), 12);
  });

  it('grades query matches: exact name > prefix > contains > exact tag > description or partial tag', () => {
    const ranking = rankDiscoveryCandidates([
      candidate('e', { name: 'Other', description: 'we play chess' }),
      candidate('d', { name: 'Other', tags: ['Chess'] }),
      candidate('c', { name: 'the chess place' }),
      candidate('b', { name: 'Chess Club' }),
      candidate('a', { name: ' CHESS ' }),
      candidate('f', { name: 'Other', tags: ['chessboxing'] }),
    ], { query: '  Chess ' });
    expect(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => signal(ranking, id, 'queryMatch')?.value)).toEqual([1, 0.8, 0.6, 0.5, 0.3, 0.3]);
    expect(ranking.ranked.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('shared interests are the matched fraction of what the viewer chose to share', () => {
    const club = candidate('club', { tags: ['Chess', 'games'] });
    expect(signal(rankDiscoveryCandidates([club], { interests: ['chess', 'music'] }), 'club', 'sharedInterests')?.value).toBe(0.5);
    expect(signal(rankDiscoveryCandidates([club], { interests: ['chess', ' CHESS ', ''] }), 'club', 'sharedInterests')?.value).toBe(1);
    expect(signal(rankDiscoveryCandidates([club], { interests: [] }), 'club', 'sharedInterests')?.value).toBe(0);
    expect(signal(rankDiscoveryCandidates([club]), 'club', 'sharedInterests')?.value).toBe(0);
  });
});

describe('rankDiscoveryCandidates: manipulation resistance', () => {
  it('size grows logarithmically and saturates', () => {
    const ranking = rankDiscoveryCandidates([
      candidate('small', { memberCount: 100 }),
      candidate('large', { memberCount: 10_000 }),
      candidate('huge', { memberCount: 100_000 }),
      candidate('inflated', { memberCount: 100_000_000 }),
    ]);
    const size = (id: string) => signal(ranking, id, 'size')?.value ?? -1;
    expect(size('large') / size('small')).toBeLessThan(2.1); // 100× the members, about 2× the signal
    expect(size('huge')).toBeCloseTo(1, 12);
    expect(size('inflated')).toBe(1);
  });

  it('activity is ignored below the minimum size and capped by membership', () => {
    const ranking = rankDiscoveryCandidates([
      candidate('tiny', { memberCount: 19, onlineCount: 19 }),
      candidate('threshold', { memberCount: 20, onlineCount: 5 }),
      candidate('busy', { memberCount: 100, onlineCount: 50 }),
      candidate('impossible', { memberCount: 100, onlineCount: 5_000 }),
      candidate('negative', { memberCount: 100, onlineCount: -5 }),
    ]);
    const activity = (id: string) => signal(ranking, id, 'activity')?.value;
    expect(activity('tiny')).toBe(0);
    expect(activity('threshold')).toBe(0.5);
    expect(activity('busy')).toBe(1);
    expect(activity('impossible')).toBe(1);
    expect(activity('negative')).toBe(0);
  });
});

describe('rankDiscoveryCandidates: determinism and weights', () => {
  it('breaks ties by id, independent of input order', () => {
    const a = candidate('a');
    const b = candidate('b');
    const c = candidate('c');
    expect(rankDiscoveryCandidates([c, a, b]).ranked.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(rankDiscoveryCandidates([b, c, a]).ranked.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('does not mutate its input', () => {
    const input = [candidate('b'), candidate('a')];
    rankDiscoveryCandidates(input);
    expect(input.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('custom weights change contributions; invalid weights are rejected', () => {
    const club = candidate('club', { memberCount: 100_000 });
    const ranking = rankDiscoveryCandidates([club], {}, { queryMatch: 0, sharedInterests: 0, size: 2, activity: 0 });
    expect(ranking.ranked[0]?.score).toBeCloseTo(2, 12);
    expect(() => rankDiscoveryCandidates([club], {}, { ...DEFAULT_DISCOVERY_WEIGHTS, size: -1 })).toThrow('Invalid discovery weight');
    expect(() => rankDiscoveryCandidates([club], {}, { ...DEFAULT_DISCOVERY_WEIGHTS, activity: Number.NaN })).toThrow('Invalid discovery weight');
  });
});
