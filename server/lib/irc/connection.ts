// server/lib/irc/connection.ts — one connection of a Bridge server to an IRC network.
//
// It registers (with SASL PLAIN when an account is given, and then never without it), joins its channels, answers
// the server's PINGs, notices a connection that went silent, and sends no faster than networks allow a client
// (a burst, then one line in a while), so that a busy channel on Bridge never gets the link thrown off for flooding.

import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

import { actionOf, cut, format, isChannelName, isNick, nickOf, parse, plain, roomFor, saslPlain } from './protocol';
import type { IrcMessage } from './protocol';

export interface IrcAccount {
  user: string;
  password: string;
}

export interface IrcOptions {
  nick: string;
  /** The user name and real name the network shows. */
  user?: string;
  realName?: string;
  /** With an account the connection is SASL or nothing: a network that refuses it is not joined without. */
  sasl?: IrcAccount;
  channels: string[];
  /** Lines sent at once, then one every `everyMs`. */
  burst?: number;
  everyMs?: number;
  /** Silence after which the connection is asked whether it is still there, and the wait for its answer. */
  idleMs?: number;
  answerMs?: number;
}

export interface IrcLine {
  channel: string;
  nick: string;
  text: string;
  /** `/me`. */
  action: boolean;
}

/** Why a connection ended. */
export type IrcEnd = 'closed' | 'sasl-refused' | 'nick-taken' | 'silent' | 'refused' | 'error';

export interface IrcConnection {
  on(event: 'registered', listener: (nick: string) => void): this;
  on(event: 'joined', listener: (channel: string) => void): this;
  on(event: 'line', listener: (line: IrcLine) => void): this;
  on(event: 'ended', listener: (why: IrcEnd, detail?: string) => void): this;
}

export class IrcConnection extends EventEmitter {
  private buffer = '';
  private queue: string[] = [];
  private tokens: number;
  private refill: ReturnType<typeof setInterval> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private waiting: ReturnType<typeof setTimeout> | null = null;
  private nickNow: string;
  private tries = 0;
  private registeredNow = false;
  private ended = false;
  private readonly joined = new Set<string>();
  private readonly opts: Required<Omit<IrcOptions, 'sasl'>> & { sasl?: IrcAccount };

  constructor(private readonly socket: Duplex, options: IrcOptions) {
    super();
    if (!isNick(options.nick)) throw new Error(`not a nick IRC takes: ${options.nick}`);
    for (const c of options.channels) if (!isChannelName(c)) throw new Error(`not an IRC channel: ${c}`);
    this.opts = {
      user: 'bridge',
      realName: 'Bridge relay',
      burst: 4,
      everyMs: 2_000,
      idleMs: 240_000,
      answerMs: 60_000,
      ...options,
    };
    this.nickNow = options.nick;
    this.tokens = this.opts.burst;
    socket.setEncoding?.('utf8');
    socket.on('data', (chunk: Buffer | string) => this.read(String(chunk)));
    socket.on('error', (e: Error) => this.end('error', e.message));
    socket.on('close', () => this.end('closed'));
    this.refill = setInterval(() => {
      this.tokens = Math.min(this.opts.burst, this.tokens + 1);
      this.flush();
    }, this.opts.everyMs);
    this.refill.unref?.();
    this.awake();
    this.start();
  }

  get nick(): string {
    return this.nickNow;
  }

  get registered(): boolean {
    return this.registeredNow;
  }

  isJoined(channel: string): boolean {
    return this.joined.has(channel.toLowerCase());
  }

  /** Lines waiting for their turn. */
  get waitingLines(): number {
    return this.queue.length;
  }

  private start(): void {
    this.raw(format('CAP', 'LS', '302'));
    this.raw(format('NICK', this.nickNow));
    this.raw(format('USER', this.opts.user, '0', '*', this.opts.realName));
  }

  /** Sends at once, before the queue: registration and the answers the server waits for. */
  private raw(line: string): void {
    if (this.ended) return;
    this.socket.write(`${line}\r\n`);
  }

  /** Sends in turn, no faster than the network allows. */
  send(line: string): void {
    if (this.ended) return;
    this.queue.push(line);
    this.flush();
  }

  private flush(): void {
    while (this.tokens > 0 && this.queue.length > 0 && !this.ended) {
      this.tokens -= 1;
      this.raw(this.queue.shift() as string);
    }
  }

  /** Says `text` in `channel`, cut into as many lines as it needs. */
  say(channel: string, text: string): number {
    if (!this.isJoined(channel)) return 0;
    const pieces = cut(text, roomFor(channel, { nick: this.nickNow }));
    for (const piece of pieces) this.send(format('PRIVMSG', channel, piece));
    return pieces.length;
  }

  /** Leaves the network. */
  quit(reason = 'Bridge relay stopped'): void {
    if (this.ended) return;
    this.raw(format('QUIT', reason));
    this.socket.end();
    this.end('closed');
  }

