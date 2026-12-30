import { disconnectLiveSession, disconnectLiveUserSessions, disconnectUserSockets } from '../lib/sessionRevocation';

const mockGetIo = jest.fn();
jest.mock('../socket', () => ({ getIo: () => mockGetIo() }));

describe('live session socket revocation', () => {
  it('emits revocation and disconnects every socket in the canonical user room', async () => {
    const a = { emit: jest.fn(), disconnect: jest.fn() };
    const b = { emit: jest.fn(), disconnect: jest.fn() };
    const fetchSockets = jest.fn(async () => [a, b]);
    const io = { in: jest.fn(() => ({ fetchSockets, emit: jest.fn(), disconnectSockets: jest.fn() })) };

    await expect(disconnectUserSockets(io, 'u1', 'password_changed')).resolves.toBe(2);
    expect(io.in).toHaveBeenCalledWith('user:u1');
    for (const socket of [a, b]) {
      expect(socket.emit).toHaveBeenCalledWith('auth:revoked', { reason: 'password_changed' });
      expect(socket.disconnect).toHaveBeenCalledWith(true);
    }
  });

  it('tells the session that made the change apart, and closes it too', async () => {
    const own = { emit: jest.fn(), disconnect: jest.fn(), rooms: new Set(['user:u1', 'session:own']) };
    const other = { emit: jest.fn(), disconnect: jest.fn(), rooms: new Set(['user:u1', 'session:other']) };
    const io = { in: jest.fn(() => ({ fetchSockets: jest.fn(async () => [own, other]), emit: jest.fn(), disconnectSockets: jest.fn() })) };
    await disconnectUserSockets(io, 'u1', 'password_changed', 'own');
    expect(own.emit).toHaveBeenCalledWith('auth:revoked', { reason: 'session_replaced' });
    expect(other.emit).toHaveBeenCalledWith('auth:revoked', { reason: 'password_changed' });
    for (const socket of [own, other]) expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  it('is a no-op before Socket.IO is initialized', async () => {
    await expect(disconnectUserSockets(null, 'u1', 'logout_all')).resolves.toBe(0);
  });


  it('fails closed when the socket adapter cannot enumerate live sessions', async () => {
    const emit = jest.fn();
    const disconnectSockets = jest.fn();
    const io = { in: jest.fn(() => ({ emit, disconnectSockets, fetchSockets: jest.fn(async () => { throw new Error('adapter unavailable'); }) })) };
    await expect(disconnectUserSockets(io, 'u1', 'password_changed')).rejects.toThrow('adapter unavailable');
    // One unresponsive node must not keep the user's sockets open on the others.
    expect(io.in.mock.calls).toEqual([['user:u1'], ['user:u1'], ['user:u1']]);
    expect(emit).toHaveBeenCalledWith('auth:revoked', { reason: 'password_changed' });
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });
});

describe('live connections of one session', () => {
  const socket = { emit: jest.fn(), disconnect: jest.fn() };
  const room = { emit: jest.fn(), disconnectSockets: jest.fn(), fetchSockets: jest.fn(async () => [socket]) };
  const io = { in: jest.fn((_room: string) => room) };

  it('are closed without touching the other sessions of the person', async () => {
    mockGetIo.mockReturnValue(io);
    await expect(disconnectLiveSession('sid-1', 'session_ended')).resolves.toBe(1);
    expect(io.in.mock.calls).toEqual([['session:sid-1']]);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    io.in.mockClear();
    await expect(disconnectLiveUserSessions('u1', 'logout_all')).resolves.toBe(1);
    expect(io.in.mock.calls).toEqual([['user:u1']]);
  });

  it('that could not be closed are not reported as closed', async () => {
    mockGetIo.mockImplementation(() => { throw new Error('no socket server'); });
    await expect(disconnectLiveSession('sid-1', 'session_ended')).rejects.toThrow('no socket server');
    await expect(disconnectLiveUserSessions('u1', 'logout_all')).rejects.toThrow('no socket server');
  });
});
