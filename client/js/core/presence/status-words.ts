// client/js/core/presence/status-words.ts — status words, what one is open to now (D10-22-15), and when they go
// (D10-22-16). The server keeps all of it and clears it when the time is up (server/jobs/statusExpiry.ts); this
// module only names the choices and asks the server.

import { t } from '../i18n/index';

/** The same list as server/lib/presenceIntent.ts INTENTS. */
export const INTENTS = ['chat', 'play', 'voice', 'help', 'quiet'] as const;
export type Intent = typeof INTENTS[number];

/** How long new status words stay. `today` ends at local midnight, so it is never longer than a day. */
export const CLEAR_AFTER = ['never', '30m', '1h', '4h', 'today', 'week'] as const;
export type ClearAfter = typeof CLEAR_AFTER[number];

export const STATUS_TEXT_MAX = 128;
export const STATUS_EMOJI_MAX = 10;

export function isIntent(value: unknown): value is Intent {
  return typeof value === 'string' && (INTENTS as readonly string[]).includes(value);
}

export function intentLabel(intent: unknown): string {
  switch (intent) {
    case 'chat': return t('stw_intent_chat', 'Sohbete açık');
    case 'play': return t('stw_intent_play', 'Oyun arıyor');
    case 'voice': return t('stw_intent_voice', 'Sesli konuşmaya açık');
    case 'help': return t('stw_intent_help', 'Yardım edebilir');
    case 'quiet': return t('stw_intent_quiet', 'Sessiz çalışıyor');
    default: return '';
  }
}

export function clearAfterLabel(choice: ClearAfter): string {
  switch (choice) {
    case 'never': return t('stw_clear_never', 'Ben değiştirene kadar');
    case '30m': return t('stw_clear_30m', '30 dakika sonra');
    case '1h': return t('stw_clear_1h', '1 saat sonra');
    case '4h': return t('stw_clear_4h', '4 saat sonra');
    case 'today': return t('stw_clear_today', 'Bugünün sonunda');
    default: return t('stw_clear_week', '1 hafta sonra');
  }
}

/** When status words chosen now would go, or null to keep them. */
export function endOf(choice: ClearAfter, now = Date.now()): number | null {
  switch (choice) {
    case '30m': return now + 30 * 60_000;
    case '1h': return now + 60 * 60_000;
    case '4h': return now + 4 * 60 * 60_000;
    case 'week': return now + 7 * 24 * 60 * 60_000;
    case 'today': {
      const end = new Date(now);
      end.setHours(24, 0, 0, 0);
      return end.getTime();
    }
    default: return null;
  }
}

/** Status words with their emoji, as shown beside a name. */
export function statusLine(emoji: unknown, text: unknown): string {
  return [emoji, text].filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .map((part) => part.trim()).join(' ');
}

export type StatusAck = { ok: boolean; status?: string; code?: string };
type Socket = {
  connected?: boolean;
  emit(event: 'status:update', payload: Record<string, unknown>, ack: (result: StatusAck) => void): void;
};

/** Ask the server; its answer counts. A missing answer after five seconds counts as a refusal. */
export function sendStatusWords(socket: Socket | null | undefined, payload: {
  status: string; statusText: string; statusEmoji: string; intent: Intent | ''; statusExpiresAt: number | null;
}): Promise<StatusAck> {
  if (!socket?.connected) return Promise.resolve({ ok: false, code: 'OFFLINE' });
  return new Promise((resolve) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) { settled = true; resolve({ ok: false, code: 'ACK_TIMEOUT' }); }
    }, 5_000);
    socket.emit('status:update', payload, (ack) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(ack && typeof ack === 'object' ? ack : { ok: false, code: 'INVALID_ACK' });
    });
  });
}
