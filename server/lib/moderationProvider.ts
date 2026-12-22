/**
 * P10 moderation provider abstraction and policy evaluation boundary.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P10-STATUS.md). Nothing calls
 * this module: AutoMod (`automodPolicy.ts`), rule-based moderation (`modRules.ts`)
 * and the Abuse Lab are unchanged. The only provider that exists is the adapter
 * over the existing rules engine (`moderationRulesProvider.ts`); there is no model
 * provider and no credential is read.
 *
 * Boundaries this module enforces by construction:
 *
 *   1. Privacy. Content is offered to a provider only when the caller states its
 *      visibility and that visibility is eligible (`eligibility`). Direct messages,
 *      private or encrypted content are NOT eligible for an external provider
 *      unless the affected user gave explicit, recorded consent for this purpose.
 *      A missing or unknown visibility is refused, not guessed.
 *
 *   2. Honest availability. If no provider answers, the result is
 *      `status: 'unavailable'` with the reason per provider. It is never turned
 *      into "no violation found".
 *
 *   3. Honest basis. A rules engine may be registered as a provider, but its
 *      verdicts are labelled `basis: 'rules'`. They are never reported as a model
 *      prediction, and they carry no confidence value.
 *
 *   4. Human review. The automatic outcomes are `no_action`, `human_review` and
 *      `reversible_action` (hide pending review, hold for approval). There is no
 *      automatic outcome for bans, account deletion or any irreversible action;
 *      labels listed as high impact always go to a human, whatever the confidence.
 *
 *   5. Auditability without content. A decision record stores a SHA-256 digest of
 *      the evaluated text, the policy and provider versions and the labels — not
 *      the text. The digest is NOT anonymisation: short or guessable text can be
 *      recovered by trying candidates, so a stored record is as sensitive as a
 *      pointer to the content and follows the same retention and erasure rules.
 */
import crypto from 'crypto';

export const MODERATION_DECISION_SCHEMA_VERSION = 1;

export type ContentVisibility =
  /** Readable by every member of a public community surface. */
  | 'public'
  /** Restricted channel or community; server-readable. */
  | 'restricted'
  /** Direct or group direct messages. */
  | 'direct'
  /** Content the server cannot or must not read in clear text. */
  | 'encrypted';

export interface ModerationInput {
  text: string;
  visibility: ContentVisibility;
  /** True only when the affected user consented to external analysis of this content. */
  externalAnalysisConsent?: boolean;
}

export interface ModerationLabel {
  /** Provider-independent label, for example "spam" or "harassment". */
  label: string;
  /** Model confidence in [0, 1]; absent for rules-based verdicts. */
  confidence?: number;
}

export interface ProviderVerdict {
  labels: ModerationLabel[];
}

export interface ModerationProvider {
  /** Stable identifier, for example "local-rules" or a vendor name. No secrets. */
  id: string;
  /** Model or ruleset version, recorded with every decision. */
  version: string;
  /** 'model' = statistical classifier; 'rules' = deterministic rules. */
  basis: 'model' | 'rules';
  /** True when content leaves this deployment (a third-party API). */
  external: boolean;
  classify(input: ModerationInput, signal: AbortSignal): Promise<ProviderVerdict>;
}

export interface ModerationPolicy {
  /** Version of this threshold set, recorded with every decision. */
  version: string;
  /** Model confidence at or above which a label is sent to human review. */
  reviewAt: number;
  /** Model confidence at or above which a reversible action is taken. */
  actAt: number;
  /** Labels that always require a human, regardless of confidence. */
  highImpactLabels: readonly string[];
  /** Per-provider time limit. */
  timeoutMs: number;
}

export type Eligibility =
  | { eligible: true }
  | { eligible: false; reason: 'unknown_visibility' | 'private_content_without_consent' | 'encrypted_content' };

/**
 * May this content be given to this provider? Local providers may analyse
 * server-readable content. External providers additionally need consent for
 * anything that is not public. Encrypted content is never eligible: the server
 * must not obtain plaintext for moderation.
 */
export function eligibility(input: ModerationInput, provider: Pick<ModerationProvider, 'external'>): Eligibility {
  switch (input.visibility) {
    case 'encrypted':
      return { eligible: false, reason: 'encrypted_content' };
    case 'public':
      return { eligible: true };
    case 'restricted':
    case 'direct':
      if (!provider.external) return { eligible: true };
      return input.externalAnalysisConsent === true
        ? { eligible: true }
        : { eligible: false, reason: 'private_content_without_consent' };
    default:
      return { eligible: false, reason: 'unknown_visibility' };
  }
}

export type ProviderFailure = 'ineligible' | 'timeout' | 'error' | 'invalid_verdict';

export type ModerationOutcome = 'no_action' | 'human_review' | 'reversible_action';

export interface ModerationDecision {
  schemaVersion: typeof MODERATION_DECISION_SCHEMA_VERSION;
  status: 'decided';
  outcome: ModerationOutcome;
  /** Always true for `human_review`; a reversible action is also queued for review. */
  requiresHumanReview: boolean;
  basis: 'model' | 'rules';
  providerId: string;
  providerVersion: string;
  policyVersion: string;
  /** Labels that drove the outcome (empty for `no_action`). */
  labels: ModerationLabel[];
  /** SHA-256 of the evaluated text; the text itself is not stored. */
  inputDigest: string;
  decidedAt: number;
  /** Providers tried before the one that answered, with the reason each was skipped. */
  skipped: Array<{ providerId: string; reason: ProviderFailure }>;
}

