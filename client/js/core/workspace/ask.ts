// client/js/core/workspace/ask.ts — what a question to the pages of a community comes back as (D10-13-12), and how it
// is told: the answer cut into text and the page numbers it names, the note shown when there is no answer, and the
// words for a refusal.
import { t } from '../i18n/reactive.svelte.ts';

export interface AskSource { n: number; pageId: string; channelId: string; channelName: string; title: string; snippet: string; sent: boolean }
export interface AskReply {
  answer: string | null;
  provider?: string | null;
  cited?: number[];
  degraded?: boolean;
  aiOff?: boolean;
  aiDisabledForServer?: boolean;
  /** What would be sent, when nothing was sent yet (D10-13-07). */
  preview?: unknown;
  sources: AskSource[];
}
export type AnswerPart = { text: string; n?: undefined } | { text?: undefined; n: number };

/** The answer as text and the page numbers it names; a number for a page that was not given stays text. */
export function answerParts(answer: string, sources: number): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let last = 0;
  for (const m of answer.matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1]);
    if (n < 1 || n > sources) continue;
    if (m.index > last) parts.push({ text: answer.slice(last, m.index) });
    parts.push({ n });
    last = m.index + m[0].length;
  }
  if (last < answer.length) parts.push({ text: answer.slice(last) });
  return parts;
}

/** Why there is no answer, as the server said it. */
export function askNote(reply: AskReply): string {
  if (!reply.sources.length) return t('ka_none');
  if (reply.aiDisabledForServer) return t('ka_off_here');
  if (reply.degraded) return t('ka_degraded');
  return t('ka_no_ai');
}

export function askRefusal(status: number): string {
  return status === 400 ? t('ka_short') : t('ka_error');
}
