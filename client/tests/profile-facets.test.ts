// One account, several faces (D10-22-05…10): Settings > Profile keeps who sees each field, the faces, the face of each
// community, and shows the profile as others see it; the card shows what the server lets this viewer see.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import FacetsPart from '../js/core/settings/tabs/FacetsPart.svelte';
import FacetList from '../js/core/profile/FacetList.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { audienceName, blankFacet, fieldName, isKind, kindName, refusalOf, toSend } from '../js/core/profile/facets.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply)>;
let sent: Array<{ what: string; body: unknown }>;
const GAMING = { name: 'adagames', headline: '', bio: '', links: [], fields: [{ label: 'Plays', value: 'chess' }], audience: 'everyone' };
const asked = (what: string) => sent.filter((s) => s.what === what);
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

describe('profile faces in words', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  it('names every kind, audience and field, and every refusal', () => {
    expect(['professional', 'gaming', 'creator', 'pseudonym'].map((k) => kindName(k as never))).toEqual(['Work profile', 'Gaming profile', 'Creator profile', 'Pseudonym']);
    expect(['everyone', 'communities', 'friends', 'nobody'].map((a) => audienceName(a as never))).toEqual(['Everyone', 'People in my communities, and friends', 'Only my friends', 'Only me']);
    expect(['bio', 'website', 'location', 'pronouns'].map((f) => fieldName(f as never))).toEqual(['About me', 'Website', 'Location', 'Pronouns']);
    for (const code of ['PSEUDONYM_NEEDS_NAME', 'FACET_EMPTY', 'FACET_TOO_LONG', 'FACET_TOO_MANY', 'INVALID_LINK', 'NO_SUCH_FACET', 'X']) expect(refusalOf(code)).toBeTruthy();
    expect(new Set(['PSEUDONYM_NEEDS_NAME', 'FACET_EMPTY', 'FACET_TOO_LONG', 'FACET_TOO_MANY', 'INVALID_LINK', 'NO_SUCH_FACET', 'X'].map(refusalOf)).size).toBe(7);
    expect(isKind('gaming')).toBe(true); expect(isKind('x')).toBe(false);
    expect(blankFacet('pseudonym').audience).toBe('nobody');
    expect(toSend({ ...blankFacet('gaming'), name: ' A ', links: [{ label: ' x ', url: ' https://a.example ' }, { label: 'y', url: ' ' }], fields: [{ label: 'a', value: '' }, { label: ' b ', value: ' c ' }] }))
      .toEqual({ name: 'A', headline: '', bio: '', audience: 'everyone', links: [{ label: 'x', url: 'https://a.example' }], fields: [{ label: 'b', value: 'c' }] });
  });

  it('a list of faces shows each part, and a link without a name shows its host', () => {
    render(FacetList, { facets: [{ kind: 'professional', name: 'Ada L.', headline: 'Engineer', bio: 'b', audience: 'everyone', fields: [{ label: 'Role', value: 'Lead' }], links: [{ label: '', url: 'https://ada.example/cv' }] }] });
    const face = screen.getByRole('region', { name: 'Work profile' });
    expect(face.textContent).toContain('Engineer');
    expect(within(face).getByRole('link', { name: 'ada.example' }).getAttribute('rel')).toContain('noopener');
    cleanup();
  });
});

