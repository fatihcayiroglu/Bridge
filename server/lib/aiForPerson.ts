// server/lib/aiForPerson.ts — which AI answers what a person asks for themselves (D10-13-03).
//
// Their own key when they keep one and the operator allows personal keys (lib/personalAiKey.ts); otherwise the
// installation's provider, as before. Only for what a person asks for themselves: a summary, a translation, replies
// suggested to them. Moderation and anything done for a community never use a person's key.
//
// A call with a person's key goes to the provider's fixed address, once, within AI_TIMEOUT_MS; its failure is logged
// with the provider and the status only (never the key or what was asked) and answered like any failed AI call.

import logger from './logger';
import { fetchT } from './fetch';
import { AI_ENABLED, PROVIDER, callAI } from './aiProvider';
import {
  isPersonalProvider, openPersonalKey, personalAnswer, personalKeysAllowed, personalRequest, type PersonalCall,
} from './personalAiKey';
import { PersonalAiKeys } from '../db/repositories/PersonalAiKeyRepository';

export interface AiForPerson {
  enabled: boolean;
  /** The person's own key answers. */
  personal: boolean;
  provider: string;
  call: (system: string, user: string, maxTokens?: number) => Promise<string>;
}

function timeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AI_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1_000 && n <= 300_000 ? Math.floor(n) : 30_000;
}

export async function callWithPersonalKey(call: PersonalCall, system: string, user: string, maxTokens = 500): Promise<string> {
  const req = personalRequest(call, system, user, maxTokens);
  const res = await fetchT(req.url, { method: 'POST', headers: req.headers, body: req.body, timeoutMs: timeoutMs() });
  if (!res.ok) {
    logger.warn({ event: 'ai.personal.failed', provider: call.provider, status: res.status }, 'A personal AI key was refused or failed.');
    throw new Error(`personal ${call.provider} ${res.status}`);
  }
  return personalAnswer(call.provider, await res.json());
}

const installation = (): AiForPerson => ({ enabled: AI_ENABLED, personal: false, provider: PROVIDER, call: callAI });

/** The AI for one person's own request. A key that cannot be read or opened falls back to the installation's. */
export async function aiFor(userId: string): Promise<AiForPerson> {
  if (!personalKeysAllowed()) return installation();
  let kept: Awaited<ReturnType<typeof PersonalAiKeys.sealedFor>>;
  try { kept = await PersonalAiKeys.sealedFor(userId); } catch { return installation(); }
  if (!kept || !isPersonalProvider(kept.provider)) return installation();
  const key = openPersonalKey(kept.sealed, userId, kept.provider);
  if (!key) return installation();
  const call: PersonalCall = { provider: kept.provider, model: kept.model, key };
  return {
    enabled: true, personal: true, provider: kept.provider,
    call: (system, user, maxTokens) => callWithPersonalKey(call, system, user, maxTokens),
  };
}
