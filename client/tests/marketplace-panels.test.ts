// The parts of the marketplace window that tests/marketplace-packages.test.ts leaves out: the panel of a publisher, templates,
// the list with its filters and pages, what is mine, and every way a request can go wrong.
import { generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';
import { activeLook, takeOffLook, wearLook } from '../js/core/marketplace/look.ts';
import PackageMarketplace from '../js/core/marketplace/PackageMarketplace.svelte';
import PublisherPanel from '../js/core/marketplace/PublisherPanel.svelte';

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string; title?: string }) => true));
const prompt = vi.hoisted(() => vi.fn(async (_options: object): Promise<string | null> => 'Bizim yer'));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm, promptProductText: prompt }));

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};
const hasButton = (name: string): boolean => [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === name);
const typeInto = async (label: string, value: string): Promise<void> => {
  const field = [...document.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label))?.querySelector('input');
  if (!field) throw new Error(`no field ${label}`);
  await fireEvent.input(field, { target: { value } });
};

afterEach(() => { cleanup(); takeOffLook(); vi.unstubAllGlobals(); });

describe('the panel of a publisher', () => {
  const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
  const notify = vi.fn();
  let me: Record<string, unknown>;
  let refuse: Response[];
  const sent = (path: string): Array<{ method?: string; body: unknown }> => request.mock.calls.filter(([p, init]) => p === path && init).map(([, init]) => ({ method: init!.method, body: JSON.parse(String(init!.body)) }));
  const publisher = { handle: 'gece', name: 'Gece Stüdyo', publicKey: 'KEY', domain: 'gece.dev', verified: true, suspended: false, reason: null };

  beforeEach(() => {
    notify.mockReset(); request.mockReset(); refuse = [];
    me = { userId: 'u-1', publisher: null, packages: [] };
    request.mockImplementation(async (path, init) => (init ? refuse.shift() ?? answer({ ok: true }) : path === '/publisher' ? answer(me) : answer({}, 404)));
  });

  it('says when it cannot load, and tries again', async () => {
    request.mockResolvedValueOnce(answer({}, 500));
    render(PublisherPanel, { request, notify });
    await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    request.mockRejectedValueOnce(new TypeError('offline'));
    await fireEvent.click(button(t('retry')));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    await fireEvent.click(button(t('retry')));
    await waitFor(() => expect(document.body.textContent).toContain('u-1'));
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it('registers somebody with a handle, a name, a key and its proof', async () => {
    render(PublisherPanel, { request, notify });
    await waitFor(() => button(t('mkt_pub_register')));
    await typeInto(t('mkt_pub_handle'), ' gece ');
    await typeInto(t('mkt_pub_name'), ' Gece Stüdyo ');
    await typeInto(t('mkt_pub_key'), ' KEY ');
    await typeInto(t('mkt_pub_proof'), ' PROOF ');
    refuse = [answer({ error: 'handle_taken' }, 409)];
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('mkt_err_handle'), 'error'));
    refuse = [answer({ error: 'nothing known' }, 400)];
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('adm_op_failed'), 'error'));
    me = { ...me, publisher };
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('mkt_adm_done')));
    expect(sent('/publisher').at(-1)).toEqual({ method: 'PUT', body: { handle: 'gece', name: 'Gece Stüdyo', publicKey: 'KEY', proof: 'PROOF' } });
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_verified', undefined, { domain: 'gece.dev' })));
  });

  it('says a request that did not reach the server, and takes one at a time', async () => {
    render(PublisherPanel, { request, notify });
    await waitFor(() => button(t('mkt_pub_register')));
    let finish!: (r: Response) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await fireEvent.submit(document.querySelector('form')!);
    await fireEvent.submit(document.querySelector('form')!);
    finish(answer({}, 500));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    request.mockRejectedValueOnce(new TypeError('offline'));
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(notify.mock.calls[1]![1]).toBe('error');
  });

  it('shows the packages of a publisher, takes them out and back, and changes the key', async () => {
    me = { ...me, publisher: { ...publisher, verified: false, domain: null }, packages: [
      { _id: 'gece.tema', state: 'listed', reason: null, versions: [{ version: '1.0.0', state: 'approved', reason: null }, { version: '1.1.0', state: 'rejected', reason: 'bozuk' }] },
      { _id: 'gece.oyun', state: 'withdrawn', reason: null, versions: [] },
      { _id: 'gece.eski', state: 'revoked', reason: 'zararlı', versions: [] },
    ] };
    render(PublisherPanel, { request, notify });
    await waitFor(() => expect(document.body.textContent).toContain('gece.tema'));
    expect(document.body.textContent).toContain(t('mkt_not_verified'));
    expect(document.body.textContent).toContain('bozuk');
    expect(document.body.textContent).toContain('zararlı');
    await fireEvent.click(button(t('mkt_withdraw')));
    await waitFor(() => expect(sent('/packages/gece.tema/withdraw')).toHaveLength(1));
    await waitFor(() => expect(button(t('mkt_relist')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_relist')));
    await waitFor(() => expect(sent('/packages/gece.oyun/relist')).toHaveLength(1));

    await fireEvent.click(button(t('mkt_pub_change_key')));
    expect(document.body.textContent).not.toContain(t('mkt_pub_handle'));
    await typeInto(t('mkt_pub_key'), 'NEW');
    await typeInto(t('mkt_pub_proof'), 'P2');
    await fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(sent('/publisher').at(-1)?.body).toEqual({ handle: 'gece', name: '', publicKey: 'NEW', proof: 'P2' }));
    await waitFor(() => expect(hasButton(t('mkt_pub_verify'))).toBe(true));
  });

  it('shows a stopped publisher, without a way to send packages', async () => {
    me = { ...me, publisher: { ...publisher, suspended: true, reason: 'spam' } };
    render(PublisherPanel, { request, notify });
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_pub_suspended', undefined, { reason: 'spam' })));
    expect(document.querySelector('input[type="file"]')).toBeNull();
    cleanup();
    me = { ...me, publisher: { ...publisher, suspended: true, reason: null } };
    render(PublisherPanel, { request, notify });
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_pub_suspended', undefined, { reason: '' })));
  });

  it('verifies a domain', async () => {
    me = { ...me, publisher };
    render(PublisherPanel, { request, notify });
    await waitFor(() => button(t('mkt_pub_verify')));
    await typeInto(t('mkt_pub_domain'), ' Gece.DEV ');
    refuse = [answer({ error: 'key_not_found_at_domain' }, 409)];
    await fireEvent.submit(button(t('mkt_pub_verify')).closest('form')!);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('mkt_err_domain'), 'error'));
    expect(sent('/publisher/verify')[0]?.body).toEqual({ domain: 'gece.dev' });
  });

  it('sends a signed file, and nothing that is not one', async () => {
    me = { ...me, publisher };
    render(PublisherPanel, { request, notify });
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const choose = async (file: File | null): Promise<void> => {
      Object.defineProperty(input, 'files', { value: file ? [file] : [], configurable: true });
      await fireEvent.change(input);
    };
    await choose(null);
    expect(notify).not.toHaveBeenCalled();
    await choose(new File(['not json'], 'a.json'));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('mkt_err_file'), 'error'));
    await choose(new File([JSON.stringify({ package: 5, signature: 's' })], 'a.json'));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    const huge = new File(['x'], 'big.json');
    Object.defineProperty(huge, 'size', { value: 2_000_001 });
    await choose(huge);
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(3));
    expect(sent('/packages')).toEqual([]);
    await choose(new File([JSON.stringify({ package: '{"id":"gece.tema"}', signature: 'SIG' })], 'a.json'));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('mkt_pub_sent')));
    expect(sent('/packages')).toEqual([{ method: 'POST', body: { package: '{"id":"gece.tema"}', signature: 'SIG' } }]);
  });
});

