// P10 moderation provider abstraction. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Providers here are test doubles that
// return fixed verdicts: no model is called and no result is a model-quality claim.
import crypto from 'crypto';
import {
  MODERATION_DECISION_SCHEMA_VERSION,
  eligibility,
  evaluateModeration,
  type ModerationInput,
  type ModerationPolicy,
  type ModerationProvider,
  type ProviderVerdict,
} from '../lib/moderationProvider';

const POLICY: ModerationPolicy = {
  version: 'policy-1', reviewAt: 0.5, actAt: 0.9, highImpactLabels: ['threat'], timeoutMs: 20,
};
const PUBLIC: ModerationInput = { text: 'hello world', visibility: 'public' };
const DIGEST = crypto.createHash('sha256').update('hello world', 'utf8').digest('hex');

function provider(overrides: Partial<ModerationProvider> & { verdict?: unknown } = {}): ModerationProvider {
  const { verdict = { labels: [] }, ...rest } = overrides;
  return {
    id: 'model-a', version: '1.0', basis: 'model', external: false,
    classify: jest.fn(async () => verdict as ProviderVerdict),
    ...rest,
  };
}

describe('eligibility', () => {
  const local = { external: false };
  const external = { external: true };

  it('public content is eligible for any provider', () => {
    expect(eligibility(PUBLIC, local)).toEqual({ eligible: true });
    expect(eligibility(PUBLIC, external)).toEqual({ eligible: true });
  });

  it.each(['restricted', 'direct'] as const)('%s content needs consent for an external provider only', (visibility) => {
    expect(eligibility({ text: 't', visibility }, local)).toEqual({ eligible: true });
    expect(eligibility({ text: 't', visibility }, external)).toEqual({ eligible: false, reason: 'private_content_without_consent' });
    expect(eligibility({ text: 't', visibility, externalAnalysisConsent: true }, external)).toEqual({ eligible: true });
  });

  it('encrypted content is never eligible, with or without consent', () => {
    const input: ModerationInput = { text: 't', visibility: 'encrypted', externalAnalysisConsent: true };
    expect(eligibility(input, local)).toEqual({ eligible: false, reason: 'encrypted_content' });
    expect(eligibility(input, external)).toEqual({ eligible: false, reason: 'encrypted_content' });
  });

  it('an unknown visibility is refused, not guessed', () => {
    const input = { text: 't', visibility: 'internal' } as unknown as ModerationInput;
    expect(eligibility(input, local)).toEqual({ eligible: false, reason: 'unknown_visibility' });
  });
});

describe('evaluateModeration: outcomes', () => {
  it('no labels above the review threshold → no_action, with a content-free record', async () => {
    const result = await evaluateModeration([provider({ verdict: { labels: [{ label: 'spam', confidence: 0.49 }] } })], PUBLIC, POLICY, () => 1234);
    expect(result).toEqual({
      schemaVersion: MODERATION_DECISION_SCHEMA_VERSION,
      status: 'decided', outcome: 'no_action', requiresHumanReview: false, basis: 'model',
      providerId: 'model-a', providerVersion: '1.0', policyVersion: 'policy-1',
      labels: [], inputDigest: DIGEST, decidedAt: 1234, skipped: [],
    });
    expect(JSON.stringify(result)).not.toContain('hello world');
  });

  it('a label at the review threshold → human_review', async () => {
    const result = await evaluateModeration([provider({ verdict: { labels: [{ label: 'spam', confidence: 0.5 }] } })], PUBLIC, POLICY);
    expect(result).toMatchObject({ outcome: 'human_review', requiresHumanReview: true, labels: [{ label: 'spam', confidence: 0.5 }] });
  });

  it('a label at the action threshold → reversible_action, still queued for a human', async () => {
    const labels = [{ label: 'spam', confidence: 0.9 }, { label: 'nsfw', confidence: 0.6 }];
    const result = await evaluateModeration([provider({ verdict: { labels } })], PUBLIC, POLICY);
    expect(result).toMatchObject({ outcome: 'reversible_action', requiresHumanReview: true, labels: [{ label: 'spam', confidence: 0.9 }] });
  });

  it('a high-impact label goes to a human at any confidence and never becomes an automatic action', async () => {
    for (const confidence of [0.01, 0.99]) {
      const labels = [{ label: 'threat', confidence }, { label: 'spam', confidence: 0.99 }];
      const result = await evaluateModeration([provider({ verdict: { labels } })], PUBLIC, POLICY);
      expect(result).toMatchObject({ outcome: 'human_review', labels: [{ label: 'threat', confidence }] });
    }
  });

  it('there is no irreversible automatic outcome', async () => {
    const labels = [{ label: 'spam', confidence: 1 }];
    const result = await evaluateModeration([provider({ verdict: { labels } })], PUBLIC, POLICY);
    expect(['no_action', 'human_review', 'reversible_action']).toContain((result as { outcome: string }).outcome);
  });
});

describe('evaluateModeration: rules providers are not presented as a model', () => {
  const rules = (verdict: unknown) => provider({ id: 'local-rules', basis: 'rules', verdict });

  it('a rules match is labelled basis "rules", has no confidence and only requests review', async () => {
    const result = await evaluateModeration([rules({ labels: [{ label: 'spam' }] })], PUBLIC, POLICY);
    expect(result).toMatchObject({ status: 'decided', basis: 'rules', outcome: 'human_review', labels: [{ label: 'spam' }] });
    expect((result as { labels: Array<{ confidence?: number }> }).labels[0]?.confidence).toBeUndefined();
  });

  it('no rules match → no_action', async () => {
    expect(await evaluateModeration([rules({ labels: [] })], PUBLIC, POLICY)).toMatchObject({ basis: 'rules', outcome: 'no_action' });
  });

  it('a rules provider that invents a confidence is rejected', async () => {
    const result = await evaluateModeration([rules({ labels: [{ label: 'spam', confidence: 0.99 }] })], PUBLIC, POLICY);
    expect(result).toMatchObject({ status: 'unavailable', skipped: [{ providerId: 'local-rules', reason: 'invalid_verdict' }] });
  });
});

