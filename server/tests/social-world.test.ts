// The social world of a voice channel: entry only from the voice room with permission, positions decided by the server,
// nothing left behind, and moderation. Runs on the real in-memory cache.
jest.mock('../lib/logger', () => {
  const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { __esModule: true, default: logger, createLogger: () => logger };
});
const mockAudit = jest.fn(async (_row: Record<string, unknown>) => undefined);
const mockKeep = jest.fn(async (_round: Record<string, unknown>): Promise<string | null> => 'r1');
/** The community in whose tournament a kept round decided something. */
const mockDecide = jest.fn(async (_id: string): Promise<string | null> => null);
const mockAccounts = new Map<string, { worldAppearance?: unknown }>();
let mockAccountsDown = false;
const mockAccount = (id: string) => { if (mockAccountsDown) throw new Error('down'); return mockAccounts.get(id) ?? null; };
jest.mock('../db/repositories', () => ({
  Users: {
    findById: async (id: string) => mockAccount(id),
    update: async (id: string, fields: object) => { mockAccounts.set(id, { ...mockAccount(id), ...fields }); },
  },
  GameResults: { keep: (round: Record<string, unknown>) => mockKeep(round) },
  Tournaments: { decideBy: (id: string) => mockDecide(id) },
  Auth: { insertAuditLog: (row: Record<string, unknown>) => mockAudit(row) },
  Channels: {
    findById: async (id: string) => (id.startsWith('ch-') ? { _id: id, serverId: 'srv' } : null),
    findByServer: async () => [{ _id: 'ch-text', type: 'text' }, ...mockVoice.map(_id => ({ _id, type: 'voice' }))],
  },
  Members: { findOne: async (userId: string) => (userId === 'stranger' ? null : { userId }) },
  Social: { findBlock: async (a: string, b: string) => (mockBlocks.has(`${a}>${b}`) ? {} : null) },
}));
/** Courses kept by each community (migration 147), by `${serverId}/${id}`. */
const mockCourses = new Map<string, Record<string, unknown>>();
jest.mock('../db/repositories/GameCourseRepository', () => ({
  GameCourses: { find: async (serverId: string, id: string) => mockCourses.get(`${serverId}/${id}`) ?? null },
  partsKey: (game: string) => (game === 'parkour-party' ? 'platforms' : 'holes'),
}));
/** The kept room of each channel (lib/social-world/room-decor.ts); a plain square for the others. */
const mockRooms = new Map<string, Record<string, unknown>>();
let mockRoomsDown = false;
jest.mock('../db/repositories/WorldRoomRepository', () => ({
  WorldRooms: {
    of: async (channelId: string) => {
      if (mockRoomsDown) throw new Error('down');
      return mockRooms.get(channelId) ?? { theme: 'classic', items: [], version: 0, updatedAt: null };
    },
  },
}));
/** The voice channels of the community, and who blocked whom. */
let mockVoice: string[] = [];
const mockBlocks = new Set<string>();
const mockPerms = new Map<string, number>();
jest.mock('../lib/permissions', () => {
  const { PERMS } = jest.requireActual('../lib/permissionMaskInvariant');
  const has = (perms: number, flag: number) => (perms & PERMS.ADMINISTRATOR) !== 0 || (perms & flag) !== 0;
  return {
    PERMS, hasPermission: has, hasAnyPermission: (perms: number, ...flags: number[]) => flags.some(f => has(perms, f)),
    resolvePermissions: async (userId: string, _server: string, channelId: string) => mockPerms.get(`${userId}@${channelId}`) ?? mockPerms.get(userId) ?? PERMS.VIEW_CHANNELS | PERMS.CONNECT,
    canActOn: async (_actor: string, target: string) => target !== 'owner',
  };
});

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { APPEARANCE_LIMITS, EMOTES, parseAppearance } from '../lib/social-world/avatar';
import { GAME_MODULES } from '../lib/social-world/games/index';
import { Rng } from '../lib/social-world/games/kit';
import { openTables, tickGames } from '../lib/social-world/game-host';
import { WORLD_PORTALS } from '../lib/social-world/world-map';
import { PERMS } from '../lib/permissions';
import { cache } from '../lib/redisAdapter';
import { detachActivitiesForVoiceChannel } from '../socket/activityDetach';
import { announceExperimentalFeatures } from '../socket/experimentalFeatures';
import { LEASE_MS, MAX_OCCUPANTS, REMOVED_MS, registerSocialWorldHandlers, roomChanged } from '../socket/handlers/social-world';

type Payload = Record<string, unknown>;
const LOOK = { skin: 1, hair: 2, hairColor: 3, top: 4, bottom: 5, hat: 0 };
let now = 1_000_000;
/** What was added to the time of day by setting it. */
let clockSet = 0;
let channelSeq = 0;

const everyone: { rooms: Set<string> }[] = [];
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
      raw: async (event: string, body: Payload = {}) => { await handlers.get(event)?.(body); },
      told: (event: string) => received.filter(([e]) => e === event).map(([, payload]) => payload),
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
    everyone.push(s);
    registerSocialWorldHandlers(s as never, io as never, { _id: userId, displayName: userId.toUpperCase() });
    return s;
  };
  const enter = async (userId: string, socketId?: string) => {
    const s = connect(userId, socketId);
    await s.send('join', { appearance: LOOK });
    return s;
  };
  return { channelId, connect, enter, io };
}

