// server/tests/age-assurance-policy.test.ts
// The age policy of Bridge (owner, 2026-12-27): 13 and over, stricter where an installation
// says so; teens get protective defaults and no unsolicited contact from adults or from people
// whose age is not known; a self-declaration is never treated as verified age.

const findBlock = jest.fn();
const findFriendship = jest.fn();
const findConversationByParticipants = jest.fn();
const findById = jest.fn();

jest.mock('../db/repositories', () => ({
  Social: { findBlock, findFriendship },
  Dms: { findConversationByParticipants },
  Users: { findById },
}));

import {
  adultAge, ageBand, assuranceOf, declare, mayStartContact, minimumAge, TEEN_DEFAULTS,
} from '../lib/ageAssurance';
import { evaluateDmAccess } from '../lib/dmAccessPolicy';

const NOW = new Date(Date.UTC(2026, 11, 27, 12));
const teen = { adultOn: '2030-05-01', ageAssurance: 'self_declared' };
const adult = { adultOn: null, ageAssurance: 'self_declared' };
const undeclared = {};

describe('minimum and adult age', () => {
  it('starts at 13 and 18 and can only be made stricter', () => {
    expect(minimumAge({})).toBe(13);
    expect(minimumAge({ BRIDGE_MIN_AGE: '16' })).toBe(16);
    expect(minimumAge({ BRIDGE_MIN_AGE: '10' })).toBe(13);
    expect(minimumAge({ BRIDGE_MIN_AGE: 'zero' })).toBe(13);
    expect(minimumAge({ BRIDGE_MIN_AGE: '40' })).toBe(18);
    expect(adultAge({})).toBe(18);
    expect(adultAge({ BRIDGE_ADULT_AGE: '16' })).toBe(18);
    expect(adultAge({ BRIDGE_ADULT_AGE: '19' })).toBe(19);
  });
});

describe('declare', () => {
  it('turns a birth date into a band and keeps only the day of becoming an adult', () => {
    expect(declare('1990-01-01', NOW, {})).toEqual({ ok: true, band: 'adult', adultOn: null });
    expect(declare('2012-05-01', NOW, {})).toEqual({ ok: true, band: 'teen', adultOn: '2030-05-01' });
    const result = declare('2012-05-01', NOW, {});
    expect(JSON.stringify(result)).not.toContain('2012');
  });

  it('refuses people under the minimum age, counting the birthday itself', () => {
    expect(declare('2013-12-28', NOW, {})).toEqual({ ok: false, code: 'AGE_TOO_YOUNG' });
    expect(declare('2013-12-27', NOW, {})).toMatchObject({ ok: true, band: 'teen' });
    expect(declare('2012-01-01', NOW, { BRIDGE_MIN_AGE: '16' })).toEqual({ ok: false, code: 'AGE_TOO_YOUNG' });
  });

  it('refuses dates that are not real, in the future or impossibly old', () => {
    for (const bad of ['', 'yesterday', '2001-02-29', '2001-13-01', '2027-01-01', '1800-01-01', 19900101, null]) {
      expect(declare(bad, NOW, {})).toEqual({ ok: false, code: 'AGE_INVALID' });
    }
  });

  it('counts a 29 February birthday from 1 March in other years', () => {
    expect(declare('2008-02-29', new Date(Date.UTC(2026, 1, 28)), {})).toMatchObject({ band: 'teen', adultOn: '2026-03-01' });
    expect(declare('2008-02-29', new Date(Date.UTC(2026, 2, 1)), {})).toMatchObject({ band: 'adult' });
  });
});

describe('ageBand and assurance', () => {
  it('reads teen, adult and undeclared, and a teen becomes an adult on the day without a write', () => {
    expect(ageBand(teen, NOW)).toBe('teen');
    expect(ageBand(teen, new Date(Date.UTC(2030, 4, 1)))).toBe('adult');
    expect(ageBand(adult, NOW)).toBe('adult');
    expect(ageBand(undeclared, NOW)).toBe('undeclared');
    expect(ageBand(null, NOW)).toBe('undeclared');
  });

  it('fails towards protection when the stored day is damaged', () => {
    expect(ageBand({ adultOn: 'garbage', ageAssurance: 'self_declared' }, NOW)).toBe('teen');
  });

  it('never upgrades an unknown assurance, and a self-declaration stays a self-declaration', () => {
    expect(assuranceOf({ ageAssurance: 'self_declared' })).toBe('self_declared');
    expect(assuranceOf({ ageAssurance: 'VERIFIED' })).toBeNull();
    expect(assuranceOf({ ageAssurance: 'trust me' })).toBeNull();
    expect(ageBand({ adultOn: null, ageAssurance: 'trust me' }, NOW)).toBe('undeclared');
  });

  it('gives teens protective defaults', () => {
    expect(TEEN_DEFAULTS).toEqual({ dmPrivacy: 'friends', friendSuggestions: false });
    expect(Object.isFrozen(TEEN_DEFAULTS)).toBe(true);
  });
});

