// A delivery service with the rules of server/routes/e2ee.ts and E2eeRepository.append, and a device that keeps
// the rules of rust/bridge-e2ee's JSON (bridge-e2ee-wasm) without its cryptography. The courier is tested against
// both here; in the Rust job the same server is used with the real module (rust/bridge-e2ee-wasm/web).
//
// Plain TypeScript that Node runs as it is.

import { E2eeError, type Command, type DeviceId } from '../../js/core/e2ee/device.ts';
import { PostError, type Post, type SealedAppend, type SealedConversation, type SealedInvitation, type SealedLine, type SealedState } from '../../js/core/e2ee/courier.ts';

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const unb64 = (text: string): unknown => JSON.parse(Buffer.from(text, 'base64').toString('utf8'));

interface Stored { group: string; epoch: number; head: number; since: number }
interface LogRow extends SealedLine { device: string; id: string }

/** The server: devices of people, key packages, one ordered log per conversation, invitations. */
export class DeliveryService {
  readonly devices = new Map<string, { userId: string; packages: string[]; lastResort: string | null }>();
  readonly conversations = new Map<string, { participants: string[]; state: Stored | null; log: LogRow[] }>();
  readonly invitations = new Map<string, SealedInvitation[]>();
  now = 1_000;
  /** Calls that fail as the network would, by name, once each. */
  readonly down = new Set<string>();
  /** Refusals to give once, by route name. */
  readonly refuseOnce = new Map<string, PostError>();

  room(id: string, participants: string[]): void {
    this.conversations.set(id, { participants, state: null, log: [] });
  }

  signOut(device: string): void { this.devices.delete(device); }

  /** What one device may ask: the routes, as that device. */
  as(user: string, device: string): Post {
    const gate = (name: string) => {
      if (this.down.delete(name)) throw new Error('offline');
      const refusal = this.refuseOnce.get(name);
      if (refusal) { this.refuseOnce.delete(name); throw refusal; }
      if (name !== 'register' && this.devices.get(device)?.userId !== user) throw new PostError(403, 'UNKNOWN_DEVICE');
    };
    const room = (id: string) => {
      const found = this.conversations.get(id);
      if (!found || !found.participants.includes(user)) throw new PostError(404, 'NOT_FOUND');
      return found;
    };
    const present = (participants: string[]) => [...this.devices].filter(([, d]) => participants.includes(d.userId));
    return {
      register: async (packages, lastResort) => {
        gate('register');
        const known = this.devices.get(device);
        if (known && known.userId !== user) throw new PostError(409, 'DEVICE_TAKEN');
        const next = known ?? { userId: user, packages: [], lastResort: null };
        next.packages.push(...packages);
        next.packages.splice(0, Math.max(0, next.packages.length - 100));
        if (lastResort) next.lastResort = lastResort;
        this.devices.set(device, next);
        return next.packages.length;
      },
      invitations: async () => { gate('invitations'); return [...(this.invitations.get(device) ?? [])]; },
      invitationDone: async (id) => {
        gate('invitationDone');
        this.invitations.set(device, (this.invitations.get(device) ?? []).filter((one) => one.conversationId !== id));
      },
      conversation: async (id): Promise<SealedConversation> => {
        gate('conversation');
        const found = room(id);
        const state: SealedState | null = found.state ? { ...found.state } : null;
        return { state, participants: [...found.participants], devices: present(found.participants).map(([id2, d]) => ({ id: id2, userId: d.userId })) };
      },
      packages: async (id, wanted) => {
        gate('packages');
        const found = room(id);
        const here = new Set(present(found.participants).map(([id2]) => id2));
        if (!wanted.every((one) => here.has(one))) throw new PostError(409, 'DEVICE_GONE');
        return [...new Set(wanted)].flatMap((one) => {
          const d = this.devices.get(one)!;
          const taken = d.packages.shift() ?? d.lastResort;
          return taken ? [{ deviceId: one, package: taken }] : [];
        });
      },
      log: async (id, after) => {
        gate('log');
        const found = room(id);
        const lines = found.log.filter((line) => line.position > after).slice(0, 100);
        const first = lines[0]?.position;
        const gone = first === undefined ? after < (found.state?.head ?? 0) : first > after + 1;
        if (gone) throw new PostError(410, 'TOO_FAR_BEHIND');
        return { lines: lines.map(({ position, at, bytes }) => ({ position, at, bytes })), state: found.state ? { ...found.state } : null };
      },
      append: async (id, what: SealedAppend) => {
        gate('append');
        const found = room(id);
        if (what.change) {
          const here = new Set(present(found.participants).map(([id2]) => id2));
          if (!what.change.devices.every((one) => here.has(one))) throw new PostError(409, 'DEVICE_GONE');
        }
        const begins = Boolean(what.change) && what.epoch === 0;
        if (begins && !found.state) found.state = { group: what.group, epoch: 0, head: found.log.at(-1)?.position ?? 0, since: 1 };
        const state = found.state;
        if (!state) throw new PostError(409, 'STALE');
        const before = found.log.find((line) => line.device === device && line.id === what.id);
        if (before) return before.position;
        const anew = begins && state.group !== what.group && what.change?.replaces === state.group;
        if (!anew && (state.group !== what.group || state.epoch !== what.epoch)) throw new PostError(409, 'STALE');
        const position = state.head + 1;
        this.now += 1;
        found.log.push({ position, at: this.now, bytes: what.bytes, device, id: what.id });
        found.state = { group: what.group, epoch: what.change ? what.epoch + 1 : what.epoch, head: position, since: anew ? position : state.since };
        if (anew) for (const [d, list] of this.invitations) this.invitations.set(d, list.filter((one) => one.conversationId !== id));
        if (what.change?.welcome) {
          for (const d of what.change.devices) {
            const list = (this.invitations.get(d) ?? []).filter((one) => one.conversationId !== id);
            list.push({ conversationId: id, position, at: this.now, bytes: what.change.welcome });
            this.invitations.set(d, list);
          }
        }
        return position;
      },
    };
  }

