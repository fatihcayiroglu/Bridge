/**
 * P10: the existing rule-based moderation (`lib/modRules.ts`) as a
 * `ModerationProvider` for `evaluateModeration`.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P10-STATUS.md). This is an
 * adapter over code that already runs in production (`rulesMod`); it adds no
 * rule and changes none. The AI moderation routes and the auto-moderation job
 * still call `rulesMod` directly and are unchanged.
 *
 * It is a RULES provider, never a model:
 *   - `basis: 'rules'`, so `evaluateModeration` can only request human review;
 *   - no confidence is reported. `rulesMod` returns a `score`, but that number is
 *     a fixed value per rule, not a probability, and is deliberately dropped;
 *   - `external: false`: the text never leaves this process.
 *
 * Every category `rulesMod` flags becomes a label, including the single-word
 * case that `rulesMod` itself still reports as `safe: true`: a human decides.
 */
import { rulesMod } from './modRules';
import type { ModerationInput, ModerationProvider, ProviderVerdict } from './moderationProvider';

/** Bump when the rules in modRules.ts change, so stored decisions stay attributable. */
export const RULES_PROVIDER_VERSION = 'modRules-1';

const LABEL = /^[a-z][a-z0-9_]{0,47}$/;

export const rulesModerationProvider: ModerationProvider = {
  id: 'bridge-rules',
  version: RULES_PROVIDER_VERSION,
  basis: 'rules',
  external: false,
  async classify(input: ModerationInput): Promise<ProviderVerdict> {
    const result = rulesMod(input.text);
    const labels = Object.entries(result.categories)
      .filter(([label, flagged]) => flagged === true && LABEL.test(label))
      .map(([label]) => ({ label }));
    return { labels };
  },
};
