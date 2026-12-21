// server/tests/mediasoup-registry-settling.test.ts
//
// After a fresh start or a registry loss, a brand-new room cannot be claimed for
// the settle window (split-brain protection, lib/sfuRegistry.ts). That refusal is
// temporary. It must reach the client as SETTLING with a retry hint, not as the
// generic UNAVAILABLE that the client treats as final, and it must not create a
// router or a peer.

process.env.NODE_ENV = 'test';

const mockCreateRouter = jest.fn(async () => ({
  rtpCapabilities: { codecs: [], headerExtensions: [] },
  canConsume: jest.fn(() => true),
  createWebRtcTransport: jest.fn(),
  close: jest.fn(),
  on: jest.fn(),
}));
const mediasoupStub = { createWorker: jest.fn(async () => ({ _id: 'w1', createRouter: mockCreateRouter, close: jest.fn(), on: jest.fn() })) };
jest.mock('mediasoup', () => mediasoupStub, { virtual: true });

const mockClaim = jest.fn();
jest.mock('../lib/sfuRegistry', () => {
  class SfuRegistrySettlingError extends Error {
    constructor(public readonly channelId: string) {
      super(`registry is settling; room ${channelId} cannot be claimed yet`);
      this.name = 'SfuRegistrySettlingError';
    }
  }
  return {
    INSTANCE_ID: 'test-node', ROOM_LEASE_TTL_SECONDS: 3600, NODE_LEASE_MS: 30_000, NODE_HEARTBEAT_MS: 10_000,
    REGISTRY_SETTLE_MS: 22_000,
    SfuRegistrySettlingError,
    isLocalRoom: jest.fn(async () => true),
    getRoomOwner: jest.fn(async () => null),
    claimRoom: (...a: unknown[]) => mockClaim(...a),
    releaseRoom: jest.fn(async () => {}),
    refreshRoom: jest.fn(async () => true),
  };
});
jest.mock('../lib/turnConfig', () => ({ getRtcIceConfig: jest.fn(() => ({ iceServers: [], iceTransportPolicy: 'all' })) }));
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../db/repositories', () => ({
  Channels: { findById: async (id: string) => (id === 'vc' ? { _id: 'vc', serverId: 'srv-1', type: 'voice' } : null) },
  Members: { findOne: async () => ({ userId: 'user-1', timeoutUntil: null }) },
  GroupDms: { findMember: async () => null },
}));
jest.mock('../lib/permissions', () => ({
  PERMS: { VIEW_CHANNELS: 1, CONNECT: 2, SPEAK: 4 },
  hasPermission: (perms: number, flag: number) => (perms & flag) === flag,
  resolvePermissions: async () => 7,
}));
jest.mock('../socket/handlers/stage', () => ({ isStageParticipant: async () => false, isStageSpeaker: async () => false }));

import * as registry from '../lib/sfuRegistry';
import { initMediasoup, _resetWorkersForTest, _setMediasoupForTest } from '../socket/handlers/mediasoup/workers';
import { sfuRooms, sfuPeers, _resetRoomsForTest } from '../socket/handlers/mediasoup/rooms';
import { registerSFUHandlers } from '../socket/handlers/mediasoup/index';
import type { BridgeSocket, BridgeIO, MediasoupModule } from '../socket/handlers/mediasoup/types';

type Emitted = { event: string; data: Record<string, unknown> };
function connect(id = 'sock-1') {
  const emitted: Emitted[] = [];
  const handlers: Record<string, (d: unknown) => unknown> = {};
  const socket = {
    id, emitted, connected: true,
    emit: (event: string, data: Record<string, unknown>) => { emitted.push({ event, data }); },
    join: jest.fn(), leave: jest.fn(async () => {}),
    to: () => ({ emit: () => {} }),
    on: (event: string, h: (d: unknown) => unknown) => { handlers[event] = h; },
    currentVoiceChannel: null as string | null,
    currentVoiceServer: null as string | null,
    fire: async (event: string, data: unknown) => handlers[event]!(data),
  };
  registerSFUHandlers(socket as unknown as BridgeSocket, { to: () => ({ emit: () => {} }) } as unknown as BridgeIO,
    { _id: 'user-1', displayName: 'Ana', avatarColor: '#2d9cdb' });
  return socket;
}
const sfuErrors = (s: ReturnType<typeof connect>) => s.emitted.filter(e => e.event === 'sfu:error').map(e => e.data);
const RTP_CAPS = { codecs: [{ kind: 'audio' as const, mimeType: 'audio/opus', clockRate: 48000, channels: 2 }], headerExtensions: [] };

beforeEach(async () => {
  _resetWorkersForTest();
  _resetRoomsForTest();
  mockCreateRouter.mockClear();
  _setMediasoupForTest(mediasoupStub as unknown as MediasoupModule);
  await initMediasoup();
  mockClaim.mockReset().mockImplementation(async (channelId: string) => {
    throw new registry.SfuRegistrySettlingError(channelId);
  });
});

describe('a brand-new room while the registry settles', () => {
  it('capabilities are refused as SETTLING with a bounded retry hint; nothing is created', async () => {
    const s = connect();
    await s.fire('sfu:get-rtp-capabilities', { channelId: 'vc', requestId: 'r1' });
    expect(sfuErrors(s)).toEqual([{ operation: 'capabilities', requestId: 'r1', code: 'SETTLING', message: expect.any(String), retryAfterMs: 1_000 }]);
    expect(mockCreateRouter).not.toHaveBeenCalled();
    expect(sfuRooms.has('vc')).toBe(false);
  });

  it('a join is refused the same way and leaves no peer', async () => {
    const s = connect();
    await s.fire('sfu:join', { channelId: 'vc', serverId: 'srv-1', rtpCapabilities: RTP_CAPS, requestId: 'j1' });
    expect(sfuErrors(s)).toEqual([{ operation: 'join', requestId: 'j1', code: 'SETTLING', message: expect.any(String), retryAfterMs: 1_000 }]);
    expect(sfuPeers.has(s.id)).toBe(false);
  });

  it('once the window has passed the same request succeeds', async () => {
    const s = connect();
    await s.fire('sfu:get-rtp-capabilities', { channelId: 'vc', requestId: 'r1' });
    mockClaim.mockResolvedValue({ owned: true, owner: 'test-node', leaseToken: 'lease-1' });
    await s.fire('sfu:get-rtp-capabilities', { channelId: 'vc', requestId: 'r2' });
    expect(s.emitted.filter(e => e.event === 'sfu:rtp-capabilities').map(e => e.data.requestId)).toEqual(['r2']);
  });

  it('any other claim failure is still UNAVAILABLE without a retry hint', async () => {
    mockClaim.mockRejectedValue(new Error('redis down'));
    const s = connect();
    await s.fire('sfu:get-rtp-capabilities', { channelId: 'vc', requestId: 'r1' });
    expect(sfuErrors(s)).toEqual([{ operation: 'capabilities', requestId: 'r1', code: 'UNAVAILABLE', message: expect.any(String) }]);
  });
});
