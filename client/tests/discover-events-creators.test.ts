// client/tests/discover-events-creators.test.ts — events across communities and creators in Discover (D10-14-02, -03),
// and the setting to be listed as a creator: every answer is read strictly, links and pictures are only safe ones,
// joining from an event or a creator's community uses the panel's own join, and the setting says why a listing is
// not shown.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';
import { BridgeRegistry, type AnyFn } from '../js/core/bridge-registry.ts';
import {
  byDay, fetchCreators, fetchEvents, readCreator, readCreatorListing, readEvent, readListing, safeImage, safeLink,
  setCreatorListing,
} from '../js/core/discover/discover-more.ts';
import DiscoverEvents from '../js/core/discover/DiscoverEvents.svelte';
import DiscoverCreators from '../js/core/discover/DiscoverCreators.svelte';
import CreatorListing from '../js/core/discover/CreatorListing.svelte';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

const EVENT = {
  id: 'e1', title: 'Jam night', description: 'Bring pens', startsAt: '2027-01-15T18:00:00.000Z', endsAt: '2027-01-15T20:00:00.000Z',
  recurring: true, activity: null, going: 4, member: false,
  community: { _id: 's1', name: 'Pixel club', iconUrl: '/uploads/icon.png', category: 'art', memberCount: 12 },
};
const CREATOR = {
  id: 'u1', username: 'ada', displayName: 'Ada', avatarUrl: 'javascript:alert(1)', avatarColor: '#123456', listedAt: 5,
  creator: {
    name: 'Studio Ada', headline: 'Pixel art', bio: 'I draw.',
    links: [{ label: 'Shop', url: 'https://shop.example/' }, { label: 'Bad', url: 'javascript:alert(1)' }, { label: '', url: 'http://a.example/x' }],
    fields: [{ label: 'Tools', value: 'Aseprite' }, { label: '', value: 'x' }],
  },
  communities: [{ _id: 's2', name: 'Ada club', iconUrl: null, memberCount: 3 }, { _id: 'bad id', name: 'x' }],
};

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); });

