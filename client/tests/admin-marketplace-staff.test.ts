// What staff does for the marketplace, beyond tests/marketplace-packages.test.ts: every list and its variants, pages,
// searching, looking at the signed bytes, and every button of a bot.
import { generateKeyPairSync, sign, webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminMarketplace from '../js/admin/AdminMarketplace.svelte';
import { t } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async (_options: object) => true));
const prompt = vi.hoisted(() => vi.fn(async (_options: object): Promise<string | null> => 'çünkü'));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm, promptProductText: prompt }));

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const button = (name: string, index = 0): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === name)[index];
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};
const hasButton = (name: string): boolean => [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === name);

const version = (over: Record<string, unknown> = {}) => ({
  _id: 'v1', packageId: 'gece.tema', version: '1.0.0', digest: 'ab', publicKey, kind: 'theme', handle: 'gece', publisherName: 'Gece', domain: 'gece.dev', verifiedAt: 1,
  before: null, beforePermissions: null, manifest: { name: 'Tema', summary: 'Koyu', permissions: [], changelog: 'İlk sürüm' }, ...over,
});
const rows: Record<string, Record<string, unknown[]>> = {};
const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const notify = vi.fn();
let queued: Record<string, Response[]>;
const sent = (path: string) => request.mock.calls.filter(([p, init]) => init && p === `/admin/marketplace${path}`).map(([, init]) => ({ method: init!.method, body: init!.body ? JSON.parse(String(init!.body)) : undefined }));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  notify.mockReset(); request.mockReset(); confirm.mockReset(); confirm.mockResolvedValue(true); prompt.mockReset(); prompt.mockResolvedValue('çünkü');
  queued = {};
  Object.assign(rows, {
    waiting: { versions: [version()] }, reports: { reports: [] }, packages: { packages: [] }, publishers: { publishers: [] }, bots: { bots: [] },
  });
  request.mockImplementation(async (path, init) => {
    const key = `${init?.method ?? 'GET'} ${path.split('?')[0]}`;
    const next = queued[key]?.shift();
    if (next) return next;
    if (init) return answer({ ok: true });
    const view = /\/admin\/marketplace\/(\w+)\?/.exec(path)?.[1];
    return answer(view ? rows[view] : {});
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async (view?: string, seen?: string): Promise<void> => {
  render(AdminMarketplace, { request, notify, guard: (run: () => Promise<void>) => run() });
  await waitFor(() => expect(document.querySelector('.market ul')).not.toBeNull());
  if (view) {
    await fireEvent.click(button(t(view)));
    if (seen) await waitFor(() => expect(document.querySelector('.market ul')?.textContent).toContain(seen));
  }
};

describe('new versions', () => {
  it('shows who sent what, and that nothing is waiting', async () => {
    await open();
    const text = document.querySelector('.market ul')!.textContent!;
    expect(text).toContain(t('mkt_verified', undefined, { domain: 'gece.dev' }));
    expect(text).toContain(t('mkt_wants_nothing'));
    expect(text).toContain('İlk sürüm');
    expect(text).not.toContain('→');
    cleanup();
    rows.waiting = { versions: [version({ verifiedAt: null, domain: null, manifest: { name: 'Tema', summary: '', permissions: ['messages:read'] }, before: '0.9.0', beforePermissions: ['messages:read'] })] };
    await open();
    expect(document.body.textContent).toContain(t('mkt_not_verified'));
    expect(document.body.textContent).not.toContain(t('mkt_adm_new_rights', undefined, { list: '' }).slice(0, 10));
    cleanup();
    rows.waiting = {};
    render(AdminMarketplace, { request, notify, guard: (run: () => Promise<void>) => run() });
    await waitFor(() => expect(document.body.textContent).toContain(t('mkt_adm_empty')));
  });

  it('approves only after a yes, and says a refusal', async () => {
    rows.waiting = { versions: [version({ manifest: { name: 'Ek', summary: '', permissions: ['messages:send'] } })] };
    await open();
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(button(t('mkt_adm_approve')));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(sent('/versions/v1/review')).toEqual([]);
    queued['POST /admin/marketplace/versions/v1/review'] = [answer({ error: 'own_package' }, 403)];
    await fireEvent.click(button(t('mkt_adm_approve')));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('mkt_adm_own'), 'error'));
    queued['POST /admin/marketplace/versions/v1/review'] = [new Response('', { status: 500 })];
    await fireEvent.click(button(t('mkt_adm_approve')));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('adm_op_failed'), 'error'));
    await fireEvent.click(button(t('mkt_adm_approve')));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('mkt_adm_done'), 'success'));
    expect(sent('/versions/v1/review').at(-1)).toEqual({ method: 'POST', body: { decision: 'approve', digest: 'ab' } });
  });

  it('does nothing when the reason was not given at all', async () => {
    await open();
    prompt.mockResolvedValueOnce(null);
    await fireEvent.click(button(t('mkt_adm_reject')));
    await waitFor(() => expect(prompt).toHaveBeenCalled());
    expect(notify).not.toHaveBeenCalled();
    expect(sent('/versions/v1/review')).toEqual([]);
  });

  it('hands over the signed bytes, and only those', async () => {
    const text = JSON.stringify({ id: 'gece.tema', version: '1.0.0' });
    const good = { id: 'gece.tema', version: '1.0.0', digest: 'ab', publicKey, package: text, signature: sign(null, Buffer.from(`bridge-package/v1\n${text}`), keys.privateKey).toString('base64url') };
    const url = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: url, revokeObjectURL: revoke }));
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await open();
    const look = '/marketplace/packages/gece.tema/versions/1.0.0/download';
    queued[`GET ${look}`] = [answer({}, 404), answer({ ...good, package: text.replace('1.0.0', '2.0.0') }), answer(good)];
    await fireEvent.click(button(t('mkt_adm_look')));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('mkt_err_not_available'), 'error'));
    await fireEvent.click(button(t('mkt_adm_look')));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('mkt_err_signature'), 'error'));
    vi.useFakeTimers();
    try {
      await fireEvent.click(button(t('mkt_adm_look')));
      await vi.waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
      expect(url).toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      expect(revoke).toHaveBeenCalledWith('blob:x');
    } finally { vi.useRealTimers(); clicked.mockRestore(); }
  });
});

