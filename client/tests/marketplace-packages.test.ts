// Packages of the marketplace in the browser: signature, themes, installing with consent, and what staff does.
import { generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminMarketplace from '../js/admin/AdminMarketplace.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { t } from '../js/core/i18n/index.ts';
import { LOOK_KEY, activeLook, contrast, readLook, takeOffLook, wearLook } from '../js/core/marketplace/look.ts';
import { checkLook } from '../js/core/marketplace/look-watch.ts';
import PackageMarketplace from '../js/core/marketplace/PackageMarketplace.svelte';
import { PackageProblem, checked, obstacles, permissionLabel, refusal } from '../js/core/marketplace/packages.ts';

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string; warning?: string }) => true));
const prompt = vi.hoisted(() => vi.fn(async (_options: object): Promise<string | null> => 'çünkü'));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm, promptProductText: prompt }));

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
function signed(doc: Record<string, unknown>) {
  const text = JSON.stringify(doc);
  return { id: String(doc.id), version: String(doc.version), digest: 'd', publicKey, package: text, signature: sign(null, Buffer.from(`bridge-package/v1\n${text}`), keys.privateKey).toString('base64url') };
}
const THEME = { id: 'gece.tema', version: '1.0.0', content: { look: { theme: 'midnight', accent: '#ff0000', colors: { ground: '#101010', text: '#ffffff', muted: '#bbbbbb', bad: '#101010' } } } };
const listed = {
  id: 'gece.tema', kind: 'theme', version: '1.0.0', name: 'Gece', summary: 'Koyu tema', category: 'dark', tags: [], license: 'MIT', permissions: [], clients: [], featured: false,
  installs: 2, incompatible: [], publisher: { handle: 'gece', name: 'Gece Stüdyo', verified: false, domain: null },
};
const detail = { ...listed, description: '', changelog: '', homepage: null, source: null, publicKey, state: 'approved' };

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const toast = vi.fn();
const api = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let packages: Record<string, unknown>[];
let download: unknown;
let installs: unknown[];
let refuse: Response[];
const path = (url: string): string => url.replace(/^.*\/api\/marketplace/, '');
const bodyOf = (at: string, method: string): unknown[] => api.mock.calls.filter(([url, init]) => path(url) === at && init?.method === method).map(([, init]) => JSON.parse(String(init!.body)));
const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  packages = [listed]; download = signed(THEME); installs = []; refuse = [];
  confirm.mockClear(); confirm.mockResolvedValue(true); prompt.mockClear(); prompt.mockResolvedValue('çünkü'); toast.mockClear(); api.mockReset();
  api.mockImplementation(async (url, init) => {
    const at = path(url);
    if (at === '/categories') return answer({ kinds: [{ kind: 'theme', categories: ['dark'] }] });
    if (at.startsWith('/packages?')) return answer({ packages, total: packages.length });
    if (at.startsWith('/installs') && !init) return answer({ installs });
    if (at === '/installs') return refuse.shift() ?? answer({ id: 'i1' }, 201);
    if (at.endsWith('/download')) return answer(download);
    if (at.startsWith('/packages/') && !init) return answer({ ...detail, ...packages[0] });
    return answer({ ok: true });
  });
  BridgeRegistry.register('apiFetch', api);
  BridgeRegistry.register('toast', toast);
});
afterEach(() => { cleanup(); takeOffLook(); BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('toast'); vi.unstubAllGlobals(); });

describe('the signature', () => {
  it('lets through what the publisher signed, and nothing else', async () => {
    const good = signed(THEME);
    const expected = { id: 'gece.tema', publicKey };
    expect((await checked(good, expected)).id).toBe('gece.tema');
    for (const bad of [
      { ...good, package: good.package.replace('midnight', 'light') }, { ...good, version: '2.0.0' }, { ...good, signature: 'AAAA' },
      { ...good, publicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x! },
    ]) await expect(checked(bad, expected)).rejects.toThrow(t('mkt_err_signature'));
    await expect(checked(good, { ...expected, id: 'baska.tema' })).rejects.toThrow(PackageProblem);
  });
  it('uses nothing where it cannot be checked', async () => {
    vi.stubGlobal('crypto', {});
    await expect(checked(signed(THEME), { id: 'gece.tema', publicKey })).rejects.toThrow(t('mkt_err_no_crypto'));
  });
});