describe('reading what the server answers', () => {
  it('keeps only safe pictures and links', () => {
    expect(safeImage('/uploads/a.png')).toBe('/uploads/a.png');
    expect(safeImage('https://cdn.example/a.png')).toBe('https://cdn.example/a.png');
    for (const bad of ['//evil.example/a.png', 'http://x.example/a.png', 'javascript:alert(1)', 'https://u:p@x.example/', '', 5, null]) expect(safeImage(bad)).toBeNull();
    expect(safeLink('http://a.example/')).toBe('http://a.example/');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'https://u:p@x.example/', 'not a url', 3]) expect(safeLink(bad)).toBeNull();
  });

  it('an event needs its ids, title and start; its end must come after it', () => {
    expect(readEvent(EVENT)).toEqual({
      id: 'e1', title: 'Jam night', description: 'Bring pens', startsAt: Date.parse(EVENT.startsAt), endsAt: Date.parse(EVENT.endsAt),
      recurring: true, going: 4, member: false,
      community: { _id: 's1', name: 'Pixel club', iconUrl: '/uploads/icon.png', category: 'art', memberCount: 12 },
    });
    expect(readEvent({ ...EVENT, endsAt: '2027-01-15T17:00:00.000Z', going: -3, title: 'Jam\u202E night' })).toMatchObject({ endsAt: null, going: 0, title: 'Jam night' });
    for (const bad of [null, [], { ...EVENT, id: 'a b' }, { ...EVENT, title: '  ' }, { ...EVENT, startsAt: 'soon' }, { ...EVENT, community: null }, { ...EVENT, community: { ...EVENT.community, _id: '' } }]) {
      expect(readEvent(bad)).toBeNull();
    }
  });

  it('a creator keeps only safe links, whole fields and real communities', () => {
    expect(readCreator(CREATOR)).toEqual({
      id: 'u1', username: 'ada', displayName: 'Ada', avatarUrl: null, avatarColor: '#123456',
      name: 'Studio Ada', headline: 'Pixel art', bio: 'I draw.',
      links: [{ label: 'Shop', url: 'https://shop.example/' }, { label: 'a.example', url: 'http://a.example/x' }],
      fields: [{ label: 'Tools', value: 'Aseprite' }],
      communities: [{ _id: 's2', name: 'Ada club', iconUrl: null, memberCount: 3 }],
    });
    expect(readCreator({ ...CREATOR, avatarColor: 'red;background:url(x)', displayName: '' })).toMatchObject({ avatarColor: null, displayName: 'ada' });
    for (const bad of [null, { ...CREATOR, id: '' }, { ...CREATOR, username: '' }, { ...CREATOR, creator: null }]) expect(readCreator(bad)).toBeNull();
  });

  it('a listing is eligible only with no reason, and an unknown reason is dropped', () => {
    expect(readListing({ listed: true, held: false, eligible: true, reason: null })).toEqual({ listed: true, held: false, eligible: true, reason: null });
    expect(readListing({ listed: true, held: true, eligible: true, reason: 'HELD' })).toEqual({ listed: true, held: true, eligible: false, reason: 'HELD' });
    expect(readListing({ listed: false, reason: 'SOMETHING' })).toEqual({ listed: false, held: false, eligible: false, reason: null });
    expect(readListing({ listed: 'yes' })).toBeNull();
  });

  it('groups events by day in order', () => {
    const a = readEvent(EVENT)!;
    const b = { ...a, id: 'e2', startsAt: a.startsAt + 3_600_000 };
    const c = { ...a, id: 'e3', startsAt: a.startsAt + 86_400_000 };
    const key = (at: number) => new Date(at).toISOString().slice(0, 10);
    expect(byDay([c, b, a], key).map((g) => [g.day, g.events.map((e) => e.id)])).toEqual([['2027-01-15', ['e1', 'e2']], ['2027-01-16', ['e3']]]);
  });

  it('asks the server with the filters given, and says when it failed', async () => {
    const api = vi.fn(async (_url: string, _init?: RequestInit) => json({ events: [EVENT, { bad: true }] }));
    expect((await fetchEvents(api, 'http://h', 'art')).map((e) => e.id)).toEqual(['e1']);
    expect(api.mock.calls[0]![0]).toBe('http://h/api/discover/events?limit=60&category=art');
    api.mockResolvedValueOnce(json({ creators: [CREATOR], next: '5.u1' }));
    expect(await fetchCreators(api, '', ' pix ', '9.u2')).toMatchObject({ next: '5.u1', creators: [{ id: 'u1' }] });
    expect(api.mock.calls[1]![0]).toBe('/api/discover/creators?limit=24&q=pix&after=9.u2');
    api.mockResolvedValueOnce(json({ creators: [], next: 'javascript:x' }));
    expect((await fetchCreators(api, '')).next).toBeNull();
    api.mockResolvedValueOnce(json({ error: 'x' }, 500));
    await expect(fetchEvents(api, '')).rejects.toThrow('HTTP 500');
    api.mockResolvedValueOnce(json({ nope: 1 }));
    await expect(readCreatorListing(api, '')).rejects.toThrow('unreadable');
  });

  it('a refused listing gives its reason; anything else unreadable throws', async () => {
    const api = vi.fn(async (_url: string, _init?: RequestInit) => json({ code: 'TEEN' }, 409));
    expect(await setCreatorListing(api, '', true)).toEqual({ refused: 'TEEN' });
    expect(JSON.parse(String(api.mock.calls[0]![1]!.body))).toEqual({ listed: true });
    api.mockResolvedValueOnce(json({ code: 'WHAT' }, 409));
    await expect(setCreatorListing(api, '', true)).rejects.toThrow('HTTP 409');
    api.mockResolvedValueOnce(json({ listed: false, held: false, eligible: false, reason: 'NO_CREATOR_FACET' }));
    expect(await setCreatorListing(api, '', false)).toMatchObject({ listed: false });
    api.mockResolvedValueOnce(json({}));
    await expect(setCreatorListing(api, '', false)).rejects.toThrow('unreadable');
  });
});

