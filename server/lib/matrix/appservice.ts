// server/lib/matrix/appservice.ts — Bridge channels linked to Matrix rooms, as a Matrix application service
// (D10-05-45; Matrix Application Service API v1).
//
// Off unless the operator configures it: `BRIDGE_MATRIX_LINKS` names the homeserver the operator runs or uses, the
// bot's user, and which Bridge channel is linked to which room; the two tokens of the registration are in
// environment variables of their own. The homeserver needs the registration (`registrationYaml`), which only its
// administrator can add.
//
// As the IRC links: one bot speaks for everybody, with the speaker's name in front, so no Bridge account gets a
// Matrix identity of its own; what comes from Matrix goes through the Bridge server's AutoMod as a machine principal
// (`matrix:<server name>`), is written as an integration's message and pings nobody. Plain text only: no files, and
// never an encrypted message on either side (an encrypted Matrix room sends `m.room.encrypted`, which is not read).

import { timingSafeEqual } from 'node:crypto';

import type { BridgeMessage, IrcSink as Sink, LinkEvents } from '../irc/links';

export interface MatrixLink {
  serverId: string;
  channelId: string;
  roomId: string;
}

export interface MatrixConfig {
  /** Where the homeserver's client API is, `https://…`. */
  homeserver: string;
  /** The homeserver's name, the part after the colon of its user ids. */
  serverName: string;
  /** The bot's user name; its id is `@<botLocalpart>:<serverName>`. */
  botLocalpart: string;
  asToken: string;
  hsToken: string;
  /** The homeserver is on the operator's own network (the check that requests go only to public addresses is off). */
  local: boolean;
  links: MatrixLink[];
}

const LOCALPART = /^[a-z0-9._=/-]{1,64}$/;
const ROOM = /^![A-Za-z0-9._~-]+:[A-Za-z0-9.-]+(:\d+)?$/;

/** The operator's configuration, checked; wrong in any part, it is refused whole. `null` when it is not set. */
export function readMatrixConfig(env: NodeJS.ProcessEnv = process.env): MatrixConfig | null {
  const raw = env.BRIDGE_MATRIX_LINKS;
  if (!raw || !raw.trim()) return null;
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error('BRIDGE_MATRIX_LINKS is not JSON');
  }
  const homeserver = String(c.homeserver ?? '');
  const local = c.local === true;
  let url: URL;
  try {
    url = new URL(homeserver);
  } catch {
    throw new Error('BRIDGE_MATRIX_LINKS: homeserver is not an address');
  }
  // Tokens go with every request: only over TLS, unless the homeserver is on the operator's own network.
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('BRIDGE_MATRIX_LINKS: the homeserver must be https');
  const serverName = String(c.serverName ?? '');
  if (!/^[A-Za-z0-9.-]{1,253}(:\d+)?$/.test(serverName)) throw new Error('BRIDGE_MATRIX_LINKS: serverName is not a server name');
  const botLocalpart = String(c.botLocalpart ?? 'bridge');
  if (!LOCALPART.test(botLocalpart)) throw new Error('BRIDGE_MATRIX_LINKS: botLocalpart is not a Matrix user name');
  const token = (key: string) => {
    const variable = String(c[key] ?? '');
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(variable)) throw new Error(`BRIDGE_MATRIX_LINKS: ${key} names no variable`);
    const value = env[variable];
    if (!value || value.length < 32) throw new Error(`BRIDGE_MATRIX_LINKS: ${variable} holds no token of 32 characters or more`);
    return value;
  };
  const asToken = token('asTokenEnv');
  const hsToken = token('hsTokenEnv');
  if (asToken === hsToken) throw new Error('BRIDGE_MATRIX_LINKS: the two tokens must differ');
  if (!Array.isArray(c.links) || c.links.length === 0) throw new Error('BRIDGE_MATRIX_LINKS: no links');
  const seen = new Set<string>();
  const links = c.links.map((l: Record<string, unknown>) => {
    const link = { serverId: String(l.serverId ?? ''), channelId: String(l.channelId ?? ''), roomId: String(l.roomId ?? '') };
    if (!link.serverId || !link.channelId) throw new Error('BRIDGE_MATRIX_LINKS: a link needs a server and a channel');
    if (!ROOM.test(link.roomId)) throw new Error(`BRIDGE_MATRIX_LINKS: ${link.roomId} is not a room id`);
    if (seen.has(link.channelId)) throw new Error(`BRIDGE_MATRIX_LINKS: channel ${link.channelId} is linked twice`);
    seen.add(link.channelId);
    return link;
  });
  return { homeserver: url.origin, serverName, botLocalpart, asToken, hsToken, local, links };
}

/** The registration the homeserver's administrator adds: the bot alone is the service's, no other user or room. */
export function registrationYaml(config: MatrixConfig, url: string, id = 'bridge'): string {
  const bot = config.botLocalpart.replace(/[.$^*+?()[\]{}|\\]/g, '\\$&');
  const host = config.serverName.replace(/[.$^*+?()[\]{}|\\]/g, '\\$&');
  return [
    `id: ${JSON.stringify(id)}`,
    `url: ${JSON.stringify(url)}`,
    `as_token: ${JSON.stringify(config.asToken)}`,
    `hs_token: ${JSON.stringify(config.hsToken)}`,
    `sender_localpart: ${JSON.stringify(config.botLocalpart)}`,
    'rate_limited: true',
    'namespaces:',
    '  users:',
    `    - exclusive: true`,
    `      regex: ${JSON.stringify(`@${bot}:${host}`)}`,
    '  aliases: []',
    '  rooms: []',
    '',
  ].join('\n');
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number }>;