describe('reports', () => {
  it('stops what was reported, or closes the report', async () => {
    rows.reports = { reports: [
      { _id: 'r1', packageId: 'gece.tema', version: '1.0.0', reason: 'copied', detail: '', reporter: null, kind: 'theme', state: 'listed' },
      { _id: 'r2', packageId: 'gece.eski', version: null, reason: 'unknown-reason', detail: 'eski', reporter: 'ali', kind: 'game', state: 'revoked' },
    ] };
    await open('mkt_adm_reports', 'gece.eski');
    expect(document.body.textContent).toContain('@ali');
    expect(document.body.textContent).toContain('unknown-reason');
    expect([...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === t('mkt_adm_revoke'))).toHaveLength(1);
    await fireEvent.click(button(t('mkt_adm_close'), 1));
    await waitFor(() => expect(sent('/reports/r2/close')).toEqual([{ method: 'POST', body: { reason: 'çünkü' } }]));
  });
});

describe('packages', () => {
  it('searches, features and stops them', async () => {
    rows.packages = { packages: [
      { _id: 'gece.tema', kind: 'theme', state: 'listed', featured: true, reason: null, version: null, name: null, handle: 'gece', suspendedAt: null, installs: 0, reports: 0 },
    ] };
    await open('mkt_packages', 'gece.tema');
    expect(document.body.textContent).toContain('⭐');
    await fireEvent.input(document.querySelector('input[type="search"]')!, { target: { value: '  gece ' } });
    await fireEvent.submit(document.querySelector('form.row')!);
    await waitFor(() => expect(request.mock.calls.some(([p]) => p.includes('q=gece'))).toBe(true));
    await fireEvent.click(button(t('mkt_adm_unfeature')));
    await waitFor(() => expect(sent('/packages/gece.tema/featured')).toEqual([{ method: 'PUT', body: { featured: false } }]));
    await waitFor(() => expect(button(t('mkt_adm_revoke')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_revoke')));
    await waitFor(() => expect(sent('/packages/gece.tema/revoke')).toEqual([{ method: 'POST', body: { reason: 'çünkü' } }]));
  });

  it('goes through pages, and back from a page that emptied', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ _id: `p${i}`, kind: 'theme', state: 'listed', featured: false, reason: null, version: '1.0.0', name: `P${i}`, handle: 'h', suspendedAt: null, installs: 1, reports: 2 }));
    rows.packages = { packages: many };
    await open('mkt_packages', 'P49');
    expect(button(t('adm_prev', '← Önceki')).disabled).toBe(true);
    await fireEvent.click(button(t('markup_sonraki_acceaf9')));
    await waitFor(() => expect(request.mock.calls.some(([p]) => p.includes('offset=50'))).toBe(true));
    await waitFor(() => expect(button(t('adm_prev', '← Önceki')).disabled).toBe(false));
    // The next page turns out empty: back to the one before.
    queued['GET /admin/marketplace/packages'] = [answer({ packages: [] })];
    await fireEvent.click(button(t('markup_sonraki_acceaf9')));
    await waitFor(() => expect(request.mock.calls.filter(([p]) => p.includes('offset=50')).length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(document.querySelector('.market ul')?.textContent).toContain('P49'));
    await fireEvent.click(button(t('adm_prev', '← Önceki')));
    await waitFor(() => expect(request.mock.calls.at(-1)?.[0]).toContain('offset=0'));
    await waitFor(() => expect(button(t('adm_prev', '← Önceki')).disabled).toBe(true));
  });

  it('says a list that could not be had', async () => {
    await open();
    queued['GET /admin/marketplace/publishers'] = [answer({}, 500)];
    await fireEvent.click(button(t('mkt_adm_publishers')));
    await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    expect(document.querySelector('.market ul')).toBeNull();
  });
});

