/**
 * P10 moderation appeals: the state machine and its audit events.
 *
 * STATUS: IMPLEMENTED_UNVERIFIED (docs/p7-p10-offline/P10-STATUS.md). Pure
 * functions only: there is no table, route, socket event or UI for appeals yet.
 * The storage design and the policy values this needs (appeal window, who may
 * review, what an overturned decision restores) are owner decisions listed in
 * docs/p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md.
 *
 * Rules encoded here, because they are safety properties rather than policy taste:
 *   - Separation of duties: the person who made the original decision cannot
 *     decide its appeal, and neither can the appellant.
 *   - Every decision needs a recorded reason code; free text is not stored in the
 *     audit event (it may contain personal data and belongs to the appeal record).
 *   - A final state is final. A second review is a new appeal by policy, not a
 *     mutation of a closed one.
 *   - An invalid transition changes nothing and says why.
 */

export const APPEAL_SCHEMA_VERSION = 1;

export type AppealState = 'submitted' | 'under_review' | 'upheld' | 'overturned' | 'partially_overturned' | 'withdrawn';

export const FINAL_APPEAL_STATES: readonly AppealState[] = ['upheld', 'overturned', 'partially_overturned', 'withdrawn'];

export interface Appeal {
  schemaVersion: typeof APPEAL_SCHEMA_VERSION;
  id: string;
  /** The moderation decision being appealed. */
  decisionId: string;
  /** The affected user who appeals. */
  appellantId: string;
  /** Who made the original decision; null for an automatic decision. */
  originalActorId: string | null;
  state: AppealState;
  submittedAt: number;
  /** Set when a reviewer takes the appeal. */
  reviewerId: string | null;
  /** Set with a final review outcome. */
  resolvedAt: number | null;
  /** Reason code of the final outcome. */
  reasonCode: string | null;
}

export type AppealEvent =
  | { type: 'assign'; reviewerId: string; at: number }
  | { type: 'decide'; reviewerId: string; outcome: 'upheld' | 'overturned' | 'partially_overturned'; reasonCode: string; at: number }
  | { type: 'withdraw'; actorId: string; at: number };

export type AppealRefusal =
  | 'already_final'
  | 'invalid_transition'
  | 'reviewer_is_original_actor'
  | 'reviewer_is_appellant'
  | 'not_assigned_reviewer'
  | 'not_appellant'
  | 'invalid_reason_code'
  | 'invalid_actor'
  | 'invalid_time';

/** Content-free audit event: identifiers, states and a reason code. */
export interface AppealAuditEvent {
  schemaVersion: typeof APPEAL_SCHEMA_VERSION;
  appealId: string;
  decisionId: string;
  actorId: string;
  action: AppealEvent['type'];
  fromState: AppealState;
  toState: AppealState;
  reasonCode: string | null;
  at: number;
}

export type AppealTransition =
  | { ok: true; appeal: Appeal; audit: AppealAuditEvent }
  | { ok: false; refusal: AppealRefusal };

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{1,47}$/;

const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);

export type OpenAppealResult = { ok: true; appeal: Appeal } | { ok: false; refusal: 'invalid_input' | 'window_closed' };

/**
 * Creates a submitted appeal. `decidedAt` and `windowMs` bound when an appeal may
 * be filed; the window length is policy and is supplied by the caller.
 */
export function openAppeal(input: {
  id: string;
  decisionId: string;
  appellantId: string;
  originalActorId: string | null;
  decidedAt: number;
  windowMs: number;
  now: number;
}): OpenAppealResult {
  const actorOk = input.originalActorId === null || isId(input.originalActorId);
  const timesOk = [input.decidedAt, input.windowMs, input.now].every((value) => Number.isFinite(value) && value >= 0);
  if (!isId(input.id) || !isId(input.decisionId) || !isId(input.appellantId) || !actorOk || !timesOk) {
    return { ok: false, refusal: 'invalid_input' };
  }
  // An appeal dated before the decision is a clock or input fault, not an open window.
  if (input.now < input.decidedAt || input.now - input.decidedAt > input.windowMs) return { ok: false, refusal: 'window_closed' };
  return {
    ok: true,
    appeal: {
      schemaVersion: APPEAL_SCHEMA_VERSION,
      id: input.id,
      decisionId: input.decisionId,
      appellantId: input.appellantId,
      originalActorId: input.originalActorId,
      state: 'submitted',
      submittedAt: input.now,
      reviewerId: null,
      resolvedAt: null,
      reasonCode: null,
    },
  };
}

function reviewerRefusal(appeal: Appeal, reviewerId: unknown): AppealRefusal | null {
  if (!isId(reviewerId)) return 'invalid_actor';
  if (reviewerId === appeal.appellantId) return 'reviewer_is_appellant';
  if (appeal.originalActorId !== null && reviewerId === appeal.originalActorId) return 'reviewer_is_original_actor';
  return null;
}

function applied(appeal: Appeal, next: Appeal, event: AppealEvent, actorId: string): AppealTransition {
  return {
    ok: true,
    appeal: next,
    audit: {
      schemaVersion: APPEAL_SCHEMA_VERSION,
      appealId: appeal.id,
      decisionId: appeal.decisionId,
      actorId,
      action: event.type,
      fromState: appeal.state,
      toState: next.state,
      reasonCode: next.reasonCode,
      at: event.at,
    },
  };
}

/** Applies one event. The input appeal is never mutated. */
export function transitionAppeal(appeal: Appeal, event: AppealEvent): AppealTransition {
  if (FINAL_APPEAL_STATES.includes(appeal.state)) return { ok: false, refusal: 'already_final' };
  if (!Number.isFinite(event.at) || event.at < appeal.submittedAt) return { ok: false, refusal: 'invalid_time' };

  switch (event.type) {
    case 'assign': {
      if (appeal.state !== 'submitted') return { ok: false, refusal: 'invalid_transition' };
      const refusal = reviewerRefusal(appeal, event.reviewerId);
      if (refusal) return { ok: false, refusal };
      return applied(appeal, { ...appeal, state: 'under_review', reviewerId: event.reviewerId }, event, event.reviewerId);
    }
    case 'decide': {
      if (appeal.state !== 'under_review') return { ok: false, refusal: 'invalid_transition' };
      const refusal = reviewerRefusal(appeal, event.reviewerId);
      if (refusal) return { ok: false, refusal };
      if (event.reviewerId !== appeal.reviewerId) return { ok: false, refusal: 'not_assigned_reviewer' };
      if (typeof event.reasonCode !== 'string' || !REASON_CODE.test(event.reasonCode)) return { ok: false, refusal: 'invalid_reason_code' };
      if (!['upheld', 'overturned', 'partially_overturned'].includes(event.outcome)) return { ok: false, refusal: 'invalid_transition' };
      return applied(
        appeal,
        { ...appeal, state: event.outcome, resolvedAt: event.at, reasonCode: event.reasonCode },
        event,
        event.reviewerId,
      );
    }
    case 'withdraw': {
      if (!isId(event.actorId)) return { ok: false, refusal: 'invalid_actor' };
      if (event.actorId !== appeal.appellantId) return { ok: false, refusal: 'not_appellant' };
      return applied(appeal, { ...appeal, state: 'withdrawn', resolvedAt: event.at, reasonCode: 'withdrawn_by_appellant' }, event, event.actorId);
    }
    default:
      return { ok: false, refusal: 'invalid_transition' };
  }
}
