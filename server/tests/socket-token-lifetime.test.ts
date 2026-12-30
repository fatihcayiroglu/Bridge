import jwt from 'jsonwebtoken';

const mockFindById = jest.fn();
jest.mock('../db/repositories', () => ({ Users: { findById: (...a: unknown[]) => mockFindById(...a) } }));

const SECRET = 'socket-token-lifetime-secret-0123456789abcdef';
process.env.JWT_SECRET = SECRET;
process.env.REFRESH_SECRET = `${SECRET}-refresh`;

import { SocketTokenLifetime } from '../socket/socketTokenLifetime';

const START = 1_800_000_000_000;
const at = (seconds: number): number => START / 1000 + seconds;
const token = (exp: number, claims: Record<string, unknown> = {}): string =>
  jwt.sign({ id: 'u1', v: 3, exp, ...claims }, SECRET);

function live(expires = at(60)) {
  const socket = { emit: jest.fn(), disconnect: jest.fn(), tokenV: 3, tokenExp: expires };
  return { socket, lifetime: new SocketTokenLifetime(socket as never, 'u1') };
}

describe('a live connection and its access token', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START });
    mockFindById.mockReset().mockResolvedValue({ _id: 'u1', tokenVersion: 3 });
  });
  afterEach(() => jest.useRealTimers());

  test('it ends with the token it was opened with', () => {
    const { socket } = live();
    jest.advanceTimersByTime(59_000);
    expect(socket.disconnect).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(socket.emit).toHaveBeenCalledWith('auth:revoked', { reason: 'token_expired' });
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  test('a newer token of the same account carries it on, and it ends with that one', async () => {
    const { socket, lifetime } = live();
    await expect(lifetime.renew(token(at(120)))).resolves.toEqual({ ok: true, expiresAt: at(120) * 1000 });
    jest.advanceTimersByTime(119_000);
    expect(socket.disconnect).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['another account', () => token(at(120), { id: 'u2' }), 'invalid'],
    ['a media token', () => token(at(120), { purpose: 'media' }), 'invalid'],
    ['another signature', () => jwt.sign({ id: 'u1', v: 3, exp: at(120) }, 'x'.repeat(40)), 'invalid'],
    ['an expired token', () => token(at(-1)), 'invalid'],
    ['a token without an end', () => jwt.sign({ id: 'u1', v: 3 }, SECRET), 'invalid'],
    ['a revoked version', () => token(at(120), { v: 2 }), 'revoked'],
    ['something else', () => ({ token: 'x' }), 'invalid'],
  ])('%s changes nothing', async (_name, make, error) => {
    const { socket, lifetime } = live();
    await expect(lifetime.renew(make())).resolves.toEqual({ ok: false, error });
    jest.advanceTimersByTime(60_000);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
  });

  test('an account that cannot be read, or an older token, does not change the end', async () => {
    const { socket, lifetime } = live();
    mockFindById.mockRejectedValueOnce(new Error('down'));
    await expect(lifetime.renew(token(at(120)))).resolves.toEqual({ ok: false, error: 'unavailable' });
    await expect(lifetime.renew(token(at(30)))).resolves.toEqual({ ok: true, expiresAt: at(60) * 1000 });
    expect(socket.tokenExp).toBe(at(60));
  });

  test('a renewal that finishes after the connection ended sets no timer', async () => {
    const { socket, lifetime } = live();
    const renewing = lifetime.renew(token(at(120)));
    clearTimeout(lifetime.release()!);
    await renewing;
    jest.advanceTimersByTime(600_000);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(lifetime.release()).toBeNull();
  });
});
