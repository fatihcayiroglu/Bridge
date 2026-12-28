// server/lib/personalAiKey.ts — a person's own key for the AI provider of their choice (D10-13-03).
//
// Off unless the operator turns it on (BRIDGE_AI_PERSONAL_KEYS=1), never when the operator turned AI off
// (AI_PROVIDER=none|off|rules), and never without a sealing key (AP_ENCRYPTION_KEY): a key that cannot be sealed is not
// kept at all. Then a person may keep one key for one of four providers, at fixed addresses (no address of the person's
// own: the server would call it), and what they ask the assistant for themselves (a summary, a translation, suggested
// replies) goes to that provider with their key instead of the installation's. A community that said no to AI is asked
// first as before; moderation and anything done for a community keep the installation's provider.
//
// The key is sealed with AES-256-GCM under a key of its own derived from AP_ENCRYPTION_KEY and bound to the person and
// the provider, so a sealed key copied into somebody else's row opens nothing. It is never sent back: only the provider,
// the model, its last four characters and when it was kept. Setting or replacing it needs a fresh proof (step-up
// `ai.key`), since whoever holds the key receives what the person asks.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { aiOffByInstallation } from './aiInstallation';

export const PERSONAL_PROVIDERS = {
  openai: { url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini', kind: 'openai' },
  groq: { url: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile', kind: 'openai' },
  openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', model: 'openrouter/auto', kind: 'openai' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent', model: 'gemini-1.5-flash', kind: 'gemini' },
} as const;
export type PersonalProvider = keyof typeof PERSONAL_PROVIDERS;

export const isPersonalProvider = (v: unknown): v is PersonalProvider =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(PERSONAL_PROVIDERS, v);

const MARK = 'v1:';

function sealingKey(env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env.AP_ENCRYPTION_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(raw)) return null;
  return Buffer.from(hkdfSync('sha256', Buffer.from(raw, 'hex'), '', 'bridge-personal-ai-key-v1', 32));
}

/** Whether a person may keep a key here now. */
export function personalKeysAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BRIDGE_AI_PERSONAL_KEYS === '1' && !aiOffByInstallation(env) && sealingKey(env) !== null;
}

export class PersonalKeyError extends Error {
  constructor(readonly code: 'PERSONAL_KEYS_OFF' | 'INVALID_PROVIDER' | 'INVALID_KEY' | 'INVALID_MODEL') { super(code); }
}

/** A key as it was pasted: printable, no spaces, 20 to 300 characters. */
export function keyOf(v: unknown): string {
  if (typeof v !== 'string') throw new PersonalKeyError('INVALID_KEY');
  const key = v.trim();
  if (key.length < 20 || key.length > 300 || !/^[\x21-\x7e]+$/.test(key)) throw new PersonalKeyError('INVALID_KEY');
  return key;
}

/** A model name, or the provider's own when none is given. */
export function modelOf(provider: PersonalProvider, v: unknown): string {
  if (v === undefined || v === null || v === '') return PERSONAL_PROVIDERS[provider].model;
  if (typeof v !== 'string' || !/^[A-Za-z0-9][\w.:/-]{0,79}$/.test(v) || v.includes('..')) throw new PersonalKeyError('INVALID_MODEL');
  return v;
}

const aad = (userId: string, provider: string) => Buffer.from(`${userId}\u0000${provider}`);

export function sealPersonalKey(key: string, userId: string, provider: PersonalProvider, env: NodeJS.ProcessEnv = process.env): string {
  const k = sealingKey(env);
  if (!k) throw new PersonalKeyError('PERSONAL_KEYS_OFF');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k, iv).setAAD(aad(userId, provider));
  const sealed = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return MARK + Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

/** The key, or null when it cannot be opened (another person's, another provider's, another sealing key). */
export function openPersonalKey(kept: unknown, userId: string, provider: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (typeof kept !== 'string' || !kept.startsWith(MARK)) return null;
  const k = sealingKey(env);
  if (!k) return null;
  try {
    const bytes = Buffer.from(kept.slice(MARK.length), 'base64url');
    const open = createDecipheriv('aes-256-gcm', k, bytes.subarray(0, 12), { authTagLength: 16 })
      .setAAD(aad(userId, provider)).setAuthTag(bytes.subarray(12, 28));
    return open.update(bytes.subarray(28), undefined, 'utf8') + open.final('utf8');
  } catch { return null; }
}

export const lastFour = (key: string): string => key.slice(-4);

export interface PersonalCall { provider: PersonalProvider; model: string; key: string }

/** The request to send for one call: its address, headers and body. Pure, so it can be checked without a network. */
export function personalRequest(call: PersonalCall, system: string, user: string, maxTokens: number)
  : { url: string; headers: Record<string, string>; body: string } {
  const spec = PERSONAL_PROVIDERS[call.provider];
  if (spec.kind === 'gemini') {
    return {
      url: spec.url.replace('{model}', encodeURIComponent(call.model)),
      // The key in a header, never in the URL: URLs end up in logs.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': call.key },
      body: JSON.stringify({ contents: [{ parts: [{ text: `${system}\n\n${user}` }] }], generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3 } }),
    };
  }
  return {
    url: spec.url,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${call.key}` },
    body: JSON.stringify({
      model: call.model, max_tokens: maxTokens, temperature: 0.3,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  };
}

/** The text of an answer, whichever kind of provider gave it. */
export function personalAnswer(provider: PersonalProvider, body: unknown): string {
  const b = body as { choices?: Array<{ message?: { content?: unknown } }>; candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> };
  const text = PERSONAL_PROVIDERS[provider].kind === 'gemini'
    ? b?.candidates?.[0]?.content?.parts?.[0]?.text
    : b?.choices?.[0]?.message?.content;
  return typeof text === 'string' ? text.trim() : '';
}
