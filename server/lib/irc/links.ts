// server/lib/irc/links.ts — Bridge channels linked to IRC channels (D10-05-46).
//
// Off unless the operator of this Bridge server configures it: `BRIDGE_IRC_LINKS` holds the networks and which
// Bridge channel is linked to which IRC channel; each network's SASL password is in an environment variable of its
// own, never in that JSON. One connection per network, over TLS with the certificate checked, carries all of its
// links; one relay nick speaks for everybody, with the speaker's name in front, as IRC bridges usually do, so no
// Bridge account gets an IRC identity of its own.
//
// What is relayed, and what is not:
//   - Bridge → IRC: the stored text of a plain channel message, as `<name> text`. Not files, stickers or encrypted
//     messages (they have no text the server could read), and never what came from IRC itself.
//   - IRC → Bridge: what is said in a linked IRC channel, through the Bridge server's AutoMod as a machine
//     principal (`irc:<network>`), as an incoming webhook is. It pings nobody: such a message is written as an
//     integration's, outside the path that notifies members.
//
// The connections live in the process that has this configuration. Messages sent on other processes of the same
// deployment reach it through Socket.IO's server-to-server events.

import { connect as tlsConnect } from 'node:tls';
import type { Duplex } from 'node:stream';

import { IrcConnection } from './connection';
import type { IrcEnd, IrcLine } from './connection';
import { isChannelName, isNick } from './protocol';

export interface IrcLink {
  serverId: string;
  channelId: string;
  ircChannel: string;
}

