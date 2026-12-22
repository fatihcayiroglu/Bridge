// Exercises production socket handlers with controlled native/adapter promises.
// These are in-process race and resource-lifetime tests, not a live SFU claim.
jest.mock('../socket/handlers/mediasoup/rooms', () => ({
  sfuRooms: new Map(), sfuPeers: new Map(),
  getOrCreateRoom: jest.fn(), createWebRtcTransport: jest.fn(),
  cleanupPeer: jest.fn(), getRoomPeerList: jest.fn(() => []),
  RoomOwnedElsewhereError: class extends Error {},
}));
jest.mock('../socket/handlers/mediasoup/workers', () => ({}));
jest.mock('../socket/handlers/mediasoup/authority', () => ({ authorizeChannelMediaRoom: jest.fn() }));
jest.mock('../lib/sfuRegistry', () => ({ isLocalRoom: jest.fn(async () => true), getRoomOwner: jest.fn() }));
jest.mock('../lib/turnConfig', () => ({ getRtcIceConfig: jest.fn() }));
jest.mock('../db/repositories', () => ({ GroupDms: { findMember: jest.fn() } }));
jest.mock('../socket/handlers/stage', () => ({ isStageParticipant: jest.fn(async () => true), isStageSpeaker: jest.fn(async () => true) }));
jest.mock('../socket/mediaExpiryEviction', () => ({ armMediaExpiryEviction: jest.fn(async () => {}) }));
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { registerSFUHandlers } from '../socket/handlers/mediasoup/index';
import { sfuPeers, sfuRooms, getOrCreateRoom, createWebRtcTransport, cleanupPeer } from '../socket/handlers/mediasoup/rooms';
import { authorizeChannelMediaRoom } from '../socket/handlers/mediasoup/authority';
import { getRtcIceConfig } from '../lib/turnConfig';
import { isLocalRoom } from '../lib/sfuRegistry';
import type { BridgeSocket, SfuPeer, SfuRoom, MediasoupTransport, MediasoupProducer, MediasoupConsumer } from '../socket/handlers/mediasoup/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function native(id: string) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    id, kind: 'audio' as const, type: 'simple' as const, closed: false,
    rtpParameters: { codecs: [] }, iceParameters: {}, iceCandidates: [], dtlsParameters: {},
    close: jest.fn(), on: jest.fn((event: string, cb: (...args: unknown[]) => void) => { listeners.set(event, cb); }),
    fire: (event: string) => listeners.get(event)?.(),
    connect: jest.fn(async () => {}), produce: jest.fn<Promise<MediasoupProducer>, [unknown]>(),
    consume: jest.fn<Promise<MediasoupConsumer>, [unknown]>(), resume: jest.fn(async () => {}),
    setPreferredLayers: jest.fn(async () => {}),
  };
}
function fixture() {
  const events: { name: string; data: unknown }[] = [];
  const handlers = new Map<string, (data: unknown) => Promise<void>>();
  const memberships = new Set<string>();
  const socket = {
    id: 'socket-1', connected: true, currentVoiceChannel: 'room-1' as string | null,
    currentVoiceServer: 'server-1' as string | null,
    on: (event: string, fn: (data: unknown) => Promise<void>) => { handlers.set(event, fn); },
    emit: jest.fn((name: string, data: unknown) => { events.push({ name, data }); }),
    join: jest.fn<Promise<void>, [string]>(async name => { memberships.add(name); }),
    leave: jest.fn<Promise<void>, [string]>(async name => { memberships.delete(name); }),
    disconnect: jest.fn(() => { socket.connected = false; memberships.clear(); }),
    to: jest.fn(() => ({ emit: jest.fn() })),
  };
  const peer: SfuPeer = {
    channelId: 'room-1', serverId: 'server-1', userId: 'user-1', displayName: 'User', avatarColor: '#ccc',
    rtpCapabilities: { codecs: [] }, producers: new Map(), consumers: new Map(),
    sendTransport: null, recvTransport: null, muted: false, deafened: false, screensharing: false, video: false,
  };
  const room: SfuRoom = {
    channelId: 'room-1', createdAt: Date.now(), _leaseToken: 'lease-1', peers: new Map([[socket.id, peer]]),
    router: { canConsume: () => true, rtpCapabilities: { codecs: [] } } as unknown as SfuRoom['router'],
  };
  sfuRooms.set('room-1', room); sfuPeers.set(socket.id, peer); memberships.add('voice:room-1');
  jest.mocked(getOrCreateRoom).mockResolvedValue(room);
  registerSFUHandlers(socket as unknown as BridgeSocket, { to: () => ({ emit: jest.fn() }) }, { _id: 'user-1', displayName: 'User', avatarColor: '#ccc' });
  const fire = async (event: string, data: unknown = {}) => {
    const handler = handlers.get(event); if (!handler) throw new Error('Missing handler: ' + event);
    await handler(data);
  };
  const sent = (name: string) => events.filter(item => item.name === name);
  const transport = native('transport-1');
  const asTransport = transport as unknown as MediasoupTransport;
  const setup = (operation: 'transport' | 'producer' | 'consumer') => {
    if (operation === 'producer') peer.sendTransport = asTransport;
    if (operation === 'consumer') {
      peer.recvTransport = asTransport;
      room.peers.set('remote', { ...peer, producers: new Map([['audio', { id: 'remote-producer' } as MediasoupProducer]]) });
    }
  };
  const request = (operation: 'transport' | 'producer' | 'consumer') => {
    const payloads = {
      transport: ['sfu:create-transport', { channelId: 'room-1', direction: 'send', requestId: 't1' }],
      producer: ['sfu:produce', { channelId: 'room-1', kind: 'audio', rtpParameters: { codecs: [] }, requestId: 'p1' }],
      consumer: ['sfu:consume', { channelId: 'room-1', producerId: 'remote-producer', rtpCapabilities: { codecs: [] }, requestId: 'c1' }],
    } as const;
    const [event, payload] = payloads[operation];
    return fire(event, payload);
  };
  return { socket, peer, room, events, memberships, fire, sent, transport, asTransport, setup, request };
}

