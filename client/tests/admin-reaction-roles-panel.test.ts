// Roles by reaction in every community, in the administration panel (js/admin/AdminReactionRoles.svelte).
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import AdminReactionRoles from '../js/admin/AdminReactionRoles.svelte';
import { t } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const rule = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, serverId: 's1', channelId: 'c1', messageId: 'm1', emoji: '⭐', roleId: 'r1', exclusive: false, roleName: null, serverName: null, ...over });
const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const notify = vi.fn();
let pages: Record<number, { rules: unknown[]; page: number; pages: number }>;
let queued: Response[];
const button = (name: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};

beforeEach(() => {
  request.mockReset(); notify.mockReset(); confirm.mockReset(); confirm.mockResolvedValue(true); queued = [];
  pages = { 1: { rules: [rule('a', { exclusive: true, roleName: 'Oyuncu', serverName: 'Bahçe' })], page: 1, pages: 2 }, 2: { rules: [rule('b')], page: 2, pages: 2 } };
  request.mockImplementation(async (path, init) => {
    if (init) return queued.shift() ?? answer({ ok: true });
    const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
    return answer(pages[page] ?? { rules: [], page, pages: 2 });
  });
});
afterEach(() => cleanup());

const open = async (canManage = true): Promise<void> => {
  render(AdminReactionRoles, { request, notify, canManage, guard: (run: () => Promise<void>) => run() });
  await waitFor(() => expect(document.querySelectorAll('li')).toHaveLength(1));
};

it('shows the rules with their names, page by page, and goes back from a page that emptied', async () => {
  await open(false);
  expect(document.body.textContent).toContain('Oyuncu');
  expect(document.body.textContent).toContain('Bahçe');
  expect(document.body.textContent).toContain(t('rr_exclusive'));
  expect(document.querySelector('form:not(.search)')).toBeNull();
  await fireEvent.click(button(t('markup_sonraki_acceaf9')));
  await waitFor(() => expect(document.body.textContent).toContain('r1'));
  expect(document.body.textContent).toContain('s1');
  await fireEvent.click(button(t('adm_prev', '← Önceki')));
  await waitFor(() => expect(document.body.textContent).toContain('Oyuncu'));
  pages[2] = { rules: [], page: 2, pages: 2 };
  await fireEvent.click(button(t('markup_sonraki_acceaf9')));
  await waitFor(() => expect(request.mock.calls.filter(([p]) => p.includes('page=1')).length).toBeGreaterThanOrEqual(3));
  await waitFor(() => expect(document.body.textContent).toContain('Oyuncu'));
});

it('says a list that could not be had, and that there are none', async () => {
  request.mockResolvedValueOnce(answer({}, 500));
  render(AdminReactionRoles, { request, notify, canManage: false, guard: (run: () => Promise<void>) => run() });
  await waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
  pages[1] = { rules: [], page: 1, pages: 1 };
  await fireEvent.input(document.querySelector('input[type="search"]')!, { target: { value: '  bahçe ' } });
  await fireEvent.submit(document.querySelector('form.search')!);
  await waitFor(() => expect(document.body.textContent).toContain(t('adm_no_reaction_roles', 'Reaction rol kuralı yok')));
  expect(request.mock.calls.at(-1)?.[0]).toContain('q=bah%C3%A7e');
});

it('adds a rule only with every field, keeps the message for the next one, and says a refusal', async () => {
  await open();
  await fireEvent.submit(document.querySelector('form:not(.search)')!);
  await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_all_required', 'Tüm alanlar zorunlu'), 'error'));
  const inputs = [...document.querySelectorAll<HTMLInputElement>('form:not(.search) input.field-input')];
  for (const [i, value] of [' s1 ', 'c1', 'm1', '⭐', 'r2'].entries()) await fireEvent.input(inputs[i]!, { target: { value } });
  await fireEvent.click(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  queued = [answer({ error: 'nothing known' }, 400)];
  await fireEvent.submit(document.querySelector('form:not(.search)')!);
  await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
  expect(notify.mock.calls[1]![1]).toBe('error');
  expect(inputs[4]!.value).toBe('r2');
  await fireEvent.submit(document.querySelector('form:not(.search)')!);
  await waitFor(() => expect(notify).toHaveBeenLastCalledWith(t('ui_reaction_rol_eklendi'), 'success'));
  const sent = request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init!.body)));
  expect(sent.at(-1)).toEqual({ serverId: 's1', channelId: 'c1', messageId: 'm1', emoji: '⭐', roleId: 'r2', exclusive: true });
  expect([inputs[0]!.value, inputs[3]!.value, inputs[4]!.value]).toEqual([' s1 ', '', '']);
});

it('deletes a rule after a yes', async () => {
  await open();
  confirm.mockResolvedValueOnce(false);
  await fireEvent.click(document.querySelector<HTMLButtonElement>('li button')!);
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  await fireEvent.click(document.querySelector<HTMLButtonElement>('li button')!);
  await waitFor(() => expect(notify).toHaveBeenCalledWith(t('ui_kural_silindi'), 'success'));
  expect(request.mock.calls.find(([, init]) => init?.method === 'DELETE')?.[0]).toBe('/reaction-roles/a');
});
