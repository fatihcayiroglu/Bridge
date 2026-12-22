// The social world of a voice channel: entry only from the voice room with permission, positions decided by the server,
// nothing left behind, and moderation. Runs on the real in-memory cache.
jest.mock('../lib/logger', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { __esModule: true, default: logger, createLogger: () => logger };
});
const mockAudit = jest.fn(async (_row: Record<string, unknown>) => undefined);
jest.mock('../db/repositories', () => ({
  Auth: { insertAuditLog: (row: Record<string, unknown>) => mockAudit(row) },
  Channels: { findById: async (id: string) => (id.startsWith('ch-') ? { _id: id, serverId: 'srv' } : null) },
}));
const mockPerms = new Map<string, number>();
jest.mock('../lib/permissions', () => {
  const { PERMS } = jest.requireActual('../lib/permissionMaskInvariant');
  const has = (perms: number, flag: number) => (perms & PERMS.ADMINISTRATOR) !== 0 || (perms & flag) !== 0;
  return {
    PERMS, hasPermission: has, hasAnyPermission: (perms: number, ...flags: number[]) => flags.some(f => has(perms, f)),
    resolvePermissions: async (userId: string) => mockPerms.get(userId) ?? PERMS.VIEW_CHANNELS | PERMS.CONNECT,
    canActOn: async (_actor: string, target: string) => target !== 'owner',
  };
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPEARANCE_LIMITS, EMOTES, parseAppearance } from '../lib/social-world/avatar';
import { PERMS } from '../lib/permissions';
import { cache } from '../lib/redisAdapter';
import { detachActivitiesForVoiceChannel } from '../socket/activityDetach';
import { announceExperimentalFeatures } from '../socket/experimentalFeatures';
import { LEASE_MS, MAX_OCCUPANTS, REMOVED_MS, registerSocialWorldHandlers } from '../socket/handlers/social-world';

type Payload = Record<string, unknown>;
const LOOK = { skin: 1, hair: 2, hairColor: 3, top: 4, bottom: 5, hat: 0 };
let now = 1_000_000;
let channelSeq = 0;

function world() {
  const channelId = `ch-${++channelSeq}`;
  const sockets: ReturnType<typeof make>[] = [];
  function make(id: string, userId: string) {
    const handlers = new Map<string, (raw?: unknown) => unknown>();
    const received: [string, Payload][] = [];
    return {
      id, userId, received,
      rooms: new Set([id, `user:${userId}`, `voice:${channelId}`]),
      emit(event: string, payload: unknown) { received.push([event, structuredClone(payload) as Payload]); },
      on(event: string, handler: (raw?: unknown) => unknown) { handlers.set(event, handler); },
      join(room: string) { this.rooms.add(room); },
      leave(room: string) { this.rooms.delete(room); },
      to: jest.fn(),
      leaveSocialWorldForChannel: undefined as ((channelId: string) => Promise<void>) | undefined,
      send: async (op: string, body: Payload = {}) => { await handlers.get(op === 'disconnect' ? op : `world:${op}`)?.({ channelId, ...body }); },
      registered: () => handlers.size,
      last: (event: string) => received.filter(([e]) => e === `world:${event}`).at(-1)?.[1],
      code: () => received.filter(([e]) => e === 'world:refused').at(-1)?.[1].code,
    };
  }
  const io = {
    to: (room: string | string[]) => ({
      emit: (event: string, payload: unknown) => { for (const s of sockets) if ([room].flat().some(r => s.rooms.has(r))) s.emit(event, payload); },
    }),
    in: (room: string) => ({
      fetchSockets: async () => sockets.filter(s => s.rooms.has(room)),
      socketsLeave: (left: string) => { for (const s of sockets) if (s.rooms.has(room)) s.rooms.delete(left); },
    }),
  };
  const connect = (userId: string, socketId = `s-${userId}`) => {
    const s = make(socketId, userId);
    sockets.push(s);
    registerSocialWorldHandlers(s as never, io as never, { _id: userId, displayName: userId.toUpperCase() });
    return s;
  };
  const enter = async (userId: string, socketId?: string) => {
    const s = connect(userId, socketId);
    await s.send('join', { appearance: LOOK });
    return s;
  };
  return { channelId, connect, enter };
}

beforeEach(() => {
  process.env.SOCIAL_WORLD_ENABLED = 'true';
  mockPerms.clear();
  mockAudit.mockReset();
  now += 10_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.SOCIAL_WORLD_ENABLED; delete process.env.CONTROLLER_PASS_ENABLED; });

describe('switches', () => {
  it('is off by default, and only features that are on are announced', () => {
    const announced = () => { const emit = jest.fn(); announceExperimentalFeatures({ emit }); return emit.mock.calls; };
    expect(announced()).toEqual([['features:experimental', { controllerPass: false, socialWorld: true }]]);
    for (const value of [undefined, '', 'false', '1', 'TRUE']) {
      if (value === undefined) delete process.env.SOCIAL_WORLD_ENABLED; else process.env.SOCIAL_WORLD_ENABLED = value;
      expect(world().connect('alice').registered()).toBe(0);
      expect(announced()).toEqual([]);
    }
    process.env.CONTROLLER_PASS_ENABLED = 'true';
    expect(announced()).toEqual([['features:experimental', { controllerPass: true, socialWorld: false }]]);
  });
});

describe('shared definitions', () => {
  const repo = join(__dirname, '..', '..');
  const read = (...path: string[]) => readFileSync(join(repo, ...path), 'utf8').replace(/\r\n/g, '\n');
  it.each(['catalog.ts', 'world-map.ts'])('%s is a current copy of the staged source', name => {
    const copy = read('server', 'lib', 'social-world', name);
    const source = read('client', 'staging', 'bridge-core', 'activities', name).replace(/from '(\.\/[a-z-]+)\.ts'/g, "from '$1'");
    expect(copy.slice(copy.indexOf('\n') + 1)).toBe(source);
  });
  it('the Rust client has the same avatar limits and emotes', () => {
    expect(JSON.parse(read('rust', 'bridge-game-core', 'vectors', 'avatar.json'))).toEqual({ limits: APPEARANCE_LIMITS, emotes: EMOTES });
  });
  it('an appearance has exactly the known fields, each in range', () => {
    expect(parseAppearance(LOOK)).toEqual(LOOK);
    for (const bad of [null, [], 'x', {}, { ...LOOK, extra: 1 }, { ...LOOK, hat: 6 }, { ...LOOK, hat: -1 }, { ...LOOK, hat: 1.5 },
      { ...LOOK, hat: '1' }, { ...LOOK, hat: NaN }, Object.create(LOOK)]) expect(parseAppearance(bad)).toBeNull();
  });
});

describe('entering and leaving', () => {
  it('shows newcomers to everyone with the name of the connection, not of the payload', async () => {
    const w = world();
    const alice = await w.enter('alice');
    const bob = w.connect('bob');
    await bob.send('join', { appearance: LOOK, userId: 'mallory', name: 'mallory' });
    expect(bob.last('state')).toMatchObject({ you: 'bob', canRemove: false });
    expect((bob.last('state')!.avatars as Payload[]).map(a => a.userId)).toEqual(['alice', 'bob']);
    expect(alice.last('avatar')!.avatar).toEqual({ userId: 'bob', name: 'BOB', appearance: LOOK, emote: 'none', x: -4, z: -8, sequence: 0 });
  });

  it('needs the voice room, permission and a valid look', async () => {
    const w = world();
    const outside = w.connect('eve');
    outside.rooms.delete(`voice:${w.channelId}`);
    await outside.send('join', { appearance: LOOK });
    expect(outside.code()).toBe('NOT_IN_VOICE');
    for (const perms of [0, PERMS.VIEW_CHANNELS, PERMS.CONNECT]) {
      mockPerms.set('bob', perms);
      const bob = await w.enter('bob');
      expect(bob.code()).toBe('FORBIDDEN');
      expect(bob.rooms.has(`world:${w.channelId}`)).toBe(false);
    }
    const carol = w.connect('carol');
    await carol.send('join', { appearance: { ...LOOK, top: 99 } });
    expect(carol.code()).toBe('INVALID');
  });

  it(`holds ${MAX_OCCUPANTS} people, each on a free spot`, async () => {
    const w = world();
    for (let i = 0; i < MAX_OCCUPANTS; i++) await w.enter(`u${i}`);
    const late = await w.enter('late');
    expect(late.code()).toBe('FULL');
    const again = await w.enter('u3', 's-second');
    const avatars = again.last('state')!.avatars as Payload[];
    expect(new Set(avatars.map(a => `${a.x}:${a.z}`)).size).toBe(MAX_OCCUPANTS);
  });

  it('ends with the voice room and with the connection', async () => {
    const w = world();
    const [alice, bob, carol] = [await w.enter('alice'), await w.enter('bob'), await w.enter('carol')];
    await detachActivitiesForVoiceChannel(bob, w.channelId, 'test');
    expect(alice.last('left')).toMatchObject({ userId: 'bob', reason: 'left' });
    expect(bob.rooms.has(`world:${w.channelId}`)).toBe(false);
    await carol.send('disconnect');
    expect(alice.last('left')).toMatchObject({ userId: 'carol' });
    await alice.send('leave');
    expect(await cache.getAuthoritative(`socialworld:room:${w.channelId}`)).toBeNull();
  });

  it('a second connection of the same person takes over; the first can no longer move', async () => {
    const w = world();
    const first = await w.enter('alice');
    const second = await w.enter('alice', 's-two');
    expect(first.last('left')).toMatchObject({ reason: 'replaced' });
    now += 1_000;
    await first.send('move', { sequence: 1, x: -8.5, z: -8 });
    expect(first.code()).toBe('NOT_IN_WORLD');
    await first.send('leave');
    await second.send('move', { sequence: 1, x: -8.5, z: -8 });
    expect(second.last('avatar')!.avatar).toMatchObject({ x: -8.5 });
  });

  it('drops a silent client after its lease, but not one that sends heartbeats', async () => {
    const w = world();
    const [alice, bob] = [await w.enter('alice'), await w.enter('bob')];
    now += LEASE_MS - 1;
    await alice.send('heartbeat');
    now += 2;
    await alice.send('heartbeat');
    expect(alice.last('left')).toMatchObject({ userId: 'bob', reason: 'timeout' });
    await bob.send('heartbeat');
    expect(bob.code()).toBe('NOT_IN_WORLD');
  });
});

describe('movement', () => {
  const start = async () => {
    const w = world();
    const [alice, bob] = [await w.enter('alice'), await w.enter('bob')];
    now += 1_000;
    return { w, alice, bob };
  };

  it('is shown to everyone and ends an emote', async () => {
    const { alice, bob } = await start();
    await alice.send('emote', { emote: 'sit' });
    expect(bob.last('avatar')!.avatar).toMatchObject({ userId: 'alice', emote: 'sit' });
    await alice.send('move', { sequence: 1, x: -8, z: -7.2 });
    expect(bob.last('avatar')!.avatar).toMatchObject({ userId: 'alice', emote: 'none', x: -8, z: -7.2, sequence: 1 });
    await alice.send('emote', { emote: 'explode' });
    expect(alice.code()).toBe('INVALID');
  });

  it('refuses teleports, speeding, replays and nonsense, and says which position counts', async () => {
    const { alice, bob } = await start();
    const before = bob.received.length;
    const refused = async (body: Payload, code: string) => {
      await alice.send('move', body);
      expect(alice.last('refused')).toMatchObject({ op: 'move', code, x: -8, z: -8, sequence: 0 });
    };
    await refused({ sequence: 1, x: 40, z: 40 }, 'TOO_FAST');
    await refused({ sequence: 1, x: -8, z: -6.9 }, 'TOO_FAST');
    await refused({ sequence: 0, x: -8, z: -7.5 }, 'REPLAYED');
    for (const bad of [{ sequence: 1, x: -8 }, { sequence: 1, x: NaN, z: 0 }, { sequence: 1, x: 49, z: 0 }, { sequence: '1', x: -8, z: -8 }, { sequence: 1.5, x: -8, z: -8 }]) {
      await refused(bad, 'INVALID');
    }
    expect(bob.received).toHaveLength(before);
    await alice.send('move', { sequence: 1, x: -8, z: -7.5 });
    now += 100;
    await alice.send('move', { sequence: 2, x: -8, z: -7 });
    expect(alice.last('refused')).toMatchObject({ code: 'TOO_FAST', z: -7.5, sequence: 1 });
    now += 25;
    await alice.send('move', { sequence: 2, x: -8, z: -7 });
    expect(bob.last('avatar')!.avatar).toMatchObject({ z: -7, sequence: 2 });
  });

  it('does not let anyone walk through walls', async () => {
    const { alice } = await start();
    // Towards the plaza stage (x -4..4, z -12.5..-9.5).
    let sequence = 0;
    const walk = async (x: number, z: number) => { now += 250; await alice.send('move', { sequence: ++sequence, x, z }); };
    for (let z = -8.5; z >= -11; z -= 0.5) await walk(-8, z);
    for (let x = -7.5; x <= -4.5; x += 0.5) await walk(x, -11);
    expect(alice.last('refused')).toBeUndefined();
    await walk(-4, -11);
    expect(alice.last('refused')).toMatchObject({ code: 'BLOCKED', x: -4.5, z: -11 });
  });
});

describe('moderation', () => {
  it('a moderator removes a member, who cannot come back for a while', async () => {
    mockPerms.set('mod', PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.MOVE_MEMBERS);
    const w = world();
    const [mod, bob] = [await w.enter('mod'), await w.enter('bob')];
    expect(mod.last('state')).toMatchObject({ canRemove: true });
    await mod.send('remove', { userId: 'bob' });
    expect(bob.last('left')).toMatchObject({ userId: 'bob', reason: 'removed' });
    expect(bob.rooms.has(`world:${w.channelId}`)).toBe(false);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'WORLD_REMOVE', actorId: 'mod', targetId: 'bob' }));
    await bob.send('join', { appearance: LOOK });
    expect(bob.code()).toBe('REMOVED');
    now += REMOVED_MS;
    await bob.send('join', { appearance: LOOK });
    expect(bob.last('state')).toMatchObject({ you: 'bob' });
  });

  it('nobody else can, and nobody can remove someone above them', async () => {
    mockPerms.set('mod', PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.KICK_MEMBERS);
    const w = world();
    const [mod, bob, owner] = [await w.enter('mod'), await w.enter('bob'), await w.enter('owner')];
    await bob.send('remove', { userId: 'mod' });
    expect(bob.code()).toBe('FORBIDDEN');
    await mod.send('remove', { userId: 'owner' });
    expect(mod.code()).toBe('FORBIDDEN');
    expect(owner.last('left')).toBeUndefined();
  });

  it('a report reaches the audit log, and is confirmed only once it is stored', async () => {
    const w = world();
    const [alice, bob] = [await w.enter('alice'), await w.enter('bob')];
    await alice.send('report', { userId: 'bob', reason: 'harassment', detail: ' follows me ' });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      serverId: 'srv', channelId: w.channelId, action: 'WORLD_REPORT', actorId: 'alice', targetId: 'bob', targetName: 'BOB', detail: 'harassment: follows me',
    }));
    expect(alice.last('reported')).toEqual({ channelId: w.channelId, userId: 'bob' });
    expect(bob.received.some(([e]) => e === 'world:reported')).toBe(false);
    for (const bad of [{ userId: 'alice', reason: 'other' }, { userId: 'bob', reason: 'because' }, { userId: 'bob', reason: 'other', detail: 'x'.repeat(501) }]) {
      await alice.send('report', bad);
      expect(alice.code()).toBe('INVALID');
    }
    await alice.send('report', { userId: 'nobody', reason: 'other' });
    expect(alice.code()).toBe('NOT_IN_WORLD');
    mockAudit.mockRejectedValueOnce(new Error('database down'));
    alice.received.length = 0;
    await alice.send('report', { userId: 'bob', reason: 'other' });
    expect(alice.code()).toBe('UNAVAILABLE');
    expect(alice.last('reported')).toBeUndefined();
  });
});
