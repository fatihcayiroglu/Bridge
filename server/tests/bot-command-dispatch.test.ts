jest.mock('../db/repositories', () => ({ Bots: { findInstalledForServer: jest.fn() } }));
const mockLiveChannels = jest.fn();
jest.mock('../lib/channelLiveReadSet', () => ({ liveChannelSet: (...args: unknown[]) => mockLiveChannels(...args) }));

const mockResolve = jest.fn();
jest.mock('../lib/permissions', () => ({
  ...jest.requireActual('../lib/permissions'), resolvePermissions: (...args: unknown[]) => mockResolve(...args),
}));

import { PERMS } from '../lib/permissionMaskInvariant';
import { Bots } from '../db/repositories';
import { dispatchRegisteredBotCommand } from '../lib/botCommandDispatch';

const findInstalled = Bots.findInstalledForServer as jest.Mock;
function ioHarness() {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  return {
    io: { to: (room: string) => ({ emit: (event: string, payload: unknown) => emitted.push({ room, event, payload }) }) },
    emitted,
  };
}

describe('registered bot slash dispatch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLiveChannels.mockResolvedValue(new Set(['c']));
  });

  test('delivers only exact registered command to private bot room', async () => {
    findInstalled.mockResolvedValue([
      { _id: 'b1', slashCommands: [{ name: 'ping' }] },
      { _id: 'b2', slashCommands: [{ name: 'help' }] },
    ]);
    const { io, emitted } = ioHarness();
    const message = { _id: 'm', serverId: 's', channelId: 'c', userId: 'u', content: '/ping now' };
    expect(await dispatchRegisteredBotCommand(io as never, message)).toBe(1);
    expect(emitted).toEqual([{ room: 'bot:b1', event: 'message:new', payload: message }]);
  });

  test('ordinary/malformed slash text does not query bot store', async () => {
    const { io } = ioHarness();
    expect(await dispatchRegisteredBotCommand(io as never, { _id:'m',serverId:'s',channelId:'c',userId:'u',content:'hello' })).toBe(0);
    expect(await dispatchRegisteredBotCommand(io as never, { _id:'m',serverId:'s',channelId:'c',userId:'u',content:'/bad! name' })).toBe(0);
    expect(findInstalled).not.toHaveBeenCalled();
  });

  describe('a command that asks for a permission', () => {
    const message = { _id: 'm', serverId: 's', channelId: 'c', userId: 'u', content: '/ban somebody' };
    const send = async (permission: unknown, permissions: number) => {
      findInstalled.mockResolvedValue([{ _id: 'b1', slashCommands: [{ name: 'ban', permission }] }]);
      mockResolve.mockResolvedValue(permissions);
      const { io, emitted } = ioHarness();
      return [await dispatchRegisteredBotCommand(io as never, message), emitted.length];
    };

    test('never reaches the bot from an ordinary member', async () => {
      expect(await send('BAN_MEMBERS', PERMS.USE_BOT_COMMANDS)).toEqual([0, 0]);
      expect(mockResolve).toHaveBeenCalledWith('u', 's', 'c');
    });
    test('reaches it from somebody who has the permission', async () => {
      expect(await send('BAN_MEMBERS', PERMS.USE_BOT_COMMANDS | PERMS.BAN_MEMBERS)).toEqual([1, 1]);
    });
    test('a stored permission nobody knows lets nobody through', async () => {
      expect(await send('EVERYTHING', PERMS.USE_BOT_COMMANDS | PERMS.BAN_MEMBERS)).toEqual([0, 0]);
      expect(await send('toString', PERMS.ADMIN)).toEqual([0, 0]);
    });
    test('what the community asks for counts as well', async () => {
      const commandRules = [{ botId: 'b1', kind: 'slash', name: 'ban', permission: 'BAN_MEMBERS' }];
      const { io, emitted } = ioHarness();
      findInstalled.mockResolvedValue([{ _id: 'b1', slashCommands: [{ name: 'ban' }], commandRules }]);
      mockResolve.mockResolvedValue(PERMS.USE_BOT_COMMANDS);
      expect(await dispatchRegisteredBotCommand(io as never, message)).toBe(0);
      mockResolve.mockResolvedValue(PERMS.USE_BOT_COMMANDS | PERMS.BAN_MEMBERS);
      expect(await dispatchRegisteredBotCommand(io as never, message)).toBe(1);
      expect(emitted).toHaveLength(1);
      // Both count: the bot asks for one, the community for another.
      findInstalled.mockResolvedValue([{ _id: 'b1', slashCommands: [{ name: 'ban', permission: 'MANAGE_ROLES' }], commandRules }]);
      expect(await dispatchRegisteredBotCommand(io as never, message)).toBe(0);
    });
    test('permissions that cannot be read refuse', async () => {
      findInstalled.mockResolvedValue([{ _id: 'b1', slashCommands: [{ name: 'ban', permission: 'BAN_MEMBERS' }] }]);
      mockResolve.mockRejectedValue(new Error('db down'));
      const { io, emitted } = ioHarness();
      expect(await dispatchRegisteredBotCommand(io as never, message)).toBe(0);
      expect(emitted).toEqual([]);
    });
  });

  test('metadata-store failure never rolls back/throws the persisted chat message path', async () => {
    findInstalled.mockRejectedValue(new Error('db down'));
    const { io, emitted } = ioHarness();
    await expect(dispatchRegisteredBotCommand(io as never, { _id:'m',serverId:'s',channelId:'c',userId:'u',content:'/ping' })).resolves.toBe(0);
    expect(emitted).toHaveLength(0);
  });

  test('an unavailable fresh expiry check never delivers command arguments', async () => {
    findInstalled.mockResolvedValue([{ _id: 'b1', slashCommands: [{ name: 'ping' }] }]);
    mockLiveChannels.mockRejectedValue(new Error('availability unavailable'));
    const { io, emitted } = ioHarness();
    expect(await dispatchRegisteredBotCommand(io, { _id:'m',serverId:'s',channelId:'c',userId:'u',content:'/ping private' })).toBe(0);
    expect(emitted).toEqual([]);
  });
});
