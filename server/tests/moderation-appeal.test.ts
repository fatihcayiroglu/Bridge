// P10 moderation appeal state machine. TEST_PREPARED_NOT_RUN at authoring time
// (docs/p7-p10-offline/DEFERRED-VALIDATION.md). Pure functions; no storage.
import {
  APPEAL_SCHEMA_VERSION,
  FINAL_APPEAL_STATES,
  openAppeal,
  transitionAppeal,
  type Appeal,
  type AppealEvent,
} from '../lib/moderationAppeal';

const OPEN_INPUT = {
  id: 'ap-1', decisionId: 'dec-1', appellantId: 'user-1', originalActorId: 'mod-1', decidedAt: 1_000, windowMs: 500, now: 1_200,
};

function submitted(overrides: Partial<Appeal> = {}): Appeal {
  const opened = openAppeal(OPEN_INPUT);
  if (!opened.ok) throw new Error('fixture appeal must open');
  return { ...opened.appeal, ...overrides };
}

function underReview(): Appeal {
  const result = transitionAppeal(submitted(), { type: 'assign', reviewerId: 'mod-2', at: 1_300 });
  if (!result.ok) throw new Error('fixture appeal must be assignable');
  return result.appeal;
}

describe('openAppeal', () => {
  it('creates a submitted appeal inside the window, including its last instant', () => {
    expect(openAppeal(OPEN_INPUT)).toEqual({
      ok: true,
      appeal: {
        schemaVersion: APPEAL_SCHEMA_VERSION, id: 'ap-1', decisionId: 'dec-1', appellantId: 'user-1', originalActorId: 'mod-1',
        state: 'submitted', submittedAt: 1_200, reviewerId: null, resolvedAt: null, reasonCode: null,
      },
    });
    expect(openAppeal({ ...OPEN_INPUT, now: 1_500 }).ok).toBe(true);
    expect(openAppeal({ ...OPEN_INPUT, originalActorId: null }).ok).toBe(true);
  });

  it('refuses an appeal after the window or dated before the decision', () => {
    expect(openAppeal({ ...OPEN_INPUT, now: 1_501 })).toEqual({ ok: false, refusal: 'window_closed' });
    expect(openAppeal({ ...OPEN_INPUT, now: 999 })).toEqual({ ok: false, refusal: 'window_closed' });
  });

  it.each([
    { id: '' }, { id: 'a b' }, { decisionId: '' }, { appellantId: 'x'.repeat(65) }, { originalActorId: '' },
    { decidedAt: Number.NaN }, { windowMs: -1 }, { now: Number.POSITIVE_INFINITY },
  ])('rejects malformed input %p', (override) => {
    expect(openAppeal({ ...OPEN_INPUT, ...override })).toEqual({ ok: false, refusal: 'invalid_input' });
  });
});

describe('transitionAppeal: the reviewed path', () => {
  it('assign → under_review, with a content-free audit event', () => {
    const before = submitted();
    const result = transitionAppeal(before, { type: 'assign', reviewerId: 'mod-2', at: 1_300 });
    expect(result).toEqual({
      ok: true,
      appeal: { ...before, state: 'under_review', reviewerId: 'mod-2' },
      audit: {
        schemaVersion: APPEAL_SCHEMA_VERSION, appealId: 'ap-1', decisionId: 'dec-1', actorId: 'mod-2', action: 'assign',
        fromState: 'submitted', toState: 'under_review', reasonCode: null, at: 1_300,
      },
    });
    expect(before.state).toBe('submitted'); // the input is not mutated
  });

  it.each(['upheld', 'overturned', 'partially_overturned'] as const)('decide → %s records the outcome and reason code', (outcome) => {
    const result = transitionAppeal(underReview(), { type: 'decide', reviewerId: 'mod-2', outcome, reasonCode: 'policy_misapplied', at: 1_400 });
    expect(result).toMatchObject({
      ok: true,
      appeal: { state: outcome, resolvedAt: 1_400, reasonCode: 'policy_misapplied', reviewerId: 'mod-2' },
      audit: { action: 'decide', fromState: 'under_review', toState: outcome, reasonCode: 'policy_misapplied', actorId: 'mod-2' },
    });
  });
});