describe('Settings > Profile: faces', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    confirm.mockClear(); confirm.mockResolvedValue(true);
    sent = [];
    replies = {
      'GET /api/account/profile-faces': [200, { facets: { gaming: GAMING }, profileAudience: { bio: 'friends', website: 'everyone', location: 'everyone', pronouns: 'everyone' }, forward: { s1: 'gaming' } }],
    };
    BridgeRegistry.register('getAvailableServers', () => [{ _id: 's1', name: 'Chess club' }, { _id: 's2', name: 'Work' }, null]);
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ what, body });
      const reply = replies[what] ?? [500, {}];
      const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('getAvailableServers'); });

  it('shows who sees each field, and keeps a change', async () => {
    replies['PUT /api/account/profile-faces/audience'] = (body) => [200, body];
    render(FacetsPart);
    const bio = await screen.findByLabelText('About me', { selector: 'select' }) as HTMLSelectElement;
    expect(bio.value).toBe('friends');
    await fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'nobody' } });
    await press('Save visibility');
    await waitFor(() => expect(asked('PUT /api/account/profile-faces/audience')[0]?.body).toEqual({ profileAudience: { bio: 'friends', website: 'everyone', location: 'nobody', pronouns: 'everyone' } }));
    expect((await screen.findByRole('status')).textContent).toContain('Who sees what is saved');
  });

  it('adds, fills and saves faces; a refusal is said in words', async () => {
    replies['PUT /api/account/profile-faces/facets'] = (body) => {
      const facets = body.facets as Record<string, { name: string }>;
      return facets.pseudonym && !facets.pseudonym.name ? [400, { code: 'PSEUDONYM_NEEDS_NAME' }] : [200, { facets }];
    };
    render(FacetsPart);
    await press('+ Pseudonym');
    const fieldsets = await screen.findAllByRole('group');
    const pseudonym = fieldsets.find((f) => f.textContent?.includes('only members of the communities'))!;
    await press('Save profiles');
    expect((await screen.findByRole('alert')).textContent).toContain('needs a name');
    await fireEvent.input(within(pseudonym).getByLabelText('Name'), { target: { value: 'Fox' } });
    await fireEvent.click(within(pseudonym).getByRole('button', { name: '+ Link' }));
    await fireEvent.input(within(pseudonym).getByLabelText('Link address'), { target: { value: 'https://fox.example' } });
    await fireEvent.click(within(pseudonym).getByRole('button', { name: '+ Field' }));
    await fireEvent.input(within(pseudonym).getByLabelText('Field name'), { target: { value: 'Likes' } });
    await fireEvent.input(within(pseudonym).getByLabelText('Field value'), { target: { value: 'night' } });
    await press('Save profiles');
    await waitFor(() => expect(asked('PUT /api/account/profile-faces/facets')[1]?.body).toEqual({ facets: {
      gaming: GAMING,
      pseudonym: { name: 'Fox', headline: '', bio: '', audience: 'nobody', links: [{ label: '', url: 'https://fox.example' }], fields: [{ label: 'Likes', value: 'night' }] },
    } }));
    expect((await screen.findByRole('status')).textContent).toContain('Your profiles are saved');
  });

  it('a row can be taken out, and no more rows are offered than may be kept', async () => {
    render(FacetsPart);
    const gaming = (await screen.findAllByRole('group')).find((f) => f.textContent?.includes('Gaming profile'))!;
    const addLink = within(gaming).getByRole('button', { name: '+ Link' }) as HTMLButtonElement;
    for (let i = 0; i < 3; i++) await fireEvent.click(addLink);
    expect(addLink.disabled).toBe(true);
    const addField = within(gaming).getByRole('button', { name: '+ Field' }) as HTMLButtonElement;
    for (let i = 0; i < 3; i++) await fireEvent.click(addField);
    expect(addField.disabled).toBe(true);
    const rows = within(gaming).getAllByRole('button', { name: 'Remove row' });
    await fireEvent.click(rows[rows.length - 1]!);
    expect(addField.disabled).toBe(false);
    await fireEvent.click(within(gaming).getAllByRole('button', { name: 'Remove row' })[0]!);
    expect(addLink.disabled).toBe(false);
  });

  it('removes a face only after a question; a face that was put forward is no longer', async () => {
    replies['PUT /api/account/profile-faces/facets'] = (body) => [200, { facets: body.facets }];
    render(FacetsPart);
    expect(((await screen.findByLabelText('Chess club')) as HTMLSelectElement).value).toBe('gaming');
    confirm.mockResolvedValueOnce(false);
    await press('Remove');
    expect(asked('PUT /api/account/profile-faces/facets')).toHaveLength(0);
    await press('Remove');
    await waitFor(() => expect(asked('PUT /api/account/profile-faces/facets')[0]?.body).toEqual({ facets: {} }));
    // With no faces left there is nothing to put forward.
    await waitFor(() => expect(screen.queryByLabelText('Chess club')).toBeNull());
  });

  it('puts a face forward in a community, and goes back when it is refused', async () => {
    replies['PUT /api/servers/s2/members/me/facet'] = [200, { serverId: 's2', facet: 'gaming' }];
    replies['PUT /api/servers/s1/members/me/facet'] = [409, { code: 'NO_SUCH_FACET' }];
    render(FacetsPart);
    const work = await screen.findByLabelText('Work') as HTMLSelectElement;
    await fireEvent.change(work, { target: { value: 'gaming' } });
    await waitFor(() => expect(asked('PUT /api/servers/s2/members/me/facet')[0]?.body).toEqual({ facet: 'gaming' }));
    const club = screen.getByLabelText('Chess club') as HTMLSelectElement;
    await fireEvent.change(club, { target: { value: '' } });
    await waitFor(() => expect(asked('PUT /api/servers/s1/members/me/facet')[0]?.body).toEqual({ facet: null }));
    expect((await screen.findByRole('alert')).textContent).toContain('gone');
    await waitFor(() => expect(club.value).toBe('gaming'));
  });

  it('shows the profile as one audience sees it, in a community or outside', async () => {
    replies['GET /api/account/profile-faces/preview?as=stranger'] = [200, { profile: { displayName: 'Ada', username: 'ada', bio: '', pronouns: 'she/her', location: 'Izmir', website: 'https://ada.example' }, facets: [{ kind: 'gaming', ...GAMING }], pseudonym: false }];
    replies['GET /api/account/profile-faces/preview?as=community&server=s1'] = [200, { profile: { displayName: 'Fox', bio: 'quiet' }, facets: [], pseudonym: true }];
    render(FacetsPart);
    await press('Show');
    const preview = await screen.findByLabelText('As others see it', { selector: 'div' });
    expect(preview.textContent).toContain('@ada');
    expect(preview.textContent).toContain('Gaming profile');
    await fireEvent.change(screen.getByLabelText('Look as'), { target: { value: 'community' } });
    await fireEvent.change(screen.getByLabelText('In which community'), { target: { value: 's1' } });
    await press('Show');
    expect(await screen.findByText('Your pseudonym shows here.')).toBeTruthy();
    replies['GET /api/account/profile-faces/preview?as=community&server=s1'] = [0, {}];
    await press('Show');
    expect(await screen.findByRole('alert')).toBeTruthy();
    // A friend outside any community sees what is shared with friends, without a pseudonym.
    replies['GET /api/account/profile-faces/preview?as=friend'] = [200, { profile: { displayName: 'Ada', bio: 'Builds bridges', location: 'Izmir', website: 'https://ada.example' }, facets: [], pseudonym: false }];
    await fireEvent.change(screen.getByLabelText('Look as'), { target: { value: 'friend' } });
    await fireEvent.change(screen.getByLabelText('In which community'), { target: { value: '' } });
    await press('Show');
    const friend = await screen.findByLabelText('As others see it', { selector: 'div' });
    expect(friend.textContent).toContain('Builds bridges');
    expect(friend.textContent).toContain('Izmir');
    expect(friend.textContent).not.toContain('@');
    expect(screen.queryByText('Your pseudonym shows here.')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says when the settings cannot be read, and works without a list of communities', async () => {
    replies['GET /api/account/profile-faces'] = [500, {}];
    render(FacetsPart);
    expect(await screen.findByText('Profile settings could not be loaded.')).toBeTruthy();
    cleanup();
    replies['GET /api/account/profile-faces'] = [200, { facets: {}, profileAudience: {} }];
    BridgeRegistry.unregister('getAvailableServers');
    render(FacetsPart);
    expect(await screen.findByRole('button', { name: '+ Work profile' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save profiles' })).toBeNull();
    expect(screen.queryByLabelText('In which community')).toBeNull();
    BridgeRegistry.unregister('apiFetch');
    await fireEvent.click(screen.getByRole('button', { name: 'Save visibility' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
