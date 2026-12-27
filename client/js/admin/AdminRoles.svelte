<!-- client/js/admin/AdminRoles.svelte -->
<!--
  Who may do what on the whole installation (server/routes/admin/roles.ts). The server decides; this only leaves out what
  it would refuse anyway. `request` belongs to the panel's session: after a logout it throws, and nothing is shown.
-->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { t, localeTag } from '../core/i18n/reactive.svelte.ts';
  import { confirmProductAction } from '../core/product-dialog.ts';
  import { builtInRoleName, capabilityName, refusalText } from './role-names.ts';

  interface Role { id: string; name: string; builtIn: boolean; capabilities: string[] }
  interface Grant { userId: string; username: string | null; roleId: string; grantedAt: number; expiresAt: number | null }
  interface Props {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    canManage: boolean;
    notify: (message: string, kind: 'success' | 'error') => void;
    guard: (run: () => Promise<void>) => Promise<void>;
  }
  const { request, canManage, notify, guard }: Props = $props();

  let roles = $state<Role[]>([]);
  let grants = $state<Grant[]>([]);
  let capabilities = $state<string[]>([]);
  let ready = $state(false);
  let busy = $state(false);

  let username = $state('');
  let roleId = $state('');
  let days = $state('');
  let editing = $state<string | null>(null);
  let name = $state('');
  let chosen = $state<string[]>([]);

  const DAY = 86_400_000;
  const roleName = (id: string): string => {
    const role = roles.find((one) => one.id === id);
    return !role ? id : role.builtIn ? builtInRoleName(role.id) : role.name;
  };
  const json = (method: string, body: unknown): RequestInit =>
    ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function load(): Promise<void> {
    const answer = await request('/roles');
    if (!answer.ok) return notify(await refusalText(answer), 'error');
    const data = await answer.json() as { roles: Role[]; grants: Grant[]; capabilities: string[] };
    ({ roles, grants, capabilities } = data);
    ready = true;
  }

  async function act(run: () => Promise<Response | null>, done: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await guard(async () => {
        const answer = await run();
        if (!answer) return;
        if (!answer.ok) return notify(await refusalText(answer), 'error');
        notify(done, 'success');
        await load();
      });
    } finally { busy = false; }
  }

  const give = (): Promise<void> => act(async () => {
    const wanted = username.trim().replace(/^@/, '').toLowerCase();
    const found = await request(`/users?${new URLSearchParams({ q: wanted, limit: '100' })}`);
    if (!found.ok) return found;
    const { users } = await found.json() as { users: { _id: string; username: string }[] };
    const user = users.find((one) => one.username.toLowerCase() === wanted);
    if (!user) { notify(t('adm_role_err_user_not_found'), 'error'); return null; }
    const expiresAt = days ? Date.now() + Number(days) * DAY : null;
    const answer = await request(`/users/${encodeURIComponent(user._id)}/roles/${encodeURIComponent(roleId)}`, json('PUT', { expiresAt }));
    if (answer.ok) username = '';
    return answer;
  }, t('adm_role_given'));

  const take = (grant: Grant): Promise<void> => act(async () => {
    if (!await confirmProductAction({
      title: t('adm_role_take'), confirmLabel: t('adm_role_take'), tone: 'danger',
      message: t('adm_role_take_q', undefined, { user: grant.username ?? grant.userId, role: roleName(grant.roleId) }),
    })) return null;
    return request(`/users/${encodeURIComponent(grant.userId)}/roles/${encodeURIComponent(grant.roleId)}`, { method: 'DELETE' });
  }, t('adm_role_taken'));

  function edit(role: Role | null): void {
    editing = role?.id ?? null;
    name = role?.name ?? '';
    chosen = role ? [...role.capabilities] : [];
  }

  const save = (): Promise<void> => act(async () => {
    const answer = await request(editing ? `/roles/${encodeURIComponent(editing)}` : '/roles',
      json(editing ? 'PUT' : 'POST', { name: name.trim(), capabilities: chosen }));
    if (answer.ok) edit(null);
    return answer;
  }, t('adm_role_saved'));

  const remove = (role: Role): Promise<void> => act(async () => {
    if (!await confirmProductAction({
      title: t('adm_role_delete'), confirmLabel: t('adm_role_delete'), tone: 'danger',
      message: t('adm_role_delete_q', undefined, { role: role.name }),
    })) return null;
    const answer = await request(`/roles/${encodeURIComponent(role.id)}`, { method: 'DELETE' });
    if (answer.ok && editing === role.id) edit(null);
    return answer;
  }, t('adm_role_deleted'));

  onMount(() => { void untrack(() => guard(load)); });
</script>

