// client/js/core/voice/audio-profiles.ts — sound profiles for speaking, gaming and music (D15-04-11).
//
// A profile is a set of choices the person could make one by one: the browser's echo cancellation, noise suppression
// and automatic gain on the microphone, and how Opus sends the sound (stereo, pauses not sent, repair of lost packets,
// packet length, bitrate). "Own settings" changes nothing: it is what the app did before there were profiles, with
// the person's own switches. Kept on this device only.
//
//   speech  · every filter on, mono, pauses not sent, 32 kbit/s: a clear voice that costs little
//   gaming  · every filter on, mono, every packet sent and 10 ms packets: the shortest delay, 48 kbit/s
//   music   · no filter (they change music), stereo, nothing left out, 128 kbit/s
//
// The filters apply at once in a call; how Opus sends applies from the next call (the producer is made when joining).

export const AUDIO_PROFILES = ['custom', 'speech', 'gaming', 'music'] as const;
export type AudioProfile = (typeof AUDIO_PROFILES)[number];
export const PROFILE_KEY = 'bridge:audio:profile';

export interface Processing { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean }
export interface Sending {
  stereo: boolean;
  /** Pauses are not sent (discontinuous transmission). */
  dtx: boolean;
  /** Forward error correction: a lost packet can be repaired from the next. */
  fec: boolean;
  ptime: 10 | 20;
  /** Bits a second; null leaves it to the browser. */
  bitrate: number | null;
}

const PROFILES: Record<Exclude<AudioProfile, 'custom'>, { processing: Processing; sending: Sending; channels: 1 | 2 }> = {
  speech: {
    processing: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    sending: { stereo: false, dtx: true, fec: true, ptime: 20, bitrate: 32_000 },
    channels: 1,
  },
  gaming: {
    processing: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    sending: { stereo: false, dtx: false, fec: true, ptime: 10, bitrate: 48_000 },
    channels: 1,
  },
  music: {
    processing: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    sending: { stereo: true, dtx: false, fec: true, ptime: 20, bitrate: 128_000 },
    channels: 2,
  },
};

/** What the app sent before profiles: kept for "own settings", so that choosing nothing changes nothing. */
const OWN_SENDING: Sending = { stereo: true, dtx: true, fec: true, ptime: 20, bitrate: null };

export const isProfile = (v: unknown): v is AudioProfile => typeof v === 'string' && (AUDIO_PROFILES as readonly string[]).includes(v);

export function readProfile(storage: Pick<Storage, 'getItem'> | null = globalThis.localStorage ?? null): AudioProfile {
  try { const v = storage?.getItem(PROFILE_KEY); return isProfile(v) ? v : 'custom'; } catch { return 'custom'; }
}

export function saveProfile(profile: AudioProfile, storage: Pick<Storage, 'setItem'> | null = globalThis.localStorage ?? null): void {
  try { storage?.setItem(PROFILE_KEY, profile); } catch { /* kept for this page only */ }
}

/** The filters of a profile; null for own settings (the person's switches decide). */
export function processingOf(profile: AudioProfile): Processing | null {
  return profile === 'custom' ? null : { ...PROFILES[profile].processing };
}

export function sendingOf(profile: AudioProfile): Sending {
  return profile === 'custom' ? { ...OWN_SENDING } : { ...PROFILES[profile].sending };
}

/** Extra capture constraints: two channels only for music; nothing for the others, as before. */
export function captureOf(profile: AudioProfile): MediaTrackConstraints {
  return profile !== 'custom' && PROFILES[profile].channels === 2 ? { channelCount: { ideal: 2 } } : {};
}

/** mediasoup-client codecOptions for the microphone's producer. */
export function sfuCodecOptions(profile: AudioProfile): Record<string, number | boolean> {
  const s = sendingOf(profile);
  const options: Record<string, number | boolean> = {
    opusStereo: s.stereo, opusDtx: s.dtx, opusFec: s.fec, opusPtime: s.ptime, opusMaxPlaybackRate: 48_000,
  };
  if (s.bitrate !== null) options.opusMaxAverageBitrate = s.bitrate;
  return options;
}

/** For a direct call: the sender's bitrate and the Opus parameters of its fmtp line. */
export function p2pOpus(profile: AudioProfile, ownBitrate: number): { bitrate: number; fmtp: string[] } {
  const s = sendingOf(profile);
  const bitrate = s.bitrate ?? ownBitrate;
  return {
    bitrate,
    fmtp: [
      `useinbandfec=${s.fec ? 1 : 0}`, `usedtx=${s.dtx ? 1 : 0}`,
      `stereo=${s.stereo ? 1 : 0}`, `sprop-stereo=${s.stereo ? 1 : 0}`,
      // Own settings sent no packet length before profiles, and still send none.
      ...(profile === 'custom' ? [] : [`ptime=${s.ptime}`]),
      `maxaveragebitrate=${bitrate}`,
    ],
  };
}

/** Joins an existing fmtp line with the profile's parameters: the profile's value wins for each name it sets. */
export function mergeFmtp(existing: string | undefined, parts: readonly string[]): string {
  const set = new Map<string, string>();
  for (const part of (existing ?? '').split(';').map((p) => p.trim()).filter(Boolean)) set.set(part.split('=')[0]!, part);
  for (const part of parts) set.set(part.split('=')[0]!, part);
  return [...set.values()].join(';');
}