beforeEach(() => {
  jest.resetAllMocks(); sfuPeers.clear(); sfuRooms.clear();
  jest.mocked(authorizeChannelMediaRoom).mockResolvedValue({ serverId: 'server-1', isGroup: false, channelType: 'voice' });
  jest.mocked(getRtcIceConfig).mockReturnValue({ iceServers: [], iceTransportPolicy: 'all' });
  jest.mocked(isLocalRoom).mockResolvedValue(true);
  jest.mocked(cleanupPeer).mockImplementation(async socketId => {
    const peer = sfuPeers.get(socketId); if (!peer) return;
    peer.sendTransport?.close(); peer.recvTransport?.close();
    for (const producer of peer.producers.values()) producer.close();
    for (const consumer of peer.consumers.values()) consumer.close();
    sfuRooms.get(peer.channelId)?.peers.delete(socketId); sfuPeers.delete(socketId);
  });
});

describe.each(['transport', 'producer', 'consumer'] as const)('%s allocation session fencing', operation => {
  function allocation(h: ReturnType<typeof fixture>, value: ReturnType<typeof native>) {
    const gate = deferred<ReturnType<typeof native>>();
    const mock = operation === 'transport' ? jest.mocked(createWebRtcTransport) : operation === 'producer' ? h.transport.produce : h.transport.consume;
    mock.mockImplementationOnce(() => gate.promise as unknown as Promise<MediasoupTransport & MediasoupProducer & MediasoupConsumer>);
    return { release: () => gate.resolve(value) };
  }
  const ack = { transport: 'sfu:transport-created', producer: 'sfu:produced', consumer: 'sfu:consumed' };

  it('closes a late native result after the participant leaves without publishing it', async () => {
    const h = fixture(); h.setup(operation); const value = native('late'); const gate = allocation(h, value);
    const pending = h.request(operation); await tick(); await h.fire('sfu:leave'); gate.release(); await pending;
    expect(value.close).toHaveBeenCalledTimes(1); expect(h.sent(ack[operation])).toHaveLength(0);
    expect(sfuPeers.has(h.socket.id)).toBe(false);
  });
  it('refuses media when permission is revoked during allocation', async () => {
    const h = fixture(); h.setup(operation); const value = native('revoked'); const gate = allocation(h, value);
    const pending = h.request(operation); await tick(); jest.mocked(authorizeChannelMediaRoom).mockResolvedValue(null);
    gate.release(); await pending;
    expect(value.close).toHaveBeenCalledTimes(1); expect(h.sent(ack[operation])).toHaveLength(0);
    expect(h.sent('sfu:error').at(-1)?.data).toEqual(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
  });
  it('closes the allocation when the post-allocation authority lookup fails', async () => {
    const h = fixture(); h.setup(operation); const value = native('lookup-failed'); const gate = allocation(h, value);
    const pending = h.request(operation); await tick(); jest.mocked(authorizeChannelMediaRoom).mockRejectedValueOnce(new Error('database offline'));
    gate.release(); await pending;
    expect(value.close).toHaveBeenCalledTimes(1); expect(h.sent(ack[operation])).toHaveLength(0);
    expect(h.sent('sfu:error').at(-1)?.data).toEqual(expect.objectContaining({ code: operation === 'transport' ? 'TRANSPORT_FAILED' : operation === 'producer' ? 'PRODUCE_FAILED' : 'CONSUME_FAILED' }));
  });
  it('cannot attach a late native object to a replacement room', async () => {
    const h = fixture(); h.setup(operation); const value = native('old-room'); const gate = allocation(h, value);
    const pending = h.request(operation); await tick(); sfuRooms.set('room-1', { ...h.room, peers: new Map() }); gate.release(); await pending;
    expect(value.close).toHaveBeenCalledTimes(1); expect(h.sent(ack[operation])).toHaveLength(0);
  });
  it('keeps the first completed parallel allocation and closes the losing result', async () => {
    const h = fixture(); h.setup(operation); const first = native('slow'); const second = native('fast');
    const slow = allocation(h, first); const fast = allocation(h, second);
    const a = h.request(operation); const b = h.request(operation); await tick(); fast.release(); await b; slow.release(); await a;
    expect(first.close).toHaveBeenCalledTimes(1); expect(second.close).not.toHaveBeenCalled();
    expect(h.sent(ack[operation])).toHaveLength(1);
    const active = operation === 'transport' ? h.peer.sendTransport : operation === 'producer' ? h.peer.producers.get('audio') : h.peer.consumers.get('remote-producer');
    expect(active).toBe(second); expect(h.sent('sfu:error').at(-1)?.data).toEqual(expect.objectContaining({ code: 'ALREADY_EXISTS' }));
  });
});

describe('adapter membership and join acknowledgement', () => {
  const join = { channelId: 'room-1', serverId: 'server-1', rtpCapabilities: { codecs: [] }, requestId: 'join-1' };
  function beforeJoin(h: ReturnType<typeof fixture>) { sfuPeers.clear(); h.room.peers.clear(); h.memberships.clear(); }

  it('rolls back provisional membership when TURN configuration fails before acknowledgement', async () => {
    const h = fixture(); beforeJoin(h); jest.mocked(getRtcIceConfig).mockImplementationOnce(() => { throw new Error('TURN unavailable'); });
    await h.fire('sfu:join', join);
    expect(h.socket.leave).toHaveBeenCalledWith('voice:room-1'); expect(sfuPeers.has(h.socket.id)).toBe(false);
    expect(h.memberships.size).toBe(0); expect(h.socket.currentVoiceChannel).toBeNull();
    expect(h.sent('sfu:joined')).toHaveLength(0); expect(h.sent('sfu:error').at(-1)?.data).toEqual(expect.objectContaining({ code: 'JOIN_FAILED' }));
  });
  it('keeps an acknowledged join when its later peer notification fails', async () => {
    const h = fixture(); beforeJoin(h); h.socket.to.mockImplementationOnce(() => { throw new Error('broadcast unavailable'); });
    await h.fire('sfu:join', join);
    expect(h.sent('sfu:joined')).toHaveLength(1); expect(h.sent('sfu:error')).toHaveLength(0);
    expect(sfuPeers.has(h.socket.id)).toBe(true); expect(h.memberships.has('voice:room-1')).toBe(true);
  });
  it('does not retain a peer when the adapter rejects joining', async () => {
    const h = fixture(); beforeJoin(h); h.socket.join.mockRejectedValueOnce(new Error('adapter unavailable'));
    await h.fire('sfu:join', join);
    expect(h.socket.leave).toHaveBeenCalledWith('voice:room-1'); expect(sfuPeers.has(h.socket.id)).toBe(false);
    expect(h.sent('sfu:joined')).toHaveLength(0);
  });
  it('waits for a pending adapter join and rolls back its membership after disconnect', async () => {
    const h = fixture(); beforeJoin(h); const gate = deferred<void>();
    h.socket.join.mockImplementationOnce(async name => { await gate.promise; h.memberships.add(name); });
    const pending = h.fire('sfu:join', join); await tick();
    let finished = false; const disconnected = h.fire('disconnect').then(() => { finished = true; }); await tick();
    expect(finished).toBe(false); gate.resolve(); await Promise.all([pending, disconnected]);
    expect(h.memberships.size).toBe(0); expect(sfuPeers.has(h.socket.id)).toBe(false); expect(h.sent('sfu:joined')).toHaveLength(0);
  });
  it('disconnects a socket if adapter leave fails so private membership cannot remain usable', async () => {
    const h = fixture(); h.socket.leave.mockRejectedValueOnce(new Error('adapter leave unavailable'));
    await h.fire('sfu:leave');
    expect(h.socket.disconnect).toHaveBeenCalledWith(true); expect(h.socket.connected).toBe(false);
    expect(sfuPeers.has(h.socket.id)).toBe(false); expect(h.memberships.size).toBe(0);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// SFU AYRILMASI AKTİVİTE KATILIMINI DA BİTİRİR
// ════════════════════════════════════════════════════════════════════════════
// P2P yolu `leaveVoice()` üzerinden temizliği yapıyordu; SFU yolu medya odasını
// kendi temizliyor ve `voice:leave`i hiç çağırmıyordu. Sonuç: ses odasından
// ayrılan SFU kullanıcısı aktivite oturumunda KATILIMCI olarak kalıyordu.
describe('SFU departure detaches activity participation', () => {
  it('sfu:leave detaches the activity in the channel being left', async () => {
    const h = fixture();
    const detach = jest.fn(async () => undefined);
    (h.socket as unknown as { leaveActivitiesForChannel?: typeof detach }).leaveActivitiesForChannel = detach;

    await h.fire('sfu:leave');

    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith('room-1');
    expect(sfuPeers.has(h.socket.id)).toBe(false);
  });

  it('a failing activity detach never aborts the SFU leave', async () => {
    const h = fixture();
    const detach = jest.fn(async () => { throw new Error('activity store down'); });
    (h.socket as unknown as { leaveActivitiesForChannel?: typeof detach }).leaveActivitiesForChannel = detach;

    await h.fire('sfu:leave');

    expect(detach).toHaveBeenCalledWith('room-1');
    expect(sfuPeers.has(h.socket.id)).toBe(false);
    expect(h.memberships.size).toBe(0);
    expect(h.socket.disconnect).not.toHaveBeenCalled();
  });

  it('switching rooms detaches the activity of the room being left', async () => {
    const h = fixture();
    const detach = jest.fn(async () => undefined);
    (h.socket as unknown as { leaveActivitiesForChannel?: typeof detach }).leaveActivitiesForChannel = detach;
    jest.mocked(getOrCreateRoom).mockResolvedValue({
      ...h.room, channelId: 'room-2', peers: new Map(),
    });

    await h.fire('sfu:join', { channelId: 'room-2', serverId: 'server-1', rtpCapabilities: { codecs: [] }, requestId: 'join-2' });

    expect(detach).toHaveBeenCalledWith('room-1');
  });

  it('sfu:leave without a published peer still detaches the channel from the payload', async () => {
    const h = fixture();
    const detach = jest.fn(async () => undefined);
    (h.socket as unknown as { leaveActivitiesForChannel?: typeof detach }).leaveActivitiesForChannel = detach;
    // A join may have failed before a peer was published; the explicit leave is
    // still a departure and must not leave the activity participation behind.
    sfuPeers.delete(h.socket.id);

    await h.fire('sfu:leave', { channelId: 'room-1', serverId: 'server-1' });

    expect(detach).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledWith('room-1');
  });

  it('sfu:leave without a peer and without a channel id is a no-op', async () => {
    const h = fixture();
    const detach = jest.fn(async () => undefined);
    (h.socket as unknown as { leaveActivitiesForChannel?: typeof detach }).leaveActivitiesForChannel = detach;
    sfuPeers.delete(h.socket.id);

    await h.fire('sfu:leave', {});

    expect(detach).not.toHaveBeenCalled();
  });
});
