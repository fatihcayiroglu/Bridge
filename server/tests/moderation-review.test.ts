// P10 human-review queue state machine. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Pure functions; no storage.
import type { ModerationResult } from '../lib/moderationProvider';
import { REVIEW_SCHEMA_VERSION, openReview, transitionReview, type ReviewEvent, type ReviewItem } from '../lib/moderationReview';

const DIGEST = 'a'.repeat(64);
const decided = (overrides: Record<string, unknown> = {}): ModerationResult => ({
  schemaVersion: 1, status: 'decided', outcome: 'human_review', requiresHumanReview: true, basis: 'rules',
  providerId: 'bridge-rules', providerVersion: 'modRules-1', policyVersion: 'policy-1',
  labels: [{ label: 'spam' }], inputDigest: DIGEST, decidedAt: 500, skipped: [], ...overrides,
} as ModerationResult);

function pending(): ReviewItem {
  const opened = openReview({ id: 'rv-1', subjectUserId: 'author-1', decision: decided(), now: 1_000 });
  if (!opened.ok) throw new Error('fixture review must open');
  return opened.item;
}
function apply(item: ReviewItem, event: ReviewEvent): ReviewItem {
  const result = transitionReview(item, event);
  if (!result.ok) throw new Error(`fixture transition refused: ${result.refusal}`);
  return result.item;
}
const claimed = () => apply(pending(), { type: 'claim', reviewerId: 'mod-1', at: 1_100, claimMs: 600 });

describe('openReview', () => {
  it('queues a decision that asked for a human, by digest only', () => {
    expect(openReview({ id: 'rv-1', subjectUserId: 'author-1', decision: decided(), now: 1_000 })).toEqual({
      ok: true,
      item: {
        schemaVersion: REVIEW_SCHEMA_VERSION, id: 'rv-1', inputDigest: DIGEST, subjectUserId: 'author-1', state: 'pending',
        createdAt: 1_000, reviewerId: null, claimExpiresAt: null, previousReviewerIds: [], outcome: null, reasonCode: null, resolvedAt: null,
      },
    });
    expect(openReview({ id: 'rv-2', subjectUserId: 'author-1', decision: decided({ outcome: 'reversible_action' }), now: 1 }).ok).toBe(true);
  });

  it('refuses decisions that did not request review, and unavailable results', () => {
    const noAction = decided({ outcome: 'no_action', requiresHumanReview: false });
    const unavailable = { schemaVersion: 1, status: 'unavailable', policyVersion: 'p', inputDigest: DIGEST, decidedAt: 1, skipped: [] } as ModerationResult;
    for (const decision of [noAction, unavailable, undefined as unknown as ModerationResult]) {
      expect(openReview({ id: 'rv-1', subjectUserId: 'author-1', decision, now: 1 })).toEqual({ ok: false, refusal: 'review_not_requested' });
    }
  });

  it.each([
    { id: 'a b' }, { subjectUserId: '' }, { now: Number.NaN }, { now: -1 }, { decision: decided({ inputDigest: 'short' }) },
  ])('rejects malformed input %p', (override) => {
    const base = { id: 'rv-1', subjectUserId: 'author-1', decision: decided(), now: 1_000 };
    expect(openReview({ ...base, ...override })).toEqual({ ok: false, refusal: 'invalid_input' });
  });
});

describe('claiming', () => {
  it('a reviewer claims a pending item for a bounded time; the input is not mutated', () => {
    const before = pending();
    expect(transitionReview(before, { type: 'claim', reviewerId: 'mod-1', at: 1_100, claimMs: 600 })).toEqual({
      ok: true, item: { ...before, state: 'claimed', reviewerId: 'mod-1', claimExpiresAt: 1_700 },
    });
    expect(before.state).toBe('pending');
  });

  it('the content\'s author can never claim it', () => {
    expect(transitionReview(pending(), { type: 'claim', reviewerId: 'author-1', at: 1_100, claimMs: 600 })).toEqual({ ok: false, refusal: 'reviewer_is_subject' });
  });

  it('a live claim excludes others; an expired claim can be taken over; the holder can renew', () => {
    const item = claimed();
    expect(transitionReview(item, { type: 'claim', reviewerId: 'mod-2', at: 1_699, claimMs: 600 })).toEqual({ ok: false, refusal: 'claimed_by_another' });
    expect(apply(item, { type: 'claim', reviewerId: 'mod-2', at: 1_700, claimMs: 600 })).toMatchObject({ reviewerId: 'mod-2', claimExpiresAt: 2_300 });
    expect(apply(item, { type: 'claim', reviewerId: 'mod-1', at: 1_500, claimMs: 600 })).toMatchObject({ reviewerId: 'mod-1', claimExpiresAt: 2_100 });
  });

  it.each([0, -1, Number.NaN, 24 * 60 * 60_000 + 1])('rejects the claim duration %p', (claimMs) => {
    expect(transitionReview(pending(), { type: 'claim', reviewerId: 'mod-1', at: 1_100, claimMs })).toEqual({ ok: false, refusal: 'invalid_claim_duration' });
  });

  it('release returns the item to the queue, for the claimant only', () => {
    expect(transitionReview(claimed(), { type: 'release', reviewerId: 'mod-2', at: 1_200 })).toEqual({ ok: false, refusal: 'not_claimant' });
    expect(transitionReview(pending(), { type: 'release', reviewerId: 'mod-1', at: 1_200 })).toEqual({ ok: false, refusal: 'not_claimant' });
    expect(apply(claimed(), { type: 'release', reviewerId: 'mod-1', at: 1_200 })).toMatchObject({ state: 'pending', reviewerId: null, claimExpiresAt: null });
  });
});