describe('the events part of Discover', () => {
  const props = (api: ReturnType<typeof vi.fn>, over: Record<string, unknown> = {}) => ({
    request: api, base: '', category: '', joining: new Set<string>(), onPreview: vi.fn(), assetUrl: (v: unknown) => (typeof v === 'string' ? v : ''),
    onJoin: vi.fn(async () => true), ...over,
  });

  it('shows each event with its community, joins through the panel and then says the person is in', async () => {
    const api = vi.fn(async () => json({ events: [EVENT, { ...EVENT, id: 'e2', title: 'Members only', member: true }] }));
    const p = props(api);
    const view = render(DiscoverEvents, { props: p });
    await waitFor(() => expect(view.getAllByTestId('discover-event')).toHaveLength(2));
    expect(view.getByText('Jam night')).toBeTruthy();
    expect(view.getAllByText('Repeats')).toHaveLength(2);
    expect(view.getAllByText('4 going or interested')).toHaveLength(2);
    expect(view.getAllByText("You're a member")).toHaveLength(1);
    await fireEvent.click(view.getAllByRole('button', { name: 'Open Pixel club' })[0]!);
    expect(p.onPreview).toHaveBeenCalledWith('s1');
    await fireEvent.click(view.getByRole('button', { name: 'Join Pixel club' }));
    await waitFor(() => expect(view.getAllByText("You're a member")).toHaveLength(2));
    expect(p.onJoin).toHaveBeenCalledWith('s1');
  });

  it('a join that failed is not shown as done, and a join under way cannot be pressed again', async () => {
    const api = vi.fn(async () => json({ events: [EVENT] }));
    const failed = render(DiscoverEvents, { props: props(api, { onJoin: vi.fn(async () => false) }) });
    await waitFor(() => failed.getByRole('button', { name: 'Join Pixel club' }));
    await fireEvent.click(failed.getByRole('button', { name: 'Join Pixel club' }));
    expect(failed.queryByText("You're a member")).toBeNull();
    cleanup();
    const busy = render(DiscoverEvents, { props: props(api, { joining: new Set(['s1']) }) });
    await waitFor(() => expect((busy.getByRole('button', { name: 'Join Pixel club' }) as HTMLButtonElement).disabled).toBe(true));
  });

  it('says when nothing is coming up, in a category or at all, and offers to try again after a failure', async () => {
    const api = vi.fn(async () => json({ events: [] }));
    const view = render(DiscoverEvents, { props: props(api, { category: 'art' }) });
    await waitFor(() => expect(view.getByTestId('discover-events-empty').textContent).toContain('this category'));
    expect(api.mock.calls[0]![0]).toContain('category=art');
    cleanup();
    const broken = vi.fn(async () => json({}, 503));
    const again = render(DiscoverEvents, { props: props(broken) });
    await waitFor(() => again.getByRole('alert'));
    broken.mockResolvedValueOnce(json({ events: [] }));
    await fireEvent.click(again.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(again.getByTestId('discover-events-empty').textContent).toContain('No community'));
  });
});

describe('the creators part of Discover', () => {
  const props = (api: ReturnType<typeof vi.fn>, over: Record<string, unknown> = {}) => ({
    request: api, base: '', joining: new Set<string>(), onPreview: vi.fn(), assetUrl: (v: unknown) => (typeof v === 'string' ? v : ''),
    onJoin: vi.fn(async () => true), ...over,
  });

  it('shows each creator profile with safe links that tell the page nothing, and pages on without a repeat', async () => {
    const api = vi.fn(async (url: string) => (url.includes('after=')
      ? json({ creators: [CREATOR, { ...CREATOR, id: 'u2', username: 'bo', creator: { ...CREATOR.creator, name: 'Bo' } }], next: null })
      : json({ creators: [CREATOR], next: '5.u1' })));
    const p = props(api);
    const view = render(DiscoverCreators, { props: p });
    await waitFor(() => expect(view.getAllByTestId('discover-creator')).toHaveLength(1));
    const link = view.getByRole('link', { name: 'Shop' }) as HTMLAnchorElement;
    expect(link.href).toBe('https://shop.example/');
    expect(link.rel).toBe('noopener noreferrer nofollow ugc');
    expect(link.target).toBe('_blank');
    expect(view.queryByRole('link', { name: 'Bad' })).toBeNull();
    expect(view.getByText('@ada')).toBeTruthy();
    expect(view.container.querySelector('img.dcr-avatar')).toBeNull();
    await fireEvent.click(view.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(view.getAllByTestId('discover-creator')).toHaveLength(2));
    expect(view.queryByRole('button', { name: 'Show more' })).toBeNull();
    await fireEvent.click(view.getAllByRole('button', { name: 'Ada club' })[0]!);
    expect(p.onPreview).toHaveBeenCalledWith('s2');
    await fireEvent.click(view.getAllByRole('button', { name: 'Join Ada club' })[0]!);
    await waitFor(() => expect(view.getAllByText("You're a member").length).toBeGreaterThan(0));
  });

  it('searches as the person types, and says when nothing matches or the list is empty', async () => {
    vi.useFakeTimers();
    try {
      const api = vi.fn(async (url: string) => json({ creators: url.includes('q=') ? [] : [], next: null }));
      const view = render(DiscoverCreators, { props: props(api) });
      await vi.waitFor(() => expect(view.getByTestId('discover-creators-empty').textContent).toContain('Nobody'));
      await fireEvent.input(view.getByTestId('discover-creators-search'), { target: { value: 'pix' } });
      await vi.advanceTimersByTimeAsync(350);
      await vi.waitFor(() => expect(view.getByTestId('discover-creators-empty').textContent).toContain('No creator matches'));
      expect(api.mock.calls.at(-1)![0]).toContain('q=pix');
    } finally { vi.useRealTimers(); }
  });

  it('says when creators could not be loaded and tries again on request', async () => {
    const api = vi.fn(async () => json({}, 500));
    const view = render(DiscoverCreators, { props: props(api) });
    await waitFor(() => view.getByRole('alert'));
    api.mockResolvedValueOnce(json({ creators: [CREATOR], next: null }));
    await fireEvent.click(view.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(view.getAllByTestId('discover-creator')).toHaveLength(1));
  });
});

