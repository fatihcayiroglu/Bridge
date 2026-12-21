// X-P8-D: game presence validation, consent grants, visibility and throttling (server/lib/gamePresence.ts).
import {
  ALL_GAME_SCOPES, MAX_GRANT_MS, PresenceThrottle, canViewPresence, grantAllows, parseGamePresence, presenceForViewer,
  type GameGrant, type GamePresence, type Relation, type Visibility,
} from '../lib/gamePresence';

const NOW = 1_800_000_000_000;
const ok = (raw: unknown) => {
  const r = parseGamePresence(raw, NOW);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.value;
};
const reason = (raw: unknown) => { const r = parseGamePresence(raw, NOW); return r.ok ? 'OK' : r.reason; };
const base = { gameId: 'mini-golf', state: 'In a match' };

describe('parseGamePresence', () => {
  it('accepts a minimal update and fills defaults', () => {
    expect(ok(base)).toEqual({ gameId: 'mini-golf', state: 'In a match', detail: '', partyId: null, partySize: 0, partyMax: 0, startedAt: NOW });
  });

  it('accepts a full update with a party', () => {
    const v = ok({ ...base, detail: 'Hole 7', partyId: 'party_1', partySize: 2, partyMax: 4, startedAt: NOW - 1000 });
    expect(v).toMatchObject({ detail: 'Hole 7', partyId: 'party_1', partySize: 2, partyMax: 4, startedAt: NOW - 1000 });
    expect(ok({ ...base, partyId: 'p1' })).toMatchObject({ partySize: 1, partyMax: 1 });
  });

  it('normalises text (NFC, trim) and keeps non-latin text', () => {
    expect(ok({ gameId: 'mini-golf', state: '  Café oyunu  ' }).state).toBe('Café oyunu');
    expect(ok({ gameId: 'mini-golf', state: '日本語の状態' }).state).toBe('日本語の状態');
  });

  it('refuses a non-object, an array, and a bad game id', () => {
    for (const x of [null, undefined, 'x', 5, []]) expect(reason(x)).toBe('not_object');
    for (const g of ['', 'ab', 'UPPER', '-lead', 'has space', 'x'.repeat(65), 5, undefined]) expect(reason({ ...base, gameId: g })).toBe('bad_game_id');
  });

  it('refuses unsafe state/detail text: empty, wrong type, too long, control chars, bidi overrides, links', () => {
    for (const s of ['', '   ', 5, null, undefined, 'x'.repeat(65), 'a\u0000b', 'a\nb', 'x‮y', 'a\u2028b']) expect(reason({ ...base, state: s })).toBe('bad_state');
    for (const s of ['https://evil.example', 'visit www.evil.com', '//evil', 'free-nitro.gg', 'go to ftp:thing']) {
      expect(reason({ ...base, state: s })).toBe('bad_state');
      expect(reason({ ...base, detail: s })).toBe('bad_detail');
    }
    expect(reason({ ...base, detail: 5 })).toBe('bad_detail');
    expect(reason({ ...base, detail: 'x'.repeat(65) })).toBe('bad_detail');
    expect(ok({ ...base, detail: '   ' }).detail).toBe('');
  });

  it('refuses a malformed party and inconsistent sizes', () => {
    for (const p of [5, 'has space', 'x'.repeat(65), '../x']) expect(reason({ ...base, partyId: p })).toBe('bad_party');
    const party = { ...base, partyId: 'p1' };
    for (const sizes of [{ partySize: 5, partyMax: 4 }, { partySize: -1, partyMax: 4 }, { partySize: 1.5, partyMax: 4 }, { partySize: 1, partyMax: 101 }, { partySize: '2', partyMax: 4 }]) {
      expect(reason({ ...party, ...sizes })).toBe('bad_party_size');
    }
    expect(reason({ ...base, partySize: 2, partyMax: 4 })).toBe('bad_party_size');   // sizes without a party
    expect(ok({ ...base, partyId: '', partySize: 0, partyMax: 0 }).partyId).toBeNull();
  });

  it('bounds startedAt: not NaN, not in the future beyond skew, not older than a week', () => {
    for (const t of ['now', NaN, Infinity, NOW + 61_000, NOW - 8 * 24 * 3600 * 1000]) expect(reason({ ...base, startedAt: t })).toBe('bad_started_at');
    expect(ok({ ...base, startedAt: NOW + 30_000 }).startedAt).toBe(NOW);   // small skew is clamped to now
    expect(ok({ ...base, startedAt: NOW - 6 * 24 * 3600 * 1000 }).startedAt).toBe(NOW - 6 * 24 * 3600 * 1000);
  });

  it('never carries unknown fields through (no position, no free-form payload)', () => {
    const v = ok({ ...base, position: { x: 1, y: 2, z: 3 }, token: 'secret', __proto__: { admin: true } });
    expect(Object.keys(v).sort()).toEqual(['detail', 'gameId', 'partyId', 'partyMax', 'partySize', 'startedAt', 'state']);
  });
});

