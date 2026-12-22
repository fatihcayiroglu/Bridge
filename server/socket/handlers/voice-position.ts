// server/socket/handlers/voice-position.ts
//
// P8-06 / X-P8-D — spatial voice inside Bridge voice channels (no game SDK, no external transport).
//
// A participant who turns on spatial voice places themselves on a small 2D map of the voice channel; listeners
// pan and attenuate each voice by distance on their own device (client/js/core/voice/spatial-voice.ts).
// The server only relays, and only inside the channel's voice room:
//   · the sender must be IN `voice:<channelId>` (the room the voice/SFU join put this connection in, after its
//     own permission checks). Anyone else is ignored, so positions cannot be injected into or read from a room
//     one is not in;
//   · coordinates are validated and rounded to whole map units (0..MAP_SIZE);
//   · the relay carries the authenticated user id, never a client-supplied one;
//   · nothing is stored. A late joiner asks the room to re-announce (`voice:position:request`), which works on
//     every node through the adapter without shared state;
//   · rate-limited in its own bucket (socketRateLimit.ts) so dragging cannot starve chat traffic.
// Positions are ephemeral map coordinates chosen by the user; they reveal nothing about the real world.

import type { HandlerSocket, HandlerServer } from '../handler-contracts';
import { isolateSocketHandler } from '../handlerIsolation';

export const VOICE_MAP_SIZE = 1000;
const MAX_CHANNEL_ID = 128;

export type VoicePosition = { channelId: string; x: number; y: number };

/** Validated position, or null. Coordinates are rounded to whole units inside [0, VOICE_MAP_SIZE]. */
export function parseVoicePosition(raw: unknown): VoicePosition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { channelId, x, y } = raw as Record<string, unknown>;
  if (typeof channelId !== 'string' || !channelId || channelId.length > MAX_CHANNEL_ID) return null;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < 0 || y < 0 || x > VOICE_MAP_SIZE || y > VOICE_MAP_SIZE) return null;
  return { channelId, x: Math.round(x), y: Math.round(y) };
}

// P8-06 team radio: a self-chosen team inside the channel and a push-to-radio flag. Teammates apply a radio effect
// at any distance on their own device. It is NOT a private channel: the same audio still reaches the whole room.
export const RADIO_TEAMS = ['red', 'blue', 'green', 'gold'] as const;
export type RadioTeam = (typeof RADIO_TEAMS)[number];
export type VoiceRadio = { channelId: string; team: RadioTeam | null; transmitting: boolean };

/** Validated radio state, or null. Leaving a team (team null) can never be "transmitting". */
export function parseVoiceRadio(raw: unknown): VoiceRadio | null {
  const channelId = channelIdOf(raw);
  if (!channelId) return null;
  const { team, transmitting } = raw as Record<string, unknown>;
  if (team !== null && !(RADIO_TEAMS as readonly unknown[]).includes(team)) return null;
  if (typeof transmitting !== 'boolean') return null;
  return { channelId, team: team as RadioTeam | null, transmitting: team !== null && transmitting };
}

function channelIdOf(raw: unknown): string | null {
  const channelId = (raw as { channelId?: unknown } | null)?.channelId;
  return typeof channelId === 'string' && channelId && channelId.length <= MAX_CHANNEL_ID ? channelId : null;
}

type RoomSocket = HandlerSocket & {
  rooms: Set<string>;
  to(room: string): { emit(event: string, payload: unknown): unknown };
};

export function registerVoicePositionHandlers(socket: HandlerSocket, _io: HandlerServer, user: { _id: string }): void {
  const s = socket as RoomSocket;
  const inVoiceRoom = (channelId: string): boolean => s.rooms.has(`voice:${channelId}`);

  s.on('voice:position', isolateSocketHandler(s, 'voice:position', (raw: unknown) => {
    const position = parseVoicePosition(raw);
    if (!position || !inVoiceRoom(position.channelId)) return;
    s.to(`voice:${position.channelId}`).emit('voice:position', { ...position, userId: user._id });
  }));

  // Spatial voice turned off (or leaving): listeners drop this user's position and play the voice normally.
  s.on('voice:position:clear', isolateSocketHandler(s, 'voice:position:clear', (raw: unknown) => {
    const channelId = channelIdOf(raw);
    if (!channelId || !inVoiceRoom(channelId)) return;
    s.to(`voice:${channelId}`).emit('voice:position:clear', { channelId, userId: user._id });
  }));

  s.on('voice:radio', isolateSocketHandler(s, 'voice:radio', (raw: unknown) => {
    const radio = parseVoiceRadio(raw);
    if (!radio || !inVoiceRoom(radio.channelId)) return;
    s.to(`voice:${radio.channelId}`).emit('voice:radio', { ...radio, userId: user._id });
  }));

  // A participant who just turned spatial voice on asks the others to re-announce their positions (and radio).
  s.on('voice:position:request', isolateSocketHandler(s, 'voice:position:request', (raw: unknown) => {
    const channelId = channelIdOf(raw);
    if (!channelId || !inVoiceRoom(channelId)) return;
    s.to(`voice:${channelId}`).emit('voice:position:request', { channelId });
  }));
}
