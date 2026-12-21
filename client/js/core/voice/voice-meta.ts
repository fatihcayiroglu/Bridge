// client/js/core/voice/voice-meta.ts
//
// P8-07 — reads a voice message's waveform and duration from
// GET /api/voice-messages/by-message/:messageId. The server re-checks channel
// permissions on every read, so this never reveals more than the message itself.
// Successful lookups are cached (bounded); failures are not, so a later render retries.

import { fromBase64 } from './voice-waveform.ts';

export interface VoiceMeta {
  duration: number;
  /** null = none recorded (older message, or a client that sent none). */
  bars: number[] | null;
  transcriptStatus: 'pending' | 'done';
}

type ApiFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const CACHE_LIMIT = 300;
const cache = new Map<string, VoiceMeta>();
const inflight = new Map<string, Promise<VoiceMeta | null>>();

export function clearVoiceMetaCache(): void { cache.clear(); inflight.clear(); }

export function parseVoiceMeta(body: unknown): VoiceMeta | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const duration = typeof b.duration === 'number' && Number.isFinite(b.duration) && b.duration >= 0 ? b.duration : 0;
  return {
    duration,
    bars: fromBase64(b.waveform),
    transcriptStatus: b.transcriptStatus === 'done' ? 'done' : 'pending',
  };
}

export async function loadVoiceMeta(messageId: string, apiFetch: ApiFetchLike, apiBase = ''): Promise<VoiceMeta | null> {
  if (!messageId) return null;
  const hit = cache.get(messageId);
  if (hit) return hit;
  const pending = inflight.get(messageId);
  if (pending) return pending;
  const job = (async (): Promise<VoiceMeta | null> => {
    try {
      const res = await apiFetch(`${apiBase}/api/voice-messages/by-message/${encodeURIComponent(messageId)}`);
      if (!res.ok) return null;
      const meta = parseVoiceMeta(await res.json());
      if (meta) {
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        cache.set(messageId, meta);
      }
      return meta;
    } catch { return null; }
    finally { inflight.delete(messageId); }
  })();
  inflight.set(messageId, job);
  return job;
}
