// client/js/core/e2ee/courier.ts — carries encrypted conversations between this browser's device and the server.
//
// The same courier as the desktop's (prototypes/gpui-client/app/src/sealed/courier.rs), over the same routes
// (server/routes/e2ee.ts). One courier has the device to itself and does one thing after another: every request is
// queued, so the ratchets never move twice from the same state. What is said never reaches the server readable: the
// device seals it, the courier carries base64.

import { E2eeError, type Command, type DeviceId } from './device.ts';

/** The server keeps this many key packages at most; below half of it new ones are made. */
export const PACKAGES = 50;
/** How many times a conversation is looked at again before it is left for later. */
const TRIES = 12;
/** Keys are not replaced more often than this, however old the server says the lines are. */
const REFRESH_PAUSE_MS = 3_600_000;

export interface SealedState { group: string; epoch: number; head: number; since: number }
export interface SealedDevice { id: string; userId: string; client?: string | null; createdAt?: number | null }
export interface SealedConversation { state: SealedState | null; participants: string[]; devices: SealedDevice[] }
export interface SealedLine { position: number; at: number; bytes: string }
export interface SealedInvitation { conversationId: string; position: number; at: number; bytes: string }
export interface SealedAppend {
  group: string; epoch: number; id: string; bytes: string;
  change: { welcome: string | null; devices: string[]; replaces: string | null } | null;
}

/** A refusal of the server: its status and, where it gave one, its code (`STALE`, `DEVICE_GONE`…). */
export class PostError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(`the server refused (${status}${code ? ` ${code}` : ''})`);
    this.status = status;
    this.code = code;
  }
}

/** What the courier asks of the server. */
export interface Post {
  register(packages: string[], lastResort: string | null): Promise<number>;
  invitations(): Promise<SealedInvitation[]>;
  invitationDone(conversation: string): Promise<void>;
  conversation(conversation: string): Promise<SealedConversation>;
  packages(conversation: string, devices: string[]): Promise<Array<{ deviceId: string; package: string }>>;
  log(conversation: string, after: number): Promise<{ lines: SealedLine[]; state: SealedState | null }>;
  append(conversation: string, what: SealedAppend): Promise<number>;
}

/** The device in the worker (e2ee-client.ts): the module's answer, or an E2eeError. */
export interface DeviceDoor { ask(command: Command): Promise<Record<string, unknown>> }

export interface Room { group: string; epoch: number; position: number; members: DeviceId[]; planned: boolean; stopped: string | null; left: boolean }
export interface Line { position: number; entry: { id: string; sender: DeviceId | null; at: number; state: string; text?: string; edited?: boolean; [k: string]: unknown } }

/** How a conversation stands, for what the page shows. */
export type Standing = 'plain' | 'active' | 'outside' | 'stopped' | 'replaced' | 'behind';
export type Trouble = 'store' | 'not-reached' | 'nobody-ready' | 'code-changed' | 'no-such-device' | 'nothing-to-share' | 'not-done';
export type Tone = 'news' | 'quiet';

export interface CourierEvents {
  lines(conversation: string, lines: Line[], tone: Tone): void;
  standing(conversation: string, standing: Standing): void;
  trouble(kind: Trouble): void;
  /** A message that will not be sent; `nonce` is the row of the page it stood in. */
  failed(conversation: string, nonce: string, why: string): void;
  /** The server has the conversation unencrypted: the page sends it as before. */
  plain(conversation: string, text: string, nonce: string): void;
}

class Halt extends Error {
  readonly cause: unknown;
  readonly net: boolean;
  constructor(cause: unknown, net: boolean) {
    super(net ? 'the server could not be asked' : 'the device refused');
    this.cause = cause;
    this.net = net;
  }
}

const refusal = (error: unknown): string | null => (error instanceof PostError ? error.code : null);
const digits = (code: string): string => code.replace(/\D/g, '');
const sameDevice = (a: DeviceId, b: DeviceId) => a.user === b.user && a.device === b.device;

/** The two people a direct conversation is between, as its id says: `a_b`. The server does not choose them. */
export function pairOf(conversation: string, direct: boolean): string[] | null {
  return direct ? conversation.split('_') : null;
}

export class Courier {
  private readonly device: DeviceDoor;
  private readonly post: Post;
  private readonly events: CourierEvents;
  private readonly own: DeviceId;
  private readonly now: () => number;
  /** Direct conversations by id; a group is not in it. */
  private readonly direct = new Set<string>();
  /** Own devices whose code was compared here. */
  private readonly admitted = new Map<string, string>();
  /** Conversations the person chose to begin anew. */
  private readonly anew = new Set<string>();
  private readonly refreshed = new Map<string, number>();
  private readonly nonces = new Map<string, string>();
  private readonly known = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private registered = false;

