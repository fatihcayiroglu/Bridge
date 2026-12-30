// server/tests/redact.test.ts — what identifies a person is taken out of free text (lib/redact.ts, directive 43).
import { redact } from '../lib/redact';

describe('redact', () => {
  it.each([
    ['Bearer abcdefghijklmnop1234 refused', 'Bearer [token] refused', 'token'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJpZCI6InUxIn0.c2lnbmF0dXJlMTIz', '[token]', 'token'],
    ['reset at /x?refresh_token=abc123def', 'reset at /x?refresh_token=[token]', 'token'],
    ['write to ada.lovelace+bridge@example.co.uk please', 'write to [email] please', 'email'],
    ['https://bridge.example/invite/AbC?code=1&u=2#x', 'https://bridge.example/invite/AbC?[removed]', 'url_query'],
    ['key deadbeefdeadbeefdeadbeefdeadbeef00', 'key [secret]', 'secret'],
    ['paid with 4111 1111 1111 1111', 'paid with [card]', 'card'],
    ['call +90 532 123 45 67 now', 'call [phone] now', 'phone'],
    ['from 203.0.113.7 and 2001:db8:0:0:0:0:2:1', 'from [ip] and [ip]', 'ip'],
  ])('%s', (input, expected, kind) => {
    const out = redact(input);
    expect(out.text).toBe(expected);
    expect(out.removed[kind as keyof typeof out.removed]).toBeGreaterThan(0);
  });

  it('leaves ordinary text, stack lines, times and short numbers as they are', () => {
    for (const keep of ['at render (https://x.test/js/app.js:12:345)', 'happened at 1798402883621', 'room 4111', 'version 1.125.0', 'it took 15 minutes']) {
      expect(redact(keep)).toEqual({ text: keep, removed: {} });
    }
  });

  it('a number that fails the card check is not a card', () => {
    expect(redact('4111 1111 1111 1112').text).toBe('4111 1111 1111 1112');
  });

  it('takes out characters that could hide a pattern or reorder the text', () => {
    expect(redact('ada\u200B@example.com').text).toBe('[email]');
    expect(redact('a\u202Eb').text).toBe('ab');
  });

  it('cuts after redacting, so a long secret at the end cannot be half-kept', () => {
    const out = redact(`${'x '.repeat(10)}${'ab12'.repeat(20)}`, 25);
    expect(out.text).not.toMatch(/ab12ab12/);
    expect(out.text.length).toBeLessThanOrEqual(25);
  });

  it('anything that is not text becomes empty', () => {
    expect(redact(undefined)).toEqual({ text: '', removed: {} });
    expect(redact({ toString: () => 'ada@example.com' })).toEqual({ text: '', removed: {} });
  });
});
