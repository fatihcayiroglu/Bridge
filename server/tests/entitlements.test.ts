// P10-05 / X-P10-F: provider-neutral entitlements with explicit issuer authority.
// Pure module: no database, no network, no payment provider and no value transfer.
// TEST_PREPARED_NOT_RUN when written (shell classifier outage, 2026-12-20).
import {
  EntitlementError,
  MAX_ENTITLEMENT_RECORDS,
  MAX_ISSUER_CAPABILITIES,
  _resetEntitlementIssuers_TEST_ONLY,
  entitlementIssuers,
  evaluateEntitlement,
  getEntitlementIssuer,
  grantedCapabilities,
  hasEntitlement,
  issueEntitlement,
  registerEntitlementIssuer,
  revokeEntitlement,
  type Entitlement,
  type EntitlementErrorCode,
  type EntitlementIssuer,
  type EntitlementRequest,
  type IssueEntitlementInput,
} from '../lib/entitlements';

const NOW = 1_700_000_000_000;
const SUBJECT = 'user-1';
const OTHER_SUBJECT = 'user-2';
const PUBLISH = 'creator.publish';
const FEATURED = 'creator.featured';
const LEGACY = 'creator.legacy';

const ISSUER: EntitlementIssuer = { id: 'studio-grants', authority: [PUBLISH, FEATURED, LEGACY] };

function baseInput(overrides: Partial<IssueEntitlementInput> = {}): IssueEntitlementInput {
  return { id: 'grant-1', subjectId: SUBJECT, capability: PUBLISH, issuerId: ISSUER.id, issuedAt: NOW, ...overrides };
}

function request(overrides: Partial<EntitlementRequest> = {}): EntitlementRequest {
  return { subjectId: SUBJECT, capability: PUBLISH, now: NOW + 10, ...overrides };
}

function expectCode(fn: () => unknown, code: EntitlementErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EntitlementError);
  expect(caught instanceof EntitlementError ? caught.code : null).toBe(code);
}

beforeEach(() => {
  _resetEntitlementIssuers_TEST_ONLY();
  registerEntitlementIssuer(ISSUER);
});

afterEach(() => {
  _resetEntitlementIssuers_TEST_ONLY();
});

describe('entitlement issuer authority', () => {
  it('registers an issuer explicitly and lists it', () => {
    expect(entitlementIssuers()).toEqual(['studio-grants']);
    const issuer = getEntitlementIssuer('studio-grants');
    expect(issuer).toEqual({ id: 'studio-grants', authority: [PUBLISH, FEATURED, LEGACY] });
    expect(Object.isFrozen(issuer)).toBe(true);
    expect(Object.isFrozen(issuer?.authority)).toBe(true);
    expect(getEntitlementIssuer('not-registered')).toBeUndefined();
  });

  it('has nothing registered by default', () => {
    _resetEntitlementIssuers_TEST_ONLY();
    expect(entitlementIssuers()).toEqual([]);
    expect(getEntitlementIssuer('studio-grants')).toBeUndefined();
  });

  it('keeps its own frozen copy of the authority list', () => {
    _resetEntitlementIssuers_TEST_ONLY();
    const authority = [PUBLISH];
    registerEntitlementIssuer({ id: 'copy-check', authority });
    authority.push(FEATURED);
    expect(getEntitlementIssuer('copy-check')?.authority).toEqual([PUBLISH]);
  });

  it('refuses non-object issuers', () => {
    for (const bad of [null, undefined, 'studio', [], 42]) {
      expectCode(() => registerEntitlementIssuer(bad as unknown as EntitlementIssuer), 'invalid_issuer');
    }
  });

  it.each(['ab', 'Upper-Case', 'has space', '-leading', '1numeric', ''])('refuses issuer id %p', (id) => {
    expectCode(() => registerEntitlementIssuer({ id, authority: [PUBLISH] }), 'invalid_issuer');
  });

  it('refuses a non-string issuer id', () => {
    expectCode(() => registerEntitlementIssuer({ id: 123 as unknown as string, authority: [PUBLISH] }), 'invalid_issuer');
  });

  it('refuses duplicate issuer registration', () => {
    expectCode(() => registerEntitlementIssuer({ id: 'studio-grants', authority: [PUBLISH] }), 'invalid_issuer');
  });

  it('refuses empty, oversized or non-array authority lists', () => {
    const tooMany = Array.from({ length: MAX_ISSUER_CAPABILITIES + 1 }, (_unused, index) => `cap.${index}`);
    const cases: unknown[] = [undefined, 'creator.publish', [], tooMany];
    for (const authority of cases) {
      expectCode(() => registerEntitlementIssuer({ id: 'authority-check', authority: authority as string[] }), 'invalid_issuer');
    }
  });

  it('accepts exactly the maximum number of capabilities', () => {
    const max = Array.from({ length: MAX_ISSUER_CAPABILITIES }, (_unused, index) => `cap.${index}`);
    registerEntitlementIssuer({ id: 'authority-max', authority: max });
    expect(getEntitlementIssuer('authority-max')?.authority).toHaveLength(MAX_ISSUER_CAPABILITIES);
  });

  it('refuses invalid or duplicate capabilities in the authority', () => {
    for (const authority of [['Creator'], ['x'], [42], ['creator publish']]) {
      expectCode(() => registerEntitlementIssuer({ id: 'cap-check', authority: authority as string[] }), 'invalid_issuer');
    }
    expectCode(() => registerEntitlementIssuer({ id: 'cap-check', authority: [PUBLISH, PUBLISH] }), 'invalid_issuer');
  });
});