describe('resolving', () => {
  const resolve = (overrides: Partial<Extract<ReviewEvent, { type: 'resolve' }>> = {}): ReviewEvent => ({
    type: 'resolve', reviewerId: 'mod-1', at: 1_200, outcome: 'dismissed', reasonCode: 'no_violation', ...overrides,
  });

  it.each(['confirmed_reversible', 'dismissed'] as const)('the claimant resolves with %s; the item becomes final', (outcome) => {
    const result = apply(claimed(), resolve({ outcome }));
    expect(result).toMatchObject({ state: 'resolved', outcome, reasonCode: 'no_violation', resolvedAt: 1_200, reviewerId: 'mod-1', claimExpiresAt: null });
    for (const event of [resolve(), { type: 'claim', reviewerId: 'mod-2', at: 1_300, claimMs: 600 } as ReviewEvent]) {
      expect(transitionReview(result, event)).toEqual({ ok: false, refusal: 'already_resolved' });
    }
  });

  it('there is no irreversible outcome', () => {
    expect(transitionReview(claimed(), resolve({ outcome: 'banned' as never }))).toEqual({ ok: false, refusal: 'invalid_outcome' });
    expect(transitionReview(claimed(), resolve({ outcome: 'account_deleted' as never }))).toEqual({ ok: false, refusal: 'invalid_outcome' });
  });

  it('needs_second_review returns the item to the queue and bars the first reviewer', () => {
    const escalated = apply(claimed(), resolve({ outcome: 'needs_second_review', reasonCode: 'severe_case' }));
    expect(escalated).toMatchObject({ state: 'pending', reviewerId: null, previousReviewerIds: ['mod-1'], outcome: null, resolvedAt: null });
    expect(transitionReview(escalated, { type: 'claim', reviewerId: 'mod-1', at: 1_300, claimMs: 600 })).toEqual({ ok: false, refusal: 'reviewer_already_handled' });
    const second = apply(escalated, { type: 'claim', reviewerId: 'mod-2', at: 1_300, claimMs: 600 });
    expect(apply(second, resolve({ reviewerId: 'mod-2', at: 1_400, outcome: 'confirmed_reversible' }))).toMatchObject({ state: 'resolved', reviewerId: 'mod-2' });
  });

  it('only the claimant resolves, and only while the claim is live', () => {
    expect(transitionReview(pending(), resolve())).toEqual({ ok: false, refusal: 'not_claimant' });
    expect(transitionReview(claimed(), resolve({ reviewerId: 'mod-2' }))).toEqual({ ok: false, refusal: 'not_claimant' });
    expect(transitionReview(claimed(), resolve({ at: 1_700 }))).toEqual({ ok: false, refusal: 'claim_expired' });
    expect(transitionReview(claimed(), resolve({ at: 1_699 })).ok).toBe(true);
  });

  it('requires a reason code and rejects free text', () => {
    for (const reasonCode of ['', 'x', 'Has Spaces', 'see alice@example.com']) {
      expect(transitionReview(claimed(), resolve({ reasonCode }))).toEqual({ ok: false, refusal: 'invalid_reason_code' });
    }
  });
});

describe('general refusals', () => {
  it('rejects malformed actors, times before creation and unknown events', () => {
    expect(transitionReview(pending(), { type: 'claim', reviewerId: 'a b', at: 1_100, claimMs: 600 })).toEqual({ ok: false, refusal: 'invalid_actor' });
    expect(transitionReview(pending(), { type: 'claim', reviewerId: 'mod-1', at: 999, claimMs: 600 })).toEqual({ ok: false, refusal: 'invalid_time' });
    expect(transitionReview(pending(), { type: 'claim', reviewerId: 'mod-1', at: Number.NaN, claimMs: 600 })).toEqual({ ok: false, refusal: 'invalid_time' });
    const unknown = { type: 'archive', reviewerId: 'mod-1', at: 1_100 } as unknown as ReviewEvent;
    expect(transitionReview(pending(), unknown)).toEqual({ ok: false, refusal: 'invalid_transition' });
  });
});
