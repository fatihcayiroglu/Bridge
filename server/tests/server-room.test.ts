/** Open connections follow a joined, changed or deleted server without a reconnect. */
const mockFindOne = jest.fn();
const mockInvalidate = jest.fn();
jest.mock('../db/repositories', () => ({ Members: { findOne: (...args: unknown[]) => mockFindOne(...args) } }));
jest.mock('../lib/presenceCache', () => ({ invalidateMemberships: (...args: unknown[]) => mockInvalidate(...args) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { error: jest.fn(), warn: jest.fn() } }));

import { admitToServerRoom, announceServerChanged, announceServerDeleted } from '../lib/serverRoom';
import logger from '../lib/logger';

function fakeIo() {
  const log: string[] = [];
  const emitter = (rooms: string) => ({
    emit: (event: string, payload: unknown) => log.push(`${rooms} ${event} ${JSON.stringify(payload)}`),
    except: (room: string) => emitter(`${rooms} -${room}`),
  });
  return {
    log,
    to: emitter,
    in: (room: string) => ({
      socketsJoin: (target: string) => log.push(`${room} joins ${target}`),
      socketsLeave: (target: string) => log.push(`${room} leaves ${target}`),
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInvalidate.mockResolvedValue(undefined);
  mockFindOne.mockResolvedValue({ userId: 'u1' });
});

describe('admitToServerRoom', () => {
  it('puts every connection of the member into the room, with fresh memberships', async () => {
    const io = fakeIo();
    await admitToServerRoom(io, 'u1', 's1');
    expect(mockInvalidate).toHaveBeenCalledWith('u1');
    expect(io.log).toEqual(['user:u1 joins server:s1']);
  });

  it('takes them out again when a ban ran in between', async () => {
    const io = fakeIo();
    mockFindOne.mockResolvedValue(null);
    await admitToServerRoom(io, 'u1', 's1');
    expect(io.log).toEqual(['user:u1 joins server:s1', 'user:u1 leaves server:s1']);
  });

  it('leaves the room and reports it when the membership cannot be read', async () => {
    const io = fakeIo();
    mockFindOne.mockRejectedValue(new Error('db down'));
    await expect(admitToServerRoom(io, 'u1', 's1')).resolves.toBeUndefined();
    expect(io.log[1]).toBe('user:u1 leaves server:s1');
    expect(logger.error).toHaveBeenCalled();
  });

  it('does nothing without a socket server', async () => {
    for (const io of [undefined, null, {}, { to: jest.fn() }]) await admitToServerRoom(io, 'u1', 's1');
    expect(mockFindOne).not.toHaveBeenCalled();
  });
});

describe('announcements', () => {
  it('say only which server changed', () => {
    const io = fakeIo();
    announceServerChanged(io, 's1');
    expect(io.log).toEqual(['server:s1 server:changed {"serverId":"s1"}']);
  });

  it('tell the members that a deleted server is gone, and the owner to reload', () => {
    const io = fakeIo();
    announceServerDeleted(io, 's1', 'u1');
    expect(io.log).toEqual([
      'server:s1 -user:u1 membership:revoked {"serverId":"s1"}',
      'user:u1 server:changed {"serverId":"s1"}',
    ]);
  });

  it('never fail the committed change', () => {
    const io = { to: () => { throw new Error('adapter down'); } };
    expect(() => { announceServerChanged(io, 's1'); announceServerDeleted(io, 's1', 'u1'); }).not.toThrow();
    expect(() => { announceServerChanged(null, 's1'); announceServerDeleted(undefined, 's1', 'u1'); }).not.toThrow();
  });
});