describe('issueEntitlement', () => {
  it('issues a frozen grant with only the declared fields', () => {
    const grant = issueEntitlement(baseInput());
    expect(grant).toEqual({
      id: 'grant-1',
      subjectId: SUBJECT,
      capability: PUBLISH,
      issuerId: ISSUER.id,
      issuedAt: NOW,
      notBefore: NOW,
      expiresAt: null,
      revokedAt: null,
    });
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.keys(grant).sort()).toEqual([
      'capability',
      'expiresAt',
      'id',
      'issuedAt',
      'issuerId',
      'notBefore',
      'revokedAt',
      'subjectId',
    ]);
  });

  it('keeps an explicit notBefore and expiresAt, and treats null expiresAt as no expiry', () => {
    const timed = issueEntitlement(baseInput({ notBefore: NOW + 100, expiresAt: NOW + 500 }));
    expect(timed).toMatchObject({ notBefore: NOW + 100, expiresAt: NOW + 500 });
    const open = issueEntitlement(baseInput({ id: 'grant-open', expiresAt: null }));
    expect(open.expiresAt).toBeNull();
  });

  const BAD_INPUTS: Array<[string, unknown]> = [
    ['null input', null],
    ['array input', []],
    ['invalid id', baseInput({ id: '' })],
    ['id with a space', baseInput({ id: 'grant 1' })],
    ['non-string id', { ...baseInput(), id: 7 }],
    ['invalid subject', baseInput({ subjectId: 'has space' })],
    ['oversized subject', baseInput({ subjectId: 'a'.repeat(129) })],
    ['invalid capability', baseInput({ capability: 'Creator' })],
    ['invalid issuer id', baseInput({ issuerId: 'NOT-VALID' })],
    ['non-string issuer id', { ...baseInput(), issuerId: 9 }],
    ['zero issuedAt', baseInput({ issuedAt: 0 })],
    ['fractional issuedAt', baseInput({ issuedAt: 1.5 })],
    ['string issuedAt', { ...baseInput(), issuedAt: '123' }],
    ['notBefore before issuedAt', baseInput({ notBefore: NOW - 1 })],
    ['invalid notBefore', baseInput({ notBefore: 0 })],
    ['string notBefore', { ...baseInput(), notBefore: 'soon' }],
    ['expiresAt equal to notBefore', baseInput({ expiresAt: NOW })],
    ['expiresAt before notBefore', baseInput({ notBefore: NOW + 1000, expiresAt: NOW + 500 })],
    ['expiresAt zero', baseInput({ expiresAt: 0 })],
    ['string expiresAt', { ...baseInput(), expiresAt: 'later' }],
  ];

  it.each(BAD_INPUTS)('refuses %s', (_label, input) => {
    expectCode(() => issueEntitlement(input as IssueEntitlementInput), 'invalid_input');
  });

  it('refuses an issuer that is not registered', () => {
    _resetEntitlementIssuers_TEST_ONLY();
    expectCode(() => issueEntitlement(baseInput()), 'unknown_issuer');
  });

  it('refuses a capability outside the issuer authority', () => {
    expectCode(() => issueEntitlement(baseInput({ capability: 'moderation.override' })), 'issuer_not_authorized');
  });
});

