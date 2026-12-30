// client/tests/socket-token-renewal.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepSignedIn, renewIn } from '../js/core/socket-token-renewal.ts';

const START = 1_800_000_000_000;
const jwt = (at: number, life = 900, id = 'u1'): string => {
  const claims = JSON.stringify({ id, iat: at / 1000, exp: at / 1000 + life });
  return `h.${btoa(claims).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')}.s`;
};

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); });
afterEach(() => { vi.useRealTimers(); });

function setup(answer: (token: string) => unknown = () => ({ ok: true })) {
  let stored = jwt(START);
  const sent: string[] = [];
  const socket = {
    connected: true,
    emit: vi.fn((_event: string, token: unknown, ack: unknown) => {
      sent.push(token as string);
      const said = answer(token as string);
      if (said !== undefined) (ack as (a: unknown) => void)(said);
    }),
  };
  const refresh = vi.fn(async () => { stored = jwt(Date.now()); return true; });
  const renewed = vi.fn();
  const stop = keepSignedIn(socket, stored, { read: () => stored, refresh }, renewed);
  return { socket, sent, refresh, renewed, stop, store: (token: string) => { stored = token; } };
}

describe('renewIn', () => {
  it('leaves a minute, or a quarter of a short life', () => {
    expect(renewIn(jwt(START), START)).toBe(840_000);
    expect(renewIn(jwt(START, 12), START)).toBe(9_000);
    expect(renewIn(jwt(START), START + 899_000)).toBe(0);
  });
  it('does not wait longer than the life of the token with a clock that is behind', () => {
    expect(renewIn(jwt(START), START - 3_600_000)).toBe(840_000);
  });
  it('says nothing about a token without claims', () => {
    for (const token of ['', 'token-1', 'a.b.c', 'a.e30.c']) expect(renewIn(token)).toBeNull();
  });
});

describe('keepSignedIn', () => {
  it('hands over a new token before each one ends', async () => {
    const { sent, renewed, refresh } = setup();
    await vi.advanceTimersByTimeAsync(839_000);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent).toHaveLength(1);
    expect(renewed).toHaveBeenCalledWith(sent[0]);
    await vi.advanceTimersByTimeAsync(840_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
  });

  it('takes the token somebody else got meanwhile', async () => {
    const { sent, refresh, store } = setup();
    await vi.advanceTimersByTimeAsync(600_000);
    const theirs = jwt(Date.now());
    store(theirs);
    await vi.advanceTimersByTimeAsync(240_000);
    expect(sent).toEqual([theirs]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('tries again when there is no new token yet or the server refuses', async () => {
    const answers = [{ ok: false, error: 'unavailable' }, { ok: true }];
    const { sent, refresh, renewed } = setup(() => answers.shift());
    refresh.mockResolvedValueOnce(false);
    await vi.advanceTimersByTimeAsync(840_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);
    expect(renewed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(renewed).toHaveBeenCalledTimes(1);
  });

  it('asks an older server, which does not answer, only once', async () => {
    const { sent, renewed } = setup(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000_000);
    expect(sent).toHaveLength(1);
    expect(renewed).not.toHaveBeenCalled();
  });

  it('does nothing after it ended, even with a refresh on its way', async () => {
    const { sent, refresh, stop } = setup();
    refresh.mockImplementationOnce(async () => { stop(); return true; });
    await vi.advanceTimersByTimeAsync(2_000_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });
});