interface MatrixEvent {
  type?: unknown;
  room_id?: unknown;
  sender?: unknown;
  event_id?: unknown;
  content?: { msgtype?: unknown; body?: unknown } | null;
}

const sameToken = (given: string, wanted: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(wanted);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** How many transaction ids are remembered, so that a homeserver sending one again is answered without writing it twice. */
const REMEMBERED = 1_000;

export class MatrixLinks {
  private readonly done: string[] = [];
  private readonly doneSet = new Set<string>();
  private sent = 0;
  readonly botId: string;

  constructor(
    private readonly config: MatrixConfig,
    private readonly sink: Sink,
    private readonly events: LinkEvents,
    private readonly fetch: Fetch,
  ) {
    this.botId = `@${config.botLocalpart}:${config.serverName}`;
  }

  /** Whether a request comes from the homeserver: its token, as a bearer header (v1.4+) or the older query. */
  fromHomeserver(authorization: string | undefined, queryToken: unknown): boolean {
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    const given = bearer ?? (typeof queryToken === 'string' ? queryToken : '');
    return given !== '' && sameToken(given, this.config.hsToken);
  }

  /** `PUT /_matrix/app/v1/transactions/:txnId`: the events of the linked rooms, written into their channels. */
  async transaction(txnId: string, body: unknown): Promise<void> {
    if (this.doneSet.has(txnId)) return;
    const events = (body as { events?: unknown } | null)?.events;
    if (Array.isArray(events)) {
      for (const event of events as MatrixEvent[]) await this.relayIn(event);
    }
    this.doneSet.add(txnId);
    this.done.push(txnId);
    if (this.done.length > REMEMBERED) this.doneSet.delete(this.done.shift() as string);
  }

  private async relayIn(event: MatrixEvent): Promise<void> {
    if (event.type !== 'm.room.message' || typeof event.room_id !== 'string' || typeof event.sender !== 'string') return;
    // Never what the bot said itself: it would go round for ever.
    if (event.sender === this.botId) return;
    const msgtype = event.content?.msgtype;
    const body = event.content?.body;
    if (typeof body !== 'string' || !body.trim()) return;
    if (msgtype !== 'm.text' && msgtype !== 'm.emote' && msgtype !== 'm.notice') return;
    const name = (/^@([^:]+):/.exec(event.sender)?.[1] ?? event.sender).slice(0, 64);
    const content = msgtype === 'm.emote' ? `*${name} ${body}*` : body;
    for (const link of this.config.links.filter((l) => l.roomId === event.room_id)) {
      const principal = { principalId: `matrix:${this.config.serverName}`, serverId: link.serverId, channelId: link.channelId, displayName: `${name} (Matrix)`, content };
      try {
        if (await this.sink.refused(principal)) {
          this.events.log('matrix.in.refused', { roomId: link.roomId, channelId: link.channelId });
          continue;
        }
        await this.sink.write({ network: this.config.serverName, serverId: link.serverId, channelId: link.channelId, nick: `${name}`, content });
      } catch (err) {
        this.events.log('matrix.in.failed', { roomId: link.roomId, channelId: link.channelId, err: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /** The bot joins the linked rooms (a room that is not public has to invite it first). Returns the rooms joined. */
  async joinRooms(): Promise<number> {
    let joined = 0;
    for (const roomId of new Set(this.config.links.map((l) => l.roomId))) {
      try {
        const res = await this.fetch(`${this.config.homeserver}/_matrix/client/v3/join/${encodeURIComponent(roomId)}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.config.asToken}`, 'content-type': 'application/json' },
          body: '{}',
        });
        if (res.ok) joined += 1;
        else this.events.log('matrix.join.refused', { roomId, status: res.status });
      } catch (err) {
        this.events.log('matrix.join.failed', { roomId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return joined;
  }

  /** A message sent on Bridge, to the room its channel is linked to, said by the bot. Returns the rooms written to. */
  async relayOut(message: BridgeMessage): Promise<number> {
    if (message.userId.startsWith('matrix:')) return 0;
    if (message.type && message.type !== 'normal' && message.type !== 'text') return 0;
    const text = String(message.content ?? '').trim();
    if (!text) return 0;
    const name = String(message.displayName || message.username || 'someone').replace(/[\r\n\0]/g, ' ').slice(0, 64);
    let written = 0;
    for (const link of this.config.links) {
      if (link.channelId !== message.channelId || link.serverId !== message.serverId) continue;
      this.sent += 1;
      const txn = `bridge-${Date.now()}-${this.sent}`;
      const url = `${this.config.homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(link.roomId)}/send/m.room.message/${txn}`;
      try {
        const res = await this.fetch(url, {
          method: 'PUT',
          headers: { authorization: `Bearer ${this.config.asToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ msgtype: 'm.text', body: `${name}: ${text}` }),
        });
        if (res.ok) written += 1;
        else this.events.log('matrix.out.refused', { roomId: link.roomId, status: res.status });
      } catch (err) {
        this.events.log('matrix.out.failed', { roomId: link.roomId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return written;
  }
}
