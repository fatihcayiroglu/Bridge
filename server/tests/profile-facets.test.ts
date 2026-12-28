// One account, several faces (D10-22-05…10): what a facet may hold, who may see what, and what a pseudonym hides.
import {
  allows, FacetError, normalizeFacet, normalizeFacets, normalizeFieldAudience, publicOnly, shownTo, storedFacets,
} from '../lib/profileFacets';
import { sanitizeUser } from '../lib/userUtils';

const base = (extra: Record<string, unknown> = {}) => sanitizeUser({
  _id: 'u1', username: 'ada', displayName: 'Ada', bio: 'main bio', website: 'https://ada.example', location: 'Izmir', pronouns: 'she/her', ...extra,
});
const code = (run: () => unknown) => { try { run(); } catch (e) { return e instanceof FacetError ? [e.code, e.field] : String(e); } return null; };

describe('facets', () => {
  it('keep plain words within their limits, and only http(s) links without a password', () => {
    const f = normalizeFacet('professional', {
      name: ' Ada L. ', headline: 'Engineer\u202E', bio: 'x', audience: 'communities',
      links: [{ label: 'Site', url: 'https://ada.example/cv' }], fields: [{ label: 'Role', value: 'Lead' }],
    });
    expect(f).toEqual({ name: 'Ada L.', headline: 'Engineer', bio: 'x', audience: 'communities', links: [{ label: 'Site', url: 'https://ada.example/cv' }], fields: [{ label: 'Role', value: 'Lead' }] });
    expect(code(() => normalizeFacet('gaming', { name: 'x'.repeat(33) }))).toEqual(['FACET_TOO_LONG', 'gaming.name']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', links: [{ label: 'a', url: 'javascript:alert(1)' }] }))).toEqual(['INVALID_LINK', 'gaming.links.0.url']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', links: [{ label: 'a', url: 'https://u:p@x.example' }] }))).toEqual(['INVALID_LINK', 'gaming.links.0.url']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', links: [{ url: 'not a url' }] }))).toEqual(['INVALID_LINK', 'gaming.links.0.url']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', fields: [{ label: 'a', value: 'b' }, 1] }))).toEqual(['INVALID_FACET', 'gaming.fields.1']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', fields: [{ label: 'a', value: '' }] }))).toEqual(['INVALID_FACET', 'gaming.fields.0']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', fields: 'a' }))).toEqual(['INVALID_FACET', 'gaming.fields']);
    expect(code(() => normalizeFacet('gaming', { name: 'x', links: Array(4).fill({ label: 'a', url: 'https://a.example' }) }))).toEqual(['FACET_TOO_MANY', 'gaming.links']);
    expect(code(() => normalizeFacet('gaming', { name: 5 }))).toEqual(['INVALID_FACET', 'gaming.name']);
    expect(code(() => normalizeFacet('gaming', {}))).toEqual(['FACET_EMPTY', 'gaming']);
    expect(code(() => normalizeFacet('gaming', []))).toEqual(['INVALID_FACET', 'gaming']);
    expect(normalizeFacet('creator', { bio: 'hi', audience: 'nonsense' }).audience).toBe('everyone');
  });

  it('a pseudonym needs a name and is never given an audience of its own', () => {
    expect(code(() => normalizeFacet('pseudonym', { bio: 'x' }))).toEqual(['PSEUDONYM_NEEDS_NAME', 'pseudonym.name']);
    expect(normalizeFacet('pseudonym', { name: 'Fox', audience: 'everyone' }).audience).toBe('nobody');
  });

  it('are all sent at once; an unknown kind is refused, null removes one, and what is kept is read back safely', () => {
    expect(Object.keys(normalizeFacets({ gaming: { name: 'G' }, creator: null }))).toEqual(['gaming']);
    expect(code(() => normalizeFacets({ secret: { name: 'x' } }))).toEqual(['INVALID_FACET', 'secret']);
    expect(code(() => normalizeFacets(null))).toEqual(['INVALID_FACET', undefined]);
    expect(storedFacets({ gaming: { name: 'G' }, creator: { name: 'x'.repeat(99) }, other: 1 })).toEqual({ gaming: expect.objectContaining({ name: 'G' }) });
    expect(storedFacets(null)).toEqual({});
  });
});

