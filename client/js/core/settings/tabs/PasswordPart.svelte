<!-- client/js/core/settings/tabs/PasswordPart.svelte — another password. The server checks the present one, ends every
     other session and gives this one a new token. -->
<script lang="ts">
  import { t } from '../../i18n/reactive.svelte.ts';
  import { apiFetch } from '../../api-fetch.ts';
  import { saveToken } from '../../auth-compat.ts';
  import { getAPI } from '../../globals.ts';
  import { passwordProblem } from '../../password-policy.ts';
  import { passwordAdvice, passwordStrength, strengthText } from '../../registration-rules.ts';
  import SecretField from './SecretField.svelte';

  let { username, ondone }: { username: string; ondone: () => void } = $props();

  let open    = $state(false);
  let current = $state('');
  let next    = $state('');
  let busy    = $state(false);
  let wrong   = $state<'current' | 'next' | null>(null);
  let said    = $state<{ text: string; good: boolean } | null>(null);
  const level = $derived(next ? passwordStrength(next, username) : null);

  function putAway(): void { open = false; current = ''; next = ''; wrong = null; }
  function refuse(text: string, field: typeof wrong = null): void { said = { text, good: false }; wrong = field; }

  async function change(): Promise<void> {
    if (busy) return;
    said = null; wrong = null;
    if (!current) return refuse(t('ui_parolanizi_girin'), 'current');
    if (passwordProblem(next, username)) return refuse(passwordAdvice(next, username), 'next');
    busy = true;
    try {
      const res = await apiFetch(`${getAPI()}/api/change-password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: current, newPassword: next }),
      });
      const answer = await res.json().catch(() => ({})) as { token?: unknown; code?: unknown };
      if (!res.ok) {
        if (res.status === 429) refuse(t('auth_too_many_attempts'));
        else if (answer.code === 'PASSWORD_LEAKED') refuse(t('auth_err_password_leaked'), 'next');
        else if (typeof answer.code === 'string') refuse(passwordAdvice(next, username), 'next');
        else if (res.status === 400) refuse(t('sec_password_wrong'), 'current');
        else refuse(t('sec_password_failed'));
        return;
      }
      if (typeof answer.token === 'string') saveToken(answer.token);
      putAway();
      said = { text: t('sec_password_done'), good: true };
      ondone();
    } catch { refuse(t('ui_sunucuya_ulasilamadi')); }
    finally { busy = false; }
  }
</script>

<section class="ui-card" data-testid="sec-password-part">
  <h3>{t('sec_password')}</h3>
  <p class="ui-text">{t('sec_password_desc')}</p>
  {#if open}
    <form class="form" onsubmit={(event) => { event.preventDefault(); void change(); }}>
      <!-- Password managers file the new password under this name. -->
      <input class="name" type="text" autocomplete="username" value={username} readonly tabindex="-1" aria-hidden="true" />
      <SecretField id="sec-current" label={t('sec_password_current')} testid="sec-password-current" bind:value={current} invalid={wrong === 'current'} />
      <SecretField id="sec-next" label={t('auth_new_password')} testid="sec-password-next" autocomplete="new-password"
        describedby="sec-next-strength" bind:value={next} invalid={wrong === 'next'} />
      <div class="auth-strength" id="sec-next-strength" data-level={level ?? undefined} role="status" data-testid="sec-password-strength">
        <span class="auth-strength-bar" aria-hidden="true"><i></i></span><span>{strengthText(next, username)}</span>
      </div>
      <div class="ui-actions">
        <button type="submit" class="ui-btn ui-btn--primary" disabled={busy} aria-busy={busy} data-testid="sec-password-save">{t('sec_password_save')}</button>
        <button type="button" class="ui-btn" onclick={() => { putAway(); said = null; }}>{t('sec_cancel')}</button>
      </div>
    </form>
  {:else}
    <div class="ui-actions">
      <button type="button" class="ui-btn" onclick={() => { open = true; said = null; }} data-testid="sec-password-open">{t('sec_password_save')}</button>
    </div>
  {/if}
  {#if said}<p class={`ui-note ${said.good ? 'ui-note--good' : 'ui-note--bad'}`} role={said.good ? 'status' : 'alert'} data-testid="sec-password-said">{said.text}</p>{/if}
</section>

<style>
  .form { display: grid; gap: 12px; max-width: 420px; }
  .name { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
</style>
