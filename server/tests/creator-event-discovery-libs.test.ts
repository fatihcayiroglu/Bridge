// Who may be listed as a creator and what is shown of them (lib/creatorDiscovery.ts), and how an event found across
// communities is given (lib/eventDiscovery.ts). The routes are run on real PostgreSQL in
// pg-integration/discover-events-creators.pgtest.ts.
import {
  CREATORS_PAGE_DEFAULT, CREATORS_PAGE_MAX, QUERY_MAX, cardOf, cursorOf, cursorText, matches, mayBeListed, pageSizeOf,
  publicCreatorFacet, queryOf, type CreatorRow,
} from '../lib/creatorDiscovery';
import { DISCOVER_EVENTS_DEFAULT, DISCOVER_EVENTS_MAX, discoveredEvent, eventsLimitOf } from '../lib/eventDiscovery';

const facet = (audience = 'everyone', extra: Record<string, unknown> = {}) =>
  ({ creator: { name: 'Studio', headline: 'Pixel art', bio: 'I draw.', links: [{ label: 'Shop', url: 'https://example.org/' }], fields: [{ label: 'Tools', value: 'Aseprite' }], audience, ...extra } });
const row = (over: Partial<CreatorRow> = {}): CreatorRow => ({ _id: 'u1', username: 'ada', displayName: 'Ada', facets: facet(), creatorListedAt: '1700', ...over });

describe('creator listing', () => {
  test('needs a creator facet that everyone may see', () => {
    expect(publicCreatorFacet({ facets: null })).toEqual({ ok: false, why: 'NO_CREATOR_FACET' });
    expect(publicCreatorFacet({ facets: { gaming: { name: 'x', audience: 'everyone' } } })).toEqual({ ok: false, why: 'NO_CREATOR_FACET' });
    expect(publicCreatorFacet({ facets: facet('communities') })).toEqual({ ok: false, why: 'CREATOR_FACET_NOT_PUBLIC' });
    // A stored facet that is no longer valid is not shown at all.
    expect(publicCreatorFacet({ facets: facet('everyone', { name: 'x'.repeat(500) }) })).toEqual({ ok: false, why: 'NO_CREATOR_FACET' });
    expect(publicCreatorFacet({ facets: facet() }).ok).toBe(true);
  });

  test('a hold comes first, then a teen, then the facet; an adult or an undeclared age may be listed', () => {
    const now = new Date('2026-12-28T12:00:00Z');
    expect(mayBeListed(row({ creatorHeldAt: 5, facets: null }), now)).toEqual({ ok: false, why: 'HELD' });
    expect(mayBeListed(row({ adultOn: '2027-06-01', ageAssurance: 'self_declared' }), now)).toEqual({ ok: false, why: 'TEEN' });
    expect(mayBeListed(row({ adultOn: 'damaged', ageAssurance: 'self_declared' }), now)).toEqual({ ok: false, why: 'TEEN' });
    expect(mayBeListed(row({ adultOn: '2026-12-01', ageAssurance: 'self_declared' }), now).ok).toBe(true);
    expect(mayBeListed(row(), now).ok).toBe(true);
    expect(mayBeListed(row({ facets: facet('friends') }), now)).toEqual({ ok: false, why: 'CREATOR_FACET_NOT_PUBLIC' });
  });

  test('a card holds the creator facet without its audience, the name and picture, and nothing else', () => {
    const r = row({ avatarUrl: '/a.png', avatarColor: '#123456', displayName: '' });
    const ok = mayBeListed(r);
    if (!ok.ok) throw new Error('should be listed');
    const card = cardOf(r, ok.facet, [{ _id: 's', name: 'Club', iconUrl: null, memberCount: 3 }]);
    expect(card).toEqual({
      id: 'u1', username: 'ada', displayName: 'ada', avatarUrl: '/a.png', avatarColor: '#123456', listedAt: 1700,
      creator: { name: 'Studio', headline: 'Pixel art', bio: 'I draw.', links: [{ label: 'Shop', url: 'https://example.org/' }], fields: [{ label: 'Tools', value: 'Aseprite' }] },
      communities: [{ _id: 's', name: 'Club', iconUrl: null, memberCount: 3 }],
    });
    expect(cardOf(row({ avatarUrl: '', creatorListedAt: null }), ok.facet, [])).toMatchObject({ avatarUrl: null, avatarColor: null, listedAt: 0, displayName: 'Ada' });
  });

  test('a search matches the names and the words of the facet, without case', () => {
    const ok = mayBeListed(row());
    if (!ok.ok) throw new Error('should be listed');
    const card = cardOf(row(), ok.facet, []);
    for (const q of ['', 'ada', 'studio', 'pixel', 'draw', 'aseprite', 'tools']) expect(matches(card, q)).toBe(true);
    expect(matches(card, 'shop')).toBe(false);
    expect(queryOf('  PiXel\u0000\u200B ')).toBe('pixel');
    expect(queryOf(42)).toBe('');
    expect(queryOf('x'.repeat(200))).toHaveLength(QUERY_MAX);
  });

  test('page sizes and cursors are read strictly', () => {
    expect(pageSizeOf(undefined)).toBe(CREATORS_PAGE_DEFAULT);
    expect(pageSizeOf('5')).toBe(5);
    expect(pageSizeOf('9999')).toBe(CREATORS_PAGE_MAX);
    for (const bad of ['0', '-1', '1.5', 'x', ['1'], '12345']) expect(pageSizeOf(bad)).toBeNull();
    expect(cursorOf(undefined)).toBeNull();
    expect(cursorOf('')).toBeNull();
    expect(cursorOf('1700.u-1_a')).toEqual({ at: 1700, id: 'u-1_a' });
    for (const bad of ['1700', 'x.u1', '1700.', '1700.a b', ['1.a'], `1.${'a'.repeat(65)}`]) expect(cursorOf(bad)).toBeUndefined();
    expect(cursorText({ at: 5, id: 'u' })).toBe('5.u');
    expect(cursorText(null)).toBeNull();
  });
});

