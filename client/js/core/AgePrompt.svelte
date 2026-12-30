<script lang="ts">
  // client/js/core/AgePrompt.svelte — the age policy (server/lib/ageAssurance.ts) for an account
  // made before it. The account is asked once per sign-in for a date of birth until it gives one;
  // it can put the question off. The date is sent once and not kept here.
  import { onMount, onDestroy } from 'svelte';
  import { t } from './i18n/reactive.svelte.ts';
  import { focusTrap } from './a11y/focusTrap.ts';
  import { apiFetch } from './api-fetch.ts';
  import { createLogger } from './logger.js';

  const log = createLogger('AgePrompt');

  let visible = $state(false);
  let birthDate = $state('');
  let message = $state('');
  let busy = $state(false);
  let tooYoung = $state(false);
  let minimumAge = $state(13);

  function signedIn(): boolean {
    try {
      return Boolean(localStorage.getItem('token') || localStorage.getItem('bridge_token'));
    } catch {
      return false;
    }
  }

  async function check(): Promise<void> {
    if (!signedIn()) return;
    try {
      const res = await apiFetch<{ band?: string; minimumAge?: number }>('/api/account/age');
      if (!res.ok) return;
      const body = await res.typed();
      if (typeof body.minimumAge === 'number') minimumAge = body.minimumAge;
      visible = body.band === 'undeclared';
    } catch (error) {
      log.warn('the age of the account could not be read', error);
    }
  }

  async function send(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
      message = t('auth_birth_required', 'Doğum tarihini gir.');
      return;
    }
    busy = true;
    message = '';
    try {
      const res = await apiFetch<{ error?: string; minimumAge?: number }>('/api/account/age', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ birthDate }),
      });
      if (res.ok || res.status === 409) {
        visible = false;
        birthDate = '';
        document.dispatchEvent(new CustomEvent('bridge:age-declared'));
        return;
      }
      const body = await res.json().catch(() => ({})) as { minimumAge?: number };
      if (res.status === 403) {
        tooYoung = true;
        minimumAge = typeof body.minimumAge === 'number' ? body.minimumAge : minimumAge;
        message = t('age_prompt_too_young', 'Bridge {age} yaş ve üzeri kişiler içindir. Bu hesabı Ayarlar’da, Hesap bölümünden silebilirsin.', { age: minimumAge });
      } else if (res.status === 400) {
        message = t('auth_birth_required', 'Doğum tarihini gir.');
      } else {
        message = t('age_prompt_failed', 'Bu gönderilemedi. Birazdan yeniden dene.');
      }
    } catch {
      message = t('age_prompt_failed', 'Bu gönderilemedi. Birazdan yeniden dene.');
    } finally {
      busy = false;
    }
  }

  function later(): void {
    visible = false;
  }

  const onAuth = (): void => { void check(); };
  const onLogout = (): void => { visible = false; birthDate = ''; message = ''; tooYoung = false; };

  onMount(() => {
    document.addEventListener('bridge:auth-success', onAuth);
    document.addEventListener('bridge:auth-logout', onLogout);
    void check();
  });

  onDestroy(() => {
    document.removeEventListener('bridge:auth-success', onAuth);
    document.removeEventListener('bridge:auth-logout', onLogout);
  });
</script>

{#if visible}
  <div class="age-backdrop">
    <div
      class="age-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="age-prompt-title"
      aria-describedby="age-prompt-text"
      tabindex="-1"
      use:focusTrap={{ initialFocus: '#age-prompt-date' }}
      onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); later(); } }}
    >
    <form class="age-form" onsubmit={send}>
      <h2 id="age-prompt-title" class="age-title">{t('age_prompt_title', 'Kaç yaşındasın?')}</h2>
      <p id="age-prompt-text" class="age-text">{t('age_prompt_text', 'Bridge, gençleri daha güvende tutmak için artık her hesaptan doğum tarihi istiyor. Tarih değil, yalnızca 18 yaşın altında olup olmadığın saklanır.')}</p>
      <label class="age-label" for="age-prompt-date">{t('auth_birth_date', 'Doğum tarihi')}</label>
      <input id="age-prompt-date" class="age-input" type="date" bind:value={birthDate} required disabled={tooYoung} aria-invalid={message ? 'true' : undefined} />
      <p class="age-message" role="alert" aria-live="assertive">{message}</p>
      <div class="age-actions">
        {#if !tooYoung}
          <button type="button" class="age-btn age-btn-ghost" onclick={later}>{t('age_prompt_later', 'Sonra')}</button>
          <button type="submit" class="age-btn age-btn-primary" disabled={busy}>{t('age_prompt_save', 'Kaydet')}</button>
        {:else}
          <button type="button" class="age-btn age-btn-ghost" onclick={later}>{t('close', 'Kapat')}</button>
        {/if}
      </div>
    </form>
    </div>
  </div>
{/if}

<style>
.age-backdrop {
  position: fixed;
  inset: 0;
  z-index: var(--z-onboard, 600);
  display: grid;
  place-items: center;
  padding: 16px;
  background: color-mix(in srgb, var(--bg-0) 70%, transparent);
}
.age-card {
  width: 100%;
  max-width: 420px;
  background: var(--surface);
  border: 1px solid var(--border, rgba(120,120,255,0.18));
  border-radius: 16px;
  padding: 24px;
  box-shadow: var(--shadow-xl);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.age-form { display: flex; flex-direction: column; gap: 10px; }
.age-title { margin: 0; font-size: calc(19px * var(--font-scale, 1)); }
.age-text { margin: 0; color: var(--text-secondary, inherit); line-height: 1.45; }
.age-label { font-weight: 600; }
.age-input { min-height: 40px; font: inherit; }
.age-message { min-height: 1.2em; margin: 0; color: var(--danger, #e5484d); }
.age-actions { display: flex; justify-content: flex-end; gap: 8px; }
.age-btn { min-height: 40px; padding: 0 16px; border-radius: 10px; font: inherit; cursor: pointer; }
.age-btn-ghost { background: transparent; border: 1px solid var(--border, rgba(120,120,255,0.18)); color: inherit; }
.age-btn-primary { background: var(--brand, #2d9cdb); border: 0; color: var(--text-on-solid); }
.age-btn:disabled { opacity: 0.6; cursor: default; }
@media (max-width: 600px) {
  .age-backdrop { align-items: end; padding: 0; }
  .age-card { border-radius: var(--radius-modal, 16px) var(--radius-modal, 16px) 0 0; padding-bottom: calc(24px + env(safe-area-inset-bottom)); }
  .age-btn { min-height: 44px; }
}
</style>
