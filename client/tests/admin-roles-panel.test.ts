// Who may do what on the whole installation, in the administration panel (js/admin/AdminRoles.svelte).
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminRoles from '../js/admin/AdminRoles.svelte';
import { t } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async (_options: { message: string }) => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const button = (name: string, index = 0): HTMLButtonElement => {
  const found = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === name)[index];
  if (!found) throw new Error(`no button ${name}: ${document.body.textContent}`);
  return found;
};
const hasButton = (name: string): boolean => [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === name);
const field = (label: string): HTMLInputElement | HTMLSelectElement => {
  const found = [...document.querySelectorAll('label')].find((l) => l.textContent?.trim().startsWith(label))?.querySelector('input, select');
  if (!found) throw new Error(`no field ${label}`);
  return found as HTMLInputElement;
};

const request = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const notify = vi.fn();
let data: Record<string, unknown>;
let queued: Record<string, Response[]>;
const sent = (method: string, path: string) => request.mock.calls.filter(([p, init]) => p === path && init?.method === method).map(([, init]) => (init!.body ? JSON.parse(String(init!.body)) : null));

beforeEach(() => {
  notify.mockReset(); request.mockReset(); confirm.mockReset(); confirm.mockResolvedValue(true); queued = {};
  data = {
    capabilities: ['users.read', 'network.ban', 'unknown.thing'],
    roles: [
      { id: 'auditor', name: 'auditor', builtIn: true, capabilities: ['users.read'] },
      { id: 'r1', name: 'Yardımcılar', builtIn: false, capabilities: ['users.read', 'network.ban'] },
    ],
    grants: [
      { userId: 'u1', username: 'ayse', roleId: 'r1', grantedAt: 1, expiresAt: Date.UTC(2030, 0, 1) },
      { userId: 'u2', username: null, roleId: 'gone', grantedAt: 1, expiresAt: null },
    ],
  };
  request.mockImplementation(async (path, init) => {
    const next = queued[`${init?.method ?? 'GET'} ${path.split('?')[0]}`]?.shift();
    if (next) return next;
    if (path === '/roles' && !init) return answer(data);
    if (path.startsWith('/users?')) return answer({ users: [{ _id: 'u3', username: 'Mehmet' }] });
    return answer({ ok: true });
  });
});
afterEach(() => cleanup());

const open = async (canManage = true): Promise<void> => {
  render(AdminRoles, { request, notify, canManage, guard: (run: () => Promise<void>) => run() });
  await waitFor(() => expect(document.querySelector('[aria-labelledby="admin-role-grants"]')).not.toBeNull());
};

it('says when the roles cannot be had, and shows nothing', async () => {
  request.mockResolvedValueOnce(answer({ error: 'missing_capability' }, 403));
  render(AdminRoles, { request, notify, canManage: true, guard: (run: () => Promise<void>) => run() });
  await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.any(String), 'error'));
  expect(document.querySelector('section')).toBeNull();
});

it('only shows what one may not change', async () => {
  await open(false);
  expect(document.body.textContent).toContain('@ayse');
  expect(document.body.textContent).toContain('@u2');
  expect(document.body.textContent).toContain('gone');
  expect(hasButton(t('adm_role_take'))).toBe(false);
  expect(hasButton(t('adm_role_edit'))).toBe(false);
  expect(document.querySelector('form')).toBeNull();
  expect(document.body.textContent).toContain(t('adm_role_builtin'));
  expect(document.body.textContent).toContain(t('adm_role_custom'));
});

it('says nobody has a role', async () => {
  data.grants = [];
  await open();
  expect(document.body.textContent).toContain(t('adm_role_nobody'));
});