export interface ModerationUnavailable {
  schemaVersion: typeof MODERATION_DECISION_SCHEMA_VERSION;
  status: 'unavailable';
  policyVersion: string;
  inputDigest: string;
  decidedAt: number;
  skipped: Array<{ providerId: string; reason: ProviderFailure }>;
}

export type ModerationResult = ModerationDecision | ModerationUnavailable;

const LABEL = /^[a-z][a-z0-9_]{0,47}$/;

function validPolicy(policy: ModerationPolicy): void {
  const inUnit = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 1;
  if (!inUnit(policy.reviewAt) || !inUnit(policy.actAt) || policy.reviewAt > policy.actAt) {
    throw new TypeError('Invalid moderation thresholds');
  }
  if (!Number.isFinite(policy.timeoutMs) || policy.timeoutMs <= 0) throw new TypeError('Invalid moderation timeout');
  if (typeof policy.version !== 'string' || policy.version.length === 0) throw new TypeError('Invalid moderation policy version');
}

/** Returns the verdict's labels if every one is well-formed for the provider's basis; otherwise null. */
function validatedLabels(verdict: unknown, basis: 'model' | 'rules'): ModerationLabel[] | null {
  if (typeof verdict !== 'object' || verdict === null) return null;
  const labels = (verdict as { labels?: unknown }).labels;
  if (!Array.isArray(labels)) return null;
  const out: ModerationLabel[] = [];
  for (const item of labels as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const { label, confidence } = item as { label?: unknown; confidence?: unknown };
    if (typeof label !== 'string' || !LABEL.test(label)) return null;
    if (basis === 'model') {
      if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
      out.push({ label, confidence });
    } else {
      // A rules verdict has no probability. A provider that invents one is rejected.
      if (confidence !== undefined) return null;
      out.push({ label });
    }
  }
  return out;
}

async function classifyWithTimeout(
  provider: ModerationProvider,
  input: ModerationInput,
  timeoutMs: number,
): Promise<{ ok: true; verdict: unknown } | { ok: false; reason: 'timeout' | 'error' }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ ok: false; reason: 'timeout' }>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, reason: 'timeout' });
    }, timeoutMs);
  });
  try {
    const call = provider.classify(input, controller.signal).then(
      (verdict): { ok: true; verdict: unknown } => ({ ok: true, verdict }),
      (): { ok: false; reason: 'error' } => ({ ok: false, reason: 'error' }),
    );
    return await Promise.race([call, timeout]);
  } catch {
    // A provider that throws synchronously is a provider error, not a crash here.
    return { ok: false, reason: 'error' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function decide(labels: ModerationLabel[], basis: 'model' | 'rules', policy: ModerationPolicy): {
  outcome: ModerationOutcome; driving: ModerationLabel[];
} {
  const highImpact = labels.filter((item) => policy.highImpactLabels.includes(item.label));
  if (basis === 'rules') {
    // Deterministic rules matched: a human confirms. Rules never trigger an
    // automatic action here; AutoMod's own configured actions are a separate path.
    return labels.length === 0 ? { outcome: 'no_action', driving: [] } : { outcome: 'human_review', driving: labels };
  }
  const review = labels.filter((item) => (item.confidence as number) >= policy.reviewAt);
  // High impact: human review at ANY confidence, and never an automatic action.
  if (highImpact.length > 0) return { outcome: 'human_review', driving: highImpact };
  const act = review.filter((item) => (item.confidence as number) >= policy.actAt);
  if (act.length > 0) return { outcome: 'reversible_action', driving: act };
  if (review.length > 0) return { outcome: 'human_review', driving: review };
  return { outcome: 'no_action', driving: [] };
}

/**
 * Evaluates content with the first provider that is eligible and answers with a
 * well-formed verdict. Providers are tried in the given order.
 */
export async function evaluateModeration(
  providers: readonly ModerationProvider[],
  input: ModerationInput,
  policy: ModerationPolicy,
  now: () => number = Date.now,
): Promise<ModerationResult> {
  validPolicy(policy);
  if (typeof input.text !== 'string') throw new TypeError('Invalid moderation input');
  const inputDigest = crypto.createHash('sha256').update(input.text, 'utf8').digest('hex');
  const skipped: Array<{ providerId: string; reason: ProviderFailure }> = [];

  for (const provider of providers) {
    if (!eligibility(input, provider).eligible) {
      skipped.push({ providerId: provider.id, reason: 'ineligible' });
      continue;
    }
    const answer = await classifyWithTimeout(provider, input, policy.timeoutMs);
    if (!answer.ok) {
      skipped.push({ providerId: provider.id, reason: answer.reason });
      continue;
    }
    const labels = validatedLabels(answer.verdict, provider.basis);
    if (labels === null) {
      skipped.push({ providerId: provider.id, reason: 'invalid_verdict' });
      continue;
    }
    const { outcome, driving } = decide(labels, provider.basis, policy);
    return {
      schemaVersion: MODERATION_DECISION_SCHEMA_VERSION,
      status: 'decided',
      outcome,
      requiresHumanReview: outcome !== 'no_action',
      basis: provider.basis,
      providerId: provider.id,
      providerVersion: provider.version,
      policyVersion: policy.version,
      labels: driving,
      inputDigest,
      decidedAt: now(),
      skipped,
    };
  }

  return {
    schemaVersion: MODERATION_DECISION_SCHEMA_VERSION,
    status: 'unavailable',
    policyVersion: policy.version,
    inputDigest,
    decidedAt: now(),
    skipped,
  };
}