describe('evaluateEntitlement', () => {
  it('grants inside [notBefore, expiresAt)', () => {
    const grant = issueEntitlement(baseInput({ notBefore: NOW + 10, expiresAt: NOW + 100 }));
    expect(evaluateEntitlement(grant, request({ now: NOW + 10 }))).toEqual({ entitled: true, reason: 'granted' });
    expect(evaluateEntitlement(grant, request({ now: NOW + 99 }))).toEqual({ entitled: true, reason: 'granted' });
  });

  it('grants a record without expiry at any later time', () => {
    const grant = issueEntitlement(baseInput());
    expect(evaluateEntitlement(grant, request({ now: NOW }))).toEqual({ entitled: true, reason: 'granted' });
    expect(evaluateEntitlement(grant, request({ now: NOW + 10_000_000_000 }))).toEqual({ entitled: true, reason: 'granted' });
  });

  it('refuses before notBefore', () => {
    const grant = issueEntitlement(baseInput({ notBefore: NOW + 10 }));
    expect(evaluateEntitlement(grant, request({ now: NOW + 9 }))).toEqual({ entitled: false, reason: 'not_yet_valid' });
  });

  it('refuses at exactly expiresAt and after', () => {
    const grant = issueEntitlement(baseInput({ expiresAt: NOW + 100 }));
    expect(evaluateEntitlement(grant, request({ now: NOW + 100 }))).toEqual({ entitled: false, reason: 'expired' });
    expect(evaluateEntitlement(grant, request({ now: NOW + 101 }))).toEqual({ entitled: false, reason: 'expired' });
  });

  it('refuses a revoked record at every time, even after expiry', () => {
    const grant = issueEntitlement(baseInput({ expiresAt: NOW + 50 }));
    const revoked = revokeEntitlement(grant, NOW + 5);
    expect(evaluateEntitlement(revoked, request({ now: NOW }))).toEqual({ entitled: false, reason: 'revoked' });
    expect(evaluateEntitlement(revoked, request({ now: NOW + 4 }))).toEqual({ entitled: false, reason: 'revoked' });
    expect(evaluateEntitlement(revoked, request({ now: NOW + 500 }))).toEqual({ entitled: false, reason: 'revoked' });
  });

  it('refuses another subject', () => {
    const grant = issueEntitlement(baseInput());
    expect(evaluateEntitlement(grant, request({ subjectId: OTHER_SUBJECT }))).toEqual({
      entitled: false,
      reason: 'subject_mismatch',
    });
  });

  it('refuses another capability', () => {
    const grant = issueEntitlement(baseInput());
    expect(evaluateEntitlement(grant, request({ capability: FEATURED }))).toEqual({ entitled: false, reason: 'capability_mismatch' });
  });

  it('refuses when the issuer is no longer registered', () => {
    const grant = issueEntitlement(baseInput());
    _resetEntitlementIssuers_TEST_ONLY();
    expect(evaluateEntitlement(grant, request())).toEqual({ entitled: false, reason: 'unknown_issuer' });
  });

  it('refuses when the issuer authority no longer covers the record capability', () => {
    const grant = issueEntitlement(baseInput({ capability: FEATURED }));
    _resetEntitlementIssuers_TEST_ONLY();
    registerEntitlementIssuer({ id: ISSUER.id, authority: [PUBLISH] });
    expect(evaluateEntitlement(grant, request({ capability: FEATURED }))).toEqual({
      entitled: false,
      reason: 'issuer_not_authorized',
    });
  });

  const BAD_REQUESTS: Array<[string, unknown]> = [
    ['null request', null],
    ['array request', []],
    ['missing now', { subjectId: SUBJECT, capability: PUBLISH }],
    ['zero now', { subjectId: SUBJECT, capability: PUBLISH, now: 0 }],
    ['invalid subject', { subjectId: 'has space', capability: PUBLISH, now: NOW }],
    ['invalid capability', { subjectId: SUBJECT, capability: 'Bad', now: NOW }],
  ];

  it.each(BAD_REQUESTS)('refuses an invalid request (%s)', (_label, badRequest) => {
    const grant = issueEntitlement(baseInput());
    expect(evaluateEntitlement(grant, badRequest as EntitlementRequest)).toEqual({
      entitled: false,
      reason: 'invalid_request',
    });
  });

  const RECORD_CASES: Array<[string, (grant: Entitlement) => unknown]> = [
    ['null record', () => null],
    ['array record', () => []],
    ['string record', () => 'grant'],
    ['empty object', () => ({})],
    ['invalid id', (grant) => ({ ...grant, id: 'bad id' })],
    ['invalid subject', (grant) => ({ ...grant, subjectId: '' })],
    ['invalid capability', (grant) => ({ ...grant, capability: 'Creator' })],
    ['invalid issuer id', (grant) => ({ ...grant, issuerId: 'NOT VALID' })],
    ['zero issuedAt', (grant) => ({ ...grant, issuedAt: 0 })],
    ['notBefore before issuedAt', (grant) => ({ ...grant, notBefore: grant.issuedAt - 1 })],
    ['missing notBefore', (grant) => ({ ...grant, notBefore: undefined })],
    ['expiresAt zero', (grant) => ({ ...grant, expiresAt: 0 })],
    ['expiresAt not after notBefore', (grant) => ({ ...grant, expiresAt: grant.notBefore })],
    ['expiresAt string', (grant) => ({ ...grant, expiresAt: 'never' })],
    ['missing expiresAt', (grant) => ({ ...grant, expiresAt: undefined })],
    ['revokedAt before issuedAt', (grant) => ({ ...grant, revokedAt: grant.issuedAt - 1 })],
    ['revokedAt string', (grant) => ({ ...grant, revokedAt: 'then' })],
    ['missing revokedAt', (grant) => ({ ...grant, revokedAt: undefined })],
  ];

  it.each(RECORD_CASES)('refuses a malformed record (%s)', (_label, makeRecord) => {
    const grant = issueEntitlement(baseInput());
    expect(evaluateEntitlement(makeRecord(grant), request())).toEqual({ entitled: false, reason: 'invalid_record' });
  });
});