describe('who may see a field', () => {
  it('reads an audience strictly when it is sent and safely when it is read back', () => {
    expect(normalizeFieldAudience({ bio: 'friends' })).toEqual({ bio: 'friends', website: 'everyone', location: 'everyone', pronouns: 'everyone' });
    expect(code(() => normalizeFieldAudience({ bio: 'some' }))).toEqual(['INVALID_AUDIENCE', 'bio']);
    expect(code(() => normalizeFieldAudience({ email: 'friends' }))).toEqual(['INVALID_AUDIENCE', 'email']);
    expect(code(() => normalizeFieldAudience([]))).toEqual(['INVALID_AUDIENCE', undefined]);
    // A value that is not an audience any more is read as the narrowest.
    expect(normalizeFieldAudience({ bio: 'some' }, false).bio).toBe('nobody');
    expect(normalizeFieldAudience(null, false).location).toBe('everyone');
  });

  it.each([
    ['everyone', [true, true, true, true]], ['communities', [true, true, true, false]],
    ['friends', [true, true, false, false]], ['nobody', [true, false, false, false]],
  ] as const)('%s', (audience, expected) => {
    expect((['self', 'friend', 'community', 'stranger'] as const).map((r) => allows(audience, r))).toEqual(expected);
  });

  it('lists of people carry only what everyone may see', () => {
    const shown = base({ profileAudience: { bio: 'friends', location: 'nobody' } });
    expect([shown.bio, shown.location, shown.website]).toEqual(['', '', 'https://ada.example']);
    expect(publicOnly({ bio: 'b' }, null).bio).toBe('b');
  });
});

describe('the profile one viewer sees', () => {
  const stored = {
    profileAudience: { bio: 'friends', location: 'communities' },
    facets: { professional: { name: 'Ada Lovelace', headline: 'Engineer', audience: 'communities' }, gaming: { name: 'adagames', audience: 'everyone' }, pseudonym: { name: 'Fox', bio: 'quiet one' } },
  };
  const full = () => base();

  it('a stranger sees the public fields and the public faces; never the pseudonym', () => {
    const s = shownTo(full(), stored, 'stranger', null);
    expect([s.profile.bio, s.profile.location, s.profile.website]).toEqual(['', '', 'https://ada.example']);
    expect(s.facets.map((f) => f.kind)).toEqual(['gaming']);
    expect(s.pseudonym).toBe(false);
  });

  it('someone of a shared community sees more, with the face put forward there first', () => {
    const s = shownTo(full(), stored, 'community', 'gaming');
    expect([s.profile.bio, s.profile.location]).toEqual(['', 'Izmir']);
    expect(s.facets.map((f) => f.kind)).toEqual(['gaming', 'professional']);
  });

  it('a friend sees the bio too', () => {
    expect(shownTo(full(), stored, 'friend', null).profile.bio).toBe('main bio');
  });

  it('where the pseudonym was chosen, only it is shown; the user name is the account', () => {
    const s = shownTo(full(), stored, 'friend', 'pseudonym');
    expect(s.pseudonym).toBe(true);
    expect([s.profile.displayName, s.profile.bio, s.profile.website, s.profile.location, s.profile.username]).toEqual(['Fox', 'quiet one', '', '', 'ada']);
    expect(s.facets.map((f) => f.kind)).toEqual(['pseudonym']);
  });

  it('a pseudonym chosen but since removed shows the ordinary profile', () => {
    expect(shownTo(full(), { facets: {} }, 'community', 'pseudonym').pseudonym).toBe(false);
  });

  it('the person sees everything, the pseudonym last', () => {
    const s = shownTo(full(), stored, 'self', null);
    expect(s.profile.bio).toBe('main bio');
    expect(s.facets.map((f) => f.kind)).toEqual(['professional', 'gaming', 'pseudonym']);
  });
});