  /** Throw away the log up to `position`, as retention does after 90 days. */
  forgetUpTo(id: string, position: number): void {
    const found = this.conversations.get(id)!;
    found.log = found.log.filter((line) => line.position > position);
  }
}

interface FakeRoom {
  group: string; epoch: number; position: number; members: DeviceId[];
  people: string[] | null;
  planned: { epoch: number; bytes: string; welcome: string | null; welcomed: DeviceId[] } | null;
  waiting: Array<{ id: string; payload: Record<string, unknown> }>;
  stopped: string | null; left: boolean;
  trust: Map<string, 'verified' | 'unverified' | 'changed'>;
  refresh: boolean;
}

let counter = 0;
const fresh = (prefix: string) => `${prefix}${(counter += 1).toString(16).padStart(8, '0')}`;
const same = (a: DeviceId, b: DeviceId) => a.user === b.user && a.device === b.device;
const refused = (why: string) => new E2eeError({ kind: 'refused', why });

/** A device that keeps the rules of the module's JSON, without cryptography: messages are readable base64 JSON. */
export class FakeDevice {
  readonly id: DeviceId;
  readonly rooms = new Map<string, FakeRoom>();
  readonly entries = new Map<string, Map<number, Record<string, unknown>>>();
  /** A command that fails once, by op, as a broken store would. */
  readonly breakOnce = new Set<string>();

  constructor(user: string, device = fresh('d').padEnd(32, '0')) {
    this.id = { user, device };
  }

  private room(conversation: string): FakeRoom {
    const room = this.rooms.get(conversation);
    if (!room || room.left || room.stopped) throw new E2eeError({ kind: 'unavailable', why: 'not in this conversation' });
    return room;
  }

  private line(conversation: string, position: number, entry: Record<string, unknown>) {
    const all = this.entries.get(conversation) ?? new Map();
    all.set(position, entry);
    this.entries.set(conversation, all);
    return { position, entry };
  }

  private code(of: DeviceId): string { return `${of.device.slice(0, 5)} ${of.user.length}`; }

