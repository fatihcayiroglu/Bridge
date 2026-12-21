// X-P8-D: game SDK wire protocol (client/staging/bridge-core/gaming/game-sdk-protocol.ts).
import { describe, it, expect, vi } from 'vitest';
import { GameSession, MAX_MESSAGE_BYTES, PROTOCOL_VERSION, parseGameFrame, type GameScope } from '../staging/bridge-core/gaming/game-sdk-protocol.ts';

const J = (o: unknown) => JSON.stringify(o);
const hello = (scopes: GameScope[] = ['presence:write', 'position:share'], version = PROTOCOL_VERSION) => J({ type: 'hello', version, gameId: 'mini-golf', scopes });

describe('parseGameFrame', () => {
  it('parses every message type', () => {
    expect(parseGameFrame(hello())).toMatchObject({ ok: true, message: { type: 'hello', gameId: 'mini-golf' } });
    expect(parseGameFrame(J({ type: 'presence', state: 'In a match', detail: 'Hole 3', partyId: 'p1', partySize: 2, partyMax: 4 }))).toMatchObject({ ok: true });
    expect(parseGameFrame(J({ type: 'presence', state: 'Lobby' }))).toEqual({ ok: true, message: { type: 'presence', state: 'Lobby' } });
    expect(parseGameFrame(J({ type: 'position', x: 1, y: 2, z: 3, yaw: 0.5 }))).toMatchObject({ ok: true });
    expect(parseGameFrame(J({ type: 'party_voice', action: 'join', partyId: 'p1' }))).toMatchObject({ ok: true });
    expect(parseGameFrame(J({ type: 'overlay', action: 'hide' }))).toMatchObject({ ok: true });
  });

  it('dedupes requested scopes', () => {
    const r = parseGameFrame(J({ type: 'hello', version: 1, gameId: 'mini-golf', scopes: ['presence:write', 'presence:write'] }));
    expect(r.ok && r.message.type === 'hello' && r.message.scopes).toEqual(['presence:write']);
  });

  it('refuses junk without throwing', () => {
    expect(parseGameFrame('not json')).toEqual({ ok: false, reason: 'not_json' });
    expect(parseGameFrame('[1]')).toEqual({ ok: false, reason: 'not_json' });
    expect(parseGameFrame('null')).toEqual({ ok: false, reason: 'not_json' });
    expect(parseGameFrame(5 as unknown as string)).toEqual({ ok: false, reason: 'not_json' });
    expect(parseGameFrame('x'.repeat(MAX_MESSAGE_BYTES + 1))).toEqual({ ok: false, reason: 'too_large' });
    expect(parseGameFrame(J({ type: 'steal_token' }))).toEqual({ ok: false, reason: 'unknown_type' });
  });

  it.each([
    { type: 'hello', version: 1.5, gameId: 'mini-golf', scopes: [] },
    { type: 'hello', version: 1, gameId: 'BAD ID', scopes: [] },
    { type: 'hello', version: 1, gameId: 'mini-golf', scopes: ['admin'] },
    { type: 'hello', version: 1, gameId: 'mini-golf', scopes: 'presence:write' },
    { type: 'hello', version: 1, gameId: 'mini-golf', scopes: ['presence:write', 'voice:party', 'voice:proximity', 'position:share', 'overlay:show', 'presence:write'] },
    { type: 'presence', state: '' }, { type: 'presence', state: 'x'.repeat(65) }, { type: 'presence', state: 'a', detail: 5 },
    { type: 'presence', state: 'a', detail: 'x'.repeat(65) }, { type: 'presence', state: 'a', partyId: 'has space' },
    { type: 'presence', state: 'a', partySize: 1.5 }, { type: 'presence', state: 'a', partyMax: '4' },
    { type: 'position', x: NaN, y: 0, z: 0, yaw: 0 }, { type: 'position', x: 1e9, y: 0, z: 0, yaw: 0 }, { type: 'position', x: 0, y: 0, z: 0, yaw: Infinity },
    { type: 'party_voice', action: 'kick', partyId: 'p' }, { type: 'party_voice', action: 'join', partyId: '' },
    { type: 'overlay', action: 'inject' },
  ])('refuses malformed %j', (m) => {
    expect(parseGameFrame(J(m))).toEqual({ ok: false, reason: 'bad_field' });
  });
});