describe('the marketplace window', () => {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
  const signed = (doc: Record<string, unknown>) => {
    const text = JSON.stringify(doc);
    return { id: String(doc.id), version: String(doc.version), digest: 'd', publicKey, package: text, signature: sign(null, Buffer.from(`bridge-package/v1\n${text}`), keys.privateKey).toString('base64url') };
  };
  const base = { kind: 'theme', version: '1.0.0', summary: 'Koyu', category: 'dark', tags: [], license: 'MIT', permissions: [], clients: [], featured: false, installs: 2, incompatible: [], publisher: { handle: 'gece', name: 'Gece Stüdyo', verified: true, domain: 'gece.dev' } };
  const item = (id: string, over: Record<string, unknown> = {}) => ({ ...base, id, name: id, ...over });
  const install = (over: Record<string, unknown> = {}) => ({ id: 'i1', packageId: 'gece.tema', kind: 'theme', version: '1.0.0', name: 'Gece', permissions: [], serverId: null, blocked: null, update: null, incompatible: [], ...over });
  const api = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const toast = vi.fn();
  let pages: Record<string, unknown>[][];
  let total: number;
  let details: Record<string, Record<string, unknown>>;
  let installs: Record<string, unknown[]>;
  let replies: Record<string, Response[]>;
  const path = (url: string): string => url.replace(/^.*\/api\/marketplace/, '');
  const calls = (at: string | RegExp, method?: string) => api.mock.calls.filter(([url, init]) => (typeof at === 'string' ? path(url) === at : at.test(path(url))) && (init?.method ?? 'GET') === (method ?? 'GET'));

  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    pages = [[item('gece.tema', { featured: true })]]; total = 1; details = {}; installs = { '': [] }; replies = {}; toast.mockReset(); api.mockReset();
    confirm.mockReset(); confirm.mockResolvedValue(true); prompt.mockReset(); prompt.mockResolvedValue('Bizim yer');
    api.mockImplementation(async (url, init) => {
      const at = path(url);
      const queued = replies[`${init?.method ?? 'GET'} ${at.split('?')[0]}`]?.shift();
      if (queued) return queued;
      if (at === '/categories') return answer({ kinds: [{ kind: 'theme', categories: ['dark', 'light'] }, { kind: 'plugin', categories: [] }] });
      if (at.startsWith('/packages?')) {
        const offset = Number(new URLSearchParams(at.split('?')[1]).get('offset'));
        return answer({ packages: pages[Math.min(Math.floor(offset / 24), pages.length - 1)] ?? [], total });
      }
      if (at.startsWith('/installs?serverId=')) return answer({ installs: installs.s1 ?? [] });
      if (at === '/installs' && !init) return answer({ installs: installs[''] });
      if (/\/versions\/.+\/download$/.test(at)) return answer(signed({ id: decodeURIComponent(at.split('/')[2]!), version: '1.0.0', content: { look: { theme: 'midnight', colors: { ground: '#101010', text: '#ffffff', muted: '#bbbbbb' } } } }));
      if (at.startsWith('/packages/') && !init) {
        const id = decodeURIComponent(at.split('/')[2]!);
        return answer({ ...item(id), description: '', changelog: '', homepage: null, source: null, publicKey, state: 'approved', ...details[id] });
      }
      return answer(init?.method === 'POST' && at === '/installs' ? install() : { ok: true }, init?.method === 'POST' && at === '/installs' ? 201 : 200);
    });
    BridgeRegistry.register('apiFetch', api);
    BridgeRegistry.register('toast', toast);
  });
  afterEach(() => { BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('toast'); BridgeRegistry.unregister('loadServers'); });

  const opened = async (props: { server: { id: string; name: string } | null; canManage: boolean } = { server: null, canManage: false }, card = 0): Promise<void> => {
    render(PackageMarketplace, props);
    await waitFor(() => expect(document.querySelectorAll('.card').length).toBeGreaterThan(card));
    await fireEvent.click(document.querySelectorAll('.card')[card]!);
    await waitFor(() => expect(document.querySelector('.detail')).not.toBeNull());
  };

  it('lists, filters, searches and loads more', async () => {
    pages = [Array.from({ length: 24 }, (_, i) => item(`gece.t${i}`)), [item('gece.t23'), item('gece.son', { publisher: { ...base.publisher, verified: false } })]];
    total = 25;
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(24));
    await waitFor(() => expect(document.querySelectorAll('select:first-of-type option')).toHaveLength(3));
    await fireEvent.click(button(t('surface_daha_fazla_yukle_776858')));
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(25));
    expect(hasButton(t('surface_daha_fazla_yukle_776858'))).toBe(false);
    const select = document.querySelector('select')!;
    await fireEvent.change(select, { target: { value: 'light' } });
    await waitFor(() => expect(calls(/category=light/)).toHaveLength(1));
    await fireEvent.input(document.querySelector('input[type="search"]')!, { target: { value: '  gece  ' } });
    await fireEvent.submit(document.querySelector('form.find')!);
    await waitFor(() => expect(calls(/q=gece/)).toHaveLength(1));
    await fireEvent.click(button(t('mkt_kind_plugin')));
    await waitFor(() => expect(calls(/kind=plugin/).length).toBeGreaterThan(0));
    expect(document.querySelectorAll('select:first-of-type option')).toHaveLength(1);
  });

  it('asks once for what was just seen, and again when somebody searches', async () => {
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    for (const name of ['mkt_kind_game', 'mkt_kind_theme', 'mkt_kind_game', 'mkt_kind_theme']) {
      await fireEvent.click(button(t(name)));
      await waitFor(() => expect(document.querySelector('.packages')!.getAttribute('aria-busy')).toBe('false'));
    }
    expect([calls(/kind=theme/).length, calls(/kind=game/).length]).toEqual([1, 1]);
    await fireEvent.submit(document.querySelector('form.find')!);
    await waitFor(() => expect(calls(/kind=theme/)).toHaveLength(2));
  });

  it('says when the list cannot be had, and tries again; a list asked before an answer is dropped', async () => {
    replies['GET /packages'] = [answer({}, 503)];
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    api.mockRejectedValueOnce(new TypeError('offline'));
    await fireEvent.click(button(t('retry')));
    await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    await fireEvent.click(button(t('retry')));
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    expect(document.body.textContent).toContain('⭐');
    // Two kinds asked one after the other: only the last answer is shown.
    pages = [[]];
    await fireEvent.click(button(t('mkt_kind_game')));
    await fireEvent.click(button(t('mkt_kind_template')));
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_none')));
  });

  it('shows the whole of a package, its links, what it asks for and why it cannot be used', async () => {
    details['gece.tema'] = { description: 'Uzun anlatım', homepage: 'https://gece.dev/tema', source: 'https://git.example.org/gece', permissions: ['messages:read'], incompatible: ['needs_newer_bridge'] };
    await opened();
    expect(document.body.textContent).toContain('Uzun anlatım');
    expect([...document.querySelectorAll('.detail a')].map((a) => a.textContent)).toEqual(['gece.dev', 'git.example.org']);
    expect(document.body.textContent).toContain(t('mkt_perm_messages_read'));
    expect(document.querySelector('.detail .trust .ui-note--bad')?.textContent).toBe(t('mkt_compat') + t('mkt_err_newer_bridge'));
    await waitFor(() => expect(document.querySelector('.trust')!.textContent).toContain(t('mkt_integrity_ok')));
    expect(button(t('mkt_use_theme')).disabled).toBe(true); // a whole package that does not fit is still not to be had
    await fireEvent.click(button(`← ${t('mkt_kind_theme')}`));
    await waitFor(() => expect(document.querySelector('.detail')).toBeNull());
  });

  it('says a package that went away', async () => {
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    replies['GET /packages/gece.tema'] = [answer({}, 404), answer({}, 500)];
    await fireEvent.click(document.querySelector('.card')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_err_not_available'), 'error'));
    await fireEvent.click(document.querySelector('.card')!);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(t('mkt_failed'), 'error'));
  });

  it('refuses to install what cannot be used here, or a plugin without a community', async () => {
    details['gece.oyun'] = { kind: 'game', clients: ['native'] };
    pages = [[item('gece.oyun', { kind: 'game' })]];
    installs = { '': [install({ packageId: 'gece.oyun', kind: 'game' })] };
    await opened();
    expect(document.body.textContent).toContain(t('mkt_err_other_client'));
    details['gece.oyun'] = { kind: 'game', clients: ['native'], incompatible: ['games_off'] };
    // What is installed can still be removed; an update cannot be had.
    expect(hasButton(t('mkt_remove'))).toBe(true);
  });

  it('installs a game, and a plugin only where it may', async () => {
    details['gece.oyun'] = { kind: 'game', permissions: ['presence:write'], publisher: { ...base.publisher, verified: false, domain: null } };
    pages = [[item('gece.oyun', { kind: 'game' })]];
    await opened();
    await fireEvent.click(button(t('mkt_install')));
    await waitFor(() => expect(calls('/installs', 'POST')).toHaveLength(1));
    expect(confirm.mock.calls[0]![0].message).toContain(t('mkt_perm_presence_write'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_installed', undefined, { name: 'gece.oyun' }), 'success'));
    cleanup();
    details['gece.ek'] = { kind: 'plugin' };
    pages = [[item('gece.ek', { kind: 'plugin' })]];
    await opened({ server: { id: 's1', name: 'Oyun' }, canManage: true });
    replies['GET /packages/gece.ek'] = [answer({ ...item('gece.ek', { kind: 'plugin' }), publicKey, state: 'approved' })];
    expect(hasButton(t('mkt_install'))).toBe(true);
  });

  it('stops at a changed key that is not accepted, and says a refusal', async () => {
    await opened();
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    replies['POST /installs'] = [answer({ error: 'publisher_key_changed', publicKey: 'YENI' }, 409)];
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(calls('/installs', 'POST')).toHaveLength(1);
    expect(activeLook()).toBeNull();
    replies['POST /installs'] = [answer({ error: 'too_many' }, 409)];
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_err_too_many'), 'error'));
    replies['POST /installs'] = [new Response('not json', { status: 409 })];
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(t('adm_op_failed'), 'error'));
    replies['GET /packages/gece.tema/versions/1.0.0/download'] = [answer({}, 404)];
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(t('mkt_err_not_available'), 'error'));
  });

  it('makes a community from a template, and asks for its name', async () => {
    details['gece.sablon'] = { kind: 'template' };
    pages = [[item('gece.sablon', { kind: 'template' })]];
    const loadServers = vi.fn();
    BridgeRegistry.register('loadServers', loadServers);
    await opened();
    prompt.mockResolvedValueOnce('   ');
    await fireEvent.click(button(t('mkt_use_template')));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(calls('/packages/gece.sablon/use', 'POST')).toHaveLength(0);
    prompt.mockResolvedValueOnce('x'.repeat(60));
    await fireEvent.click(button(t('mkt_use_template')));
    await waitFor(() => expect(loadServers).toHaveBeenCalled());
    expect(JSON.parse(String(calls('/packages/gece.sablon/use', 'POST')[0]![1]!.body))).toEqual({ version: '1.0.0', name: 'x'.repeat(50) });
    expect(toast).toHaveBeenCalledWith(t('mkt_created'), 'success');
    replies['POST /packages/gece.sablon/use'] = [answer({ error: 'not_available' }, 409)];
    await fireEvent.click(button(t('mkt_use_template')));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(t('mkt_err_not_available'), 'error'));
    BridgeRegistry.unregister('loadServers');
    await fireEvent.click(button(t('mkt_use_template')));
    await waitFor(() => expect(calls('/packages/gece.sablon/use', 'POST')).toHaveLength(3));
  });

  it('does not offer a template that cannot be used here', async () => {
    details['gece.sablon'] = { kind: 'template', incompatible: ['needs_older_bridge'] };
    pages = [[item('gece.sablon', { kind: 'template' })]];
    await opened();
    expect(button(t('mkt_use_template')).disabled).toBe(true);
  });

  it('says a report that did not go through', async () => {
    await opened();
    await fireEvent.click(button(t('mkt_report')));
    await fireEvent.change(document.querySelector('.detail select')!, { target: { value: 'copied' } });
    await fireEvent.input(document.querySelector('.detail textarea')!, { target: { value: '  benim  ' } });
    replies['POST /packages/gece.tema/report'] = [answer({}, 500)];
    await fireEvent.submit(document.querySelector('.detail form')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('adm_op_failed'), 'error'));
    expect(document.querySelector('.detail form')).not.toBeNull();
    await fireEvent.submit(document.querySelector('.detail form')!);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(t('mkt_reported'), 'success'));
    expect(JSON.parse(String(calls('/packages/gece.tema/report', 'POST')[1]![1]!.body))).toEqual({ reason: 'copied', detail: 'benim', version: '1.0.0' });
    expect(document.querySelector('.detail form')).toBeNull();
  });

  describe('what is mine', () => {
    it('lists what I have and what the community has, updates and puts a theme on again', async () => {
      installs = { '': [install({ update: '1.1.0' }), install({ id: 'i2', packageId: 'gece.oyun', kind: 'game', name: 'Oyun' })], s1: [install({ id: 'i3', packageId: 'gece.ek', kind: 'plugin', name: 'Ek', serverId: 's1' })] };
      render(PackageMarketplace, { server: { id: 's1', name: 'Oyun yeri' }, canManage: true });
      await fireEvent.click(button(t('mkt_mine')));
      await waitFor(() => expect(document.querySelectorAll('.ui-list li')).toHaveLength(3));
      expect(document.body.textContent).toContain('Oyun yeri');
      await fireEvent.click(button(t('mkt_wear')));
      await waitFor(() => expect(activeLook()?.packageId).toBe('gece.tema'));
      await waitFor(() => expect(hasButton(t('mkt_wear'))).toBe(false));
      await fireEvent.click(button(t('mkt_update', undefined, { version: '1.1.0' })));
      await waitFor(() => expect(calls('/installs', 'POST')).toHaveLength(1));
    });

    it('takes the theme off with the package, and says what could not be removed', async () => {
      wearLook({ packageId: 'gece.tema', version: '1.0.0', theme: 'midnight', vars: {} });
      installs = { '': [install()] };
      render(PackageMarketplace, { server: null, canManage: false });
      await fireEvent.click(button(t('mkt_mine')));
      await waitFor(() => button(t('mkt_remove')));
      replies['DELETE /installs/i1'] = [answer({ error: 'not_found' }, 404)];
      await fireEvent.click(button(t('mkt_remove')));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_err_not_available'), 'error'));
      expect(activeLook()).not.toBeNull();
      await fireEvent.click(button(t('mkt_remove')));
      await waitFor(() => expect(activeLook()).toBeNull());
      expect(toast).toHaveBeenLastCalledWith(t('mkt_removed', undefined, { name: 'Gece' }), 'success');
    });

    it('says nothing is there', async () => {
      render(PackageMarketplace, { server: null, canManage: false });
      await fireEvent.click(button(t('mkt_mine')));
      await waitFor(() => expect(document.querySelector('.ui-list')?.textContent).toContain(t('mkt_none_mine')));
    });
  });

  it('says that nothing matches a search, and goes back to everything', async () => {
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    pages = [[]]; total = 0;
    await fireEvent.input(document.querySelector('input[type="search"]')!, { target: { value: 'yok böyle' } });
    await fireEvent.submit(document.querySelector('form.find')!);
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_none_found')));
    pages = [[item('gece.tema')]]; total = 1;
    await fireEvent.click(button(t('mkt_show_all')));
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    expect(document.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe('');
    await fireEvent.change(document.querySelector(`select[aria-label="${t('mkt_sort')}"]`)!, { target: { value: 'newest' } });
    await waitFor(() => expect(calls(/sort=newest/)).toHaveLength(1));
  });

  it('takes the keyboard into a package and back to its card, and says what it needs', async () => {
    details['gece.tema'] = { requires: { bridge: '1.2.0', before: '3.0.0' }, clients: ['web'], license: 'MIT', changelog: 'Daha koyu', updatedAt: Date.UTC(2026, 0, 5, 12) };
    await opened();
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.detail h3')));
    const facts = document.querySelector('.detail .facts')!.textContent!;
    for (const part of [t('mkt_from', undefined, { version: '1.2.0' }), t('mkt_before', undefined, { version: '3.0.0' }), t('mkt_client_web'), 'MIT', '2026']) expect(facts).toContain(part);
    expect(facts).not.toContain(t('mkt_client_native'));
    expect(document.querySelector('.detail')!.textContent).toContain('Daha koyu');
    await fireEvent.click(button(`← ${t('mkt_kind_theme')}`));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.card')));
  });

  it('does not let anybody install what is changed, stopped, or could not be checked', async () => {
    const state = (): string => document.querySelector('.trust [role="status"]')!.textContent!;
    const download = 'GET /packages/gece.tema/versions/1.0.0/download';
    replies[download] = [answer({ ...signed({ id: 'gece.tema', version: '1.0.0' }), package: '{"id":"gece.tema","version":"1.0.0","x":1}' })];
    await opened();
    await waitFor(() => expect(state()).toBe(t('mkt_err_signature')));
    expect(button(t('mkt_use_theme')).disabled).toBe(true);
    cleanup();
    replies[download] = [answer({}, 503)];
    await opened();
    await waitFor(() => expect(state()).toBe(t('mkt_integrity_unknown')));
    expect(button(t('mkt_use_theme')).disabled).toBe(true);
    cleanup();
    details['gece.tema'] = { state: 'revoked', reason: 'zararlı' };
    await opened();
    await waitFor(() => expect(state()).toBe(t('mkt_integrity_ok')));
    expect(document.querySelector('.detail [role="alert"]')!.textContent).toContain('zararlı');
    expect(button(t('mkt_use_theme')).disabled).toBe(true);
    expect(calls('/installs', 'POST')).toHaveLength(0);
  });

  it('shows a theme in its own colours and the channels of a template, and nothing where there is nothing to see', async () => {
    pages = [[
      item('gece.tema', { preview: { look: { theme: 'midnight', colors: { ground: '#101010', text: '#ffffff', muted: '#bbbbbb' } } } }),
      item('gece.sablon', { kind: 'template', preview: { icon: '🎲', channels: [{ name: 'sohbet', type: 'text' }, { name: 'salon', type: 'voice' }], count: 5 } }),
      item('gece.oyun', { kind: 'game', preview: null }),
    ]];
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(3));
    const [theme, template, game] = [...document.querySelectorAll('.card')];
    const view = theme!.querySelector<HTMLElement>('.view')!;
    expect([view.dataset.theme, view.style.getPropertyValue('--bg-2'), document.documentElement.style.getPropertyValue('--bg-2')]).toEqual(['midnight', '#101010', '']);
    expect([...template!.querySelectorAll('.channels > span:not(.sr-only)')].map((one) => one.textContent)).toEqual(['# sohbet', '🔊 salon', t('mkt_more_channels', undefined, { count: 3 })]);
    expect(game!.querySelector('.view, .channels')).toBeNull();
  });

  it('does not call it empty when what is installed could not be read', async () => {
    replies['GET /installs'] = [answer({}, 503), answer({}, 503)]; // once beside the themes, once by itself
    render(PackageMarketplace, { server: null, canManage: false });
    await fireEvent.click(await waitFor(() => button(t('mkt_mine'))));
    await waitFor(() => expect(document.querySelector('.nothing[role="alert"]')).not.toBeNull());
    expect(document.body.textContent).not.toContain(t('mkt_none_mine'));
  });

  it('says that there is no connection, and loads by itself once there is', async () => {
    const line = vi.spyOn(globalThis.navigator, 'onLine', 'get').mockReturnValue(false);
    api.mockRejectedValue(new TypeError('offline'));
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelector('[role="alert"]')!.textContent).toContain(t('mkt_offline')));
    line.mockReturnValue(true);
    api.mockImplementation(async (url) => (/\/packages\?/.test(url) ? answer({ packages: [item('gece.tema')], total: 1 }) : answer({ installs: [], kinds: [] })));
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(document.querySelectorAll('.card')).toHaveLength(1));
    line.mockRestore();
  });

  it('marks what an update asks for beyond what was agreed to', async () => {
    details['gece.oyun'] = { kind: 'game', version: '1.1.0', permissions: ['presence:write', 'messages:read'] };
    pages = [[item('gece.oyun', { kind: 'game' })]];
    installs = { '': [install({ packageId: 'gece.oyun', kind: 'game', permissions: ['presence:write'], update: '1.1.0' })] };
    await opened();
    await waitFor(() => button(t('mkt_update', undefined, { version: '1.1.0' })));
    await fireEvent.click(button(t('mkt_update', undefined, { version: '1.1.0' })));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    const lines = confirm.mock.calls[0]![0].message.split('\n');
    expect(lines.filter((line) => line.includes(t('mkt_new_permission')))).toEqual([`• ${t('mkt_perm_messages_read')} (${t('mkt_new_permission')})`]);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_updated', undefined, { name: 'gece.oyun', version: '1.1.0' }), 'success'));
  });

  it('removes only after a yes, and brings back the theme there was before', async () => {
    localStorage.setItem('bridge:theme:v1', 'light');
    wearLook({ packageId: 'gece.tema', version: '1.0.0', theme: 'midnight', vars: {} });
    installs = { '': [install()] };
    render(PackageMarketplace, { server: null, canManage: false });
    await fireEvent.click(button(t('mkt_mine')));
    await waitFor(() => button(t('mkt_remove')));
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(button(t('mkt_remove')));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(calls('/installs/i1', 'DELETE')).toHaveLength(0);
    expect(activeLook()).not.toBeNull();
    await fireEvent.click(button(t('mkt_remove')));
    await waitFor(() => expect(activeLook()).toBeNull());
    expect([localStorage.getItem('bridge:theme:v1'), document.documentElement.dataset.theme]).toEqual(['light', 'light']);
    localStorage.removeItem('bridge:theme:v1');
  });

  it('opens the panel of a publisher', async () => {
    render(PackageMarketplace, { server: null, canManage: false });
    replies['GET /publisher'] = [answer({ userId: 'u-1', publisher: null, packages: [] })];
    await fireEvent.click(button(t('mkt_publish')));
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_pub_about')));
  });

  it('says plainly when there is nothing to ask the server with', async () => {
    BridgeRegistry.unregister('apiFetch');
    render(PackageMarketplace, { server: null, canManage: false });
    await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
  });
});
