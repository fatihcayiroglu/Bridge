// Which account a stored token names, read without the network to choose which local grant to try (offline sign-in).
// It is never proof of who someone is: a token that names nobody, or cannot be read, opens nothing.
import { describe, expect, it } from 'vitest';
import { clearOfflineSession, tokenAccountId, unlockOfflineSession } from '../js/core/local-first/offline-session.ts';

const token = (payload: unknown) => `h.${btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.s`;

describe('the account a token names', () => {
  it('is its id, its _id or its subject, in that order', () => {
    expect(tokenAccountId(token({ id: 'a', _id: 'b', sub: 'c' }))).toBe('a');
    expect(tokenAccountId(token({ _id: 'b', sub: 'c' }))).toBe('b');
    expect(tokenAccountId(token({ sub: 'c' }))).toBe('c');
  });

  it('is nobody for a token without a payload, an empty or odd one, or one that is not JSON', () => {
    expect(tokenAccountId('only-one-part')).toBeNull();
    expect(tokenAccountId(token({ id: '   ' }))).toBeNull();
    expect(tokenAccountId(token({ id: 7 }))).toBeNull();
    expect(tokenAccountId(token({}))).toBeNull();
    expect(tokenAccountId('h.@@@.s')).toBeNull();
    expect(tokenAccountId(`h.${btoa('not json')}.s`)).toBeNull();
  });

  it('opens nothing without a token or an account, and forgetting nobody does nothing', async () => {
    await expect(unlockOfflineSession(null)).resolves.toEqual({ ok: false, reason: 'no-token' });
    await expect(unlockOfflineSession('  ')).resolves.toEqual({ ok: false, reason: 'no-token' });
    await expect(unlockOfflineSession(token({}))).resolves.toEqual({ ok: false, reason: 'no-account' });
    await expect(clearOfflineSession(null)).resolves.toBeUndefined();
    await expect(clearOfflineSession('')).resolves.toBeUndefined();
  });
});