describe('the setting to be listed as a creator', () => {
  const answer = (listing: Record<string, unknown>) => ({ listed: false, held: false, eligible: true, reason: null, ...listing });

  it('turns the listing on and off, and says whether the person is shown', async () => {
    let state = answer({});
    const api = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') state = answer({ listed: JSON.parse(String(init.body)).listed });
      return json(state);
    });
    BridgeRegistry.register('apiFetch', api as unknown as AnyFn);
    const view = render(CreatorListing, { props: {} });
    const toggle = () => view.getByTestId('creator-listing-toggle') as HTMLButtonElement;
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    await fireEvent.click(toggle());
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
    expect(view.getByTestId('creator-listing-shown')).toBeTruthy();
    await fireEvent.click(toggle());
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  });

  it('says why a listing is refused or not shown, and reads again after the profile was saved', async () => {
    let reads = 0;
    const api = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return json({ code: 'CREATOR_FACET_NOT_PUBLIC' }, 409);
      reads += 1;
      return json(reads === 1 ? answer({ eligible: false, reason: 'NO_CREATOR_FACET' }) : answer({ listed: true, held: true, eligible: false, reason: 'HELD' }));
    });
    BridgeRegistry.register('apiFetch', api as unknown as AnyFn);
    const view = render(CreatorListing, { props: { revision: 0 } });
    await waitFor(() => expect((view.getByTestId('creator-listing-toggle') as HTMLButtonElement).disabled).toBe(false));
    await fireEvent.click(view.getByTestId('creator-listing-toggle'));
    await waitFor(() => expect(view.getByRole('alert').textContent).toContain('Set it to everyone'));
    await view.rerender({ revision: 1 });
    await waitFor(() => expect(view.getByTestId('creator-listing-hidden').textContent).toContain('Staff took your listing out'));
  });

  it('says quietly when the listing could not be read, and as an alert when a change failed', async () => {
    const api = vi.fn(async () => json({}, 500));
    BridgeRegistry.register('apiFetch', api as unknown as AnyFn);
    const view = render(CreatorListing, { props: {} });
    await waitFor(() => expect(view.getByTestId('creator-listing-problem').getAttribute('role')).toBeNull());
    expect((view.getByTestId('creator-listing-toggle') as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    let first = true;
    const flaky = vi.fn(async () => { if (first) { first = false; return json(answer({})); } throw new Error('offline'); });
    BridgeRegistry.register('apiFetch', flaky as unknown as AnyFn);
    const again = render(CreatorListing, { props: {} });
    await waitFor(() => expect((again.getByTestId('creator-listing-toggle') as HTMLButtonElement).disabled).toBe(false));
    await fireEvent.click(again.getByTestId('creator-listing-toggle'));
    await waitFor(() => expect(again.getByTestId('creator-listing-problem').getAttribute('role')).toBe('alert'));
    BridgeRegistry.unregister('apiFetch');
    cleanup();
    // With no network at all nothing is asked and the switch stays off.
    const none = render(CreatorListing, { props: {} });
    expect((none.getByTestId('creator-listing-toggle') as HTMLButtonElement).disabled).toBe(true);
  });
});
