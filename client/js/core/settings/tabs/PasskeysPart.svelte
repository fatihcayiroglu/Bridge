<!-- client/js/core/settings/tabs/PasskeysPart.svelte — which passkeys open this account: one card each, a new one, another
     name, and taking one away. Adding and removing need a fresh proof of who is there; `api-fetch` asks for it (step-up.ts). -->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import { deletePasskey, isSupported, readPasskeys, registerPasskey, renamePasskey } from '../../webauthn-svelte.ts';
  import { timeOf } from '../session-names.ts';
  import { forgetOn, type Change } from './change.ts';

  interface Passkey { id: string; name: string; kind?: string; product?: string | null; createdAt: number | null; lastUsedAt: number | null }

  let { change: changed = null, ondone = () => undefined }: { change?: Change | null; ondone?: () => void } = $props();
  const here = isSupported();
  let keys     = $state<Passkey[]>([]);
  let loaded   = $state(false);
  /** Not known is not the same as none. */
  let unread   = $state(false);
  let busy     = $state<string | null>(null);
  let said     = $state<{ text: string; good: boolean } | null>(null);
  let removing = $state<string | null>(null);
  let renaming = $state<string | null>(null);
  let name     = $state('');
  let part: HTMLElement;

  const ICONS: Record<string, string> = {
    device: 'M4 6h16v10H4zM2.5 19h19', phone: 'M7.5 3h9v18h-9zM11 18h2',
    security_key: 'M8 3h8v9H8zM10 6h.01M14 6h.01M9.5 12v5a2.5 2.5 0 0 0 5 0v-5',
    password_manager: 'M6 10.500h12v9H6zM8.5 10.500V8a3.5 3.5 0 0 1 7 0v2.500M12 14v2.5',
  };
  function kindName(kind: string | undefined): string {
    switch (kind) {
      case 'device': return t('sec_passkeys_kind_device');
      case 'phone': return t('sec_passkeys_kind_phone');
      case 'security_key': return t('sec_passkeys_kind_key');
      case 'password_manager': return t('sec_passkeys_kind_manager');
      default: return t('sec_passkeys_kind_unknown');
    }
  }
  const nameOf = (key: Passkey) => key.name || kindName(key.kind);
  /** What it lives in, unless its name says the same. */
  const placeOf = (key: Passkey) => [key.product, kindName(key.kind)].filter((word) => word && word !== nameOf(key)).join(' · ');

  async function load(): Promise<void> {
    const read = await readPasskeys() as Passkey[] | null;
    unread = !read;
    if (read) { keys = read.filter((key) => typeof key?.id === 'string'); loaded = true; }
  }
  /** The control that was used has gone, so the keyboard goes on from here. */
  async function focusOn(testid: string): Promise<void> { await tick(); part?.querySelector<HTMLElement>(`[data-testid="${testid}"]`)?.focus(); }

  async function change(what: string, work: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    busy = what;
    said = null;
    try { await work(); await load(); } finally { busy = null; }
  }

  const add = () => change('add', async () => {
    const before = new Set(keys.map((key) => key.id));
    if (!await registerPasskey(undefined, (text, type) => { said = { text, good: type === 'success' }; })) return;
    ondone();
    await load();
    // A name of one's own is what tells several apart later.
    const fresh = keys.find((key) => !before.has(key.id));
    if (fresh) startNaming(fresh);
  });
  function startNaming(key: Passkey): void { renaming = key.id; removing = null; name = nameOf(key); void focusOn('sec-passkey-name'); }
  const rename = (id: string) => change(id, async () => {
    const done = await renamePasskey(id, name.trim());
    said = done ? { text: t('sec_passkeys_renamed'), good: true } : { text: t('sec_passkeys_failed'), good: false };
    if (done) { renaming = null; void focusOn('sec-passkey-said'); }
  });
  const remove = (id: string) => change(id, async () => {
    const outcome = await deletePasskey(id);
    said = outcome === 'removed' ? { text: t('sec_passkeys_removed'), good: true }
      : { text: outcome === 'last' ? t('sec_passkeys_last') : t('sec_passkeys_failed'), good: false };
    removing = null;
    if (outcome === 'removed') ondone();
    void focusOn('sec-passkey-said');
  });

  onMount(() => { void load(); });
  $effect(() => forgetOn(changed, 'passkeys', () => { said = null; removing = null; if (!busy) void load(); }));
