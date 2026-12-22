// client/js/core/voice/voice-send.ts
//
// P8-07 — one upload attempt for a queued voice message: POST /api/voice-messages.
//
// Transport: the canonical `apiFetch` (auth, token refresh, CSRF, step-up). It cannot
// report UPLOAD progress — fetch exposes none — so the UI shows an honest "sending"
// state instead of an invented percentage (same decision as the file composer).
// The idempotency key `ackId` rides on every attempt, so a retry after a lost response
// returns the stored message instead of posting a second one.

import { toWire } from './voice-waveform.ts';
import type { PendingVoice, SendOutcome } from './voice-queue.ts';

export type ApiFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Status → whether trying again can help. Everything not listed is a refusal. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function buildVoiceForm(record: PendingVoice): FormData {
  const fd = new FormData();
  // The blob is already typed exactly `audio/webm` / `audio/ogg` (server rejects parameters).
  fd.append('audio', record.blob, record.mime === 'audio/ogg' ? 'voice.ogg' : record.mime === 'audio/mp4' ? 'voice.m4a' : 'voice.webm');
  fd.append('duration', String(Math.max(0, Math.round(record.durationSec))));
  if (record.kind === 'dm') {
    // The DM route takes the conversation from the URL and its idempotency key as clientNonce.
    fd.append('clientNonce', record.ackId);
  } else {
    fd.append('channelId', record.channelId);
    fd.append('serverId', record.serverId);
    fd.append('ackId', record.ackId);
  }
  if (record.bars.length > 0) fd.append('waveform', toWire(record.bars));
  return fd;
}

export function makeVoiceSender(apiFetch: ApiFetchLike, apiBase: () => string) {
  return async function sendVoice(record: PendingVoice, signal: AbortSignal): Promise<SendOutcome> {
    let res: Response;
    try {
      // Content-Type is deliberately not set: the browser writes the multipart boundary.
      const path = record.kind === 'dm' && record.toUserId
        ? `/api/voice-messages/dm/${encodeURIComponent(record.toUserId)}`
        : '/api/voice-messages';
      res = await apiFetch(`${apiBase()}${path}`, { method: 'POST', body: buildVoiceForm(record), signal });
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return { ok: false, retryable: false, reason: 'aborted' };
      return { ok: false, retryable: true, reason: 'network' };
    }
    if (res.ok) return { ok: true };
    // 401 after apiFetch's own refresh attempt: the session is gone. Keep the recording
    // (not retryable automatically) so signing in again and pressing Retry still works.
    return { ok: false, retryable: isRetryableStatus(res.status), status: res.status, reason: `http_${res.status}` };
  };
}
