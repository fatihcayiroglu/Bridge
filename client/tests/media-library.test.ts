// Settings > Media and the channel Playlists tab (D10-21-04/05/06/08): playlists and albums are made, changed from the
// revision read and removed after a question; only Bridge's own files show as pictures; the play history is off until
// turned on and is cleared when turned off; a playlist is shared to a channel and taken out by its owner or a moderator.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import MediaTab from '../js/core/settings/tabs/MediaTab.svelte';
import PlaylistsPart from '../js/core/media/PlaylistsPart.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { setLocale } from '../js/core/i18n/index.ts';
import { historyLink, hostOf, isPicture, openable, refusalOf } from '../js/core/media/media-library.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

type Reply = [number, unknown] | ((body: Record<string, unknown> | undefined) => [number, unknown]);
let replies: Record<string, Reply>;
let sent: Array<{ what: string; body: unknown }>;
const LIST = { id: 'l1', kind: 'playlist', name: 'Road trip', items: [{ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'First', addedAt: 1 }, { url: 'https://soundcloud.com/a/b', title: null, addedAt: 1 }], channelId: null, revision: 1, createdAt: 1, updatedAt: 1 };
const ALBUM = { ...LIST, id: 'a1', kind: 'album', name: 'Summer', items: [{ url: '/uploads/u/beach.jpg', title: 'Beach', addedAt: 1 }, { url: 'https://example.com/pic.jpg', title: 'Elsewhere', addedAt: 1 }] };

