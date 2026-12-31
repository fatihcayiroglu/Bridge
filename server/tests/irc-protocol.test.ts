// D10-05-46: the lines of IRC, read and written; nothing relayed can become a command of its own.
import {
  actionOf, cut, format, isChannelName, isNick, LINE_BYTES, nickOf, parse, plain, roomFor, saslPlain,
} from '../lib/irc/protocol';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

describe('reading a line', () => {
  it('reads tags, the prefix, the command and the parameters', () => {
    const m = parse('@time=2026-12-31T00:00:00Z;msgid=a\\sb\\:c :ada!a@host PRIVMSG #bridge :hello there\r\n');
    expect(m).toEqual({
      tags: { time: '2026-12-31T00:00:00Z', msgid: 'a b;c' },
      prefix: 'ada!a@host',
      command: 'PRIVMSG',
      params: ['#bridge', 'hello there'],
    });
  });

  it('reads a numeric, a line without a prefix and one without a trailing parameter', () => {
    expect(parse(':irc.example 001 relay :Welcome')).toMatchObject({ command: '001', params: ['relay', 'Welcome'] });
    expect(parse('PING :token')).toEqual({ tags: {}, prefix: null, command: 'PING', params: ['token'] });
    expect(parse('join #a')).toMatchObject({ command: 'JOIN', params: ['#a'] });
    expect(parse('@novalue :s CAP * LS :sasl')?.tags).toEqual({ novalue: '' });
  });

  it('refuses what is not a message', () => {
    expect(parse('')).toBeNull();
    expect(parse(':only-a-prefix')).toBeNull();
    expect(parse('@tags-only')).toBeNull();
    expect(parse('PRIV-MSG x')).toBeNull();
  });

  it('knows the nick of a prefix and that a server is no nick', () => {
    expect(nickOf('ada!a@h')).toBe('ada');
    expect(nickOf('ada')).toBe('ada');
    expect(nickOf('irc.example.net')).toBeNull();
    expect(nickOf(null)).toBeNull();
  });
});

describe('writing a line', () => {
  it('puts a colon before a last parameter that needs one', () => {
    expect(format('PRIVMSG', '#bridge', 'hello there')).toBe('PRIVMSG #bridge :hello there');
    expect(format('NICK', 'relay')).toBe('NICK relay');
    expect(format('PRIVMSG', '#b', ':)')).toBe('PRIVMSG #b ::)');
    expect(format('PRIVMSG', '#b', '')).toBe('PRIVMSG #b :');
    expect(format('QUIT')).toBe('QUIT');
  });

  it('never lets text become a second command', () => {
    const line = format('PRIVMSG', '#bridge', 'hi\r\nQUIT :bye\0');
    expect(line).not.toMatch(/[\r\n\0]/);
    expect(parse(line)).toMatchObject({ command: 'PRIVMSG', params: ['#bridge', 'hi  QUIT :bye '] });
  });

  it('refuses a parameter that would change the command', () => {
    expect(() => format('JOIN', '#a b', 'x')).toThrow();
    expect(() => format('MODE', ':x', 'y')).toThrow();
    expect(() => format('MODE', '', 'y')).toThrow();
    expect(() => format('BAD CMD', 'x')).toThrow();
  });
});

describe('cutting a message to lines', () => {
  it('cuts at spaces where it can, every piece within the bytes', () => {
    const text = 'word '.repeat(100).trim();
    const pieces = cut(text, 60);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) expect(bytes(p)).toBeLessThanOrEqual(60);
    expect(pieces.join(' ')).toBe(text);
  });

  it('never splits a character', () => {
    const text = 'ğüşıöç😀'.repeat(40);
    const pieces = cut(text, 50);
    for (const p of pieces) {
      expect(bytes(p)).toBeLessThanOrEqual(50);
      expect(p).not.toContain('\uFFFD');
    }
    expect(pieces.join('')).toBe(text);
  });

  it('makes each line of the text a line of its own, and drops empty ones', () => {
    expect(cut('one\r\ntwo\n\nthree\rfour\0', 400)).toEqual(['one', 'two', 'three', 'four']);
    expect(() => cut('x', 3)).toThrow();
  });

  it('leaves room for what the server puts in front', () => {
    const room = roomFor('#bridge', { nick: 'relay' });
    expect(room).toBeLessThan(LINE_BYTES - 100);
    expect(room).toBeGreaterThan(300);
    expect(roomFor('#bridge', { nick: 'relay', user: 'u', host: 'h' })).toBeGreaterThan(room);
  });
});

describe('SASL PLAIN', () => {
  it('sends the account in base64, in pieces of 400, with + after a full last piece', () => {
    const [piece] = saslPlain('relay', 'secret');
    expect(Buffer.from(piece, 'base64').toString()).toBe('relay\0relay\0secret');
    const long = saslPlain('u', 'p'.repeat(600));
    expect(long[0]).toHaveLength(400);
    expect(long.slice(0, -1).every((p) => p.length === 400)).toBe(true);
    // 2 + 2 + 3 = 7 bytes for "u\0u\0" … : make the base64 exactly 400 long.
    const exact = saslPlain('u', 'p'.repeat(296));
    expect(exact).toHaveLength(2);
    expect(exact[1]).toBe('+');
  });
});

describe('what a line says', () => {
  it('reads /me and takes IRC formatting out', () => {
    expect(actionOf('\x01ACTION waves\x01')).toBe('waves');
    expect(actionOf('\x01ACTION waves')).toBe('waves');
    expect(actionOf('\x01VERSION\x01')).toBeNull();
    expect(actionOf('plain')).toBeNull();
    expect(plain('\x02bold\x02 \x0304,01red\x03 \x1Fu\x0F')).toBe('bold red u');
  });

  it('knows channels and nicks', () => {
    expect(isChannelName('#bridge')).toBe(true);
    expect(isChannelName('&local')).toBe(true);
    expect(isChannelName('bridge')).toBe(false);
    expect(isChannelName('#a b')).toBe(false);
    expect(isChannelName('#a,b')).toBe(false);
    expect(isNick('BridgeRelay')).toBe(true);
    expect(isNick('[relay]_1')).toBe(true);
    expect(isNick('1relay')).toBe(false);
    expect(isNick('re lay')).toBe(false);
    expect(isNick('r'.repeat(31))).toBe(false);
  });
});
