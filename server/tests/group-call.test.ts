// server/tests/group-call.test.ts
//
// In the call of a group the sound goes straight from member to member. Leaving the socket room does
// not end a connection: the others must be told whom to hang up on.
process.env.NODE_ENV = 'test';

jest.mock('../lib/logger', () => {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { __esModule: true, default: log, createLogger: () => log };
});

import { announceCallOver, removeFromCall, type RoomSocket } from '../lib/groupCall';

type Sent = { room: string; event: string; payload: unknown };

function makeIo(inCall: RoomSocket[]) {
  const sent: Sent[] = [];
  return {
    sent,
    to: (room: string) => ({ emit: (event: string, payload: unknown) => sent.push({ room, event, payload }) }),
    in: (room: string) => ({ fetchSockets: async () => (room === 'gdm:voice:g1' ? inCall : []) }),
  };
}

const at = (id: string, userId: string): RoomSocket => ({ id, data: { userId } });

describe('the call of a group', () => {
  it('a removed member is taken out of the call on every device, and the others are told', async () => {
    const io = makeIo([at('s1', 'u1'), at('s2', 'gone'), at('s3', 'gone')]);
    await removeFromCall(io, 'gone', 'g1');
    const left = (socketId: string) => ({
      room: 'gdm:voice:g1',
      event: 'gdm:call:peer:left',
      payload: { groupId: 'g1', userId: 'gone', socketId, reason: 'removed' },
    });
    const ended = (room: string) => ({ room, event: 'gdm:call:ended', payload: { groupId: 'g1', reason: 'removed' } });
    expect(io.sent).toEqual([left('s2'), ended('s2'), left('s3'), ended('s3')]);
  });

  it('a member who is not in the call changes nothing in it', async () => {
    const io = makeIo([at('s1', 'u1')]);
    await removeFromCall(io, 'gone', 'g1');
    expect(io.sent).toEqual([]);
  });

  it('the ringing ends with the last one who leaves', async () => {
    const io = makeIo([at('s1', 'u1'), at('s2', 'u2')]);
    await announceCallOver(io, 'g1', 's1');
    expect(io.sent).toEqual([]);
    const last = makeIo([at('s1', 'u1')]);
    await announceCallOver(last, 'g1', 's1');
    expect(last.sent).toEqual([{ room: 'gdm:g1', event: 'gdm:call:over', payload: { groupId: 'g1' } }]);
    const alone = makeIo([at('s1', 'gone')]);
    await removeFromCall(alone, 'gone', 'g1');
    expect(alone.sent.at(-1)?.event).toBe('gdm:call:over');
  });

  it('a failure of the room lookup does not stop the removal of the member', async () => {
    const io = { ...makeIo([]), in: () => ({ fetchSockets: async () => { throw new Error('redis'); } }) };
    await expect(removeFromCall(io, 'gone', 'g1')).resolves.toBeUndefined();
    await expect(removeFromCall(undefined, 'gone', 'g1')).resolves.toBeUndefined();
  });
});