describe('publishers', () => {
  it('lets a stopped one go again', async () => {
    rows.publishers = { publishers: [
      { _id: 'p1', handle: 'gece', name: 'Gece', domain: 'gece.dev', verifiedAt: 1, suspendedAt: 5, reason: null, packages: 2 },
    ] };
    await open('mkt_adm_publishers', 'Gece');
    expect(document.body.textContent).toContain(t('mkt_verified', undefined, { domain: 'gece.dev' }));
    expect(document.body.textContent).toContain(t('mkt_blocked', undefined, { reason: '' }));
    await fireEvent.click(button(t('mkt_adm_unsuspend')));
    await waitFor(() => expect(sent('/publishers/p1/suspended')).toEqual([{ method: 'PUT', body: { suspended: false } }]));
  });
});

describe('bots', () => {
  const bot = (over: Record<string, unknown> = {}) => ({ id: 'b1', name: 'Yardımcı', description: 'Yardım eder', approved: true, featured: true, verified: true, executableBotId: 'bot-9', ...over });

  it('takes back, features, verifies, links and deletes', async () => {
    rows.bots = { bots: [bot()] };
    await open('mkt_adm_bots', 'Yardım eder');
    expect(document.body.textContent).toContain('✓');
    expect(document.body.textContent).toContain('bot-9');
    await fireEvent.click(button(t('mkt_adm_revoke')));
    await waitFor(() => expect(sent('/bots/b1')[0]).toEqual({ method: 'PATCH', body: { approved: false, reason: 'çünkü' } }));
    await waitFor(() => expect(button(t('mkt_adm_unfeature')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_unfeature')));
    await waitFor(() => expect(sent('/bots/b1')[1]?.body).toEqual({ featured: false }));
    await waitFor(() => expect(button(t('mkt_adm_unverify')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_unverify')));
    await waitFor(() => expect(sent('/bots/b1')[2]?.body).toEqual({ verified: false }));
    prompt.mockResolvedValueOnce(null);
    await waitFor(() => expect(button(t('mkt_adm_bot_link')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_bot_link')));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    expect(sent('/bots/b1')).toHaveLength(3);
    prompt.mockResolvedValueOnce('  ');
    await fireEvent.click(button(t('mkt_adm_bot_link')));
    await waitFor(() => expect(sent('/bots/b1')[3]?.body).toEqual({ executableBotId: null }));
    confirm.mockResolvedValueOnce(false);
    await waitFor(() => expect(button(t('ui_botu_sil', 'Botu sil')).disabled).toBe(false));
    await fireEvent.click(button(t('ui_botu_sil', 'Botu sil')));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(sent('/bots/b1').filter((one) => one.method === 'DELETE')).toEqual([]);
    await fireEvent.click(button(t('ui_botu_sil', 'Botu sil')));
    await waitFor(() => expect(sent('/bots/b1').filter((one) => one.method === 'DELETE')).toHaveLength(1));
  });

  it('approves, features and verifies one that is new, and searches bots', async () => {
    rows.bots = { bots: [bot({ approved: false, featured: false, verified: false, description: null, executableBotId: null })] };
    await open('mkt_adm_bots', 'Yardımcı');
    expect(document.querySelector('input[type="search"]')?.getAttribute('placeholder')).toBe(t('attr_bot_ara_0294678', 'Bot ara'));
    await fireEvent.click(button(t('mkt_adm_approve')));
    await waitFor(() => expect(sent('/bots/b1')[0]?.body).toEqual({ approved: true }));
    await waitFor(() => expect(button(t('mkt_adm_feature')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_adm_feature')));
    await waitFor(() => expect(sent('/bots/b1')[1]?.body).toEqual({ featured: true }));
    await waitFor(() => expect(button(t('mkt_pub_verify')).disabled).toBe(false));
    await fireEvent.click(button(t('mkt_pub_verify')));
    await waitFor(() => expect(sent('/bots/b1')[2]?.body).toEqual({ verified: true }));
    expect(hasButton(t('mkt_adm_revoke'))).toBe(false);
  });
});
