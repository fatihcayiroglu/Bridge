// D10-05-46: the IRC links start only with the operator's configuration; what IRC says is written as an
// integration's message into a channel that still belongs to the linked server, and a sent message reaches the
// process that holds the links.
const findByIdAndServer = jest.fn();
const create = jest.fn();
const publishPersistedMessage = jest.fn();
const machineContentRefused = jest.fn();
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.mock('../db/repositories', () => ({ Channels: { findByIdAndServer }, Messages: { create } }));
jest.mock('../lib/channelActivity', () => ({ publishPersistedMessage }));
jest.mock('../lib/messageContentPolicy', () => ({ machineContentRefused }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: logger }));

import { IRC_RELAY_EVENT, ircSink, relayToIrc, startIrcLinks, stopIrcLinks } from '../jobs/ircLinks';

beforeEach(() => jest.clearAllMocks());
afterEach(() => {
  stopIrcLinks();
  delete process.env.REDIS_URL;
});

describe('starting the IRC links', () => {
  it('starts nothing without the operator\'s configuration', () => {
    expect(startIrcLinks(null, {})).toBeNull();
  });

  it('starts nothing from a wrong configuration, and says why', () => {
    expect(startIrcLinks(null, { BRIDGE_IRC_LINKS: '{"networks":[{"name":"x"}]}' })).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'irc.config_refused' }), 'IRC links not started');
  });

  it('starts the configured networks and takes messages sent on other processes', () => {
    const listeners = new Map<string, (p: unknown) => void>();
    const io = { on: (event: string, l: (p: unknown) => void) => listeners.set(event, l) };
    const config = {
      BRIDGE_IRC_LINKS: JSON.stringify({ networks: [{ name: 'test', host: 'irc.invalid', port: 6697, nick: 'relay',
        links: [{ serverId: 's1', channelId: 'c1', ircChannel: '#bridge' }] }] }),
    };
    const links = startIrcLinks(io as never, config);
    expect(links).not.toBeNull();
    expect(listeners.has(IRC_RELAY_EVENT)).toBe(true);
    // Not connected yet: nothing goes out, and nothing fails.
    listeners.get(IRC_RELAY_EVENT)?.({ serverId: 's1', channelId: 'c1', userId: 'u1', content: 'hi' });
    listeners.get(IRC_RELAY_EVENT)?.(null);
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'irc.started', networks: ['test'] }), 'IRC links started');
  });
});

describe('what IRC says, written into Bridge', () => {
  it('goes through the server\'s moderation as a machine', async () => {
    machineContentRefused.mockResolvedValue(true);
    const input = { principalId: 'irc:test', serverId: 's1', channelId: 'c1', displayName: 'ada (IRC)', content: 'x' };
    await expect(ircSink(null).refused(input)).resolves.toBe(true);
    expect(machineContentRefused).toHaveBeenCalledWith(input, null);
  });

  it('is written as an integration\'s message and delivered', async () => {
    findByIdAndServer.mockResolvedValue({ _id: 'c1', serverId: 's1' });
    create.mockImplementation(async (m) => m);
    await ircSink(null).write({ network: 'test', serverId: 's1', channelId: 'c1', nick: 'ada', content: 'hello' });
    expect(findByIdAndServer).toHaveBeenCalledWith('c1', 's1');
    const message = create.mock.calls[0][0];
    expect(message).toMatchObject({ channelId: 'c1', serverId: 's1', userId: 'irc:test', username: 'ada', displayName: 'ada (IRC)', content: 'hello', isWebhook: true });
    expect(publishPersistedMessage).toHaveBeenCalledWith(null, message);
  });

  it('is not written into a channel that is gone or moved to another server', async () => {
    findByIdAndServer.mockResolvedValue(null);
    await expect(ircSink(null).write({ network: 'test', serverId: 's1', channelId: 'c1', nick: 'ada', content: 'x' })).rejects.toThrow('gone');
    expect(create).not.toHaveBeenCalled();
  });
});

describe('a message sent on Bridge', () => {
  const message = { serverId: 's1', channelId: 'c1', userId: 'u1', content: 'hi' };

  it('reaches the other processes only in a deployment of several', () => {
    const serverSideEmit = jest.fn();
    relayToIrc({ serverSideEmit } as never, message);
    expect(serverSideEmit).not.toHaveBeenCalled();
    process.env.REDIS_URL = 'redis://cache';
    relayToIrc({ serverSideEmit } as never, message);
    expect(serverSideEmit).toHaveBeenCalledWith(IRC_RELAY_EVENT, message);
    relayToIrc(null, message);
  });

  it('never fails the send when the relay does', () => {
    process.env.REDIS_URL = 'redis://cache';
    relayToIrc({ serverSideEmit: () => { throw new Error('adapter down'); } } as never, message);
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'irc.relay_failed' }), 'Message not relayed to IRC');
  });
});