describe('a theme', () => {
  it('changes surfaces and ordinary text, never warnings', () => {
    const look = readLook(THEME.content.look);
    expect(look).toMatchObject({ theme: 'midnight', plain: false, vars: { '--bg-2': '#101010', '--bg-rgb': '16,16,16', '--text-primary': '#ffffff', '--brand-h': '0', '--brand-s': '100%' } });
    // What the theme does not name looks like what it lies on, not like the theme below.
    expect(look.vars).toMatchObject({ '--surface-rail': '#101010', '--surface-content': '#101010', '--bg-5': '#101010', '--text-2': '#bbbbbb' });
    expect(Object.keys(look.vars).some((name) => /danger|red|warn/.test(name))).toBe(false);
  });
  it('keeps only its base when the words could not be read', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21);
    expect(readLook({ theme: 'contrast', colors: { ground: '#101010', text: '#202020', muted: '#ffffff' } })).toEqual({ theme: 'contrast', vars: {}, plain: true });
    expect(readLook({ theme: 'glass', colors: { ground: '#101010', text: '#202020', muted: '#ffffff' } })).toEqual({ theme: 'midnight', vars: {}, plain: true });
    expect(readLook({ theme: 'dark', colors: { ground: '#ffffff' } }).plain).toBe(true);
    expect(readLook(null)).toEqual({ theme: 'dark', vars: {}, plain: false });
  });
  it('is worn until it is taken off, and a changed store cannot bring in other styles', () => {
    wearLook({ packageId: 'gece.tema', version: '1.0.0', theme: 'midnight', vars: { '--bg-2': '#101010' } });
    expect(document.documentElement.style.getPropertyValue('--bg-2')).toBe('#101010');
    expect(document.documentElement.getAttribute('data-theme')).toBe('midnight');
    takeOffLook();
    expect([document.documentElement.style.getPropertyValue('--bg-2'), activeLook()]).toEqual(['', null]);
    for (const vars of [{ '--danger': '#101010' }, { '--bg-2': 'url(https://example.org)' }]) {
      localStorage.setItem(LOOK_KEY, JSON.stringify({ packageId: 'a.b', version: '1.0.0', theme: 'dark', vars }));
      expect(activeLook()).toBeNull();
    }
  });
  it('is taken off when it was stopped', async () => {
    wearLook({ packageId: 'gece.tema', version: '1.0.0', theme: 'midnight', vars: {} });
    installs = [{ packageId: 'gece.tema', blocked: null }];
    await checkLook();
    expect(activeLook()).not.toBeNull();
    installs = [{ packageId: 'gece.tema', blocked: 'zararlı' }];
    await checkLook();
    expect(activeLook()).toBeNull();
    expect(toast).toHaveBeenCalledWith(t('mkt_look_stopped', undefined, { reason: 'zararlı' }), 'error');
  });
});

it('says obstacles, permissions and refusals in words', () => {
  expect(obstacles({ incompatible: ['plugins_off'], clients: ['native'] })).toEqual([t('mkt_err_plugins_off'), t('mkt_err_other_client')]);
  expect(permissionLabel('messages:send')).toBe(t('mkt_perm_messages_send'));
  expect(permissionLabel('constructor')).toContain('constructor');
  expect(refusal({ error: 'toString' })).toBeNull();
  expect(refusal({ error: 'package_invalid', problems: ['id: bad'] })).toContain('id: bad');
});

