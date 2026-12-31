// server/lib/irc/protocol.ts — the lines of IRC (RFC 1459 / 2812, with IRCv3 message tags), read and written.
//
// Everything sent is made safe here: a line never carries CR, LF or NUL, so text relayed from Bridge can never become
// a second command; a message longer than a line allows is cut into several at character boundaries.

/** A line may be 512 bytes with its CR LF (RFC 2812 §2.3); the prefix the server adds when it relays is counted too. */
export const LINE_BYTES = 512;

export interface IrcMessage {
  tags: Record<string, string>;
  /** `nick!user@host` or a server name, as the server sent it. */
  prefix: string | null;
  command: string;
  params: string[];
}

/** The nick of a prefix (`nick!user@host` → `nick`). */
export function nickOf(prefix: string | null): string | null {
  if (!prefix) return null;
  const bang = prefix.indexOf('!');
  return bang === -1 ? (prefix.includes('.') ? null : prefix) : prefix.slice(0, bang);
}

const TAG_ESCAPES: Record<string, string> = { ':': ';', s: ' ', '\\': '\\', r: '\r', n: '\n' };

function unescapeTag(value: string): string {
  return value.replace(/\\(.?)/g, (_, c: string) => (c === '' ? '' : (TAG_ESCAPES[c] ?? c)));
}

/** Reads one line (without its CR LF). `null` for a line that is not a message. */
export function parse(line: string): IrcMessage | null {
  let rest = line.replace(/\r?\n$/, '');
  const tags: Record<string, string> = {};
  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    if (space === -1) return null;
    for (const tag of rest.slice(1, space).split(';')) {
      if (!tag) continue;
      const eq = tag.indexOf('=');
      if (eq === -1) tags[tag] = '';
      else tags[tag.slice(0, eq)] = unescapeTag(tag.slice(eq + 1));
    }
    rest = rest.slice(space + 1).replace(/^ +/, '');
  }
  let prefix: string | null = null;
  if (rest.startsWith(':')) {
    const space = rest.indexOf(' ');
    if (space === -1) return null;
    prefix = rest.slice(1, space);
    rest = rest.slice(space + 1).replace(/^ +/, '');
  }
  const params: string[] = [];
  let command = '';
  while (rest.length > 0) {
    if (rest.startsWith(':') && command) {
      params.push(rest.slice(1));
      break;
    }
    const space = rest.indexOf(' ');
    const word = space === -1 ? rest : rest.slice(0, space);
    if (!command) command = word.toUpperCase();
    else params.push(word);
    rest = space === -1 ? '' : rest.slice(space + 1).replace(/^ +/, '');
  }
  if (!/^([A-Z]+|\d{3})$/.test(command)) return null;
  return { tags, prefix, command, params };
}

/** What may never be in a line: it would end the line, or a server would cut it there. */
const BREAKS = /[\r\n\0]/g;

/** A parameter that is not the last may not be empty, start with ':' or hold a space. */
function middle(param: string): string {
  const clean = param.replace(BREAKS, '');
  if (!clean || clean.startsWith(':') || clean.includes(' ')) {
    throw new Error(`not a valid IRC parameter: ${JSON.stringify(param)}`);
  }
  return clean;
}

/** Writes a command; the last parameter may hold spaces. CR, LF and NUL are taken out of every part. */
export function format(command: string, ...params: string[]): string {
  if (!/^([A-Z]+|\d{3})$/.test(command)) throw new Error(`not an IRC command: ${command}`);
  const final = params[params.length - 1];
  if (final === undefined) return command;
  const last = final.replace(BREAKS, ' ');
  const head = params.slice(0, -1).map(middle);
  const trailing = last === '' || last.includes(' ') || last.startsWith(':') ? `:${last}` : last;
  return [command, ...head, trailing].join(' ');
}

const encoder = new TextEncoder();

/**
 * Cuts `text` into pieces that each fit in `bytes` bytes of UTF-8, at character boundaries, preferring a space.
 * Breaks of line in the text become separate pieces: IRC has no line inside a message.
 */
export function cut(text: string, bytes: number): string[] {
  if (bytes < 4) throw new Error('too few bytes for a character');
  const out: string[] = [];
  for (const paragraph of text.replace(/\0/g, '').split(/\r\n|\r|\n/)) {
    let rest = paragraph.trimEnd();
    while (encoder.encode(rest).length > bytes) {
      let end = 0;
      let used = 0;
      let lastSpace = -1;
      for (const ch of rest) {
        const size = encoder.encode(ch).length;
        if (used + size > bytes) break;
        used += size;
        end += ch.length;
        if (ch === ' ') lastSpace = end;
      }
      const at = lastSpace > end / 2 ? lastSpace : end;
      out.push(rest.slice(0, at).trimEnd());
      rest = rest.slice(at).trimStart();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** How many bytes of text a PRIVMSG to `target` may carry, when the server adds `:nick!user@host ` in front. */
export function roomFor(target: string, sender: { nick: string; user?: string; host?: string }): number {
  // The user and host are not known before the server says them; the longest the networks give is assumed.
  const prefix = `:${sender.nick}!${sender.user ?? 'x'.repeat(10)}@${sender.host ?? 'x'.repeat(63)} `;
  return LINE_BYTES - encoder.encode(`${prefix}PRIVMSG ${target} :\r\n`).length;
}

/** SASL PLAIN (RFC 4616) in pieces of 400 bytes of base64, as AUTHENTICATE carries them (IRCv3 SASL 3.1). */
export function saslPlain(user: string, password: string): string[] {
  const b64 = Buffer.from(`${user}\0${user}\0${password}`, 'utf8').toString('base64');
  const pieces: string[] = [];
  for (let i = 0; i < b64.length; i += 400) pieces.push(b64.slice(i, i + 400));
  // A last piece of exactly 400 bytes is followed by '+', so the server knows it was the last.
  if (b64.length % 400 === 0) pieces.push('+');
  return pieces;
}

/** CTCP ACTION (`/me`): the words of an action, or `null` for any other message. */
export function actionOf(text: string): string | null {
  const m = /^\x01ACTION ?(.*?)\x01?$/.exec(text);
  return m ? (m[1] ?? '') : null;
}

/** IRC's colours, bold and the like, taken out: Bridge shows its own. */
export function plain(text: string): string {
  return text.replace(/\x03(\d{1,2}(,\d{1,2})?)?/g, '').replace(/[\x02\x0f\x11\x16\x1d\x1e\x1f]/g, '');
}

/** Whether `name` can be a channel on IRC: a channel's prefix, then no space, comma or BEL (RFC 2812 §1.3). */
export function isChannelName(name: string): boolean {
  return /^[#&+!][^\s,\x07\0\r\n]{1,49}$/.test(name);
}

/** Whether `nick` is a nick IRC takes (RFC 2812 §2.3.1, at most 30 as most networks allow). */
export function isNick(nick: string): boolean {
  return /^[A-Za-z[\]\\`_^{|}][A-Za-z0-9[\]\\`_^{|}-]{0,29}$/.test(nick);
}
