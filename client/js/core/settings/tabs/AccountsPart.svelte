<!-- client/js/core/settings/tabs/AccountsPart.svelte — the accounts that are signed in in this browser: another one, changing
     between them, and signing one that waits out here. What is signed in is only ever what the server says (accounts.ts). -->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { addAccount, forgetAccount, initialsOf, listAccounts, nameOf, paintOf, useAccount, type Account } from '../../accounts.ts';

  let accounts = $state<Account[]>([]);
  let most     = $state(0);
  let failed   = $state(false);
  let busy     = $state<string | null>(null);
  let leaving  = $state<string | null>(null);
  let said     = $state<{ text: string; good: boolean } | null>(null);

  async function load(): Promise<void> {
    const got = await listAccounts();
    failed = !got;
    if (got) ({ accounts, most } = got);
  }
  onMount(() => void load());

  async function run(what: string, work: () => Promise<string | null>, done?: string): Promise<void> {
    if (busy) return;
    busy = what; said = null; leaving = null;
    const wrong = await work();
    busy = null;
    if (wrong) said = { text: wrong, good: false };
    else if (done) said = { text: done, good: true };
    if (wrong || done) await load();
  }
  function forget(account: Account): void {
    if (leaving !== account.id) { leaving = account.id; said = null; return; }
    void run(account.id, () => forgetAccount(account), t('acc_forgotten', undefined, { name: nameOf(account) }));
  }
  const style = (account: Account): string => { const paint = paintOf(account); return paint ? `background:${paint.background};color:${paint.color}` : ''; };
</script>

<section class="ui-card" data-testid="sec-accounts">
  <h3>{t('acc_title')}</h3>
  <p class="ui-text">{t('acc_help')}</p>
  {#if failed}
    <p class="ui-note ui-note--bad" role="alert">{t('ui_sunucuya_ulasilamadi')}</p>
    <div class="ui-actions"><button type="button" class="ui-btn" onclick={() => void load()}>{t('retry')}</button></div>
  {/if}
  {#if accounts.length}
    <ul class="ui-list">
      {#each accounts as account (account.id)}
        {@const name = nameOf(account)}
        {@const asks = leaving === account.id}
        <li class="ui-item" data-testid="sec-account">
          <span class="picture" aria-hidden="true" style={style(account)}>{initialsOf(name)}</span>
          <span class="ui-item-text"><strong>{name}</strong>{#if name !== account.username}<small>{account.username}</small>{/if}</span>
          {#if account.active}
            <span class="ui-badge ui-badge--on">{t('acc_in_use')}</span>
          {:else}
            <div class="ui-actions">
              {#if !asks}
                <button type="button" class="ui-btn" onclick={() => void run(account.id, () => useAccount(account))} disabled={!!busy} aria-busy={busy === account.id}
                  aria-label={`${t('acc_use')}: ${name}`} data-testid="sec-account-use">{t('acc_use')}</button>
              {/if}
              <button type="button" class="ui-btn" class:ui-btn--danger-solid={asks} onclick={() => forget(account)} disabled={!!busy}
                aria-label={`${asks ? t('acc_forget_confirm') : t('acc_forget')}: ${name}`} data-testid="sec-account-forget">{asks ? t('acc_forget_confirm') : t('acc_forget')}</button>
              {#if asks}<button type="button" class="ui-btn" onclick={() => { leaving = null; }}>{t('sec_cancel', 'Vazgeç')}</button>{/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if said}<p class={`ui-note ${said.good ? 'ui-note--good' : 'ui-note--bad'}`} role={said.good ? 'status' : 'alert'} data-testid="sec-accounts-said">{said.text}</p>{/if}
  <div class="ui-actions">
    <button type="button" class="ui-btn" onclick={() => void run('add', () => addAccount(most))} disabled={!!busy || failed || !accounts.length} aria-busy={busy === 'add'} data-testid="sec-account-add">{t('acc_add')}</button>
  </div>
</section>

<style>
  .picture { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; background: var(--bg-5); color: var(--text-primary); font-size: calc(12px * var(--font-scale, 1)); font-weight: 600; }
</style>
