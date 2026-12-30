// Which video codecs a room can share, and when it is told (socket/handlers/mediasoup/codecs.ts).

import { announceVideoCodecs, commonVideoCodecs } from '../socket/handlers/mediasoup/codecs';
import { config } from '../socket/handlers/mediasoup/config';
import type { RtpCapabilities, RtpCodecCapability, SfuRoom } from '../socket/handlers/mediasoup/types';

const video = (mimeType: string, parameters: Record<string, string | number> = {}): RtpCodecCapability => ({ kind: 'video', mimeType, clockRate: 90000, parameters });
const VP8 = video('video/VP8');
const H264 = video('video/H264', { 'packetization-mode': 1, 'profile-level-id': '42e01f' });
const peer = (...codecs: RtpCodecCapability[]) => ({ rtpCapabilities: { codecs } as RtpCapabilities });

function room(...peers: ReturnType<typeof peer>[]): SfuRoom {
  return {
    channelId: 'c1', createdAt: 0, _leaseToken: 'x',
    router: { rtpCapabilities: { codecs: config.mediaCodecs } },
    peers: new Map(peers.map((one, at) => [String(at), one])),
  } as unknown as SfuRoom;
}

describe('commonVideoCodecs', () => {
  const common = (...peers: ReturnType<typeof peer>[]) => { const one = room(...peers); return commonVideoCodecs(one, one.peers.values()); };

  it('names what everybody has', () => {
    expect(common(peer(VP8, H264), peer(H264, VP8))).toEqual(['video/VP8', 'video/H264']);
    expect(common(peer(VP8, H264), peer(VP8))).toEqual(['video/VP8']);
    expect(common(peer(H264), peer(VP8))).toEqual([]);
  });

  it('takes only the H.264 the router passes on', () => {
    const other = (parameters: Record<string, string | number>) => common(peer(VP8, video('video/H264', parameters)));
    expect(other({ 'packetization-mode': 0, 'profile-level-id': '42e01f' })).toEqual(['video/VP8']);
    expect(other({ 'packetization-mode': 1, 'profile-level-id': '640c1f' })).toEqual(['video/VP8']);
    expect(other({ 'packetization-mode': 1 })).toEqual(['video/VP8']);
    // Another level of the same profile is the same to it.
    expect(other({ 'packetization-mode': '1', 'profile-level-id': '42E034' })).toEqual(['video/VP8', 'video/H264']);
  });

  it('bears a client that says nonsense', () => {
    const odd = [{}, { rtpCapabilities: { codecs: 'x' } }, { rtpCapabilities: { codecs: [null, 7, { kind: 'video' }] } }];
    for (const one of odd) expect(common(one as never)).toEqual([]);
  });
});

describe('announceVideoCodecs', () => {
  it('speaks only when it is something else than before', () => {
    const said: unknown[] = [];
    const io = { to: (to: string | string[]) => ({ emit: (event: string, data: unknown) => { said.push([to, event, data]); } }) };
    const one = room(peer(VP8, H264));
    expect(announceVideoCodecs(io, one)).toEqual(['video/VP8', 'video/H264']);
    announceVideoCodecs(io, one);
    expect(said).toHaveLength(1);
    one.peers.set('late', peer(VP8) as never);
    announceVideoCodecs(io, one);
    expect(said.at(-1)).toEqual(['voice:c1', 'sfu:video-codecs', { channelId: 'c1', codecs: ['video/VP8'] }]);
    one.peers.delete('late');
    announceVideoCodecs(io, one);
    expect(said).toHaveLength(3);
    one.peers.clear();
    announceVideoCodecs(io, one);
    expect(said).toHaveLength(3);
  });
});