</script>

<section class="ui-card" data-testid="sec-passkeys" bind:this={part}>
  <h3>{t('sec_passkeys_title')}</h3>
  <p class="ui-text">{t('sec_passkeys_desc')}</p>
  <p class="ui-text">{t('sec_passkeys_two_factor')}</p>
  {#if keys.length}
    <ul class="ui-list" data-testid="sec-passkey-list">
      {#each keys as key (key.id)}
        <li class="ui-item">
          <span class="ui-item-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d={ICONS[key.kind ?? ''] ?? ICONS.password_manager} /></svg></span>
          {#if renaming === key.id}
            <input class="ui-input name" maxlength="64" aria-label={t('sec_passkeys_name')} bind:value={name} data-testid="sec-passkey-name"
              onkeydown={(e) => {
                if (e.key === 'Enter' && name.trim()) { e.preventDefault(); void rename(key.id); }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); renaming = null; }
              }} />
            <span class="ui-actions">
              <button type="button" class="ui-btn ui-btn--primary" disabled={!!busy || !name.trim()} aria-busy={busy === key.id} onclick={() => void rename(key.id)}
                data-testid="sec-passkey-name-save">{t('save')}</button>
              <button type="button" class="ui-btn" disabled={!!busy} onclick={() => { renaming = null; }}>{t('sec_cancel', 'Vazgeç')}</button>
            </span>
          {:else}
            <span class="ui-item-text">
              <strong>{nameOf(key)}</strong>
              {#if placeOf(key)}<small data-testid="sec-passkey-kind">{placeOf(key)}</small>{/if}
              <small>{t('sec_passkeys_times', undefined, { added: timeOf(key.createdAt), used: key.lastUsedAt ? timeOf(key.lastUsedAt) : t('sec_passkeys_never') })}</small>
            </span>
            {#if removing !== key.id}
              <span class="ui-actions">
                <button type="button" class="ui-btn" disabled={!!busy} aria-label={`${t('sec_passkeys_rename')}: ${nameOf(key)}`}
                  onclick={() => startNaming(key)} data-testid="sec-passkey-rename">{t('sec_passkeys_rename')}</button>
                <button type="button" class="ui-btn ui-btn--danger" disabled={!!busy} data-testid="sec-passkey-remove"
                  aria-label={`${t('sec_passkeys_remove')}: ${nameOf(key)}`}
                  onclick={() => { removing = key.id; renaming = null; void focusOn('sec-passkey-remove-confirm'); }}>{t('sec_passkeys_remove')}</button>
              </span>
            {:else}
              <div class="ask" role="group" aria-label={t('sec_passkeys_remove_ask', undefined, { name: nameOf(key) })}>
                <p class="ui-text">{t('sec_passkeys_remove_ask', undefined, { name: nameOf(key) })} {t('sec_passkeys_elsewhere')}</p>
                <span class="ui-actions">
                  <button type="button" class="ui-btn ui-btn--danger-solid" disabled={!!busy} aria-busy={busy === key.id} data-testid="sec-passkey-remove-confirm"
                    onclick={() => void remove(key.id)}>{t('sec_passkeys_remove_confirm')}</button>
                  <button type="button" class="ui-btn" disabled={!!busy} onclick={() => { removing = null; }}>{t('sec_cancel', 'Vazgeç')}</button>
                </span>
              </div>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {:else if loaded}
    <p class="ui-text" data-testid="sec-passkey-none">{t('sec_passkeys_none')}</p>
  {/if}
  {#if unread}<p class="ui-note ui-note--bad" role="alert" data-testid="sec-passkey-unread">{t('ui_sunucuya_ulasilamadi')}</p>{/if}
  {#if said}<p class={`ui-note ${said.good ? 'ui-note--good' : 'ui-note--bad'}`} role={said.good ? 'status' : 'alert'} tabindex="-1" data-testid="sec-passkey-said">{said.text}</p>{/if}
  {#if here}
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn--primary" onclick={() => void add()} disabled={!!busy} aria-busy={busy === 'add'} data-testid="sec-passkey-add">
        {t('sec_passkeys_add')}
      </button>
    </div>
  {:else}
    <p class="ui-note ui-note--warn">{t('passkey_unsupported')}</p>
  {/if}
</section>

<style>
  .name { flex: 1 1 180px; width: auto; }
  .ask { flex: 1 1 100%; display: grid; gap: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
</style>