describe('events found across communities', () => {
  const community = { _id: 's', name: 'Club', iconUrl: null, category: 'art', memberCount: 4 };
  const base = {
    id: 'e', server_id: 's', channel_id: null, title: 'Jam', description: null, status: 'scheduled' as const,
    cover_image: '/c.png', recurrence_freq: null, recurrence_count: null, activity: null, rsvp_count: 3,
    starts_at: new Date('2027-01-01T10:00:00Z'), ends_at: new Date('2027-01-01T12:00:00Z'),
    next_occurrence_at: new Date('2027-01-01T10:00:00Z'),
  };

  test('the next occurrence keeps the length of the first, and nothing but the listed fields is given', () => {
    const weekly = discoveredEvent({ ...base, recurrence_freq: 'weekly', recurrence_count: 4, next_occurrence_at: new Date('2027-01-15T10:00:00Z') }, community, false);
    expect(weekly).toEqual({
      id: 'e', title: 'Jam', description: '', startsAt: '2027-01-15T10:00:00.000Z', endsAt: '2027-01-15T12:00:00.000Z',
      recurring: true, activity: null, going: 3, community, member: false,
    });
    expect(discoveredEvent({ ...base, ends_at: null, description: 'Bring pens', activity: 'watch' as never, rsvp_count: 'x' as never }, community, true))
      .toMatchObject({ endsAt: null, description: 'Bring pens', activity: 'watch', going: 0, member: true, recurring: false });
    expect(discoveredEvent({ ...base, ends_at: base.starts_at }, community, true).endsAt).toBeNull();
  });

  test('page sizes are read strictly', () => {
    expect(eventsLimitOf(undefined)).toBe(DISCOVER_EVENTS_DEFAULT);
    expect(eventsLimitOf('7')).toBe(7);
    expect(eventsLimitOf('5000')).toBe(DISCOVER_EVENTS_MAX);
    for (const bad of ['0', '-3', 'ten', ['3'], '1.2', '99999']) expect(eventsLimitOf(bad)).toBeNull();
  });
});