describe('giving a role', () => {
  const give = async (who: string, role: string, days = ''): Promise<void> => {
    await fireEvent.input(field(t('adm_role_username')), { target: { value: who } });
    await fireEvent.change(field(t('adm_role_role')), { target: { value: role } });
    await fireEvent.change(field(t('adm_role_until')), { target: { value: days } });
    await fireEvent.submit(document.querySelector('form.line')!);
  };

  it('finds the person by name, for good or for some days', async () => {
    await open();
    await give(' @mehmet ', 'r1');
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_role_given'), 'success'));
    expect(sent('PUT', '/users/u3/roles/r1')).toEqual([{ expiresAt: null }]);
    expect((field(t('adm_role_username')) as HTMLInputElement).value).toBe('');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    await give('mehmet', 'auditor', '7');
    await waitFor(() => expect(sent('PUT', '/users/u3/roles/auditor')).toEqual([{ expiresAt: now + 7 * 86_400_000 }]));
    vi.restoreAllMocks();
  });

  it('says who is not there, a search that failed and a refusal', async () => {
    await open();
    await give('kimse', 'r1');
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_role_err_user_not_found'), 'error'));
    queued['GET /users'] = [answer({}, 500)];
    await give('mehmet', 'r1');
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    queued['PUT /users/u3/roles/r1'] = [answer({ error: 'more_than_you_have' }, 403)];
    await give('mehmet', 'r1');
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(3));
    expect(notify.mock.calls.every(([, kind]) => kind === 'error')).toBe(true);
    expect((field(t('adm_role_username')) as HTMLInputElement).value).toBe('mehmet');
  });
});

it('takes a role away after a yes', async () => {
  await open();
  confirm.mockResolvedValueOnce(false);
  await fireEvent.click(button(t('adm_role_take'), 1));
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(confirm.mock.calls[0]![0].message).toContain('u2');
  expect(sent('DELETE', '/users/u2/roles/gone')).toEqual([]);
  await fireEvent.click(button(t('adm_role_take')));
  await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_role_taken'), 'success'));
  expect(sent('DELETE', '/users/u1/roles/r1')).toHaveLength(1);
});

describe('roles of its own', () => {
  it('makes one with a name and what it may do', async () => {
    await open();
    expect(button(t('adm_role_save')).disabled).toBe(true);
    await fireEvent.input(field(t('adm_role_name')), { target: { value: '  Yeni  ' } });
    const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.at(-1)?.parentElement?.textContent).toContain('unknown.thing');
    await fireEvent.click(boxes[1]!);
    await fireEvent.submit(button(t('adm_role_save')).closest('form')!);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_role_saved'), 'success'));
    expect(sent('POST', '/roles')).toEqual([{ name: 'Yeni', capabilities: ['network.ban'] }]);
    expect((field(t('adm_role_name')) as HTMLInputElement).value).toBe('');
  });

  it('changes one, keeps the form on a refusal, and can stop changing', async () => {
    await open();
    await fireEvent.click(button(t('adm_role_edit')));
    expect(document.querySelector('#admin-role-own')?.textContent).toBe(t('adm_role_edit'));
    expect((field(t('adm_role_name')) as HTMLInputElement).value).toBe('Yardımcılar');
    queued['PUT /roles/r1'] = [answer({ error: 'name_taken' }, 409)];
    await fireEvent.submit(button(t('adm_role_save')).closest('form')!);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.any(String), 'error'));
    expect(hasButton(t('cancel'))).toBe(true);
    await fireEvent.submit(button(t('adm_role_save')).closest('form')!);
    await waitFor(() => expect(sent('PUT', '/roles/r1')).toHaveLength(2));
    await waitFor(() => expect(hasButton(t('cancel'))).toBe(false));
    await fireEvent.click(button(t('adm_role_edit')));
    await fireEvent.click(button(t('cancel')));
    expect(document.querySelector('#admin-role-own')?.textContent).toBe(t('adm_role_new'));
  });

  it('deletes one after a yes, and stops changing it', async () => {
    await open();
    confirm.mockResolvedValueOnce(false);
    await fireEvent.click(button(t('adm_role_delete')));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(sent('DELETE', '/roles/r1')).toEqual([]);
    await fireEvent.click(button(t('adm_role_edit')));
    await fireEvent.click(button(t('adm_role_delete')));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('adm_role_deleted'), 'success'));
    expect(document.querySelector('#admin-role-own')?.textContent).toBe(t('adm_role_new'));
    // Deleting another role leaves the one being changed alone.
    await fireEvent.click(button(t('adm_role_edit')));
    queued['DELETE /roles/r1'] = [answer({ error: 'role_in_use' }, 409)];
    await fireEvent.click(button(t('adm_role_delete')));
    await waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.any(String), 'error'));
    expect(document.querySelector('#admin-role-own')?.textContent).toBe(t('adm_role_edit'));
  });
});