describe('revokeEntitlement', () => {
  it('returns a new frozen record and leaves the original untouched', () => {
    const grant = issueEntitlement(baseInput());
    const revoked = revokeEntitlement(grant, NOW + 50);
    expect(revoked).not.toBe(grant);
    expect(Object.isFrozen(revoked)).toBe(true);
    expect(revoked.revokedAt).toBe(NOW + 50);
    expect(grant.revokedAt).toBeNull();
    expect(evaluateEntitlement(grant, request({ now: NOW + 60 }))).toEqual({ entitled: true, reason: 'granted' });
    expect(evaluateEntitlement(revoked, request({ now: NOW + 60 }))).toEqual({ entitled: false, reason: 'revoked' });
  });

  it('allows revocation at issuedAt itself', () => {
    const grant = issueEntitlement(baseInput());
    expect(revokeEntitlement(grant, NOW).revokedAt).toBe(NOW);
  });

  it('refuses a second revocation', () => {
    const revoked = revokeEntitlement(issueEntitlement(baseInput()), NOW + 5);
    expectCode(() => revokeEntitlement(revoked, NOW + 6), 'already_revoked');
  });

  it('refuses invalid records and revocation times', () => {
    const grant = issueEntitlement(baseInput());
    expectCode(() => revokeEntitlement({} as unknown as Entitlement, NOW), 'invalid_input');
    expectCode(() => revokeEntitlement(grant, 0), 'invalid_input');
    expectCode(() => revokeEntitlement(grant, 1.5), 'invalid_input');
    expectCode(() => revokeEntitlement(grant, NOW - 1), 'invalid_input');
  });
});