beforeEach(async () => {
  await setLocale('en');
  confirm.mockClear(); confirm.mockResolvedValue(true);
  sent = [];
  replies = {
    'GET /account/media/collections': [200, { collections: [LIST, ALBUM] }],
    'GET /account/media/history': [200, { on: false, lines: [] }],
  };
  BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
    const what = `${init?.method ?? 'GET'} ${url.replace(/^\/api/, '')}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ what, body });
    const reply = replies[what] ?? [500, {}];
    const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
    if (status === -1) throw new Error('offline');
    return { ok: status < 300, status, json: async () => answer } as Response;
  }) as never);
});
afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); });

describe('the media helpers', () => {
  it('open links, pictures, hosts, history and reasons', () => {
    expect(openable('/uploads/x.png')).toBe('/uploads/x.png');
    expect(openable('javascript:alert(1)')).toBeNull();
    expect(openable('nope')).toBeNull();
    expect(isPicture('/uploads/a.JPG')).toBe(true);
    expect(isPicture('https://example.com/a.jpg')).toBe(false);
    expect(hostOf('/uploads/a')).toBe('Bridge');
    expect(hostOf('https://soundcloud.com/x')).toBe('soundcloud.com');
    expect(hostOf('x')).toBe('x');
    expect(historyLink({ source: 'watch', ref: 'dQw4w9WgXcQ', title: null, at: 1 })).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(historyLink({ source: 'watch', ref: 'bad', title: null, at: 1 })).toBeNull();
    expect(historyLink({ source: 'link', ref: 'https://a.example/', title: null, at: 1 })).toBe('https://a.example/');
    expect([0, 403, 404, 422, 500].map((status) => refusalOf({ status, body: {} }))).toEqual([
      'No connection. Try again in a moment.', 'You cannot do that here.', 'Not found.', 'The rules of the channel do not allow these words.', 'That did not work. Try again.']);
    expect(refusalOf({ status: 400, body: { code: 'ITEM_INVALID', at: 2 } })).toBe('Item 3 is not a link.');
    expect(refusalOf({ status: 400, body: { code: 'ITEM_INVALID', at: -1 } })).toBe('That is not a link. Enter an address that starts with http:// or https://.');
    expect(refusalOf({ status: 400, body: { code: 'INVALID' } })).toBe('Enter a name.');
    expect(refusalOf({ status: 409, body: { code: 'FULL' } })).toBe('You can have up to 100 lists. Remove one first.');
  });
});

describe('Settings > Media', () => {
  it('makes a list, adds, moves and drops items, and saves from the revision read', async () => {
    const made = { ...LIST, id: 'l2', name: 'Gym', items: [], revision: 1 };
    replies['POST /account/media/collections'] = [201, made];
    replies['PUT /account/media/collections/l2'] = (body) => [200, { ...made, ...body, revision: 2, items: (body!.items as object[]).map((i) => ({ ...i, addedAt: 2 })) }];
    render(MediaTab);
    expect(await screen.findByText('Road trip')).toBeTruthy();
    await fireEvent.input(screen.getByLabelText('Name of the new list'), { target: { value: ' Gym ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Make' }));
    expect(await screen.findByText('Made.')).toBeTruthy();
    expect(sent.find((x) => x.what === 'POST /account/media/collections')?.body).toEqual({ kind: 'playlist', name: 'Gym', items: [] });
    expect(screen.getByText('There is nothing in this list yet.')).toBeTruthy();
    const link = screen.getByLabelText('Link'); const title = screen.getByLabelText('Title (optional)');
    await fireEvent.input(link, { target: { value: 'ftp://nope' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByRole('alert').textContent).toBe('That is not a link. Enter an address that starts with http:// or https://.');
    for (const [u, n] of [['https://a.example/1', 'One'], ['https://a.example/2', ''], ['https://a.example/3', 'Three']]) {
      await fireEvent.input(link, { target: { value: u } }); await fireEvent.input(title, { target: { value: n } });
      await fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Move Three up' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Move One down' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Take https://a.example/2 off the list' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeTruthy();
    expect(sent.find((x) => x.what === 'PUT /account/media/collections/l2')?.body).toEqual({ revision: 1, name: 'Gym', items: [{ url: 'https://a.example/3', title: 'Three' }, { url: 'https://a.example/1', title: 'One' }] });
  });

  it('shows the newer list when another device changed it, and says why a save was refused', async () => {
    replies['PUT /account/media/collections/l1'] = [409, { code: 'CHANGED', current: { ...LIST, name: 'Road trip 2', revision: 3 } }];
    render(MediaTab);
    await fireEvent.click(await screen.findByRole('button', { name: /Road trip/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('This list changed on another device; the newest version is shown.');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Road trip 2');
    replies['PUT /account/media/collections/l1'] = [422, {}];
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The rules of the channel do not allow these words.'));
    expect(sent.filter((x) => x.what === 'PUT /account/media/collections/l1').at(-1)?.body).toMatchObject({ revision: 3 });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('shows only Bridge files as pictures in an album, links the rest, and removes a list after asking', async () => {
    replies['DELETE /account/media/collections/a1'] = [204, {}];
    render(MediaTab);
    await fireEvent.click(await screen.findByRole('button', { name: /Summer/ }));
    const pictures = [...document.querySelectorAll('.ml-edit img')];
    expect(pictures.map((p) => p.getAttribute('src'))).toEqual(['/uploads/u/beach.jpg']);
    expect(screen.getByRole('link', { name: 'Elsewhere' }).getAttribute('rel')).toBe('noopener noreferrer');
    confirm.mockResolvedValueOnce(false);
    const removes = screen.getAllByRole('button', { name: 'Remove' });
    await fireEvent.click(removes[1]!);
    expect(sent.some((x) => x.what.startsWith('DELETE'))).toBe(false);
    await fireEvent.click(removes[1]!);
    expect(await screen.findByText('Removed.')).toBeTruthy();
    expect(screen.queryByText('Summer')).toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ tone: 'danger', message: 'The list and the links in it are deleted.' }));
  });

  it('refuses a list too many and when offline', async () => {
    replies['POST /account/media/collections'] = [409, { code: 'FULL' }];
    render(MediaTab);
    await screen.findByText('Road trip');
    await fireEvent.input(screen.getByLabelText('Name of the new list'), { target: { value: 'X' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Make' }));
    expect((await screen.findByRole('alert')).textContent).toBe('You can have up to 100 lists. Remove one first.');
    cleanup();
    replies['GET /account/media/collections'] = [-1, {}];
    render(MediaTab);
    expect((await screen.findByRole('alert')).textContent).toBe('No connection. Try again in a moment.');
    expect(screen.getByText('You have no playlists or albums yet.')).toBeTruthy();
  });

  it('keeps the play history only when turned on, clears it after asking, and turning it off clears it', async () => {
    replies['PUT /account/media/history'] = (body) => [200, body];
    replies['DELETE /account/media/history'] = [204, {}];
    render(MediaTab);
    const keep = await screen.findByLabelText('Keep my play history') as HTMLInputElement;
    expect(keep.checked).toBe(false);
    await fireEvent.click(keep);
    expect(await screen.findByText('The play history is on.')).toBeTruthy();
    expect(screen.getByText('The history is empty.')).toBeTruthy();
    cleanup();
    replies['GET /account/media/history'] = [200, { on: true, lines: [{ source: 'watch', ref: 'dQw4w9WgXcQ', title: null, at: Date.UTC(2026, 11, 1) }, { source: 'link', ref: 'https://a.example/x', title: 'Mix', at: 2 }, { source: 'watch', ref: '??', title: null, at: 3 }] }];
    render(MediaTab);
    expect((await screen.findByRole('link', { name: 'Video' })).getAttribute('href')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(screen.getByRole('link', { name: 'Mix' })).toBeTruthy();
    expect(screen.getByText('??')).toBeTruthy();
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(sent.some((x) => x.what === 'DELETE /account/media/history')).toBe(false);
    await fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(await screen.findByText('The history was cleared.')).toBeTruthy();
    cleanup();
    render(MediaTab);
    const on = await screen.findByLabelText('Keep my play history') as HTMLInputElement;
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(on);
    expect(sent.some((x) => x.what === 'PUT /account/media/history' && (x.body as { on: boolean }).on === false)).toBe(false);
    await fireEvent.click(screen.getByLabelText('Keep my play history'));
    expect(await screen.findByText('The play history is off and was cleared.')).toBeTruthy();
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Turn the play history off?', tone: 'danger' }));
  });
});

describe('Settings > Media when things go wrong', () => {
  it('says why loading, removing, clearing, turning on and saving failed, and keeps what is there', async () => {
    replies['GET /account/media/history'] = [500, {}];
    render(MediaTab);
    expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again.');
    expect(screen.queryByLabelText('Keep my play history')).toBeNull();
    cleanup();
    replies['GET /account/media/history'] = [200, { on: true, lines: [{ source: 'watch', ref: 'dQw4w9WgXcQ', title: 'Song', at: 1 }] }];
    replies['DELETE /account/media/collections/l1'] = [404, {}];
    replies['DELETE /account/media/history'] = [0 as never, {}];
    replies['PUT /account/media/history'] = [403, {}];
    replies['PUT /account/media/collections/l1'] = [409, { code: 'CHANGED' }];
    render(MediaTab);
    await screen.findByText('Road trip');
    await fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!);
    expect((await screen.findByRole('alert')).textContent).toBe('Not found.');
    expect(screen.getByText('Road trip')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('No connection. Try again in a moment.'));
    expect(screen.getByRole('link', { name: 'Song' })).toBeTruthy();
    const keep = screen.getByLabelText('Keep my play history') as HTMLInputElement;
    await fireEvent.click(keep);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('You cannot do that here.'));
    await waitFor(() => expect(keep.checked).toBe(true));
    await fireEvent.click(screen.getByRole('button', { name: /Road trip/ }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This list changed on another device; the newest version is shown.'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Remove “Road trip”?' }));
  });

  it('asks a different question for a list shared in a channel, makes an album, and keeps the order at the ends', async () => {
    replies['GET /account/media/collections'] = [200, { collections: [{ ...LIST, channelId: 'c1' }] }];
    replies['POST /account/media/collections'] = [201, { ...ALBUM, id: 'a9', name: 'Pics', items: [] }];
    confirm.mockResolvedValueOnce(false);
    render(MediaTab);
    expect(await screen.findByText(/shared in a channel/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'The list and the links in it are deleted, and it no longer shows in the channel it was shared to.' }));
    await fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'album' } });
    await fireEvent.input(screen.getByLabelText('Name of the new list'), { target: { value: 'Pics' } });
    await fireEvent.submit(screen.getByLabelText('Name of the new list').closest('form')!);
    expect(await screen.findByText('Made.')).toBeTruthy();
    expect(sent.find((x) => x.what === 'POST /account/media/collections')?.body).toMatchObject({ kind: 'album' });
    await fireEvent.click(screen.getByRole('button', { name: /Road trip/ }));
    expect((screen.getByRole('button', { name: 'Move First up' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Move https://soundcloud.com/a/b down' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.submit(screen.getByLabelText('Link').closest('form')!);
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0);
  });
});

describe('Settings > Media with odd answers', () => {
  it('reads an answer without lists, a link that cannot be opened, and a history line from a link', async () => {
    replies['GET /account/media/collections'] = [200, {}];
    replies['GET /account/media/history'] = [200, { on: true }];
    render(MediaTab);
    expect(await screen.findByText('You have no playlists or albums yet.')).toBeTruthy();
    expect(screen.getByText('The history is empty.')).toBeTruthy();
    cleanup();
    replies['GET /account/media/collections'] = [200, { collections: [{ ...ALBUM, items: [{ url: 'javascript:alert(1)', title: null }, { url: '/uploads/x.png', title: null }] }] }];
    replies['GET /account/media/history'] = [200, { on: true, lines: [{ source: 'link', ref: 'https://music.example/x', title: null, at: 1 }] }];
    render(MediaTab);
    expect((await screen.findByRole('link', { name: 'https://music.example/x' })).getAttribute('href')).toBe('https://music.example/x');
    await fireEvent.click(screen.getByRole('button', { name: /Summer/ }));
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(document.querySelector('.ml-edit img')?.getAttribute('alt')).toBe('');
  });
});

describe('the Playlists tab of a channel', () => {
  const SHARED = { ...LIST, id: 's1', channelId: 'c/1', ownerId: 'u2', ownerName: 'Ben', mine: false };
  beforeEach(() => {
    replies['GET /channels/c%2F1/playlists'] = [200, { playlists: [SHARED], moderate: false }];
  });

  it('shows what is shared, shares one of mine, and lets only the owner or a moderator take one out', async () => {
    replies['PUT /channels/c%2F1/playlists/l1'] = [200, { ...LIST, channelId: 'c/1' }];
    const { rerender } = render(PlaylistsPart, { channelId: 'c/1' });
    expect(await screen.findByText('shared by Ben')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'First' }).getAttribute('href')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(screen.queryByRole('button', { name: 'Take out of the channel' })).toBeNull();
    const pick = screen.getByLabelText('Share one of your playlists') as HTMLSelectElement;
    expect([...pick.options].map((o) => o.textContent)).toEqual(['—', 'Road trip']);
    await fireEvent.change(pick, { target: { value: 'l1' } });
    replies['GET /channels/c%2F1/playlists'] = [200, { playlists: [{ ...LIST, channelId: 'c/1', ownerId: 'me', ownerName: 'Me', mine: true }, SHARED], moderate: false }];
    await fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText('The playlist is shared in this channel.')).toBeTruthy();
    replies['DELETE /channels/c%2F1/playlists/l1'] = [204, {}];
    const outs = await screen.findAllByRole('button', { name: 'Take out of the channel' });
    expect(outs).toHaveLength(1);
    replies['GET /channels/c%2F1/playlists'] = [200, { playlists: [SHARED], moderate: true }];
    await fireEvent.click(outs[0]!);
    expect(await screen.findByText('The playlist was taken out of the channel.')).toBeTruthy();
    expect(await screen.findAllByRole('button', { name: 'Take out of the channel' })).toHaveLength(1);
    const before = sent.filter((x) => x.what === 'GET /channels/c%2F1/playlists').length;
    await rerender({ channelId: 'c/1', changed: 1 });
    await waitFor(() => expect(sent.filter((x) => x.what === 'GET /channels/c%2F1/playlists').length).toBe(before + 1));
  });

  it('still shows what is shared when one cannot read one\'s own lists, and drops a pick that is gone', async () => {
    replies['GET /account/media/collections'] = [500, {}];
    render(PlaylistsPart, { channelId: 'c/1' });
    expect(await screen.findByText('shared by Ben')).toBeTruthy();
    expect(screen.getByText('You have no playlist to share. You can make one in Settings > Media.')).toBeTruthy();
    cleanup();
    replies['GET /account/media/collections'] = [200, { collections: [LIST] }];
    const { rerender } = render(PlaylistsPart, { channelId: 'c/1' });
    await fireEvent.change(await screen.findByLabelText('Share one of your playlists'), { target: { value: 'l1' } });
    replies['GET /account/media/collections'] = [200, { collections: [] }];
    await rerender({ channelId: 'c/1', changed: 2 });
    await waitFor(() => expect(screen.queryByLabelText('Share one of your playlists')).toBeNull());
  });

  it('says when nothing is shared, when there is nothing of mine to share, and why something was refused', async () => {
    replies['GET /channels/c%2F1/playlists'] = [200, { playlists: [], moderate: true }];
    replies['GET /account/media/collections'] = [200, { collections: [ALBUM] }];
    render(PlaylistsPart, { channelId: 'c/1' });
    expect(await screen.findByText('No playlists are shared in this channel yet.')).toBeTruthy();
    expect(screen.getByText('You have no playlist to share. You can make one in Settings > Media.')).toBeTruthy();
    cleanup();
    replies['GET /channels/c%2F1/playlists'] = [403, {}];
    render(PlaylistsPart, { channelId: 'c/1' });
    expect((await screen.findByRole('alert')).textContent).toBe('You cannot do that here.');
    cleanup();
    replies['GET /channels/c%2F1/playlists'] = [200, { playlists: [{ ...SHARED, mine: true }], moderate: false }];
    replies['GET /account/media/collections'] = [200, { collections: [LIST] }];
    replies['PUT /channels/c%2F1/playlists/l1'] = [422, {}];
    replies['DELETE /channels/c%2F1/playlists/s1'] = [404, {}];
    render(PlaylistsPart, { channelId: 'c/1' });
    await fireEvent.change(await screen.findByLabelText('Share one of your playlists'), { target: { value: 'l1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The rules of the channel do not allow these words.');
    await fireEvent.click(screen.getByRole('button', { name: 'Take out of the channel' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Not found.'));
  });
});
