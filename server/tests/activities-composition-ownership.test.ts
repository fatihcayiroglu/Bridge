// server/tests/activities-composition-ownership.test.ts
//
// Round 9 regression: activity lifecycle (`activity:*`) and per-activity
// realtime handlers have exactly ONE registration owner.
//
// `registerActivityHandlers` used to also call registerChessHandlers /
// registerDrawTogetherHandlers / registerWatchTogetherHandlers. `socket/index.ts`
// calls those three itself, so every connected socket ended up with TWO
// listeners for each event: a single `wt:join` ran twice, participant joins
// were announced twice and host mutations were applied/published twice.
//
// This test pins the composition boundary: the lifecycle module must not
// register child activity handlers, because only socket/index.ts knows the
// authenticated user's displayName/avatarColor.

jest.mock('../socket/handlers/activities/chess-arbiter', () => ({
  registerChessHandlers: jest.fn(),
  endChessSession: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../socket/handlers/activities/draw-together', () => ({
  registerDrawTogetherHandlers: jest.fn(),
  detachDrawSocket: jest.fn().mockResolvedValue(false),
  endDrawSession: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../socket/handlers/activities/watch-together', () => ({
  registerWatchTogetherHandlers: jest.fn(),
  detachWatchSocket: jest.fn().mockResolvedValue(false),
  endWatchSession: jest.fn().mockResolvedValue(undefined),
}));

import { registerActivityHandlers } from '../socket/handlers/activities';
import { registerChessHandlers } from '../socket/handlers/activities/chess-arbiter';
import { registerDrawTogetherHandlers } from '../socket/handlers/activities/draw-together';
import { registerWatchTogetherHandlers } from '../socket/handlers/activities/watch-together';

function makeSocket() {
  const listeners = new Map<string, unknown>();
  return {
    id: 'sock-composition',
    rooms: new Set<string>(),
    on(event: string, listener: unknown) {
      listeners.set(event, listener);
      return this;
    },
    emit: jest.fn(),
    join: jest.fn(),
    leave: jest.fn(),
    to: jest.fn(() => ({ emit: jest.fn() })),
    _listeners: listeners,
  };
}

const io = { to: jest.fn(() => ({ emit: jest.fn() })) };

describe('activity handler composition ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registerActivityHandlers owns only activity:* lifecycle events', () => {
    const socket = makeSocket();
    registerActivityHandlers(socket as never, io as never, 'user-1');

    // Lifecycle handlers are registered by this module.
    expect(socket._listeners.has('activity:start')).toBe(true);
    expect(socket._listeners.has('activity:join')).toBe(true);
    expect(socket._listeners.has('activity:leave')).toBe(true);
    expect(socket._listeners.has('disconnect')).toBe(true);

    // Child realtime handlers are composed in socket/index.ts, once per socket.
    expect(registerChessHandlers).not.toHaveBeenCalled();
    expect(registerDrawTogetherHandlers).not.toHaveBeenCalled();
    expect(registerWatchTogetherHandlers).not.toHaveBeenCalled();
  });
});