describe('hasEntitlement', () => {
  it('is true when any record in the list grants the request', () => {
    const expired = issueEntitlement(baseInput({ id: 'grant-old', expiresAt: NOW + 5 }));
    const revoked = revokeEntitlement(issueEntitlement(baseInput({ id: 'grant-revoked', capability: FEATURED })), NOW);
    const valid = issueEntitlement(baseInput({ id: 'grant-new' }));
    expect(hasEntitlement([expired, revoked, valid], request({ now: NOW + 10 }))).toBe(true);
    expect(hasEntitlement(new Array<Entitlement>(MAX_ENTITLEMENT_RECORDS).fill(valid), request({ now: NOW + 10 }))).toBe(true);
  });

  it('is false when nothing grants or the list is empty', () => {
    const expired = issueEntitlement(baseInput({ expiresAt: NOW + 5 }));
    expect(hasEntitlement([expired], request({ now: NOW + 10 }))).toBe(false);
    expect(hasEntitlement([], request())).toBe(false);
  });

  it('ignores invalid records without throwing', () => {
    expect(hasEntitlement([null, 42, 'grant', []], request())).toBe(false);
  });

  it('fails closed on non-list, oversized or invalid requests', () => {
    const grant = issueEntitlement(baseInput());
    expect(hasEntitlement(null, request())).toBe(false);
    expect(hasEntitlement(grant, request())).toBe(false);
    expect(hasEntitlement(new Array<Entitlement>(MAX_ENTITLEMENT_RECORDS + 1).fill(grant), request())).toBe(false);
    expect(hasEntitlement([grant], null as unknown as EntitlementRequest)).toBe(false);
    expect(hasEntitlement([grant], request({ now: 0 }))).toBe(false);
    expect(hasEntitlement([grant], request({ subjectId: 'has space' }))).toBe(false);
    expect(hasEntitlement([grant], request({ capability: 'Bad' }))).toBe(false);
  });
});

describe('grantedCapabilities', () => {
  it('lists the sorted unique capabilities granted to the subject at that time', () => {
    const publish = issueEntitlement(baseInput({ id: 'grant-publish' }));
    const publishAgain = issueEntitlement(baseInput({ id: 'grant-publish-2' }));
    const featured = issueEntitlement(baseInput({ id: 'grant-featured', capability: FEATURED }));
    const otherSubject = issueEntitlement(baseInput({ id: 'grant-other', subjectId: OTHER_SUBJECT }));
    const expired = issueEntitlement(baseInput({ id: 'grant-expired', capability: LEGACY, expiresAt: NOW + 5 }));
    const revoked = revokeEntitlement(issueEntitlement(baseInput({ id: 'grant-revoked', capability: LEGACY })), NOW);
    expect(grantedCapabilities([null, publish, publishAgain, otherSubject, expired, revoked, [], featured], SUBJECT, NOW + 10)).toEqual([
      FEATURED,
      PUBLISH,
    ]);
  });

  it('fails closed on invalid input', () => {
    const grant = issueEntitlement(baseInput());
    expect(grantedCapabilities(null, SUBJECT, NOW)).toEqual([]);
    expect(grantedCapabilities(grant, SUBJECT, NOW)).toEqual([]);
    expect(grantedCapabilities(new Array<Entitlement>(MAX_ENTITLEMENT_RECORDS + 1).fill(grant), SUBJECT, NOW)).toEqual([]);
    expect(grantedCapabilities([grant], 'has space', NOW)).toEqual([]);
    expect(grantedCapabilities([grant], SUBJECT, 0)).toEqual([]);
  });
});