describe('mayStartContact', () => {
  it('protects teens from adults and from people whose age is not known, unless they are friends', () => {
    expect(mayStartContact(adult, teen, { friends: false }, NOW)).toBe(false);
    expect(mayStartContact(undeclared, teen, { friends: false }, NOW)).toBe(false);
    expect(mayStartContact(adult, teen, { friends: true }, NOW)).toBe(true);
    expect(mayStartContact(teen, teen, { friends: false }, NOW)).toBe(true);
  });

  it('leaves contact with adults and undeclared people to their own settings', () => {
    expect(mayStartContact(teen, adult, { friends: false }, NOW)).toBe(true);
    expect(mayStartContact(adult, undeclared, { friends: false }, NOW)).toBe(true);
  });
});

describe('DM access with the age policy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findBlock.mockResolvedValue(null);
    findFriendship.mockResolvedValue(null);
    findConversationByParticipants.mockResolvedValue(null);
  });

  const teenRecipient = { _id: 'teen', dmPrivacy: 'everyone', adultOn: '2099-01-01', ageAssurance: 'self_declared' };

  it('an adult cannot open a new conversation with a teen, even when the teen allows everyone', async () => {
    findById.mockResolvedValue({ _id: 'grown', adultOn: null, ageAssurance: 'self_declared' });
    await expect(evaluateDmAccess('grown', teenRecipient)).resolves.toEqual({ allowed: false, reason: 'age_protected' });
  });

  it('neither can an account whose age is not known', async () => {
    findById.mockResolvedValue({ _id: 'old-account' });
    await expect(evaluateDmAccess('old-account', teenRecipient)).resolves.toEqual({ allowed: false, reason: 'age_protected' });
    findById.mockResolvedValue(null);
    await expect(evaluateDmAccess('gone', teenRecipient)).resolves.toEqual({ allowed: false, reason: 'age_protected' });
  });

  it('a friend of the teen, another teen, or an existing conversation may write', async () => {
    findById.mockResolvedValue({ _id: 'other-teen', adultOn: '2099-01-01', ageAssurance: 'self_declared' });
    await expect(evaluateDmAccess('other-teen', teenRecipient)).resolves.toEqual({ allowed: true, existingConversation: false });

    findById.mockResolvedValue({ _id: 'grown', adultOn: null, ageAssurance: 'self_declared' });
    findFriendship.mockResolvedValue({ status: 'accepted' });
    await expect(evaluateDmAccess('grown', teenRecipient)).resolves.toEqual({ allowed: true, existingConversation: false });

    findFriendship.mockResolvedValue({ status: 'pending' });
    await expect(evaluateDmAccess('grown', teenRecipient)).resolves.toEqual({ allowed: false, reason: 'age_protected' });

    findConversationByParticipants.mockResolvedValue({ _id: 'dm-existing' });
    await expect(evaluateDmAccess('grown', teenRecipient)).resolves.toEqual({ allowed: true, existingConversation: true });
  });

  it('a block still wins over everything', async () => {
    findBlock.mockResolvedValueOnce({ blockerId: 'teen' });
    await expect(evaluateDmAccess('other-teen', teenRecipient)).resolves.toEqual({ allowed: false, reason: 'blocked' });
  });

  it('an adult recipient keeps the ordinary rules', async () => {
    await expect(evaluateDmAccess('anyone', { _id: 'a', dmPrivacy: 'everyone', adultOn: null, ageAssurance: 'self_declared' }))
      .resolves.toEqual({ allowed: true, existingConversation: false });
    expect(findById).not.toHaveBeenCalled();
  });
});