describe('GameSession', () => {
  const session = (grant: (req: readonly GameScope[]) => GameScope[] = (r) => [...r], now = () => 1000) =>
    new GameSession({ consent: (_g, req) => grant(req), now });

  it('requires a HELLO with the current version before anything else', () => {
    const s = session();
    expect(s.handle(J({ type: 'presence', state: 'x' }))).toEqual({ ok: false, reason: 'no_session' });
    expect(s.handle(hello(['presence:write'], 99))).toEqual({ ok: false, reason: 'version' });
    expect(s.handle(hello())).toMatchObject({ ok: true });
    expect(s.id).toBe('mini-golf');
  });

  it('the USER decides the scopes; a game cannot be granted what it did not ask for', () => {
    const consent = vi.fn(() => ['presence:write', 'overlay:show'] as GameScope[]);
    const s = new GameSession({ consent });
    s.handle(hello(['presence:write']));
    expect(consent).toHaveBeenCalledWith('mini-golf', ['presence:write']);
    expect(s.scopes()).toEqual(['presence:write']);                       // overlay was not requested
    expect(s.handle(J({ type: 'overlay', action: 'show' }))).toEqual({ ok: false, reason: 'scope_denied' });
  });

  it('enforces the scope of every message type', () => {
    const s = session(() => []);
    s.handle(hello(['presence:write', 'position:share', 'voice:party', 'overlay:show']));
    for (const m of [{ type: 'presence', state: 'x' }, { type: 'position', x: 0, y: 0, z: 0, yaw: 0 }, { type: 'party_voice', action: 'join', partyId: 'p' }, { type: 'overlay', action: 'show' }]) {
      expect(s.handle(J(m))).toEqual({ ok: false, reason: 'scope_denied' });
    }
  });

  it('positions are rate-limited and quantised before leaving the device', () => {
    let t = 1000;
    const s = session(undefined, () => t);
    s.handle(hello(['position:share']));
    const a = s.handle(J({ type: 'position', x: 1.26, y: 0.1, z: -3.74, yaw: 1.23456 }));
    expect(a).toMatchObject({ ok: true, outbound: { position: { x: 1.5, y: 0, z: -3.5, yaw: 1.23 } } });
    t += 50;
    expect(s.handle(J({ type: 'position', x: 0, y: 0, z: 0, yaw: 0 }))).toEqual({ ok: false, reason: 'rate_limited' });
    t += 60;
    expect(s.handle(J({ type: 'position', x: 0, y: 0, z: 0, yaw: 0 })).ok).toBe(true);
  });

  it('honours a custom interval and grid, and the default clock', () => {
    const s = new GameSession({ consent: (_g, r) => [...r], positionIntervalMs: 0, positionGrid: 10 });
    s.handle(hello(['position:share']));
    expect(s.handle(J({ type: 'position', x: 14, y: 0, z: 6, yaw: 0 }))).toMatchObject({ outbound: { position: { x: 10, z: 10 } } });
  });

  it('revoking a scope (or all) takes effect on the next message', () => {
    const s = session();
    s.handle(hello(['presence:write', 'overlay:show']));
    expect(s.handle(J({ type: 'presence', state: 'x' })).ok).toBe(true);
    s.revoke('presence:write');
    expect(s.handle(J({ type: 'presence', state: 'x' }))).toEqual({ ok: false, reason: 'scope_denied' });
    expect(s.handle(J({ type: 'overlay', action: 'show' })).ok).toBe(true);
    s.revoke();
    expect(s.scopes()).toEqual([]);
  });

  it('passes malformed frames through as refusals', () => {
    const s = session();
    expect(s.handle('{')).toEqual({ ok: false, reason: 'not_json' });
  });
});