describe('evaluateModeration: failures are explicit, never a silent pass', () => {
  it('no providers → unavailable', async () => {
    expect(await evaluateModeration([], PUBLIC, POLICY, () => 7)).toEqual({
      schemaVersion: MODERATION_DECISION_SCHEMA_VERSION, status: 'unavailable', policyVersion: 'policy-1',
      inputDigest: DIGEST, decidedAt: 7, skipped: [],
    });
  });

  it('error, synchronous throw, timeout and malformed verdicts fall through with their reasons', async () => {
    const hanging = provider({ id: 'hangs', classify: jest.fn(() => new Promise<ProviderVerdict>(() => undefined)) });
    const failing = provider({ id: 'fails', classify: jest.fn(async () => { throw new Error('secret-bearing message'); }) });
    const throwing = provider({ id: 'throws', classify: jest.fn(() => { throw new Error('sync'); }) });
    const malformed = [
      provider({ id: 'bad-1', verdict: null }),
      provider({ id: 'bad-2', verdict: { labels: 'spam' } }),
      provider({ id: 'bad-3', verdict: { labels: [{ label: 'SPAM', confidence: 0.9 }] } }),
      provider({ id: 'bad-4', verdict: { labels: [{ label: 'spam', confidence: 1.5 }] } }),
      provider({ id: 'bad-5', verdict: { labels: [{ label: 'spam' }] } }),
      provider({ id: 'bad-6', verdict: { labels: [null] } }),
    ];
    const result = await evaluateModeration([hanging, failing, throwing, ...malformed], PUBLIC, POLICY);
    expect(result.status).toBe('unavailable');
    expect(result.skipped).toEqual([
      { providerId: 'hangs', reason: 'timeout' },
      { providerId: 'fails', reason: 'error' },
      { providerId: 'throws', reason: 'error' },
      ...malformed.map((item) => ({ providerId: item.id, reason: 'invalid_verdict' })),
    ]);
    expect(JSON.stringify(result)).not.toContain('secret-bearing');
  });

  it('a timed-out provider has its signal aborted', async () => {
    let seen: AbortSignal | undefined;
    const hanging = provider({ classify: jest.fn((_input: ModerationInput, signal: AbortSignal) => { seen = signal; return new Promise<ProviderVerdict>(() => undefined); }) });
    await evaluateModeration([hanging], PUBLIC, POLICY);
    expect(seen?.aborted).toBe(true);
  });

  it('falls back to the next provider and records why the first was skipped', async () => {
    const failing = provider({ id: 'fails', classify: jest.fn(async () => { throw new Error('x'); }) });
    const working = provider({ id: 'works', verdict: { labels: [{ label: 'spam', confidence: 0.7 }] } });
    expect(await evaluateModeration([failing, working], PUBLIC, POLICY)).toMatchObject({
      status: 'decided', providerId: 'works', outcome: 'human_review', skipped: [{ providerId: 'fails', reason: 'error' }],
    });
  });
});

describe('evaluateModeration: privacy boundary', () => {
  it('never calls an external provider with private content that lacks consent', async () => {
    const external = provider({ id: 'vendor', external: true });
    const input: ModerationInput = { text: 'private', visibility: 'direct' };
    const result = await evaluateModeration([external], input, POLICY);
    expect(external.classify).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'unavailable', skipped: [{ providerId: 'vendor', reason: 'ineligible' }] });
  });

  it('never calls any provider with encrypted content', async () => {
    const local = provider({ id: 'local' });
    const external = provider({ id: 'vendor', external: true });
    const input: ModerationInput = { text: 'ciphertext', visibility: 'encrypted', externalAnalysisConsent: true };
    const result = await evaluateModeration([local, external], input, POLICY);
    expect(local.classify).not.toHaveBeenCalled();
    expect(external.classify).not.toHaveBeenCalled();
    expect(result.status).toBe('unavailable');
  });

  it('skips the external provider and uses the local one for private content', async () => {
    const external = provider({ id: 'vendor', external: true });
    const local = provider({ id: 'local' });
    const result = await evaluateModeration([external, local], { text: 'private', visibility: 'restricted' }, POLICY);
    expect(external.classify).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'decided', providerId: 'local', skipped: [{ providerId: 'vendor', reason: 'ineligible' }] });
  });
});

describe('evaluateModeration: input validation', () => {
  it.each([
    [{ reviewAt: 0.9, actAt: 0.5 }, 'Invalid moderation thresholds'],
    [{ reviewAt: -0.1 }, 'Invalid moderation thresholds'],
    [{ actAt: 1.1 }, 'Invalid moderation thresholds'],
    [{ timeoutMs: 0 }, 'Invalid moderation timeout'],
    [{ version: '' }, 'Invalid moderation policy version'],
  ])('rejects the policy override %p', async (override, message) => {
    await expect(evaluateModeration([], PUBLIC, { ...POLICY, ...override })).rejects.toThrow(message);
  });

  it('rejects non-string text', async () => {
    await expect(evaluateModeration([], { text: 42, visibility: 'public' } as unknown as ModerationInput, POLICY)).rejects.toThrow('Invalid moderation input');
  });
});