describe('transitionAppeal: separation of duties', () => {
  it('the original decision maker cannot take or decide the appeal', () => {
    expect(transitionAppeal(submitted(), { type: 'assign', reviewerId: 'mod-1', at: 1_300 })).toEqual({ ok: false, refusal: 'reviewer_is_original_actor' });
    const tampered = { ...underReview(), reviewerId: 'mod-1' };
    expect(transitionAppeal(tampered, { type: 'decide', reviewerId: 'mod-1', outcome: 'upheld', reasonCode: 'ok_reason', at: 1_400 }))
      .toEqual({ ok: false, refusal: 'reviewer_is_original_actor' });
  });

  it('the appellant cannot review their own appeal', () => {
    expect(transitionAppeal(submitted(), { type: 'assign', reviewerId: 'user-1', at: 1_300 })).toEqual({ ok: false, refusal: 'reviewer_is_appellant' });
  });

  it('only the assigned reviewer decides', () => {
    expect(transitionAppeal(underReview(), { type: 'decide', reviewerId: 'mod-3', outcome: 'upheld', reasonCode: 'ok_reason', at: 1_400 }))
      .toEqual({ ok: false, refusal: 'not_assigned_reviewer' });
  });

  it('an automatic decision (no original actor) may be reviewed by any non-appellant', () => {
    const appeal = submitted({ originalActorId: null });
    expect(transitionAppeal(appeal, { type: 'assign', reviewerId: 'mod-1', at: 1_300 }).ok).toBe(true);
  });
});

describe('transitionAppeal: refusals change nothing', () => {
  it('decide requires an assigned review and a well-formed reason code', () => {
    const decide: AppealEvent = { type: 'decide', reviewerId: 'mod-2', outcome: 'upheld', reasonCode: 'ok_reason', at: 1_400 };
    expect(transitionAppeal(submitted(), decide)).toEqual({ ok: false, refusal: 'invalid_transition' });
    for (const reasonCode of ['', 'x', 'Has Spaces', 'free text with alice@example.com']) {
      expect(transitionAppeal(underReview(), { ...decide, reasonCode })).toEqual({ ok: false, refusal: 'invalid_reason_code' });
    }
    const badOutcome = { ...decide, outcome: 'withdrawn' } as unknown as AppealEvent;
    expect(transitionAppeal(underReview(), badOutcome)).toEqual({ ok: false, refusal: 'invalid_transition' });
  });

  it('assign is refused once a reviewer holds the appeal', () => {
    expect(transitionAppeal(underReview(), { type: 'assign', reviewerId: 'mod-3', at: 1_400 })).toEqual({ ok: false, refusal: 'invalid_transition' });
  });

  it('rejects malformed actors, times before submission and unknown events', () => {
    expect(transitionAppeal(submitted(), { type: 'assign', reviewerId: '', at: 1_300 })).toEqual({ ok: false, refusal: 'invalid_actor' });
    expect(transitionAppeal(submitted(), { type: 'withdraw', actorId: 'a b', at: 1_300 })).toEqual({ ok: false, refusal: 'invalid_actor' });
    expect(transitionAppeal(submitted(), { type: 'assign', reviewerId: 'mod-2', at: 1_199 })).toEqual({ ok: false, refusal: 'invalid_time' });
    expect(transitionAppeal(submitted(), { type: 'assign', reviewerId: 'mod-2', at: Number.NaN })).toEqual({ ok: false, refusal: 'invalid_time' });
    const unknown = { type: 'escalate', at: 1_300 } as unknown as AppealEvent;
    expect(transitionAppeal(submitted(), unknown)).toEqual({ ok: false, refusal: 'invalid_transition' });
  });
});

describe('transitionAppeal: withdrawal and finality', () => {
  it('only the appellant withdraws, from submitted or under_review', () => {
    expect(transitionAppeal(submitted(), { type: 'withdraw', actorId: 'mod-2', at: 1_300 })).toEqual({ ok: false, refusal: 'not_appellant' });
    for (const appeal of [submitted(), underReview()]) {
      expect(transitionAppeal(appeal, { type: 'withdraw', actorId: 'user-1', at: 1_450 })).toMatchObject({
        ok: true,
        appeal: { state: 'withdrawn', resolvedAt: 1_450, reasonCode: 'withdrawn_by_appellant' },
        audit: { action: 'withdraw', actorId: 'user-1', toState: 'withdrawn' },
      });
    }
  });

  it.each([...FINAL_APPEAL_STATES])('a %s appeal accepts no further event', (state) => {
    const closed = submitted({ state, resolvedAt: 1_400, reasonCode: 'ok_reason', reviewerId: 'mod-2' });
    const events: AppealEvent[] = [
      { type: 'assign', reviewerId: 'mod-3', at: 1_500 },
      { type: 'decide', reviewerId: 'mod-2', outcome: 'overturned', reasonCode: 'ok_reason', at: 1_500 },
      { type: 'withdraw', actorId: 'user-1', at: 1_500 },
    ];
    for (const event of events) expect(transitionAppeal(closed, event)).toEqual({ ok: false, refusal: 'already_final' });
  });
});