  constructor(device: DeviceDoor, post: Post, own: DeviceId, events: CourierEvents, now: () => number = () => Date.now()) {
    this.device = device;
    this.post = post;
    this.own = own;
    this.events = events;
    this.now = now;
  }

  /** Runs one thing after another, whatever asked for it. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private ask(command: Command): Promise<Record<string, unknown>> {
    return this.device.ask(command);
  }

  private async room(conversation: string): Promise<Room | null> {
    return (await this.ask({ op: 'conversation', conversation })).conversation as Room | null;
  }

  // ── being there ───────────────────────────────────────────────────────────

  /** Say that this device is here, and hand in key packages when few are left. */
  register(): Promise<boolean> {
    return this.serial(() => this.registerNow());
  }

  private async registerNow(): Promise<boolean> {
    try {
      const count = await this.post.register([], null);
      if (count >= PACKAGES / 2) return (this.registered = true);
      // One more than the server keeps: the last is used again when all others are taken.
      const made = (await this.ask({ op: 'keyPackages', count: PACKAGES + 1 })).packages as string[];
      await this.post.register(made.slice(0, PACKAGES), made[PACKAGES] as string);
      return (this.registered = true);
    } catch {
      return (this.registered = false);
    }
  }

  /** The page knows these conversations; the direct ones are between the two people in their id. */
  know(conversation: string, direct: boolean): void {
    this.known.add(conversation);
    if (direct) this.direct.add(conversation);
    else this.direct.delete(conversation);
  }

  /** Back online, or the server said there is something new in `conversation`. */
  settle(conversation: string, tone: Tone = 'news'): Promise<void> {
    return this.serial(async () => {
      if (!this.registered) await this.registerNow();
      await this.settleNow(conversation, tone);
    });
  }

  private async settleNow(conversation: string, tone: Tone): Promise<void> {
    try {
      const standing = await this.trySettle(conversation, tone);
      this.events.standing(conversation, standing);
    } catch (error) {
      const halt = error instanceof Halt ? error : new Halt(error, false);
      if (!halt.net) this.events.trouble('store');
      // What is known here stays known: nothing is sent readable meanwhile.
      if (!halt.net || await this.isHere(conversation).catch(() => false)) this.events.standing(conversation, 'stopped');
    }
  }

  private async isHere(conversation: string): Promise<boolean> {
    return (await this.room(conversation)) !== null;
  }

  private async net<T>(work: Promise<T>): Promise<T> {
    try { return await work; } catch (error) { throw new Halt(error, true); }
  }

  private async trySettle(conversation: string, tone: Tone): Promise<Standing> {
    for (let i = 0; i < TRIES; i += 1) {
      const info = await this.net(this.post.conversation(conversation));
      const ended = await this.catchUp(conversation, info, tone);
      if (ended) return ended;
      await this.planMembers(conversation, info);
      if (!await this.flush(conversation, info)) return 'active';
    }
    throw new Halt(new Error('the conversation keeps changing'), true);
  }

  /** `null` once this device has all there is and may go on. */
  private async catchUp(conversation: string, info: SealedConversation, tone: Tone): Promise<Standing | null> {
    let here = await this.room(conversation);
    const state = info.state;
    if (!state) {
      if (!here) return 'plain';
      return here.epoch === 0 ? null : 'stopped';
    }
    // Begun here, but somebody else was first.
    if (here && here.epoch === 0 && here.group !== state.group && !this.anew.has(conversation)) {
      await this.ask({ op: 'abandon', conversation });
      here = null;
    }
    if (!here || here.left) {
      if (!await this.join(conversation)) return 'outside';
      here = (await this.room(conversation)) as Room;
    }
    if (here.stopped) return 'stopped';
    if (here.group !== state.group) return here.epoch === 0 && this.anew.has(conversation) ? null : 'replaced';
    if (here.epoch === 0) {
      this.anew.delete(conversation);
      await this.ask({ op: 'beginAfter', conversation, position: state.since - 1 });
    }
    return this.readLog(conversation, tone);
  }

