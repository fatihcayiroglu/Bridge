// client/js/core/voice/transcription/audio-decode.ts
//
// P8-07 — turns a voice-message blob into 16 kHz mono PCM for the on-device model, entirely in this tab.
// Decoding uses the platform decoder (OfflineAudioContext); channels are averaged and, if the decoder did not
// already resample, a linear resampler brings the signal to 16 kHz.

export const TARGET_RATE = 16_000;

export interface DecodedAudio { sampleRate: number; numberOfChannels: number; length: number; getChannelData(channel: number): Float32Array }
export type DecodeFn = (bytes: ArrayBuffer) => Promise<DecodedAudio>;

export function mixToMono(audio: DecodedAudio): Float32Array {
  if (audio.numberOfChannels <= 1) return new Float32Array(audio.getChannelData(0));
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c += 1) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < out.length; i += 1) out[i] += ch[i];
  }
  for (let i = 0; i < out.length; i += 1) out[i] /= audio.numberOfChannels;
  return out;
}

export function resampleLinear(input: Float32Array, fromRate: number, toRate = TARGET_RATE): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const length = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(length);
  const step = fromRate / toRate;
  if (step > 1) {
    // Fewer samples: each is a mean of those around it. Taking single ones would fold the hiss above 8 kHz into the voice.
    for (let i = 0; i < length; i += 1) {
      const pos = i * step;
      let sum = 0;
      let weights = 0;
      for (let j = Math.max(0, Math.ceil(pos - step)); j <= Math.min(input.length - 1, Math.floor(pos + step)); j += 1) {
        const weight = 1 - Math.abs(j - pos) / step;
        sum += input[j] * weight;
        weights += weight;
      }
      out[i] = weights > 0 ? sum / weights : input[Math.min(input.length - 1, Math.round(pos))];
    }
    return out;
  }
  for (let i = 0; i < length; i += 1) {
    const pos = i * step;
    const i0 = Math.min(input.length - 1, Math.floor(pos));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/** The platform decoder; resamples to 16 kHz where the browser honours the context rate. */
export function platformDecoder(): DecodeFn | null {
  const Ctx = (globalThis as unknown as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (!Ctx) return null;
  return (bytes) => new Ctx(1, 1, TARGET_RATE).decodeAudioData(bytes);
}

export async function decodeTo16kMono(blob: Blob, decode: DecodeFn): Promise<Float32Array> {
  const audio = await decode(await blob.arrayBuffer());
  if (!audio || audio.length === 0) throw new Error('empty_audio');
  return resampleLinear(mixToMono(audio), audio.sampleRate);
}
