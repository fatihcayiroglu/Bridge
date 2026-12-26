<!-- client/js/core/settings/tabs/PasswordPart.svelte — another password, none any more, or one again. The server checks the present
     one or asks for a fresh proof (step-up.ts), ends every other session and gives this one a new token. -->
<script lang="ts">
  import { localeTick, t } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { saveToken } from '../../auth-compat.ts';
  import { getAPI } from '../../globals.ts';
  import { passwordProblem } from '../../password-policy.ts';
  import { noteLeaked, passwordAdvice, passwordStrength, strengthText } from '../../registration-rules.ts';
  import SecretField from './SecretField.svelte';
  import { forgetOn, type Change } from './change.ts';

  let { username, has, change: changed = null, ondone }: { username: string; has: boolean; change?: Change | null; ondone: () => void } = $props();

  let open    = $state(false);
  let current = $state('');
  let next    = $state('');
  let busy    = $state(false);
  let wrong   = $state<'current' | 'next' | null>(null);
  let said    = $state<{ text: string; good: boolean } | null>(null);
  let asks    = $state(false);
  $effect(() => forgetOn(changed, 'password', () => { said = null; wrong = null; asks = false; }));
  /** The leaked one that the server refused. The rules know it too (`noteLeaked`), and are asked again when it changes. */
  let refused = $state('');
  const level = $derived.by(() => { void refused; return next ? passwordStrength(next, username) : null; });
  const words = $derived.by(() => { void refused; void localeTick(); return strengthText(next, username); });

  function putAway(): void { open = false; asks = false; current = ''; next = ''; wrong = null; }
  function refuse(text: string, field: typeof wrong = null): void { said = { text, good: false }; wrong = field; }

  async function change(): Promise<void> {
    if (busy) return;
    said = null; wrong = null;
    if (has && !current) return refuse(t('ui_parolanizi_girin'), 'current');
    if (passwordProblem(next, username)) return refuse(passwordAdvice(next, username), 'next');
    const path = has ? '/change-password' : '/password/set', done = has ? t('sec_password_done') : t('sec_password_set_done');
    await send(path, has ? { currentPassword: current, newPassword: next } : { newPassword: next }, done, (res, answer) => {
        if (res.status === 429) refuse(t('auth_too_many_attempts'));
        else if (answer.code === 'PASSWORD_LEAKED') { noteLeaked(next); refused = next; refuse(t('auth_err_password_leaked'), 'next'); }
        else if (typeof answer.code === 'string') refuse(passwordAdvice(next, username), 'next');
        else if (res.status === 400) refuse(t('sec_password_wrong'), 'current');
        else refuse(t('sec_password_failed'));
    });
  }

  function remove(): void {
    if (busy) return;
    if (!asks) { asks = true; said = null; return; }
    void send('/password/remove', {}, t('sec_password_removed'), (res, answer) => {
      asks = false;
      if (res.status === 429) refuse(t('auth_too_many_attempts'));
      else if (answer.code === 'PASSKEY_NEEDED') refuse(t('sec_password_need_passkey'));
      else if (answer.code === 'SECOND_WAY_NEEDED') refuse(t('sec_password_need_second'));
      else refuse(t('sec_password_failed'));
    });
  }

  type Refused = (res: Response, answer: { code?: unknown }) => void;
  async function send(path: string, body: object, done: string, refused: Refused): Promise<void> {
    busy = true;
    try {
      const res = await apiFetch(`${getAPI()}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const answer = await res.json().catch(() => ({})) as { token?: unknown; code?: unknown };
      if (!res.ok) { refused(res, answer); return; }
      if (typeof answer.token === 'string') saveToken(answer.token);
      putAway();
      said = { text: done, good: true };
      ondone();
    } catch { refuse(t('ui_sunucuya_ulasilamadi')); }
    finally { busy = false; }
  }
</script>

<section class="ui-card" data-testid="sec-password-part">
  <h3>{t('sec_password')}</h3>
  <p class="ui-text">{has ? t('sec_password_desc') : t('sec_password_none')}</p>
  {#if open}
    <form class="form" onsubmit={(event) => { event.preventDefault(); void change(); }}
      oninput={() => { wrong = null; if (said && !said.good) said = null; }}>
      <!-- Password managers file the new password under this name. -->
      <input class="name" type="text" autocomplete="username" value={username} readonly tabindex="-1" aria-hidden="true" />
      {#if has}<SecretField id="sec-current" label={t('sec_password_current')} testid="sec-password-current" bind:value={current} invalid={wrong === 'current'} />{/if}
      <SecretField id="sec-next" label={t('auth_new_password')} testid="sec-password-next" autocomplete="new-password"
        describedby="sec-next-strength" bind:value={next} invalid={wrong === 'next'} />
      <div class="auth-strength" id="sec-next-strength" data-level={level ?? undefined} role="status" data-testid="sec-password-strength">
        <span class="auth-strength-bar" aria-hidden="true"><i></i></span><span>{words}</span>
      </div>
      <div class="ui-actions">
        <button type="submit" class="ui-btn ui-btn--primary" disabled={busy} aria-busy={busy} data-testid="sec-password-save">{has ? t('sec_password_save') : t('sec_password_set')}</button>
        <button type="button" class="ui-btn" onclick={() => { putAway(); said = null; }}>{t('sec_cancel')}</button>
      </div>
    </form>
  {:else}
    <div class="ui-actions">
      <button type="button" class="ui-btn" onclick={() => { open = true; asks = false; said = null; }} data-testid="sec-password-open">{has ? t('sec_password_save') : t('sec_password_set')}</button>
    </div>
    {#if has}
      <p class="ui-text">{t('sec_password_remove_help')}</p>
      <div class="ui-actions">
        <button type="button" class="ui-btn" class:ui-btn--danger-solid={asks} onclick={remove} disabled={busy} aria-busy={busy} data-testid="sec-password-remove">{asks ? t('sec_password_remove_confirm') : t('sec_password_remove')}</button>
        {#if asks}<button type="button" class="ui-btn" onclick={() => { asks = false; said = null; }}>{t('sec_cancel')}</button>{/if}
      </div>
    {/if}
  {/if}
  {#if said}<p class={`ui-note ${said.good ? 'ui-note--good' : 'ui-note--bad'}`} role={said.good ? 'status' : 'alert'} data-testid="sec-password-said">{said.text}</p>{/if}
</section>

<style>
  .form { display: grid; gap: 12px; max-width: 420px; }
  .name { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
</style>