  private async readLog(conversation: string, tone: Tone): Promise<Standing | null> {
    for (;;) {
      const after = ((await this.room(conversation)) as Room).position;
      let log: { lines: SealedLine[] };
      try {
        log = await this.post.log(conversation, after);
      } catch (error) {
        if (refusal(error) === 'TOO_FAR_BEHIND') return 'behind';
        throw new Halt(error, true);
      }
      if (!log.lines.length) return null;
      const fresh: Line[] = [];
      let ended: Standing | null = null;
      for (const line of log.lines) {
        try {
          const received = await this.ask({ op: 'receive', conversation, position: line.position, at: line.at, bytes: line.bytes });
          fresh.push(...(received.entries as Line[]));
        } catch (error) {
          if (error instanceof E2eeError && error.kind === 'refused') ended = 'stopped';
          else {
            if (fresh.length) this.events.lines(conversation, fresh, tone);
            throw new Halt(error, false);
          }
        }
        if ((await this.room(conversation))?.left) ended = 'outside';
        if (ended) break;
      }
      if (fresh.length) this.events.lines(conversation, fresh, tone);
      if (ended) return ended;
    }
  }

  /** Take the invitation that waits for this device, if one does. */
  private async join(conversation: string): Promise<boolean> {
    const all = await this.net(this.post.invitations());
    const invited = all.find((one) => one.conversationId === conversation);
    if (!invited) return false;
    try {
      const received = await this.ask({
        op: 'join', conversation, people: pairOf(conversation, this.direct.has(conversation)),
        invitation: { position: invited.position, at: invited.at, bytes: invited.bytes },
      });
      this.events.lines(conversation, received.entries as Line[], 'quiet');
    } catch (error) {
      // Of no use: what it was made for is not here, or it breaks a rule.
      if (error instanceof E2eeError && (error.kind === 'refused' || error.kind === 'protocol')) {
        await this.net(this.post.invitationDone(conversation));
        return false;
      }
      throw new Halt(error, false);
    }
    await this.net(this.post.invitationDone(conversation));
    await this.registerNow();
    return true;
  }

  // ── members ───────────────────────────────────────────────────────────────

  /** The code of a device of one's own that is let in already: compared here, or in another conversation. */
  private async vouched(of: DeviceId, but: string): Promise<string | null> {
    const compared = this.admitted.get(of.device);
    if (compared) return compared;
    for (const other of this.known) {
      if (other === but) continue;
      const inside = await this.ask({ op: 'codeInside', conversation: other, of }).catch(() => ({ code: null }));
      if (typeof inside.code === 'string') return inside.code;
    }
    return null;
  }

  private async planMembers(conversation: string, info: SealedConversation): Promise<void> {
    const room = await this.room(conversation);
    if (!room || room.planned) return;
    const present = info.devices
      .filter((d) => info.participants.includes(d.userId))
      .map((d) => ({ user: d.userId, device: d.id }));
    const isPresent = (d: DeviceId) => present.some((p) => sameDevice(p, d));
    const inside = (user: string) => room.members.some((m) => m.user === user && isPresent(m));
    const wanted: DeviceId[] = [];
    for (const device of present.filter((d) => !room.members.some((m) => sameDevice(m, d)))) {
      // Whoever is in it lets their further devices in themselves; one's own only after a compared code.
      const wants = device.user === this.own.user ? (await this.vouched(device, conversation)) !== null : !inside(device.user);
      if (wants) wanted.push(device);
    }
    const add = wanted.length ? await this.fetchPackages(conversation, wanted) : [];
    const remains = (user: string) => inside(user) || add.some((a) => a.device.user === user);
    const gone = room.members
      .filter((m) => !sameDevice(m, this.own) && !isPresent(m))
      // Somebody signed out everywhere still reads this when they come back.
      .filter((m) => !info.participants.includes(m.user) || remains(m.user));
    const rested = this.now() - (this.refreshed.get(conversation) ?? -Infinity) >= REFRESH_PAUSE_MS;
    const refresh = rested && room.members.length > 1
      && (await this.ask({ op: 'wantsRefresh', conversation, now: this.now() })).refresh === true;
    if (room.epoch === 0 || refresh || add.length || gone.length) {
      await this.ask({ op: 'plan', conversation, add: add.map((a) => ({ device: a.device, keyPackage: a.keyPackage })), remove: gone });
      // Every change replaces the keys of the device that makes it.
      this.refreshed.set(conversation, this.now());
    }
  }

  private async fetchPackages(conversation: string, wanted: DeviceId[]): Promise<Array<{ device: DeviceId; keyPackage: string }>> {
    let packages: Array<{ deviceId: string; package: string }>;
    try {
      packages = await this.post.packages(conversation, wanted.map((d) => d.device));
    } catch (error) {
      // Gone since, or nothing may be sent there: it goes on without them.
      if (refusal(error)) return [];
      throw new Halt(error, true);
    }
    const add: Array<{ device: DeviceId; keyPackage: string }> = [];
    for (const one of packages) {
      const of = wanted.find((d) => d.device === one.deviceId);
      if (!of) continue;
      const code = await this.ask({ op: 'codeIn', of, keyPackage: one.package }).then((a) => a.code as string, () => null);
      if (code === null) continue;
      if (of.user === this.own.user && (await this.vouched(of, conversation)) !== code) {
        this.admitted.delete(of.device);
        this.events.trouble('code-changed');
        continue;
      }
      add.push({ device: of, keyPackage: one.package });
    }
    return add;
  }

