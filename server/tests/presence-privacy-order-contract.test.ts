import type { ServerDouble } from './helpers/socketDoubles';

// The order of the writes when somebody hides or shows themselves: whatever fails in between, they are seen less, never more.

process.env.NODE_ENV = 'test';
const done: string[] = [];
let row: Record<string, unknown>;
let failing = '';
const step = (name: string) => { if (failing === name) throw new Error(`${name} failed`); done.push(name); };

jest.mock('../lib/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../db/repositories', () => ({
  Users: {
    findById: async () => ({ ...row }),
    update: async (_id: string, change: object) => { step('stored'); Object.assign(row, change); },
  },
  Members: { findByUser: async () => [{ serverId: 's1' }, { serverId: 's1' }, { serverId: 's2' }] },
}));
jest.mock('../lib/presenceCache', () => ({
  setPresenceVisibility: async (_id: string, visible: boolean) => step(visible ? 'shown' : 'hidden'),
  markOnline: async () => step('online'), markOffline: async () => step('offline'),
  trackSocket: async (_id: string, _socket: string, visible: boolean) => step(`joined ${visible}`),
  getMembershipsCached: async (_id: string, load: () => unknown) => load(),
}));

import { changePresence, joinPresence, wantsQuiet, PresenceUnavailableError } from '../lib/presenceChoice';

const told: Array<[string, string, Record<string, unknown>]> = [];
const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => told.push([room, event, payload as Record<string, unknown>]) }) } satisfies ServerDouble;
const statuses = () => told.filter(([, event]) => event === 'user:status').map(([room, , payload]) => `${room} ${payload.status}`);

beforeEach(() => {
  done.length = 0; told.length = 0; failing = '';
  row = { _id: 'u1', username: 'ada', presenceVisibility: 'visible', presenceStatus: 'online', status: 'online', statusText: 'hi', email: 'ada@example.test' };
});

describe('changing how one is seen', () => {
  it.each([{ presenceVisibility: 'hidden' }, { presenceStatus: 'offline' }])('hides everywhere before the choice is stored: %j', async (patch) => {
    await changePresence('u1', patch, { io, connected: true });
    expect(done).toEqual(['hidden', 'stored', 'offline']);
    expect(statuses()).toEqual(['server:s1 offline', 'server:s2 offline']);
  });

  it('stores the choice before others may see it', async () => {
    Object.assign(row, { presenceVisibility: 'hidden', status: 'offline' });
    await changePresence('u1', { presenceVisibility: 'visible' }, { io, connected: true });
    expect(done).toEqual(['stored', 'shown', 'online']);
    expect(statuses()).toEqual(['server:s1 online', 'server:s2 online']);
  });

  it('says so when it cannot be shared, and never leaves more visible than chosen', async () => {
    failing = 'hidden';
    await expect(changePresence('u1', { presenceStatus: 'offline' }, { io, connected: true })).rejects.toBeInstanceOf(PresenceUnavailableError);
    expect(row.presenceStatus).toBe('online');
    expect(told).toEqual([]);
    Object.assign(row, { presenceStatus: 'offline', status: 'offline' }); failing = 'shown';
    await expect(changePresence('u1', { presenceStatus: 'online' }, { io, connected: true })).rejects.toBeInstanceOf(PresenceUnavailableError);
    expect(done).not.toContain('online');
    expect(told).toEqual([]);
    // Trying again brings it about, although the database already has it.
    failing = '';
    await changePresence('u1', { presenceStatus: 'online' }, { io, connected: true });
    expect(done.slice(-2)).toEqual(['shown', 'online']);
  });

  it('two devices at once: what is stored, shared and told last is the same', async () => {
    const choices = ['offline', 'dnd', 'offline', 'idle', 'online', 'offline'];
    await Promise.all(choices.map(presenceStatus => changePresence('u1', { presenceStatus }, { io, connected: true })));
    expect(row).toMatchObject({ presenceStatus: 'offline', status: 'offline' });
    expect(done.filter(d => d === 'hidden' || d === 'shown').pop()).toBe('hidden');
    expect(statuses().pop()).toBe('server:s2 offline');
    expect(told.filter(([, event]) => event === 'me:changed').map(([, , p]) => p.presenceStatus).pop()).toBe('offline');
  });

  it('the own devices get the choice, never the address', async () => {
    await changePresence('u1', { presenceStatus: 'dnd' }, { io, connected: true });
    const own = told.filter(([room]) => room === 'user:u1');
    expect(own).toEqual([['user:u1', 'me:changed', { displayName: 'ada', presenceStatus: 'dnd', presenceVisibility: 'visible', status: 'dnd', statusText: 'hi', statusEmoji: '', intent: '', statusExpiresAt: null }]]);
  });

  it('nobody is told of changes by somebody who hides or is not here', async () => {
    Object.assign(row, { presenceVisibility: 'hidden', status: 'offline' });
    await changePresence('u1', { presenceStatus: 'dnd', statusText: 'secret' }, { io, connected: true });
    expect(statuses()).toEqual([]);
    Object.assign(row, { presenceVisibility: 'visible' });
    await changePresence('u1', { statusText: 'later' }, { io, connected: false });
    expect(statuses()).toEqual([]);
  });
});

it('the choice survives leaving and coming back', async () => {
  for (const [presenceStatus, status, visible] of [['offline', 'offline', false], ['dnd', 'dnd', true], ['idle', 'idle', true]] as const) {
    Object.assign(row, { presenceStatus, status: 'offline' }); done.length = 0;
    expect(await joinPresence('u1', 'sock')).toEqual({ status, announce: visible, own: expect.objectContaining({ presenceStatus, status }) });
    expect(done[0]).toBe(`joined ${visible}`);
    expect(row.presenceStatus).toBe(presenceStatus);
  }
});

it('only "do not disturb" holds back what others send', async () => {
  for (const [presenceStatus, quiet] of [['dnd', true], ['online', false], ['idle', false], ['offline', false]] as const) {
    row.presenceStatus = presenceStatus;
    expect(await wantsQuiet('u1')).toBe(quiet);
  }
});