beforeEach(() => {
  process.env.SOCIAL_WORLD_ENABLED = 'true';
  mockPerms.clear();
  mockAudit.mockReset();
  mockAccounts.clear();
  mockAccountsDown = false;
  mockRooms.clear();
  mockRoomsDown = false;
  now += 10_000_000;
  clockSet = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now + clockSet);
  jest.spyOn(performance, 'now').mockImplementation(() => now);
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
  it.each(['catalog.ts', 'world-map.ts', ...readdirSync(join(__dirname, '../lib/social-world/games')).map(f => `games/${f}`)])('%s is a current copy of the staged source', name => {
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

describe('the look of an account', () => {
  const OTHER = { ...LOOK, hat: 3 };
  const seen = (s: { last: (event: string) => Payload | undefined }) => (s.last('state')!.avatars as Payload[])[0]!.appearance;
  const enter = async (payload: Payload) => {
    const s = world().connect('ada');
    await s.send('join', payload);
    return s;
  };

  it('is the first one chosen, on every device, until the person changes it', async () => {
    const first = await enter({ appearance: LOOK, account: true });
    expect(seen(first)).toEqual(LOOK);
    expect(seen(await enter({ appearance: OTHER, account: true }))).toEqual(LOOK);
    await first.send('appearance', { appearance: OTHER });
    expect(mockAccounts.get('ada')).toEqual({ worldAppearance: OTHER });
    expect(seen(await enter({ appearance: LOOK, account: true }))).toEqual(OTHER);
  });

  it('is left alone by a client that does not ask for it, and by a refused change', async () => {
    mockAccounts.set('ada', { worldAppearance: LOOK });
    const old = await enter({ appearance: OTHER });
    expect(seen(old)).toEqual(OTHER);
    await old.send('appearance', { appearance: { ...LOOK, hat: 99 } });
    const outside = world().connect('ada');
    await outside.send('appearance', { appearance: OTHER });
    expect(outside.code()).toBe('NOT_IN_WORLD');
    expect(mockAccounts.get('ada')).toEqual({ worldAppearance: LOOK });
  });

  it('never keeps anyone out: a broken or unreadable one gives way to the chosen one', async () => {
    mockAccounts.set('ada', { worldAppearance: { skin: 'x' } });
    expect(seen(await enter({ appearance: OTHER, account: true }))).toEqual(OTHER);
    mockAccountsDown = true;
    const s = await enter({ appearance: LOOK, account: true });
    expect(seen(s)).toEqual(LOOK);
    await s.send('appearance', { appearance: OTHER });
    expect(s.last('avatar')!.avatar).toMatchObject({ appearance: OTHER });
    mockAccountsDown = false;
    expect(mockAccounts.get('ada')).toEqual({ worldAppearance: OTHER });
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

  it('who leaves voice stops hearing the world even when the record cannot be changed', async () => {
    const w = world();
    const alice = await w.enter('alice');
    jest.spyOn(cache, 'withKeyLock').mockRejectedValueOnce(new Error('redis is down'));
    await alice.leaveSocialWorldForChannel!(w.channelId);
    expect(alice.rooms.has(`world:${w.channelId}`)).toBe(false);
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

  it('goes on when the time of day is set back', async () => {
    const { alice, bob } = await start();
    await alice.send('move', { sequence: 1, x: -8, z: -7.5 });
    clockSet = -3_600_000;
    now += 250;
    await alice.send('move', { sequence: 2, x: -8, z: -7 });
    now += 250;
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

  it('comes with the room of the channel, whose things are walls too', async () => {
    const w = world();
    mockRooms.set(w.channelId, { theme: 'garden', items: [{ kind: 'crate', x: -8, z: -12, turned: false }, { kind: 'rug', x: -8, z: -4, turned: false }], version: 3, updatedAt: 1 });
    const alice = await w.enter('alice');
    expect(alice.last('state')!.room).toEqual({ theme: 'garden', items: [{ kind: 'crate', x: -8, z: -12, turned: false }, { kind: 'rug', x: -8, z: -4, turned: false }], version: 3 });
    now += 1_000;
    let sequence = 0;
    const walk = async (x: number, z: number) => { now += 250; await alice.send('move', { sequence: ++sequence, x, z }); };
    // A rug is walked on.
    await walk(-8, -7.5);
    // The crate is at z -12.5..-11.5: with the avatar's size, -11 is the last place before it.
    for (let z = -8.5; z >= -11; z -= 0.5) await walk(-8, z);
    expect(alice.last('refused')).toBeUndefined();
    await walk(-8, -11.5);
    expect(alice.last('refused')).toMatchObject({ code: 'BLOCKED', x: -8, z: -11 });
  });

  it('a room that cannot be read leaves the square plain and lets everyone in', async () => {
    const w = world();
    mockRoomsDown = true;
    const alice = await w.enter('alice');
    expect(alice.last('state')!.room).toEqual({ theme: 'classic', items: [], version: 0 });
  });

  it('a changed room is shown at once, and whoever stands where a thing now is is moved beside it', async () => {
    const w = world();
    const [alice, bob] = [await w.enter('alice'), await w.enter('bob')];
    await roomChanged(w.io as never, w.channelId, { theme: 'night', items: [{ kind: 'table', x: -4, z: -8, turned: false }], version: 1 });
    expect(alice.last('room')).toMatchObject({ channelId: w.channelId, room: { theme: 'night', version: 1 } });
    const moved = alice.told('world:avatar').at(-1)!.avatar as Payload;
    expect(moved.userId).toBe('bob');
    // Out of the table (x -4.8..-3.2, z -8.8..-7.2) with the avatar's size.
    const [x, z] = [moved.x as number, moved.z as number];
    expect(x <= -5.25 || x >= -2.75 || z <= -9.25 || z >= -6.75).toBe(true);
    expect(bob.last('room')).toMatchObject({ room: { theme: 'night' } });
    // An older change that comes late changes nothing.
    await roomChanged(w.io as never, w.channelId, { theme: 'winter', items: [], version: 1 });
    expect(alice.last('room')).toMatchObject({ room: { theme: 'night' } });
    // A world nobody is in keeps nothing: the next one in reads the kept room.
    process.env.SOCIAL_WORLD_ENABLED = 'false';
    await roomChanged(w.io as never, 'ch-empty', { theme: 'winter', items: [], version: 2 });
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

describe('games behind the portals', () => {
  const GOLF = 'mini-golf';
  /** Puts an avatar in front of a portal; walking there is covered above. */
  const stand = async (channelId: string, userId: string, game: string) => {
    const at = WORLD_PORTALS.find(p => p.id === game)!.position;
    const key = `socialworld:room:${channelId}`;
    const stored = (await cache.getAuthoritative<{ avatars: Payload[] }>(key))!;
    Object.assign(stored.avatars.find(a => a.userId === userId)!, at);
    await cache.setAuthoritative(key, stored, 60);
  };
  const run = (ms: number) => { for (let t = 0; t < ms; t += 50) { now += 50; tickGames(); } };
  const table = async (game: string, ...users: string[]) => {
    const w = world();
    const players = [];
    for (const user of users) {
      const s = await w.enter(user);
      await stand(w.channelId, user, game);
      await s.send('portal', { game });
      players.push(s);
    }
    return { ...w, players };
  };
  afterEach(() => {
    for (const s of everyone.splice(0)) s.rooms.clear();
    run(100);
    expect(openTables()).toBe(0);
  });

  it('opens only in front of the portal, for someone in the world, and only a game that exists', async () => {
    const w = world();
    const alice = w.connect('alice');
    await alice.send('portal', { game: GOLF });
    expect(alice.code()).toBe('NOT_IN_WORLD');
    await alice.send('join', { appearance: LOOK });
    await alice.send('portal', { game: GOLF });
    expect(alice.code()).toBe('TOO_FAR');
    for (const game of [undefined, 'chess', '__proto__', { id: GOLF }]) {
      await alice.send('portal', { game });
      expect(alice.code()).toBe('INVALID');
    }
    expect(openTables()).toBe(0);
    await stand(w.channelId, 'alice', GOLF);
    await alice.send('portal', { game: 'tower-chaos' });
    expect(alice.code()).toBe('TOO_FAR');
    await alice.send('portal', { game: GOLF });
    expect(alice.last('game')).toMatchObject({
      channelId: w.channelId, game: GOLF, phase: 'lobby', host: 'alice', you: 'alice', minPlayers: 2, view: null,
      players: [{ id: 'alice', name: 'ALICE', connected: true }],
    });
  });

  it('is started by its host with enough players; the server decides turns, order and form', async () => {
    jest.spyOn(Rng.prototype, 'shuffle').mockImplementation(items => items);
    const { players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await bob!.send('game-start');
    expect(bob!.code()).toBe('HOST_ONLY');
    await alice!.send('game-start');
    expect(alice!.last('game')).toMatchObject({ phase: 'playing', round: 1, view: { viewer: 'alice', turn: 'alice' } });
    expect(bob!.last('game')).toMatchObject({ phase: 'playing', you: 'bob', view: { viewer: 'bob', turn: 'alice' } });
    const shot = { kind: 'shot', angle: 0, power: 0.3 };
    await bob!.send('game-input', { sequence: 1, input: shot });
    expect(bob!.code()).toBe('WRONG_TURN');
    await alice!.send('game-input', { sequence: 1, input: { ...shot, power: 9 } });
    expect(alice!.code()).toBe('INVALID_INPUT');
    await alice!.send('game-input', { sequence: 1, input: { ...shot, userId: 'bob' } });
    expect(alice!.code()).toBe('INVALID_INPUT');
    const ball = () => (bob!.last('game')!.view as { balls: { id: string; x: number }[] }).balls.find(b => b.id === 'alice')!.x;
    const before = ball();
    await alice!.send('game-input', { sequence: 1, input: shot });
    await alice!.send('game-input', { sequence: 1, input: shot });
    expect(alice!.code()).toBe('REPLAYED_INPUT');
    run(500);
    expect(ball()).not.toBe(before);
  });

  it('is played on a course of its community when its host chooses one, and on the three holes again when told', async () => {
    const hole = {
      name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
      walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [],
    };
    mockCourses.set('srv/course-1', { id: 'course-1', serverId: 'srv', game: 'mini-golf', name: 'Harbour', holes: [hole], version: 1 });
    mockCourses.set('other/course-2', { id: 'course-2', serverId: 'other', game: 'mini-golf', name: 'Elsewhere', holes: [hole], version: 1 });
    const { players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await alice!.send('game-start', { course: 'course-2' });
    expect(alice!.code()).toBe('NO_COURSE');
    await alice!.send('game-start', { course: 7 });
    expect(alice!.code()).toBe('INVALID');
    await alice!.send('game-start', { course: 'course-1' });
    expect(bob!.last('game')).toMatchObject({
      phase: 'playing', view: { holeName: 'Dog Leg', par: 3, course: { name: 'Harbour', count: 1, shape: { cup: { x: 15, z: 12 } } } },
    });
    // Another game takes no course.
    const { players: [carol] } = await table('mini-football', 'carol', 'dave');
    await carol!.send('game-start', { course: 'course-1' });
    expect(carol!.code()).toBe('INVALID_SETUP');
    mockCourses.clear();
  });

  it('Parkour Party is run on a course of its community, and a Mini Golf course does not fit it', async () => {
    const plat = (x: number, top: number, kind = 'plain') => ({ x, z: -2, w: 4, d: 4, top, move: null, kind });
    const platforms = [plat(-4, 0, 'checkpoint'), plat(3, 1), plat(9, 1.5, 'finish')];
    mockCourses.set('srv/roofs', { id: 'roofs', serverId: 'srv', game: 'parkour-party', name: 'Roofs', platforms, version: 1 });
    mockCourses.set('srv/holes', { id: 'holes', serverId: 'srv', game: 'mini-golf', name: 'Harbour', holes: [], version: 1 });
    const { players: [alice, bob] } = await table('parkour-party', 'alice', 'bob');
    await alice!.send('game-start', { course: 'holes' });
    expect(alice!.code()).toBe('INVALID_SETUP');
    await alice!.send('game-start', { course: 'roofs' });
    expect(bob!.last('game')).toMatchObject({ phase: 'playing', view: { course: { name: 'Roofs', platforms } } });
    mockCourses.clear();
  });

  it.each([['back', -3_600_000], ['forward', 3_600_000]])('a match goes on when the time of day is set %s', async (_way, by) => {
    const MATCH = 'mini-football'; // Nobody can lose it in a second.
    const { players: [alice, bob] } = await table(MATCH, 'alice', 'bob');
    await alice!.send('game-start');
    run(5_000);
    const time = () => (bob!.last('game')!.view as { clock: number }).clock;
    const before = time();
    clockSet = by;
    run(1_000);
    expect(bob!.last('game')).toMatchObject({ phase: 'playing', players: [{ connected: true }, { connected: true }] });
    expect(Math.abs(time() - before)).toBeCloseTo(1, 0);
  });

  it('needs two players, and nobody outside the match can play or start', async () => {
    const { channelId, enter, players: [alice] } = await table(GOLF, 'alice');
    await alice!.send('game-start');
    expect(alice!.code()).toBe('NOT_ENOUGH_PLAYERS');
    const eve = await enter('eve');
    for (const op of ['game-start', 'game-input', 'game-leave']) {
      await eve.send(op, { sequence: 1, input: { kind: 'drop' } });
      expect(eve.received.at(-1)).toEqual(['world:refused', { channelId, op, code: 'NOT_IN_GAME' }]);
    }
  });

  it.each(['leaving the world', 'leaving voice', 'removal by a moderator', 'leaving the game'])('%s ends the seat and the other player wins', async how => {
    mockPerms.set('mod', PERMS.VIEW_CHANNELS | PERMS.CONNECT | PERMS.KICK_MEMBERS);
    const { channelId, enter, players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await alice!.send('game-start');
    if (how === 'leaving the world') await alice!.send('leave');
    if (how === 'leaving voice') await detachActivitiesForVoiceChannel(alice as never, channelId, 'test');
    if (how === 'leaving the game') await alice!.send('game-leave');
    if (how === 'removal by a moderator') await (await enter('mod')).send('remove', { userId: 'alice' });
    run(100);
    expect(alice!.last('game-closed')).toMatchObject({ game: GOLF, reason: 'left' });
    expect(bob!.last('game')).toMatchObject({ phase: 'finished', host: 'bob', result: { winners: ['bob'], reason: 'forfeit' }, players: [{ id: 'bob' }] });
    const before = alice!.received.length;
    run(1_000);
    expect(alice!.received.filter(([event]) => event === 'world:game').length).toBe(alice!.received.slice(0, before).filter(([event]) => event === 'world:game').length);
  });

  it('keeps the seat of a lost connection for a while, and gives it back to the same person only', async () => {
    const { channelId, enter, players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await alice!.send('game-start');
    await bob!.send('disconnect');
    run(7_000);
    expect(alice!.last('game')).toMatchObject({ phase: 'playing', players: [{ id: 'alice', connected: true }, { id: 'bob', connected: false }] });
    const back = await enter('bob', 's-bob-2');
    await back.send('portal', { game: GOLF }); // From the spawn point: the seat is still theirs.
    expect(back.last('game')).toMatchObject({ phase: 'playing', you: 'bob', view: { viewer: 'bob' } });
    await bob!.send('game-input', { sequence: 1, input: { kind: 'shot', angle: 0, power: 0.3 } });
    expect(bob!.code()).toBe('NOT_IN_GAME');
    const carol = await enter('carol');
    await stand(channelId, 'carol', GOLF);
    await carol.send('portal', { game: GOLF });
    expect(carol.code()).toBe('MATCH_IN_PROGRESS');
    await back.send('disconnect');
    run(37_000);
    expect(alice!.last('game')).toMatchObject({ phase: 'finished', result: { winners: ['alice'], reason: 'forfeit' } });
  });

  it('keeps how a round ended once, with everybody who began it, and plays on when that fails', async () => {
    mockKeep.mockClear();
    const LAST = 'last-one-standing';
    const { channelId, players: [alice, bob, carol] } = await table(LAST, 'alice', 'bob', 'carol');
    await alice!.send('game-start');
    run(500);
    expect(mockKeep).not.toHaveBeenCalled();
    await carol!.send('game-leave'); // Going out in the middle is not a way around having played.
    run(200_000);
    expect(alice!.last('game')).toMatchObject({ phase: 'finished' });
    expect(mockKeep).toHaveBeenCalledTimes(1);
    const kept = mockKeep.mock.calls[0]![0] as { reason: string; startedAt: number; endedAt: number; players: { userId: string; won: boolean }[] };
    expect(kept).toMatchObject({ channelId, game: LAST, reason: 'survival' });
    expect(kept.players.map(p => p.userId)).toEqual(['alice', 'bob', 'carol']);
    const { winners } = alice!.last('game')!.result as { winners: string[] };
    expect(kept.players.filter(p => p.won).map(p => p.userId).sort()).toEqual([...winners].sort());

    // Nobody is told of a round that decided nothing in a tournament; everybody who is there of one that did.
    alice!.rooms.add('server:srv');
    await new Promise(setImmediate);
    expect(mockDecide).toHaveBeenLastCalledWith('r1');
    expect(alice!.told('tournaments:changed')).toEqual([]);

    mockKeep.mockRejectedValueOnce(new Error('down'));
    await alice!.send('game-start');
    await bob!.send('game-leave');
    expect(mockKeep).toHaveBeenCalledTimes(2);
    expect(mockKeep.mock.calls[1]![0]).toMatchObject({ reason: 'forfeit', players: [{ userId: 'alice', won: true }, { userId: 'bob', won: false }] });
    run(100);
    expect(alice!.last('game')).toMatchObject({ phase: 'finished' });
    await alice!.send('game-leave');
    expect(mockKeep).toHaveBeenCalledTimes(2);
  });

  it('tells the community when a round decided something in one of its tournaments', async () => {
    const { players: [alice, bob] } = await table('last-one-standing', 'alice', 'bob');
    alice!.rooms.add('server:srv');
    mockDecide.mockResolvedValueOnce('srv');
    await alice!.send('game-start');
    await bob!.send('game-leave');
    await new Promise(setImmediate);
    expect(alice!.told('tournaments:changed')).toEqual([{ serverId: 'srv' }]);
    await alice!.send('game-leave');
  });

  it('a player who only thinks stays connected', async () => {
    const { players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await alice!.send('game-start');
    run(60_000);
    expect(bob!.last('game')).toMatchObject({ phase: 'playing', players: [{ connected: true }, { connected: true }] });
  });

  it('seats a player at one match at a time, and closes a match when it is empty', async () => {
    const { channelId, players: [alice] } = await table(GOLF, 'alice');
    await stand(channelId, 'alice', 'tower-chaos');
    await alice!.send('portal', { game: 'tower-chaos' });
    expect(alice!.last('game-closed')).toMatchObject({ game: GOLF, reason: 'left' });
    expect(alice!.last('game')).toMatchObject({ game: 'tower-chaos' });
    expect(openTables()).toBe(1);
    await alice!.send('game-leave');
    expect(openTables()).toBe(0);
  });

  it('does not open a second match when another node runs it', async () => {
    const w = world();
    await cache.setAuthoritative(`socialworld:game:${w.channelId}:${GOLF}`, 'another-node', 30);
    const alice = await w.enter('alice');
    await stand(w.channelId, 'alice', GOLF);
    await alice.send('portal', { game: GOLF });
    expect(alice.code()).toBe('OTHER_NODE');
    expect(openTables()).toBe(0);
  });

  it('closes a game that fails without touching the others', async () => {
    const broken = await table('tower-chaos', 'alice', 'bob');
    const fine = await table(GOLF, 'carol', 'dave');
    await broken.players[0]!.send('game-start');
    await fine.players[0]!.send('game-start');
    const spy = jest.spyOn(GAME_MODULES.find(m => m.id === 'tower-chaos')!, 'tick').mockImplementation(() => { throw new TypeError('defect'); });
    run(200);
    spy.mockRestore();
    expect(broken.players[1]!.last('game-closed')).toMatchObject({ reason: 'error' });
    expect(openTables()).toBe(1);
    run(1_000);
    expect(fine.players[1]!.last('game')).toMatchObject({ phase: 'playing' });
  });

  it('can be watched without a seat: watching changes nothing in the round, and the players know of it', async () => {
    const { channelId, enter, players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    await alice!.send('game-start');
    const eve = await enter('eve');
    await eve.send('game-watch', { game: GOLF });
    expect(eve.code()).toBe('TOO_FAR');
    await stand(channelId, 'eve', GOLF);
    await eve.send('portal', { game: GOLF });
    expect(eve.code()).toBe('MATCH_IN_PROGRESS');
    await eve.send('game-watch', { game: GOLF });
    expect(eve.last('game')).toMatchObject({ phase: 'playing', you: 'eve', watching: true, watchers: 1, view: { viewer: '' } });
    expect((eve.last('game')!.players as Payload[]).map(p => p.id)).toEqual(['alice', 'bob']);
    expect(bob!.last('game')).toMatchObject({ watching: false, watchers: 1, view: { viewer: 'bob' } });
    for (const [op, body] of [['game-input', { sequence: 1, input: { kind: 'shot', angle: 0, power: 1 } }], ['game-start', {}]] as const) {
      await eve.send(op, body);
      expect(eve.code()).toBe('NOT_IN_GAME');
    }
    await alice!.send('game-watch', { game: GOLF });
    expect(alice!.code()).toBe('PLAYING');
    await eve.send('game-leave');
    expect(eve.last('game-closed')).toMatchObject({ game: GOLF, reason: 'left' });
    const seen = eve.received.length;
    run(500);
    expect(eve.received).toHaveLength(seen);
    expect(bob!.last('game')).toMatchObject({ phase: 'playing', watchers: 0 });
  });

  it('whoever watches may sit down once there is room; whoever plays elsewhere leaves that match to watch', async () => {
    const { channelId, enter, players: [alice, bob] } = await table('eight-ball-pool', 'alice', 'bob');
    const eve = await enter('eve');
    await stand(channelId, 'eve', GOLF);
    await eve.send('portal', { game: GOLF });
    await stand(channelId, 'eve', 'eight-ball-pool');
    await eve.send('game-watch', { game: 'eight-ball-pool' });
    expect(eve.last('game-closed')).toMatchObject({ game: GOLF, reason: 'left' });
    expect(openTables()).toBe(1);
    await eve.send('portal', { game: 'eight-ball-pool' });
    expect(eve.code()).toBe('MATCH_FULL');
    run(200);
    expect(alice!.last('game')).toMatchObject({ watchers: 1 });
    await bob!.send('game-leave');
    await eve.send('portal', { game: 'eight-ball-pool' });
    expect(eve.last('game')).toMatchObject({ watching: false, watchers: 0, you: 'eve' });
    expect((alice!.last('game')!.players as Payload[]).map(p => p.id)).toEqual(['alice', 'eve']);
  });

  it('watching ends with the world, with the connection and with the match', async () => {
    const { channelId, enter, players: [alice, bob] } = await table(GOLF, 'alice', 'bob');
    const watching = async (user: string, socketId?: string) => {
      const s = await enter(user, socketId);
      await stand(channelId, user, GOLF);
      await s.send('game-watch', { game: GOLF });
      return s;
    };
    const [carol, dave, eve] = [await watching('carol'), await watching('dave'), await watching('eve')];
    const count = () => { run(100); return alice!.last('game')!.watchers; };
    expect(count()).toBe(3);
    // Taken out of the world, by whatever path.
    await detachActivitiesForVoiceChannel(carol, channelId, 'test');
    expect(count()).toBe(2);
    expect(carol.last('game-closed')).toMatchObject({ reason: 'left' });
    // A second device takes over; the first one going away ends nothing.
    const second = await watching('dave', 's-two');
    await dave.send('disconnect');
    expect(count()).toBe(2);
    await second.send('disconnect');
    expect(count()).toBe(1);
    await alice!.send('game-leave');
    await bob!.send('game-leave');
    expect(eve.last('game-closed')).toMatchObject({ reason: 'ended' });
    await eve.send('game-watch', { game: GOLF });
    expect(eve.code()).toBe('NOBODY_PLAYS');
    await cache.setAuthoritative(`socialworld:game:${channelId}:${GOLF}`, 'another-node', 30);
    await eve.send('game-watch', { game: GOLF });
    expect(eve.code()).toBe('OTHER_NODE');
  });

  it('gives nothing away: hide and seek cannot be watched, and the clues of the escape room are not sent', async () => {
    const hiding = await table('hide-and-seek', 'alice', 'bob', 'carol');
    const eve = await hiding.enter('eve');
    await stand(hiding.channelId, 'eve', 'hide-and-seek');
    await eve.send('game-watch', { game: 'hide-and-seek' });
    expect(eve.code()).toBe('SECRET');
    expect(eve.last('game')).toBeUndefined();

    const room = await table('escape-room', 'dave', 'frank');
    await room.players[0]!.send('game-start');
    const gina = await room.enter('gina');
    await stand(room.channelId, 'gina', 'escape-room');
    await gina.send('game-watch', { game: 'escape-room' });
    run(1_000);
    expect(gina.last('game')).toMatchObject({ watching: true, view: { clues: [] } });
    for (const game of [undefined, 'chess']) { await gina.send('game-watch', { game }); expect(gina.code()).toBe('INVALID'); }
  });

  it.each(GAME_MODULES.map(m => m.id))('%s runs for a minute and sends every player a view of their own', async game => {
    const { players } = await table(game, ...['alice', 'bob', 'carol'].slice(0, game === 'hide-and-seek' ? 3 : 2));
    await players[0]!.send('game-start');
    run(60_000);
    for (const p of players) expect(p.last('game')).toMatchObject({ game, you: p.userId, view: { viewer: p.userId } });
  });
});

describe('looking for somebody to play with', () => {
  const GOLF = 'mini-golf';
  let serverId = '';
  let servers = 0;
  beforeEach(() => { serverId = `community-${++servers}`; mockBlocks.clear(); });
  const lobby = () => {
    const w = world();
    mockVoice = [w.channelId];
    /** Connected, and in no voice room. */
    const outside = (userId: string, socketId?: string) => { const s = w.connect(userId, socketId); s.rooms.delete(`voice:${w.channelId}`); return s; };
    const look = (s: ReturnType<typeof outside>, game = GOLF) => s.raw('games:seek', { serverId, game });
    return { ...w, outside, look };
  };
  const place = (s: { told: (event: string) => Payload[] }) => s.told('games:found').at(-1)?.channelId;

  it('brings two members together in a voice channel, once, and lets them sit down without walking', async () => {
    const { channelId, outside, look } = lobby();
    const [alice, bob, carol] = [outside('alice'), outside('bob'), outside('carol')];
    await look(alice);
    await look(alice); // Still looking: not twice in the list, and not brought together with herself.
    expect(alice.told('games:seeking').at(-1)).toEqual({ serverId, game: GOLF, waiting: 0 });
    await look(carol, 'tower-chaos');
    expect(place(alice)).toBeUndefined();
    await look(bob);
    const found = { serverId, game: GOLF, channelId, players: [{ userId: 'bob', name: 'BOB' }, { userId: 'alice', name: 'ALICE' }] };
    expect([alice, bob].map(s => s.told('games:found'))).toEqual([[found], [found]]);
    expect(place(carol)).toBeUndefined();
    for (const s of [alice, bob, carol]) {
      expect(s.rooms.has(`voice:${channelId}`)).toBe(false); // Nobody was moved.
      s.rooms.add(`voice:${channelId}`);
      await s.send('join', { appearance: LOOK });
      await s.send('portal', { game: GOLF });
    }
    expect(alice.last('game')).toMatchObject({ game: GOLF, players: [{ id: 'alice' }, { id: 'bob' }] });
    expect(carol.code()).toBe('TOO_FAR');
    await alice.send('game-leave');
    await bob.send('game-leave');
    expect(openTables()).toBe(0);
  });

  it('asks for as many as the game needs', async () => {
    const { outside, look } = lobby();
    const people = ['alice', 'bob', 'carol'].map(id => outside(id));
    for (const s of people) { expect(place(people[0]!)).toBeUndefined(); await look(s, 'hide-and-seek'); }
    expect(people.map(s => s.told('games:found').length)).toEqual([1, 1, 1]);
  });

  it('never brings people together of whom one blocked the other, and does not say so', async () => {
    const { outside, look } = lobby();
    const [alice, bob, carol] = [outside('alice'), outside('bob'), outside('carol')];
    mockBlocks.add('alice>bob');
    await look(alice);
    await look(bob);
    expect([place(alice), place(bob), bob.told('games:refused')]).toEqual([undefined, undefined, []]);
    await look(carol);
    expect(carol.told('games:found')).toMatchObject([{ players: [{ userId: 'carol' }, { userId: 'alice' }] }]);
    expect(place(bob)).toBeUndefined();
  });

  it('chooses a channel all of them may join, that has room and where the game is not being played', async () => {
    const { outside, look } = lobby();
    mockVoice = ['ch-hidden', 'ch-full', 'ch-played', 'ch-good'];
    mockPerms.set('bob@ch-hidden', PERMS.VIEW_CHANNELS);
    await cache.setAuthoritative('socialworld:room:ch-full', { revision: 1, avatars: Array(MAX_OCCUPANTS - 1).fill({}), removed: [] }, 60);
    await cache.setAuthoritative(`socialworld:game:ch-played:${GOLF}`, 'some-node', 60);
    const [alice, bob, carol, dave] = ['alice', 'bob', 'carol', 'dave'].map(id => outside(id));
    await look(alice!); await look(bob!);
    expect(place(bob!)).toBe('ch-good');
    // That one is kept for them: the next two get another, and wait while there is none.
    mockPerms.set('carol@ch-hidden', 0);
    await look(carol!); await look(dave!);
    expect(place(dave!)).toBeUndefined();
    mockPerms.delete('carol@ch-hidden');
    await look(dave!);
    expect([place(carol!), place(dave!)]).toEqual(['ch-hidden', 'ch-hidden']);
  });

  it('is for members who may join some voice channel, and for games that exist', async () => {
    const { outside, look } = lobby();
    const [stranger, silent, alice] = [outside('stranger'), outside('silent'), outside('alice')];
    mockPerms.set('silent', PERMS.VIEW_CHANNELS);
    await look(stranger); await look(silent); await look(alice, 'chess');
    await alice.raw('games:seek'); await alice.raw('games:seek', { serverId: 'a b', game: GOLF });
    expect(stranger.told('games:refused')).toEqual([{ serverId, game: GOLF, code: 'FORBIDDEN' }]);
    expect(silent.told('games:refused')).toEqual([{ serverId, game: GOLF, code: 'NO_CHANNEL' }]);
    expect(alice.received).toEqual([]);
  });

  it('forgets who stopped, who is gone, who fell silent, and who may no longer join', async () => {
    const { outside, look } = lobby();
    const [stopped, gone, silent, lost, bob] = ['stopped', 'gone', 'silent', 'lost', 'bob'].map(id => outside(id));
    await look(stopped!); await stopped!.raw('games:seek-stop');
    await look(gone!); await gone!.send('disconnect');
    await look(silent!); now += 46_000;
    await look(lost!); mockPerms.set('lost', PERMS.VIEW_CHANNELS);
    await look(bob!);
    expect(bob!.told('games:found')).toEqual([]);
    expect(bob!.told('games:seeking').at(-1)).toMatchObject({ waiting: 1 });
  });

  it('one member asks another one: both know where, nobody is moved, and only those two have a ticket', async () => {
    const { channelId, outside } = lobby();
    const [alice, bob, carol] = [outside('alice'), outside('bob'), outside('carol')];
    await alice.raw('games:invite', { serverId, game: GOLF, userId: 'bob' });
    expect(alice.told('games:invited')).toEqual([{ serverId, game: GOLF, channelId, userId: 'bob' }]);
    expect(bob.told('games:invitation')).toEqual([{ serverId, game: GOLF, channelId, from: { userId: 'alice', name: 'ALICE' } }]);
    // Asked once more, the same place is still kept for them; somebody else does not get it.
    await alice.raw('games:invite', { serverId, game: GOLF, userId: 'bob' });
    expect(alice.told('games:invited')).toHaveLength(2);
    await carol.raw('games:invite', { serverId, game: GOLF, userId: 'bob' });
    expect(carol.told('games:refused')).toEqual([{ serverId, game: GOLF, code: 'NO_CHANNEL' }]);
    for (const s of [alice, bob, carol]) {
      expect(s.rooms.has(`voice:${channelId}`)).toBe(false);
      s.rooms.add(`voice:${channelId}`);
      await s.send('join', { appearance: LOOK });
      await s.send('portal', { game: GOLF });
    }
    expect(alice.last('game')).toMatchObject({ players: [{ id: 'alice' }, { id: 'bob' }] });
    expect(carol.code()).toBe('TOO_FAR');
    await alice.send('game-leave'); await bob.send('game-leave');
  });

  it('whoever blocked somebody is not asked by them, and it looks the same to them', async () => {
    const { channelId, outside } = lobby();
    const [alice, bob] = [outside('alice'), outside('bob')];
    mockBlocks.add('bob>alice');
    await alice.raw('games:invite', { serverId, game: GOLF, userId: 'bob' });
    expect(alice.received).toEqual([['games:invited', { serverId, game: GOLF, channelId, userId: 'bob' }]]);
    expect(bob.received).toEqual([]);
  });

  it('asks only members, into a channel both may join', async () => {
    const { outside } = lobby();
    const [alice, bob, stranger] = [outside('alice'), outside('bob'), outside('stranger')];
    for (const [who, userId] of [[alice, 'stranger'], [stranger, 'bob'], [alice, 'alice'], [alice, 'b b'], [alice, 7]] as const) await who.raw('games:invite', { serverId, game: GOLF, userId });
    await alice.raw('games:invite', { serverId, game: 'chess', userId: 'bob' });
    await alice.raw('games:invite');
    mockPerms.set('bob', PERMS.VIEW_CHANNELS);
    await alice.raw('games:invite', { serverId, game: GOLF, userId: 'bob' });
    expect(alice.told('games:refused').map(r => r.code)).toEqual(['FORBIDDEN', 'NO_CHANNEL']);
    expect(stranger.told('games:refused').map(r => r.code)).toEqual(['FORBIDDEN']);
    expect(bob.received).toEqual([]);
  });

  it('a second device takes over; what the first one does then ends nothing', async () => {
    const { outside, look } = lobby();
    const [first, second, bob] = [outside('alice'), outside('alice', 's-alice-2'), outside('bob')];
    await look(first); await look(second);
    await first.send('disconnect');
    await look(bob);
    expect([first, second, bob].map(s => s.told('games:found').length)).toEqual([0, 1, 1]);
  });
});
