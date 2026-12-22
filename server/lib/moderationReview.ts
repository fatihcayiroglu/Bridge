/**
 * P10 human review of a moderation decision: the review-queue state machine.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P10-STATUS.md). Pure
 * functions only: no table, route, queue or UI exists, and nothing calls this.
 * It is the counterpart of `moderationProvider.ts`: every decision whose
 * `requiresHumanReview` is true needs somewhere to go, and `moderationAppeal.ts`
 * needs a recorded human decision to appeal against.
 *
 * Safety properties encoded here:
 *   - Only a decision that asked for review can be queued; "unavailable" results
 *     and `no_action` decisions cannot be turned into review items by mistake.
 *   - The person the content belongs to never reviews it.
 *   - A claim expires. An abandoned item returns to the queue instead of being
 *     silently owned forever, and a reviewer whose claim lapsed cannot resolve it.
 *   - A single reviewer can confirm a REVERSIBLE measure or dismiss. Anything
 *     that would be irreversible is not an outcome here: the only path is
 *     `needs_second_review`, which hands the item to a different person.
 *   - A resolved item is final; a different conclusion is an appeal.
 */
import type { ModerationResult } from './moderationProvider';

export const REVIEW_SCHEMA_VERSION = 1;

export type ReviewState = 'pending' | 'claimed' | 'resolved';
export type ReviewOutcome = 'confirmed_reversible' | 'dismissed' | 'needs_second_review';

export interface ReviewItem {
  schemaVersion: typeof REVIEW_SCHEMA_VERSION;
  id: string;
  /** The moderation decision under review (its digest, never the content). */
  inputDigest: string;
  /** Whose content it is; this user may not review it. */
  subjectUserId: string;
  state: ReviewState;
  createdAt: number;
  reviewerId: string | null;
  claimExpiresAt: number | null;
  /** Reviewers who already handled this item and may not take it again. */
  previousReviewerIds: string[];
  outcome: ReviewOutcome | null;
  reasonCode: string | null;
  resolvedAt: number | null;
}

export type ReviewEvent =
  | { type: 'claim'; reviewerId: string; at: number; claimMs: number }
  | { type: 'release'; reviewerId: string; at: number }
  | { type: 'resolve'; reviewerId: string; at: number; outcome: ReviewOutcome; reasonCode: string };

export type ReviewRefusal =
  | 'already_resolved'
  | 'invalid_actor'
  | 'invalid_time'
  | 'reviewer_is_subject'
  | 'reviewer_already_handled'
  | 'claimed_by_another'
  | 'not_claimant'
  | 'claim_expired'
  | 'invalid_claim_duration'
  | 'invalid_outcome'
  | 'invalid_reason_code'
  | 'invalid_transition';

export type ReviewTransition = { ok: true; item: ReviewItem } | { ok: false; refusal: ReviewRefusal };

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{1,47}$/;
const OUTCOMES: readonly ReviewOutcome[] = ['confirmed_reversible', 'dismissed', 'needs_second_review'];
const MAX_CLAIM_MS = 24 * 60 * 60_000;

const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

export type OpenReviewResult = { ok: true; item: ReviewItem } | { ok: false; refusal: 'review_not_requested' | 'invalid_input' };

/** Queues a decision for review. Refuses anything that did not ask for a human. */
export function openReview(input: { id: string; subjectUserId: string; decision: ModerationResult; now: number }): OpenReviewResult {
  const { decision } = input;
  if (decision?.status !== 'decided' || decision.requiresHumanReview !== true) return { ok: false, refusal: 'review_not_requested' };
  if (!isId(input.id) || !isId(input.subjectUserId) || !DIGEST.test(decision.inputDigest) || !Number.isFinite(input.now) || input.now < 0) {
    return { ok: false, refusal: 'invalid_input' };
  }
  return {
    ok: true,
    item: {
      schemaVersion: REVIEW_SCHEMA_VERSION,
      id: input.id,
      inputDigest: decision.inputDigest,
      subjectUserId: input.subjectUserId,
      state: 'pending',
      createdAt: input.now,
      reviewerId: null,
      claimExpiresAt: null,
      previousReviewerIds: [],
      outcome: null,
      reasonCode: null,
      resolvedAt: null,
    },
  };
}

function claimIsLive(item: ReviewItem, at: number): boolean {
  return item.state === 'claimed' && item.claimExpiresAt !== null && at < item.claimExpiresAt;
}

/** Applies one event. The input item is never mutated. */
export function transitionReview(item: ReviewItem, event: ReviewEvent): ReviewTransition {
  if (item.state === 'resolved') return { ok: false, refusal: 'already_resolved' };
  if (!Number.isFinite(event.at) || event.at < item.createdAt) return { ok: false, refusal: 'invalid_time' };
  if (!isId(event.reviewerId)) return { ok: false, refusal: 'invalid_actor' };
  if (event.reviewerId === item.subjectUserId) return { ok: false, refusal: 'reviewer_is_subject' };

  switch (event.type) {
    case 'claim': {
      if (item.previousReviewerIds.includes(event.reviewerId)) return { ok: false, refusal: 'reviewer_already_handled' };
      if (claimIsLive(item, event.at) && item.reviewerId !== event.reviewerId) return { ok: false, refusal: 'claimed_by_another' };
      if (!Number.isFinite(event.claimMs) || event.claimMs <= 0 || event.claimMs > MAX_CLAIM_MS) {
        return { ok: false, refusal: 'invalid_claim_duration' };
      }
      // Taking over an expired claim, or renewing one's own.
      return { ok: true, item: { ...item, state: 'claimed', reviewerId: event.reviewerId, claimExpiresAt: event.at + event.claimMs } };
    }
    case 'release': {
      if (item.state !== 'claimed' || item.reviewerId !== event.reviewerId) return { ok: false, refusal: 'not_claimant' };
      return { ok: true, item: { ...item, state: 'pending', reviewerId: null, claimExpiresAt: null } };
    }
    case 'resolve': {
      if (item.state !== 'claimed' || item.reviewerId !== event.reviewerId) return { ok: false, refusal: 'not_claimant' };
      if (!claimIsLive(item, event.at)) return { ok: false, refusal: 'claim_expired' };
      if (!OUTCOMES.includes(event.outcome)) return { ok: false, refusal: 'invalid_outcome' };
      if (typeof event.reasonCode !== 'string' || !REASON_CODE.test(event.reasonCode)) return { ok: false, refusal: 'invalid_reason_code' };
      if (event.outcome === 'needs_second_review') {
        // Back to the queue for a DIFFERENT person; this reviewer is recorded and excluded.
        return {
          ok: true,
          item: {
            ...item, state: 'pending', reviewerId: null, claimExpiresAt: null,
            previousReviewerIds: [...item.previousReviewerIds, event.reviewerId],
          },
        };
      }
      return { ok: true, item: { ...item, state: 'resolved', claimExpiresAt: null, outcome: event.outcome, reasonCode: event.reasonCode, resolvedAt: event.at } };
    }
    default:
      return { ok: false, refusal: 'invalid_transition' };
  }
}