  private awake(): void {
    if (this.idle) clearTimeout(this.idle);
    if (this.waiting) {
      clearTimeout(this.waiting);
      this.waiting = null;
    }
    this.idle = setTimeout(() => {
      this.raw(format('PING', 'bridge'));
      this.waiting = setTimeout(() => {
        this.socket.destroy();
        this.end('silent');
      }, this.opts.answerMs);
      this.waiting.unref?.();
    }, this.opts.idleMs);
    this.idle.unref?.();
  }

  private read(chunk: string): void {
    this.awake();
    this.buffer += chunk;
    // A server that never ends a line cannot make the buffer grow without bound.
    if (this.buffer.length > 64 * 1024) {
      this.socket.destroy();
      this.end('error', 'line too long');
      return;
    }
    let at: number;
    while ((at = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      const message = parse(line);
      if (message) this.handle(message);
    }
  }

  private handle(m: IrcMessage): void {
    switch (m.command) {
      case 'PING':
        this.raw(format('PONG', ...(m.params.length ? m.params : ['bridge'])));
        return;
      case 'CAP':
        return this.cap(m);
      case 'AUTHENTICATE':
        if (m.params[0] === '+' && this.opts.sasl) {
          for (const piece of saslPlain(this.opts.sasl.user, this.opts.sasl.password)) this.raw(format('AUTHENTICATE', piece));
        }
        return;
      case '903': // SASL done
        this.raw(format('CAP', 'END'));
        return;
      case '902': // nick locked
      case '904': // SASL failed
      case '905': // too long
      case '906': // aborted
      case '908': // mechanisms
        this.raw(format('QUIT', 'SASL refused'));
        this.socket.end();
        this.end('sasl-refused', m.params[m.params.length - 1]);
        return;
      case '001':
        this.registeredNow = true;
        this.nickNow = m.params[0] || this.nickNow;
        this.emit('registered', this.nickNow);
        for (const channel of this.opts.channels) this.send(format('JOIN', channel));
        return;
      case '432': // erroneous nick
      case '433': // nick in use
      case '436':
        if (this.registeredNow) return;
        this.tries += 1;
        if (this.tries > 3) {
          this.raw(format('QUIT', 'no free nick'));
          this.socket.end();
          this.end('nick-taken');
          return;
        }
        this.nickNow = `${this.opts.nick.slice(0, 28)}${'_'.repeat(this.tries)}`;
        this.raw(format('NICK', this.nickNow));
        return;
      case 'NICK':
        if (nickOf(m.prefix) === this.nickNow && m.params[0]) this.nickNow = m.params[0];
        return;
      case 'JOIN': {
        const channel = m.params[0];
        if (channel && nickOf(m.prefix) === this.nickNow) {
          this.joined.add(channel.toLowerCase());
          this.emit('joined', channel);
        }
        return;
      }
      case 'PART':
      case 'KICK': {
        const channel = m.params[0];
        const who = m.command === 'KICK' ? m.params[1] : nickOf(m.prefix);
        if (channel && who === this.nickNow) this.joined.delete(channel.toLowerCase());
        return;
      }
      case 'ERROR':
        this.end('refused', m.params[0]);
        return;
      case 'PRIVMSG': {
        const [channel, text] = m.params;
        const nick = nickOf(m.prefix);
        // Only what is said in a channel this connection is in; never what it said itself.
        if (!channel || text === undefined || !nick || nick === this.nickNow || !this.isJoined(channel)) return;
        const action = actionOf(text);
        // Other CTCP requests (VERSION, PING…) are not answered and not relayed.
        if (action === null && text.startsWith('\x01')) return;
        this.emit('line', { channel, nick, text: plain(action ?? text), action: action !== null });
        return;
      }
      default:
        return;
    }
  }

  private cap(m: IrcMessage): void {
    const sub = (m.params[1] ?? '').toUpperCase();
    const list = m.params[m.params.length - 1] ?? '';
    if (sub === 'LS') {
      // A list on several lines has '*' before its last parameter until the last line.
      if (m.params[2] === '*') return;
      const offered = list.split(' ').map((c) => c.split('=')[0]);
      if (this.opts.sasl) {
        if (offered.includes('sasl')) this.raw(format('CAP', 'REQ', 'sasl'));
        else {
          this.raw(format('QUIT', 'SASL not offered'));
          this.socket.end();
          this.end('sasl-refused', 'the network offers no SASL');
        }
      } else this.raw(format('CAP', 'END'));
    } else if (sub === 'ACK' && list.split(' ').includes('sasl')) {
      this.raw(format('AUTHENTICATE', 'PLAIN'));
    } else if (sub === 'NAK') {
      if (this.opts.sasl) {
        this.raw(format('QUIT', 'SASL refused'));
        this.socket.end();
        this.end('sasl-refused', 'the network refused SASL');
      } else this.raw(format('CAP', 'END'));
    }
  }

  private end(why: IrcEnd, detail?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.registeredNow = false;
    this.joined.clear();
    this.queue = [];
    if (this.refill) clearInterval(this.refill);
    if (this.idle) clearTimeout(this.idle);
    if (this.waiting) clearTimeout(this.waiting);
    this.emit('ended', why, detail);
  }
}
