// P10: rule-based moderation exposed through the provider boundary.
// TEST_PREPARED_NOT_RUN at authoring time (docs/p7-p10-offline/DEFERRED-VALIDATION.md).
// Uses the real modRules.ts; no model is involved.
import { rulesMod } from '../lib/modRules';
import { evaluateModeration, type ModerationPolicy } from '../lib/moderationProvider';
import { RULES_PROVIDER_VERSION, rulesModerationProvider } from '../lib/moderationRulesProvider';

const POLICY: ModerationPolicy = { version: 'policy-1', reviewAt: 0.5, actAt: 0.9, highImpactLabels: [], timeoutMs: 1_000 };
const signal = new AbortController().signal;

const CLEAN = 'merhaba, bugün hava güzel';
const SHOUTING = 'BU MESAJ TAMAMEN BUYUK HARFLERLE YAZILDI';
const REPEATED = 'aaaaaaaaaaaaaaaaaaaa';
const LINKS = 'http://a.test http://b.test http://c.test http://d.test';
const ONE_WORD = 'sen tam bir gerizekalı gibisin';

describe('rulesModerationProvider', () => {
  it('identifies itself as a local rules engine', () => {
    expect(rulesModerationProvider).toMatchObject({ id: 'bridge-rules', version: RULES_PROVIDER_VERSION, basis: 'rules', external: false });
  });

  it('clean text yields no labels', async () => {
    expect(await rulesModerationProvider.classify({ text: CLEAN, visibility: 'public' }, signal)).toEqual({ labels: [] });
    expect(await rulesModerationProvider.classify({ text: '', visibility: 'public' }, signal)).toEqual({ labels: [] });
  });

  it.each([SHOUTING, REPEATED, LINKS])('maps the spam rule for %p to the label "spam", without a confidence', async (text) => {
    expect(rulesMod(text).categories).toEqual({ spam: true }); // guards the fixture against rule changes
    expect(await rulesModerationProvider.classify({ text, visibility: 'public' }, signal)).toEqual({ labels: [{ label: 'spam' }] });
  });

  it('reports a category even where rulesMod still says "safe": a human decides', async () => {
    expect(rulesMod(ONE_WORD)).toMatchObject({ safe: true, categories: { harassment: true } });
    expect(await rulesModerationProvider.classify({ text: ONE_WORD, visibility: 'public' }, signal)).toEqual({ labels: [{ label: 'harassment' }] });
  });
});

describe('through evaluateModeration', () => {
  it('a rules match requests human review and is never presented as a model', async () => {
    const result = await evaluateModeration([rulesModerationProvider], { text: SHOUTING, visibility: 'public' }, POLICY);
    expect(result).toMatchObject({
      status: 'decided', basis: 'rules', outcome: 'human_review', requiresHumanReview: true,
      providerId: 'bridge-rules', providerVersion: RULES_PROVIDER_VERSION, labels: [{ label: 'spam' }],
    });
    expect(JSON.stringify(result)).not.toContain(SHOUTING);
  });

  it('clean text → no_action', async () => {
    expect(await evaluateModeration([rulesModerationProvider], { text: CLEAN, visibility: 'public' }, POLICY))
      .toMatchObject({ status: 'decided', basis: 'rules', outcome: 'no_action', labels: [] });
  });

  it('may analyse restricted and direct content (it is local) but never encrypted content', async () => {
    for (const visibility of ['restricted', 'direct'] as const) {
      expect(await evaluateModeration([rulesModerationProvider], { text: SHOUTING, visibility }, POLICY)).toMatchObject({ status: 'decided' });
    }
    expect(await evaluateModeration([rulesModerationProvider], { text: SHOUTING, visibility: 'encrypted' }, POLICY))
      .toMatchObject({ status: 'unavailable', skipped: [{ providerId: 'bridge-rules', reason: 'ineligible' }] });
  });
});