describe('the marketplace window', () => {
  const open = async (props: { server: { id: string; name: string } | null; canManage: boolean } = { server: null, canManage: false }): Promise<void> => {
    render(PackageMarketplace, props);
    await waitFor(() => expect(document.querySelector('.card')).not.toBeNull());
    await fireEvent.click(document.querySelector('.card')!);
    await waitFor(() => expect(document.querySelector('.detail')).not.toBeNull());
  };

  it('installs a theme after consent and wears it', async () => {
    await open();
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(activeLook()?.packageId).toBe('gece.tema'));
    expect(bodyOf('/installs', 'POST')).toEqual([{ packageId: 'gece.tema', version: '1.0.0', acceptedPermissions: [] }]);
    expect(confirm.mock.calls[0]![0].warning).toBe(t('mkt_not_verified'));
  });
  it('puts an installed theme on again without installing it twice', async () => {
    installs = [{ id: 'i1', packageId: 'gece.tema', kind: 'theme', version: '1.0.0', name: 'Gece', permissions: [], serverId: null, blocked: null, update: null, incompatible: [] }];
    await open();
    await waitFor(() => button(t('mkt_wear')));
    await fireEvent.click(button(t('mkt_wear')));
    await waitFor(() => expect(activeLook()).toMatchObject({ packageId: 'gece.tema', theme: 'midnight' }));
    expect(bodyOf('/installs', 'POST')).toEqual([]);
    expect(() => button(t('mkt_wear'))).toThrow();
  });
  it('does not install what was changed on the way, nor without a yes', async () => {
    download = { ...signed(THEME), package: signed(THEME).package.replace('midnight', 'light') };
    await open();
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t('mkt_err_signature'), 'error'));
    download = signed(THEME); confirm.mockResolvedValue(false);
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(bodyOf('/installs', 'POST')).toEqual([]);
    expect(activeLook()).toBeNull();
  });
  it('asks again when the key of the publisher changed', async () => {
    refuse = [answer({ error: 'publisher_key_changed', publicKey: 'YENI' }, 409)];
    await open();
    await fireEvent.click(button(t('mkt_use_theme')));
    await waitFor(() => expect(bodyOf('/installs', 'POST')).toHaveLength(2));
    expect(confirm.mock.calls[1]![0].message).toContain('YENI');
    expect(bodyOf('/installs', 'POST')[1]).toMatchObject({ acceptedKey: 'YENI' });
  });
  it('puts a plugin into the open community, shown with what it may do; without one it cannot', async () => {
    packages = [{ ...listed, id: 'gece.eklenti', kind: 'plugin', permissions: ['messages:read'] }];
    await open({ server: { id: 's1', name: 'Oyun' }, canManage: true });
    await fireEvent.click(button(t('mkt_install')));
    await waitFor(() => expect(bodyOf('/installs', 'POST')).toEqual([{ packageId: 'gece.eklenti', version: '1.0.0', acceptedPermissions: ['messages:read'], serverId: 's1' }]));
    expect(confirm.mock.calls[0]![0].message).toContain(t('mkt_perm_messages_read'));
    expect(confirm.mock.calls[0]![0].message).toContain('Oyun');
    cleanup();
    await open({ server: { id: 's1', name: 'Oyun' }, canManage: false });
    expect(document.body.textContent).toContain(t('mkt_needs_community'));
    expect(() => button(t('mkt_install'))).toThrow();
  });
  it('shows what was stopped and removes it', async () => {
    installs = [{ id: 'i1', packageId: 'gece.tema', kind: 'theme', version: '1.0.0', name: 'Gece', permissions: [], serverId: null, blocked: 'zararlı', update: null, incompatible: [] }];
    render(PackageMarketplace, { server: null, canManage: false });
    await fireEvent.click(button(t('mkt_mine')));
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_blocked', undefined, { reason: 'zararlı' })));
    await fireEvent.click(button(t('mkt_remove')));
    await waitFor(() => expect(api.mock.calls.some(([url, init]) => path(url) === '/installs/i1' && init?.method === 'DELETE')).toBe(true));
  });
  it('sends a report', async () => {
    await open();
    await fireEvent.click(button(t('mkt_report')));
    await fireEvent.submit(document.querySelector('.detail form')!);
    await waitFor(() => expect(bodyOf('/packages/gece.tema/report', 'POST')).toEqual([{ reason: 'malicious', detail: '', version: '1.0.0' }]));
  });
});