  async ask(command: Command): Promise<Record<string, unknown>> {
    if (this.breakOnce.delete(command.op)) throw new E2eeError({ kind: 'store', why: 'disk' });
    const c = command as Record<string, unknown> & { conversation: string };
    switch (command.op) {
      case 'keyPackages':
        return { packages: Array.from({ length: Number(c.count) }, () => b64({ kp: this.id })) };
      case 'codeIn': {
        const package_ = unb64(String(c.keyPackage)) as { kp?: DeviceId };
        const of = c.of as DeviceId;
        if (!package_.kp || !same(package_.kp, of)) throw refused('the key package is of another device');
        return { code: this.code(of) };
      }
      case 'codeInside': {
        const room = this.rooms.get(c.conversation);
        const of = c.of as DeviceId;
        return { code: room?.members.some((m) => same(m, of)) ? this.code(of) : null };
      }
      case 'conversation': {
        const room = this.rooms.get(c.conversation);
        return {
          conversation: room ? {
            group: room.group, epoch: room.epoch, position: room.position, members: room.members,
            planned: Boolean(room.planned), stopped: room.stopped, left: room.left,
          } : null,
        };
      }
      case 'begin': {
        if (this.rooms.get(c.conversation) && !this.rooms.get(c.conversation)!.left) throw refused('the conversation is going on');
        this.rooms.set(c.conversation, {
          group: fresh('g').padEnd(32, '0'), epoch: 0, position: 0, members: [this.id], people: (c.people as string[] | null) ?? null,
          planned: null, waiting: [], stopped: null, left: false, trust: new Map(), refresh: false,
        });
        return {};
      }
      case 'beginAfter': {
        const room = this.room(c.conversation);
        if (room.epoch !== 0) throw refused('the conversation has gone on already');
        room.position = Number(c.position);
        return {};
      }
      case 'abandon': this.rooms.delete(c.conversation); return {};
      case 'plan': {
        const room = this.room(c.conversation);
        if (room.planned) throw refused('another change is on its way');
        const add = (c.add as Array<{ device: DeviceId; keyPackage: string }>).map((a) => a.device);
        const remove = c.remove as DeviceId[];
        if (room.people) for (const a of add) if (!room.people.includes(a.user)) throw refused('not one of the people of this conversation');
        const after = [...room.members.filter((m) => !remove.some((r) => same(r, m))), ...add];
        room.planned = {
          epoch: room.epoch,
          bytes: b64({ type: 'change', group: room.group, epoch: room.epoch, by: this.id, members: after, added: add, removed: remove }),
          welcome: add.length ? b64({ type: 'welcome', group: room.group, epoch: room.epoch + 1, members: after }) : null,
          welcomed: add,
        };
        return {};
      }
      case 'unplan': this.room(c.conversation).planned = null; return {};
      case 'wantsRefresh': return { refresh: this.room(c.conversation).refresh };
      case 'send': {
        const room = this.room(c.conversation);
        const id = fresh('m');
        room.waiting.push({ id, payload: c.payload as Record<string, unknown> });
        return { id };
      }
      case 'outgoing': {
        const room = this.room(c.conversation);
        if ([...room.trust.values()].includes('changed')) throw refused('the keys of somebody changed');
        if (room.planned) return { outgoing: [{ kind: 'change', id: `c-${room.group}-${room.planned.epoch}`, epoch: room.planned.epoch, bytes: room.planned.bytes, welcome: room.planned.welcome, welcomed: room.planned.welcomed }] };
        return { outgoing: room.waiting.map((w) => ({ kind: 'message', id: w.id, epoch: room.epoch, bytes: b64({ type: 'message', group: room.group, epoch: room.epoch, sender: this.id, id: w.id, payload: w.payload }) })) };
      }
      case 'waiting': return { waiting: this.room(c.conversation).waiting.map((w) => ({ id: w.id, payload: w.payload })) };
      case 'discard': {
        const room = this.room(c.conversation);
        room.waiting = room.waiting.filter((w) => w.id !== c.id);
        return {};
      }
      case 'join': {
        const before = this.rooms.get(c.conversation);
        if (before && !before.left && !before.stopped) throw refused('the conversation is going on');
        const invitation = c.invitation as { position: number; bytes: string };
        let welcome: { type?: string; group: string; epoch: number; members: DeviceId[] };
        try { welcome = unb64(invitation.bytes) as typeof welcome; } catch { throw refused('not an invitation'); }
        if (welcome.type !== 'welcome' || !welcome.members.some((m) => same(m, this.id))) throw new E2eeError({ kind: 'protocol', why: 'not for this device' });
        this.rooms.set(c.conversation, {
          group: welcome.group, epoch: welcome.epoch, position: invitation.position, members: welcome.members,
          people: (c.people as string[] | null) ?? null, planned: null, waiting: [], stopped: null, left: false, trust: new Map(), refresh: false,
        });
        return { entries: [this.line(c.conversation, invitation.position, { id: `j-${invitation.position}`, sender: null, at: 0, state: 'members', changes: [] })], superseded: false };
      }
      case 'receive': {
        const room = this.room(c.conversation);
        const position = Number(c.position);
        if (position <= room.position) return { entries: [], superseded: false };
        if (position !== room.position + 1) throw refused('a message is missing before this one');
        let said: Record<string, unknown>;
        try { said = unb64(String(c.bytes)) as Record<string, unknown>; } catch {
          room.position = position;
          return { entries: [this.line(c.conversation, position, { id: `unreadable-${position}`, sender: null, at: c.at, state: 'unreadable' })], superseded: false };
        }
        room.position = position;
        if (said.group !== room.group || said.epoch !== room.epoch) {
          return { entries: [this.line(c.conversation, position, { id: `unreadable-${position}`, sender: null, at: c.at, state: 'unreadable' })], superseded: false };
        }
        if (said.type === 'change') {
          const by = said.by as DeviceId;
          const superseded = Boolean(room.planned) && !same(by, this.id);
          room.planned = null;
          room.epoch += 1;
          room.members = said.members as DeviceId[];
          if (!room.members.some((m) => same(m, this.id))) room.left = true;
          const changes = [
            ...(said.added as DeviceId[]).map((d) => ({ kind: 'added', device: d, by })),
            ...(said.removed as DeviceId[]).map((d) => ({ kind: 'removed', device: d, by })),
          ];
          return { entries: [this.line(c.conversation, position, { id: `members-${position}`, sender: by, at: c.at, state: 'members', changes })], superseded };
        }
        const sender = said.sender as DeviceId;
        if (same(sender, this.id)) room.waiting = room.waiting.filter((w) => w.id !== said.id);
        const payload = said.payload as { kind: string; text?: string; target?: string };
        if (payload.kind === 'edit' || payload.kind === 'delete') {
          const all = this.entries.get(c.conversation) ?? new Map<number, Record<string, unknown>>();
          for (const [at, entry] of all) {
            if (entry.id !== payload.target) continue;
            const altered = payload.kind === 'edit' ? { ...entry, text: payload.text, edited: true } : { ...entry, state: 'deleted', text: undefined };
            all.set(at, altered);
            return { entries: [{ position: at, entry: altered }], superseded: false };
          }
          return { entries: [], superseded: false };
        }
        return { entries: [this.line(c.conversation, position, { id: said.id, sender, at: c.at, state: 'said', text: payload.text })], superseded: false };
      }
      case 'entries': {
        const all = [...(this.entries.get(c.conversation) ?? new Map()).entries()].sort(([a], [b]) => a - b);
        const before = c.before === null || c.before === undefined ? Infinity : Number(c.before);
        return { entries: all.filter(([p]) => p < before).slice(-Number(c.limit)).map(([position, entry]) => ({ position, entry })) };
      }
      case 'safetyCode': return { code: `${this.code(this.id)}|${String(c.user)}` };
      case 'trust': return { trust: this.room(c.conversation).trust.get(String(c.user)) ?? 'unverified' };
      case 'verify':
      case 'accept': {
        const room = this.room(c.conversation);
        if (c.code !== `${this.code(this.id)}|${String(c.user)}`) throw refused('the code is no longer the present one');
        room.trust.set(String(c.user), command.op === 'verify' ? 'verified' : 'unverified');
        return {};
      }
      default:
        throw new E2eeError({ kind: 'input', why: 'not a command' });
    }
  }
}
