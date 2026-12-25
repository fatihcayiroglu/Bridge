// server/socket/handlers/mediasoup/codecs.ts
// Which video codecs everybody in a room can receive. The SFU never transcodes: a sender that uses one
// that somebody has not is not seen by them. Who sends asks this list and changes when it changes.

import type { RtpCapabilities, SfuPeer, SfuRoom } from './types';

/** The one kind of H.264 the router offers: constrained baseline, more than one packet a picture. */
function isOurH264(parameters: Record<string, unknown> | undefined): boolean {
  if (Number(parameters?.['packetization-mode'] ?? 0) !== 1) return false;
  const profile = /^42([0-9a-f]{2})[0-9a-f]{2}$/i.exec(String(parameters?.['profile-level-id'] ?? ''));
  return !!profile && (parseInt(profile[1]!, 16) & 0x40) !== 0;
}

function receives(capabilities: RtpCapabilities | undefined, mimeType: string): boolean {
  const codecs = Array.isArray(capabilities?.codecs) ? capabilities.codecs : [];
  return codecs.some((codec) => codec?.kind === 'video'
    && String(codec.mimeType).toLowerCase() === mimeType.toLowerCase()
    && (mimeType !== 'video/H264' || isOurH264(codec.parameters)));
}

// VP9 is not among them: the profile this configuration names (2, ten bits) is not what clients send.
const ASKED = ['video/VP8', 'video/H264'];

/** What the router passes on and every one of these can receive. */
export function commonVideoCodecs(room: Pick<SfuRoom, 'router'>, peers: Iterable<Pick<SfuPeer, 'rtpCapabilities'>>): string[] {
  const everybody = [...peers];
  return ASKED.filter((mimeType) => receives(room.router.rtpCapabilities, mimeType)
    && everybody.every((peer) => receives(peer.rtpCapabilities, mimeType)));
}

/** Tells the room when the list is another one than before. */
export function announceVideoCodecs(
  io: { to(r: string | string[]): { emit(ev: string, d: unknown): void } },
  room: SfuRoom,
): string[] {
  const codecs = commonVideoCodecs(room, room.peers.values());
  const now = codecs.join();
  if (room.peers.size && room._videoCodecs !== now) {
    room._videoCodecs = now;
    io.to(`voice:${room.channelId}`).emit('sfu:video-codecs', { channelId: room.channelId, codecs });
  }
  return codecs;
}