  /** The code was read off another device of one's own; it is let into every conversation. */
  admit(code: string): Promise<void> {
    return this.serial(async () => {
      const wanted = digits(code);
      const rooms: string[] = [];
      for (const id of this.known) if (await this.isHere(id)) rooms.push(id);
      const first = rooms[0];
      if (!first) return this.events.trouble('nothing-to-share');
      let found: { device: DeviceId; code: string } | null;
      try {
        found = await this.findOwn(first, wanted);
      } catch {
        return this.events.trouble('not-reached');
      }
      if (!found) return this.events.trouble('no-such-device');
      this.admitted.set(found.device.device, found.code);
      for (const id of rooms) await this.settleNow(id, 'quiet');
    });
  }

  private async findOwn(conversation: string, wanted: string): Promise<{ device: DeviceId; code: string } | null> {
    const info = await this.post.conversation(conversation);
    const own = info.devices
      .filter((d) => d.userId === this.own.user && d.id !== this.own.device)
      .map((d) => ({ user: d.userId, device: d.id }));
    if (!own.length) return null;
    for (const one of await this.post.packages(conversation, own.map((d) => d.device))) {
      const of = own.find((d) => d.device === one.deviceId);
      if (!of) continue;
      const code = await this.ask({ op: 'codeIn', of, keyPackage: one.package }).then((a) => a.code as string, () => null);
      if (code !== null && digits(code) === wanted) return { device: of, code };
    }
    return null;
  }

  // ── sending ───────────────────────────────────────────────────────────────

  /** Hand the server what waits. True when the conversation has to be looked at again. */
  private async flush(conversation: string, info: SealedConversation): Promise<boolean> {
    let out: Array<Record<string, unknown>>;
    try {
      out = (await this.ask({ op: 'outgoing', conversation })).outgoing as Array<Record<string, unknown>>;
    } catch (error) {
      // Somebody's keys changed: it waits for the person.
      if (error instanceof E2eeError && error.kind === 'refused') return false;
      throw new Halt(error, false);
    }
    const group = (await this.room(conversation))?.group;
    if (!group) return false;
    let sent = false;
    for (const one of out) {
      const what = appendOf(one, group, info);
      try {
        await this.post.append(conversation, what);
        sent = true;
      } catch (error) {
        const code = refusal(error);
        if (code === 'STALE') return true;
        if (code === 'DEVICE_GONE') {
          await this.ask({ op: 'unplan', conversation });
          return true;
        }
        // Not the connection, so trying again is of no use.
        if (code && (error as PostError).status !== 429) {
          if (what.change) await this.ask({ op: 'unplan', conversation });
          await this.failWaiting(conversation, code);
          return false;
        }
        throw new Halt(error, true);
      }
    }
    return sent;
  }

  /** Nothing of this conversation that still waits is going to be sent. */
  private async failWaiting(conversation: string, why: string): Promise<void> {
    const waiting = (await this.ask({ op: 'waiting', conversation }).catch(() => ({ waiting: [] }))).waiting as Array<{ id: string }>;
    for (const one of waiting) {
      await this.ask({ op: 'discard', conversation, id: one.id }).catch(() => undefined);
      const nonce = this.nonces.get(one.id) ?? one.id;
      this.nonces.delete(one.id);
      this.events.failed(conversation, nonce, why);
    }
  }

  /** A message of the page, under `nonce` until it is delivered. */
  send(conversation: string, text: string, nonce: string): Promise<void> {
    return this.serial(async () => {
      if ([...this.nonces.values()].includes(nonce)) return this.settleNow(conversation, 'quiet');
      if (!await this.isHere(conversation)) {
        // Whether it goes sealed or readable is the server's record to say; it refuses readable into a sealed one.
        let info: SealedConversation;
        try { info = await this.post.conversation(conversation); } catch (error) {
          return this.events.failed(conversation, nonce, refusal(error) ?? 'NOT_REACHED');
        }
        if (!info.state) return this.events.plain(conversation, text, nonce);
        await this.settleNow(conversation, 'quiet');
      }
      await this.say(conversation, { kind: 'text', text }, nonce);
    });
  }

