// Verified links (D10-22-11/12): Settings > Profile explains the two ways a page can vouch, verifies a page, says why
// one was not accepted, removes one, and stops at five; a profile shows the verified hosts.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import LinksPart from '../js/core/settings/tabs/LinksPart.svelte';
import VerifiedLinks from '../js/core/profile/VerifiedLinks.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { linkRefusal, shownHosts } from '../js/core/profile/verified-links.ts';

type Reply = [number, unknown];
let replies: Record<string, Reply | ((body: Record<string, unknown>) => Reply)>;
let sent: Array<{ what: string; body: unknown }>;
const PATH = '/api/account/profile-faces/links';
const one = (url: string) => ({ url, verifiedAt: Date.UTC(2026, 11, 28) });

beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);

describe('verified links in words', () => {
  it('names every refusal differently', () => {
    const codes = ['INVALID_LINK', 'LINK_UNREACHABLE', 'LINK_NOT_HTML', 'LINK_NOT_VOUCHED', 'TOO_MANY_LINKS', 'X'];
    expect(new Set(codes.map(linkRefusal)).size).toBe(codes.length);
  });

  it('shows only web addresses, at most five, by their host', () => {
    expect(shownHosts(['https://a.example/x', 'javascript:alert(1)', 'nope', 7, 'http://b.example/'])).toEqual([{ url: 'https://a.example/x', host: 'a.example' }, { url: 'http://b.example/', host: 'b.example' }]);
    expect(shownHosts(Array.from({ length: 7 }, (_, i) => `https://p${i}.example/`))).toHaveLength(5);
    expect(shownHosts(null)).toEqual([]);
    render(VerifiedLinks, { urls: ['https://ada.example/'] });
    const link = screen.getByRole('link', { name: 'ada.example' });
    expect(link.getAttribute('rel')).toContain('me');
    expect(screen.getByRole('list', { name: 'Verified links' }).textContent).toContain('verified');
    cleanup();
    const { container } = render(VerifiedLinks, { urls: [] });
    expect(container.querySelector('ul')).toBeNull();
  });
});

describe('Settings > Profile: verified links', () => {
  beforeEach(() => {
    sent = [];
    replies = { [`GET ${PATH}`]: [200, { links: [one('https://ada.example/')], code: 'C0DE', profile: 'https://bridge.example/profile/ada' }] };
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${url}`;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ what, body });
      const reply = replies[what] ?? [500, {}];
      const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
      if (status === 0) throw new Error('offline');
      return { ok: status < 300, status, json: async () => answer } as Response;
    }) as never);
  });
  afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); });

  it('shows both ways to vouch with the person’s own address and code, and verifies a page', async () => {
    replies[`POST ${PATH}`] = (body) => [200, { links: [one('https://ada.example/'), one(String(body.url))] }];
    render(LinksPart);
    expect(await screen.findByText('<a rel="me" href="https://bridge.example/profile/ada">Bridge</a>')).toBeTruthy();
    expect(screen.getByText('<meta name="bridge-verification" content="C0DE">')).toBeTruthy();
    const verify = screen.getByRole('button', { name: 'Verify' }) as HTMLButtonElement;
    expect(verify.disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Address of the page'), { target: { value: ' https://blog.example/ ' } });
    await fireEvent.click(verify);
    await waitFor(() => expect(sent.find((s) => s.what === `POST ${PATH}`)?.body).toEqual({ url: 'https://blog.example/' }));
    expect((await screen.findByRole('status')).textContent).toContain('verified and shown');
    expect(screen.getByRole('link', { name: 'blog.example' })).toBeTruthy();
    expect((screen.getByLabelText('Address of the page') as HTMLInputElement).value).toBe('');
  });

  it('says why a page was not accepted, and when it cannot reach the server', async () => {
    replies[`POST ${PATH}`] = [422, { code: 'LINK_NOT_VOUCHED' }];
    render(LinksPart);
    await fireEvent.input(await screen.findByLabelText('Address of the page'), { target: { value: 'https://other.example/' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    expect((await screen.findByRole('alert')).textContent).toContain('rel="me"');
    replies[`POST ${PATH}`] = [0, {}];
    await fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toContain('rel="me"'));
  });

  it('removes a link, and says when a removal fails', async () => {
    replies[`DELETE ${PATH}`] = [200, { links: [] }];
    render(LinksPart);
    await fireEvent.click(await screen.findByRole('button', { name: /Remove/ }));
    await waitFor(() => expect(sent.find((s) => s.what === `DELETE ${PATH}`)?.body).toEqual({ url: 'https://ada.example/' }));
    expect(await screen.findByText('No verified links yet.')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('removed');
    cleanup();
    replies[`DELETE ${PATH}`] = [500, {}];
    render(LinksPart);
    await fireEvent.click(await screen.findByRole('button', { name: /Remove/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be verified');
  });

  it('stops at five, and says when the links could not be loaded or the app is not ready', async () => {
    replies[`GET ${PATH}`] = [200, { links: Array.from({ length: 5 }, (_, i) => one(`https://p${i}.example/`)), code: 'c', profile: 'p' }];
    render(LinksPart);
    expect(await screen.findByText('You can have up to 5 links.')).toBeTruthy();
    expect((screen.getByLabelText('Address of the page') as HTMLInputElement).disabled).toBe(true);
    cleanup();
    replies[`GET ${PATH}`] = [500, {}];
    render(LinksPart);
    expect((await screen.findByRole('status')).textContent).toContain('could not be loaded');
    cleanup();
    BridgeRegistry.unregister('apiFetch');
    render(LinksPart);
    expect((await screen.findByRole('status')).textContent).toContain('could not be loaded');
  });

  it('copes with a server that leaves the lists out', async () => {
    replies[`GET ${PATH}`] = [200, {}];
    replies[`POST ${PATH}`] = [200, {}];
    render(LinksPart);
    expect(await screen.findByText('No verified links yet.')).toBeTruthy();
    expect(screen.getByText('<meta name="bridge-verification" content="">')).toBeTruthy();
    await fireEvent.input(screen.getByLabelText('Address of the page'), { target: { value: 'https://a.example/' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('verified and shown'));
    cleanup();
    replies[`GET ${PATH}`] = [200, { links: [one('https://ada.example/')] }];
    replies[`DELETE ${PATH}`] = [200, {}];
    render(LinksPart);
    await fireEvent.click(await screen.findByRole('button', { name: /Remove/ }));
    expect(await screen.findByText('No verified links yet.')).toBeTruthy();
  });
});