export interface IrcNetwork {
  /** A short name of the operator's choosing: it names the network in logs and in `irc:<name>`. */
  name: string;
  host: string;
  port: number;
  nick: string;
  sasl?: { user: string; password: string };
  links: IrcLink[];
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * The operator's configuration, checked. A configuration that is wrong in any part is refused whole: a link half
 * set up would relay where the operator did not mean it to.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): IrcNetwork[] {
  const raw = env.BRIDGE_IRC_LINKS;
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('BRIDGE_IRC_LINKS is not JSON');
  }
  const networks = (parsed as { networks?: unknown }).networks;
  if (!Array.isArray(networks)) throw new Error('BRIDGE_IRC_LINKS has no list of networks');
  const names = new Set<string>();
  const linked = new Set<string>();
  return networks.map((n: Record<string, unknown>, i) => {
    const where = `BRIDGE_IRC_LINKS network ${i + 1}`;
    const name = String(n.name ?? '');
    if (!NAME.test(name) || names.has(name)) throw new Error(`${where}: a name of its own, in small letters, is needed`);
    names.add(name);
    const host = String(n.host ?? '');
    if (!/^[A-Za-z0-9.-]{1,253}$/.test(host) || !host.includes('.')) throw new Error(`${where}: not a host name`);
    const port = n.port === undefined ? 6697 : Number(n.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${where}: not a port`);
    const nick = String(n.nick ?? '');
    if (!isNick(nick)) throw new Error(`${where}: not a nick IRC takes`);
    let sasl: IrcNetwork['sasl'];
    if (n.sasl !== undefined) {
      const s = n.sasl as Record<string, unknown>;
      const user = String(s.user ?? '');
      const variable = String(s.passwordEnv ?? '');
      if (!user || !/^[A-Z][A-Z0-9_]{2,63}$/.test(variable)) throw new Error(`${where}: SASL needs a user and the variable of its password`);
      const password = env[variable];
      if (!password) throw new Error(`${where}: ${variable} holds no password`);
      sasl = { user, password };
    }
    if (!Array.isArray(n.links) || n.links.length === 0) throw new Error(`${where}: no links`);
    const links = n.links.map((l: Record<string, unknown>) => {
      const link = { serverId: String(l.serverId ?? ''), channelId: String(l.channelId ?? ''), ircChannel: String(l.ircChannel ?? '') };
      if (!link.serverId || !link.channelId) throw new Error(`${where}: a link needs a server and a channel`);
      if (!isChannelName(link.ircChannel)) throw new Error(`${where}: ${link.ircChannel} is not an IRC channel`);
      // One Bridge channel is linked to one IRC channel: two would relay each message twice.
      if (linked.has(link.channelId)) throw new Error(`${where}: channel ${link.channelId} is linked twice`);
      linked.add(link.channelId);
      return link;
    });
    return { name, host, port, nick, sasl, links };
  });
}

/** What a message from Bridge needs to be relayed. */
export interface BridgeMessage {
  serverId: string;
  channelId: string;
  userId: string;
  displayName?: string | null;
  username?: string | null;
  content?: string | null;
  type?: string | null;
}

/** Where a line from IRC is written: moderation, then storage and delivery. Given by the server. */
export interface IrcSink {
  refused(input: { principalId: string; serverId: string; channelId: string; displayName: string; content: string }): Promise<boolean>;
  write(input: { network: string; serverId: string; channelId: string; nick: string; content: string }): Promise<void>;
}

export interface LinkEvents {
  log(event: string, detail: Record<string, unknown>): void;
}

export type Dial = (network: IrcNetwork) => Duplex;

/** Over TLS, the network's certificate checked against the system's roots and the host's name. */
export const dialTls: Dial = (network) =>
  tlsConnect({ host: network.host, port: network.port, servername: network.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' });

/** After the connection ended: a few seconds, doubling up to five minutes; a refused account waits a quarter hour. */
export function backoff(attempt: number, why: IrcEnd): number {
  if (why === 'sasl-refused' || why === 'nick-taken') return 15 * 60_000;
  return Math.min(300_000, 5_000 * 2 ** Math.min(attempt, 6));
}

export class IrcLinks {
  private readonly connections = new Map<string, IrcConnection>();
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(
    private readonly networks: IrcNetwork[],
    private readonly sink: IrcSink,
    private readonly events: LinkEvents,
    private readonly dial: Dial = dialTls,
    private readonly wait: (attempt: number, why: IrcEnd) => number = backoff,
  ) {}

  start(): void {
    for (const network of this.networks) this.open(network);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const c of this.connections.values()) c.quit();
    this.connections.clear();
  }

  /** The connection of a network, once it is there. */
  connection(name: string): IrcConnection | undefined {
    return this.connections.get(name);
  }

  private open(network: IrcNetwork): void {
    if (this.stopped) return;
    let socket: Duplex;
    try {
      socket = this.dial(network);
    } catch (err) {
      this.retry(network, 'error', err instanceof Error ? err.message : String(err));
      return;
    }
    const connection = new IrcConnection(socket, {
      nick: network.nick,
      sasl: network.sasl,
      channels: [...new Set(network.links.map((l) => l.ircChannel))],
    });
    this.connections.set(network.name, connection);
    connection.on('registered', (nick) => {
      this.attempts.set(network.name, 0);
      this.events.log('irc.registered', { network: network.name, nick });
    });
    connection.on('line', (line) => void this.relayIn(network, line));
    connection.on('ended', (why, detail) => {
      if (this.connections.get(network.name) === connection) this.connections.delete(network.name);
      this.retry(network, why, detail);
    });
  }

  private retry(network: IrcNetwork, why: IrcEnd, detail?: string): void {
    if (this.stopped) return;
    const attempt = this.attempts.get(network.name) ?? 0;
    this.attempts.set(network.name, attempt + 1);
    const wait = this.wait(attempt, why);
    this.events.log('irc.ended', { network: network.name, why, detail, retryInMs: wait });
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.open(network);
    }, wait);
    timer.unref?.();
    this.timers.add(timer);
  }

  /** A message sent on Bridge, to the IRC channel its channel is linked to. Returns the lines sent. */
  relayOut(message: BridgeMessage): number {
    if (this.stopped) return 0;
    // Never what came from IRC: it would go round for ever.
    if (message.userId.startsWith('irc:')) return 0;
    if (message.type && message.type !== 'normal' && message.type !== 'text') return 0;
    const text = String(message.content ?? '').trim();
    if (!text) return 0;
    const name = String(message.displayName || message.username || 'someone').replace(/[\r\n\0]/g, ' ').slice(0, 64);
    let sent = 0;
    for (const network of this.networks) {
      const connection = this.connections.get(network.name);
      if (!connection?.registered) continue;
      for (const link of network.links) {
        if (link.channelId !== message.channelId || link.serverId !== message.serverId) continue;
        sent += connection.say(link.ircChannel, `<${name}> ${text}`);
      }
    }
    return sent;
  }

  private async relayIn(network: IrcNetwork, line: IrcLine): Promise<void> {
    const links = network.links.filter((l) => l.ircChannel.toLowerCase() === line.channel.toLowerCase());
    const content = line.action ? `*${line.nick} ${line.text}*` : line.text;
    if (!content.trim()) return;
    for (const link of links) {
      const principal = { principalId: `irc:${network.name}`, serverId: link.serverId, channelId: link.channelId, displayName: `${line.nick} (IRC)`, content };
      try {
        if (await this.sink.refused(principal)) {
          this.events.log('irc.in.refused', { network: network.name, channelId: link.channelId });
          continue;
        }
        await this.sink.write({ network: network.name, serverId: link.serverId, channelId: link.channelId, nick: line.nick, content });
      } catch (err) {
        // Moderation or storage unavailable: the line is not written (fail closed).
        this.events.log('irc.in.failed', { network: network.name, channelId: link.channelId, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