<div class="roles" data-testid="admin-roles">
  <p class="note">{t('adm_roles_intro')}</p>
  {#if ready}
    <section aria-labelledby="admin-role-grants">
      <h3 id="admin-role-grants">{t('adm_role_people')}</h3>
      {#if canManage}
        <form class="line" onsubmit={(event) => { event.preventDefault(); void give(); }}>
          <label>{t('adm_role_username')}<input bind:value={username} required maxlength="64" autocomplete="off" /></label>
          <label>{t('adm_role_role')}
            <select bind:value={roleId} required>
              <option value="" disabled></option>
              {#each roles as role (role.id)}<option value={role.id}>{roleName(role.id)}</option>{/each}
            </select>
          </label>
          <label>{t('adm_role_until')}
            <select bind:value={days}>
              <option value="">{t('adm_role_forever')}</option>
              {#each [1, 7, 30, 90] as count (count)}<option value={String(count)}>{t('adm_role_days', undefined, { count })}</option>{/each}
            </select>
          </label>
          <button type="submit" disabled={busy || !username.trim() || !roleId}>{t('adm_role_give')}</button>
        </form>
      {/if}
      <ul>
        {#each grants as grant (`${grant.userId} ${grant.roleId}`)}
          <li>
            <span><strong>@{grant.username ?? grant.userId}</strong> · {roleName(grant.roleId)}
              {#if grant.expiresAt}<small>{t('adm_role_ends', undefined, { date: new Date(grant.expiresAt).toLocaleString(localeTag()) })}</small>{/if}</span>
            {#if canManage}<button type="button" class="danger" disabled={busy} onclick={() => void take(grant)}>{t('adm_role_take')}</button>{/if}
          </li>
        {:else}<li class="note">{t('adm_role_nobody')}</li>{/each}
      </ul>
    </section>

    <section aria-labelledby="admin-role-list">
      <h3 id="admin-role-list">{t('adm_roles')}</h3>
      <ul>
        {#each roles as role (role.id)}
          <li>
            <details>
              <summary>{roleName(role.id)} <small>{role.builtIn ? t('adm_role_builtin') : t('adm_role_custom')}</small></summary>
              <p class="note">{role.capabilities.map(capabilityName).join(' · ')}</p>
            </details>
            {#if canManage && !role.builtIn}
              <span class="buttons">
                <button type="button" disabled={busy} onclick={() => edit(role)}>{t('adm_role_edit')}</button>
                <button type="button" class="danger" disabled={busy} onclick={() => void remove(role)}>{t('adm_role_delete')}</button>
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    </section>

    {#if canManage}
      <section aria-labelledby="admin-role-own">
        <h3 id="admin-role-own">{editing ? t('adm_role_edit') : t('adm_role_new')}</h3>
        <form onsubmit={(event) => { event.preventDefault(); void save(); }}>
          <label>{t('adm_role_name')}<input bind:value={name} required maxlength="60" autocomplete="off" /></label>
          <fieldset>
            <legend>{t('adm_role_may')}</legend>
            {#each capabilities as capability (capability)}
              <label class="check"><input type="checkbox" value={capability} bind:group={chosen} />{capabilityName(capability)}</label>
            {/each}
          </fieldset>
          <span class="buttons">
            <button type="submit" disabled={busy || !name.trim() || !chosen.length}>{t('adm_role_save')}</button>
            {#if editing}<button type="button" onclick={() => edit(null)}>{t('cancel')}</button>{/if}
          </span>
        </form>
      </section>
    {/if}
  {/if}
</div>

<style>
  .roles { display: grid; gap: 24px; max-width: 860px; color: var(--bridge-text); font-size: calc(13px * var(--font-scale, 1)); }
  section { background: var(--bridge-surface2); border: 1px solid var(--border-subtle); border-radius: 12px; padding: 20px; }
  h3 { margin: 0 0 14px; font-size: calc(15px * var(--font-scale, 1)); }
  .note, small { color: var(--bridge-muted); }
  .note { margin: 0; line-height: 1.5; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border-subtle); overflow-wrap: anywhere; }
  li:last-child { border-bottom: 0; }
  summary { cursor: pointer; min-height: 24px; }
  details p { padding-top: 8px; }
  .line { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-bottom: 12px; }
  .line label { flex: 1 1 160px; }
  label { display: grid; gap: 5px; color: var(--bridge-muted); }
  input:not([type='checkbox']), select { min-height: 36px; padding: 6px 10px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; }
  fieldset { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; margin: 14px 0; padding: 14px; border: 1px solid var(--border-subtle); border-radius: 8px; }
  .check { display: flex; align-items: center; gap: 8px; color: var(--bridge-text); }
  .buttons { display: flex; flex-wrap: wrap; gap: 8px; }
  button { min-height: 36px; padding: 6px 14px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bridge-surface3); color: var(--bridge-text); font: inherit; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .danger { color: var(--bridge-danger); }
  :is(button, input, select, summary):focus-visible { outline: 2px solid var(--bridge-blue); outline-offset: 2px; }
</style>
