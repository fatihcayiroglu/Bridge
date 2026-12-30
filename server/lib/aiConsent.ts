// server/lib/aiConsent.ts — a person's yes to exactly what goes to an AI or machine service (D10-13-05, D10-13-07,
// D10-13-10).
//
// The operator decides whether a provider exists, and a community whether its content may reach one
// (lib/aiServerPolicy.ts). Neither is the person's own yes. So every request a person makes that would send text to a
// provider is answered first with a preview: which service, whether their own key answers, why, and the very text that
// would leave, as it would be sent. Nothing is sent until the same request comes back carrying the digest of that text.
// The digest is worked out again from what the server would send at that moment, so a yes covers only what was shown:
// when a new message arrived in between, or the person changed the question, the digests differ and a new preview
// comes back in place of a send.
//
// What the provider is told to do (Bridge's own instruction) is part of the digest but not of the preview, because it
// holds nothing of the person or their community. The digest is no secret and no proof of who asked; the routes still
// check who asks, and what they may read, before any of this.

import { createHash } from 'crypto';

/** What one request would send, to which service, and why. */
export interface AiSend {
  /** Why it is sent, as a fixed word the clients translate. */
  purpose: 'summary' | 'translation' | 'reply-suggestions' | 'community-suggestions' | 'question' | 'pages-question' | 'assistant';
  /** The service the text goes to: a provider name, 'personal' for the person's own key, or 'libretranslate'. */
  provider: string;
  /** Bridge's own instruction to the service; counted in the digest, not shown. */
  instruction: string;
  /** The text that leaves, in the order it is sent. */
  parts: ReadonlyArray<{ label: AiPartLabel; text: string }>;
}

/** What each part of the text is, as a fixed word the clients translate. */
export type AiPartLabel = 'messages' | 'question' | 'text' | 'pages' | 'history' | 'interests' | 'about-you' | 'communities';

export interface AiPreview {
  purpose: AiSend['purpose'];
  provider: string;
  parts: Array<{ label: AiPartLabel; text: string }>;
  /** Characters that would leave, all parts together. */
  chars: number;
  /** Send this back as `consent` to send exactly this. */
  digest: string;
}

export const AI_CONSENT_REQUIRED = 'AI_CONSENT_REQUIRED';

const DIGEST_RE = /^[0-9a-f]{32}$/;

/** The digest of exactly what a request would send: the service, the instruction and every part, in order. */
export function sendDigest(send: AiSend): string {
  const hash = createHash('sha256');
  for (const piece of [send.purpose, send.provider, send.instruction, ...send.parts.flatMap((p) => [p.label, p.text])]) {
    hash.update(String(piece.length));
    hash.update(':');
    hash.update(piece);
  }
  return hash.digest('hex').slice(0, 32);
}

export function previewOf(send: AiSend): AiPreview {
  const parts = send.parts.map((p) => ({ label: p.label, text: p.text }));
  return { purpose: send.purpose, provider: send.provider, parts, chars: parts.reduce((n, p) => n + p.text.length, 0), digest: sendDigest(send) };
}

/** The digest a request carries, when it is one; anything else is no yes. */
export function consentOf(raw: unknown): string | null {
  return typeof raw === 'string' && DIGEST_RE.test(raw) ? raw : null;
}

/** True only when the person said yes to exactly this. */
export function consentCovers(raw: unknown, send: AiSend): boolean {
  const given = consentOf(raw);
  return given !== null && given === sendDigest(send);
}

/** The text of a one-turn request, exactly as the preview shows it: the parts in order, a blank line apart. */
export function sentText(send: AiSend): string {
  return send.parts.map((p) => p.text).join('\n\n');
}

/** The answer to a request that needs a yes first and has nothing to give without one. */
export function consentNeeded(send: AiSend): { error: string; code: typeof AI_CONSENT_REQUIRED; preview: AiPreview } {
  return { error: 'Nothing is sent to an AI service before you say yes to what would be sent.', code: AI_CONSENT_REQUIRED, preview: previewOf(send) };
}
