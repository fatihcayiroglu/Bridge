// client/js/core/ai/ai-preview.ts — what an AI request would send, as the server shows it before anything leaves
// (server/lib/aiConsent.ts, D10-13-05 and D10-13-07). The person reads it and says yes, or not; the yes is the digest
// of that very text, sent back with the same request.
import { t } from '../i18n/reactive.svelte.ts';

export type AiPartLabel = 'messages' | 'question' | 'text' | 'pages' | 'history' | 'interests' | 'about-you' | 'communities';
export interface AiPreview {
  purpose: string;
  provider: string;
  parts: Array<{ label: AiPartLabel; text: string }>;
  chars: number;
  digest: string;
}

const DIGEST = /^[0-9a-f]{32}$/;
const LABELS: readonly string[] = ['messages', 'question', 'text', 'pages', 'history', 'interests', 'about-you', 'communities'];

/** The preview in a server's answer, when it is one; anything else is none. */
export function previewIn(body: unknown): AiPreview | null {
  const p = (body as { preview?: unknown } | null | undefined)?.preview as Partial<AiPreview> | undefined;
  if (!p || typeof p !== 'object' || typeof p.digest !== 'string' || !DIGEST.test(p.digest) || !Array.isArray(p.parts)) return null;
  const parts = p.parts.filter((x): x is AiPreview['parts'][number] =>
    !!x && typeof x === 'object' && typeof x.text === 'string' && LABELS.includes(String(x.label)));
  if (parts.length !== p.parts.length) return null;
  return { purpose: String(p.purpose ?? ''), provider: String(p.provider ?? ''), parts, chars: Number(p.chars) || 0, digest: p.digest };
}

/** Who would get the text, in the person's words: their own key, or the service by its name. */
export function serviceName(provider: string): string {
  return provider === 'personal' ? t('aip_personal') : provider || t('aip_unknown');
}

export function partLabel(label: AiPartLabel): string {
  switch (label) {
    case 'messages': return t('aip_part_messages');
    case 'question': return t('aip_part_question');
    case 'text': return t('aip_part_text');
    case 'pages': return t('aip_part_pages');
    case 'history': return t('aip_part_history');
    case 'interests': return t('aip_part_interests');
    case 'about-you': return t('aip_part_about_you');
    case 'communities': return t('aip_part_communities');
  }
}