  private async say(conversation: string, payload: Record<string, unknown>, nonce: string): Promise<void> {
    let id: string;
    try {
      id = (await this.ask({ op: 'send', conversation, payload })).id as string;
    } catch (error) {
      return this.events.failed(conversation, nonce, error instanceof E2eeError && error.kind === 'refused' ? 'KEYS_CHANGED' : 'NOT_OPEN');
    }
    this.nonces.set(id, nonce);
    await this.settleNow(conversation, 'quiet');
  }

  edit(conversation: string, target: string, text: string): Promise<void> {
    return this.serial(() => this.alter(conversation, { kind: 'edit', target, text }));
  }

  remove(conversation: string, target: string): Promise<void> {
    return this.serial(() => this.alter(conversation, { kind: 'delete', target }));
  }

  private async alter(conversation: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.ask({ op: 'send', conversation, payload });
    } catch {
      return this.events.trouble('not-done');
    }
    await this.settleNow(conversation, 'quiet');
  }

  // ── beginning and giving up ──────────────────────────────────────────────

  /** The person begins encryption here, after a confirmation. It is not taken back. */
  begin(conversation: string): Promise<void> {
    return this.serial(async () => {
      let info: SealedConversation;
      try { info = await this.post.conversation(conversation); } catch { return this.events.trouble('not-reached'); }
      if (!info.state) {
        if (!othersReady(info, this.own.user)) return this.events.trouble('nobody-ready');
        if (!await this.isHere(conversation)) {
          try {
            await this.ask({ op: 'begin', conversation, people: pairOf(conversation, this.direct.has(conversation)) });
          } catch {
            return this.events.trouble('store');
          }
        }
      }
      await this.settleNow(conversation, 'quiet');
    });
  }

  /** Begin again, for a conversation this device cannot follow any more. */
  restart(conversation: string): Promise<void> {
    return this.serial(async () => {
      let info: SealedConversation;
      try { info = await this.post.conversation(conversation); } catch { return this.events.trouble('not-reached'); }
      if (!othersReady(info, this.own.user)) return this.events.trouble('nobody-ready');
      await this.giveUp(conversation);
      try {
        await this.ask({ op: 'begin', conversation, people: pairOf(conversation, this.direct.has(conversation)) });
      } catch {
        return this.events.trouble('store');
      }
      this.anew.add(conversation);
      await this.settleNow(conversation, 'quiet');
    });
  }

  /** Let go of what this device had, to be let in again by the others. */
  rejoin(conversation: string): Promise<void> {
    return this.serial(async () => {
      await this.giveUp(conversation);
      await this.settleNow(conversation, 'quiet');
    });
  }

  private async giveUp(conversation: string): Promise<void> {
    await this.failWaiting(conversation, 'NOT_OPEN');
    await this.ask({ op: 'abandon', conversation }).catch(() => undefined);
  }

  // ── who somebody is ──────────────────────────────────────────────────────

  safetyCode(conversation: string, user: string): Promise<string> {
    return this.serial(async () => (await this.ask({ op: 'safetyCode', conversation, user })).code as string);
  }

  trust(conversation: string, user: string): Promise<'verified' | 'unverified' | 'changed'> {
    return this.serial(async () => (await this.ask({ op: 'trust', conversation, user })).trust as 'verified' | 'unverified' | 'changed');
  }

  /** The codes were compared and found the same (`verify`), or the person goes on without (`accept`). */
  decide(conversation: string, user: string, code: string, how: 'verify' | 'accept'): Promise<void> {
    return this.serial(async () => {
      try {
        await this.ask({ op: how, conversation, user, code });
      } catch {
        this.events.trouble('code-changed');
      }
      await this.settleNow(conversation, 'quiet');
    });
  }

  /** The lines before `before`, the oldest first. */
  page(conversation: string, before: number | null, limit = 50): Promise<Line[]> {
    return this.serial(async () => (await this.ask({ op: 'entries', conversation, before, limit })).entries as Line[]);
  }
}

function othersReady(info: SealedConversation, me: string): boolean {
  return info.participants.some((user) => user !== me && info.devices.some((d) => d.userId === user));
}

function appendOf(one: Record<string, unknown>, group: string, info: SealedConversation): SealedAppend {
  const base = { group, epoch: one.epoch as number, id: one.id as string, bytes: one.bytes as string };
  if (one.kind !== 'change') return { ...base, change: null };
  const givenUp = info.state?.group;
  return {
    ...base,
    change: {
      welcome: one.welcome as string | null,
      devices: (one.welcomed as DeviceId[]).map((d) => d.device),
      replaces: givenUp && givenUp !== group ? givenUp : null,
    },
  };
}