describe('the staff view', () => {
  const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const notify = vi.fn();
  const rows: Record<string, unknown> = {
    waiting: { versions: [{ _id: 'v2', packageId: 'gece.eklenti', version: '1.1.0', digest: 'ab', publicKey, kind: 'plugin', handle: 'gece', publisherName: 'Gece', domain: null, verifiedAt: null, before: '1.0.0', beforePermissions: ['messages:read'], manifest: { name: 'Eklenti', summary: '', permissions: ['messages:read', 'messages:send'] } }] },
    reports: { reports: [{ _id: 'r1', packageId: 'gece.tema', version: null, reason: 'copied', detail: 'benim', reporter: 'ali', kind: 'theme', state: 'listed' }] },
    packages: { packages: [{ _id: 'gece.tema', kind: 'theme', state: 'revoked', featured: false, reason: 'zararlı', version: '1.0.0', name: 'Gece', handle: 'gece', suspendedAt: null, installs: 2, reports: 1 }] },
    publishers: { publishers: [{ _id: 'p1', handle: 'gece', name: 'Gece', domain: null, verifiedAt: null, suspendedAt: null, reason: null, packages: 1 }] },
    bots: { bots: [{ id: 'b1', name: 'Yardımcı', description: null, approved: false, featured: false, verified: false, executableBotId: null }] },
  };
  beforeEach(async () => {
    notify.mockClear(); request.mockReset();
    request.mockImplementation(async (url, init) => answer(init ? { ok: true } : rows[/marketplace\/(\w+)/.exec(url)![1]!]));
    render(AdminMarketplace, { request, notify, guard: (run: () => Promise<void>) => run() });
    await waitFor(() => expect(document.body.textContent).toContain('1.0.0 → 1.1.0'));
  });
  const sent = (at: string): { method?: string; body: unknown } | undefined => {
    const call = request.mock.calls.find(([url, init]) => init && url === `/admin/marketplace${at}`);
    return call && { method: call[1]!.method, body: JSON.parse(String(call[1]!.body)) };
  };

  it('names the rights a new version adds, and turns it down with a reason', async () => {
    expect(document.body.textContent).toContain(t('mkt_adm_new_rights', undefined, { list: t('mkt_perm_messages_send') }));
    await fireEvent.click(button(t('mkt_adm_reject')));
    await waitFor(() => expect(sent('/versions/v2/review')).toEqual({ method: 'POST', body: { decision: 'reject', digest: 'ab', reason: 'çünkü' } }));
  });
  it('sends nothing without a reason', async () => {
    prompt.mockResolvedValueOnce('  ');
    await fireEvent.click(button(t('mkt_adm_reject')));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_all_required'), 'error'));
    expect(sent('/versions/v2/review')).toBeUndefined();
  });
  it('stops, restores, suspends and links through the paths of the server', async () => {
    const go = async (view: string, seen: string): Promise<void> => { await fireEvent.click(button(view)); await waitFor(() => expect(document.querySelector('.market ul')?.textContent).toContain(seen)); };
    await go(t('mkt_adm_reports'), 'benim');
    await fireEvent.click(button(t('mkt_adm_revoke')));
    await waitFor(() => expect(sent('/packages/gece.tema/revoke')).toEqual({ method: 'POST', body: { reason: 'çünkü' } }));
    await go(t('mkt_packages'), 'zararlı');
    await fireEvent.click(button(t('mkt_adm_restore')));
    await waitFor(() => expect(sent('/packages/gece.tema/restore')?.method).toBe('POST'));
    await go(t('mkt_adm_publishers'), 'gece');
    await waitFor(() => expect(button(t('mkt_adm_suspend')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_suspend')));
    await waitFor(() => expect(sent('/publishers/p1/suspended')).toEqual({ method: 'PUT', body: { suspended: true, reason: 'çünkü' } }));
    await go(t('mkt_adm_bots'), 'Yardımcı');
    prompt.mockResolvedValueOnce(' bot-1 ');
    await waitFor(() => expect(button(t('mkt_adm_bot_link')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_bot_link')));
    await waitFor(() => expect(sent('/bots/b1')).toEqual({ method: 'PATCH', body: { executableBotId: 'bot-1' } }));
  });
});