describe('consent grants', () => {
  const grant = (over: Partial<GameGrant> = {}): GameGrant => ({
    userId: 'u1', gameId: 'mini-golf', scopes: ['presence:write', 'voice:party'], grantedAt: NOW - 1000, expiresAt: NOW + 1000, ...over,
  });

  it('allows exactly the granted scopes for the granted game while valid', () => {
    expect(grantAllows(grant(), 'mini-golf', 'presence:write', NOW)).toBe(true);
    expect(grantAllows(grant(), 'mini-golf', 'voice:party', NOW)).toBe(true);
    for (const s of ALL_GAME_SCOPES.filter((x) => x !== 'presence:write' && x !== 'voice:party')) expect(grantAllows(grant(), 'mini-golf', s, NOW)).toBe(false);
  });

  it('refuses another game, no grant, a revoked grant, an expired or future grant', () => {
    expect(grantAllows(grant(), 'other-game', 'presence:write', NOW)).toBe(false);
    expect(grantAllows(null, 'mini-golf', 'presence:write', NOW)).toBe(false);
    expect(grantAllows(undefined, 'mini-golf', 'presence:write', NOW)).toBe(false);
    expect(grantAllows(grant({ revokedAt: NOW - 1 }), 'mini-golf', 'presence:write', NOW)).toBe(false);
    expect(grantAllows(grant({ revokedAt: null }), 'mini-golf', 'presence:write', NOW)).toBe(true);
    expect(grantAllows(grant({ expiresAt: NOW }), 'mini-golf', 'presence:write', NOW)).toBe(false);
    expect(grantAllows(grant({ grantedAt: NOW + 5 }), 'mini-golf', 'presence:write', NOW)).toBe(false);
  });

  it('a grant cannot last longer than 30 days', () => {
    expect(grantAllows(grant({ grantedAt: NOW - 10, expiresAt: NOW - 10 + MAX_GRANT_MS }), 'mini-golf', 'presence:write', NOW)).toBe(true);
    expect(grantAllows(grant({ grantedAt: NOW - 10, expiresAt: NOW - 10 + MAX_GRANT_MS + 1 }), 'mini-golf', 'presence:write', NOW)).toBe(false);
  });
});

describe('visibility', () => {
  const presence: GamePresence = { gameId: 'mini-golf', state: 'In a match', detail: 'Hole 7', partyId: 'party-secret', partySize: 2, partyMax: 4, startedAt: NOW };
  const relations: Relation[] = ['self', 'party', 'friend', 'member', 'blocked', 'stranger'];
  const table: Record<Visibility, Record<Relation, boolean>> = {
    everyone: { self: true, party: true, friend: true, member: true, blocked: false, stranger: false },
    friends: { self: true, party: true, friend: true, member: false, blocked: false, stranger: false },
    party: { self: true, party: true, friend: false, member: false, blocked: false, stranger: false },
    hidden: { self: true, party: false, friend: false, member: false, blocked: false, stranger: false },
  };

  it.each(Object.entries(table))('%s visibility follows the table', (visibility, expected) => {
    for (const r of relations) expect(canViewPresence(visibility as Visibility, r)).toBe(expected[r]);
  });

  it('a blocked viewer sees nothing even for "everyone"', () => {
    expect(presenceForViewer(presence, 'blocked', 'everyone')).toBeNull();
  });

  it('the party id is never sent to a non-member; counts only to the party and the user', () => {
    const friend = presenceForViewer(presence, 'friend', 'everyone')!;
    expect(friend).toEqual({ gameId: 'mini-golf', state: 'In a match', detail: 'Hole 7', startedAt: NOW });
    expect(JSON.stringify(friend)).not.toContain('party-secret');
    for (const r of ['party', 'self'] as const) {
      const v = presenceForViewer(presence, r, 'friends')!;
      expect(v.party).toEqual({ size: 2, max: 4 });
      expect(JSON.stringify(v)).not.toContain('party-secret');
    }
    expect(presenceForViewer({ ...presence, partyId: null }, 'party', 'party')!.party).toBeUndefined();
    expect(presenceForViewer(presence, 'friend', 'hidden')).toBeNull();
  });
});

describe('PresenceThrottle', () => {
  it('allows a burst, then refills over time, per key', () => {
    const t = new PresenceThrottle(3, 5_000);
    expect([1, 2, 3, 4].map(() => t.take('u1:g', NOW))).toEqual([true, true, true, false]);
    expect(t.take('u2:g', NOW)).toBe(true);                 // independent key
    expect(t.take('u1:g', NOW + 4_999)).toBe(false);
    expect(t.take('u1:g', NOW + 5_000)).toBe(true);
    expect(t.take('u1:g', NOW + 5_001)).toBe(false);
  });

  it('never exceeds the burst however long it idles, and tolerates a clock that steps back', () => {
    const t = new PresenceThrottle(2, 1_000);
    t.take('k', NOW); t.take('k', NOW);
    expect([1, 2, 3].map(() => t.take('k', NOW + 1_000_000))).toEqual([true, true, false]);
    expect(t.take('k', NOW - 10_000_000)).toBe(false);     // negative elapsed gives no tokens
  });

  it('bounds memory: old keys are evicted, and a full table still evicts one', () => {
    const t = new PresenceThrottle(1, 10, 3);
    t.take('a', NOW); t.take('b', NOW); t.take('c', NOW);
    expect(t.size()).toBe(3);
    t.take('d', NOW + 1_000);                               // a, b, c are stale -> evicted
    expect(t.size()).toBe(1);
    const full = new PresenceThrottle(1, 10_000, 2);
    full.take('a', NOW); full.take('b', NOW);
    full.take('c', NOW);                                    // nothing stale: oldest is dropped
    expect(full.size()).toBe(2);
  });

  it('rejects an invalid configuration', () => {
    expect(() => new PresenceThrottle(0, 1000)).toThrow(RangeError);
    expect(() => new PresenceThrottle(1, 0)).toThrow(RangeError);
  });
});
