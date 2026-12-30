<script lang="ts">
  // client/js/core/settings/tabs/StatusWordsPart.svelte — Settings > Profile: status words, what one is open to now
  // (D10-22-15) and when they go (D10-22-16). Kept by the server and seen by those who may see one's status.
  import { onMount } from 'svelte';
  import { t, localeTag } from '../../i18n/reactive.svelte.ts';
  import { getCurrentUser } from '../../state';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import { updateUserPanel } from '../../auth-compat.ts';
  import { labOnLive } from '../../labs/labs-live.svelte.ts';
  import {
    CLEAR_AFTER, INTENTS, STATUS_EMOJI_MAX, STATUS_TEXT_MAX, clearAfterLabel, endOf, intentLabel, isIntent,
    sendStatusWords, type ClearAfter, type Intent,
  } from '../../presence/status-words.ts';

  interface Props { now?: () => number }
  let { now = () => Date.now() }: Props = $props();

  type Kept = { text: string; emoji: string; intent: Intent | ''; end: number | null };
  const read = (): Kept => {
    const user = getCurrentUser() as Record<string, unknown> | null;
    const end = Number(user?.statusExpiresAt ?? 0);
    return {
      text: typeof user?.statusText === 'string' ? user.statusText : '',
      emoji: typeof user?.statusEmoji === 'string' ? user.statusEmoji : '',
      intent: isIntent(user?.intent) ? user.intent : '',
      end: end > 0 ? end : null,
    };
  };

  const first = read();
  let kept = $state<Kept>(first);
  let text = $state(first.text);
  let emoji = $state(first.emoji);
  let intent = $state<Intent | ''>(first.intent);
  let clearAfter = $state<ClearAfter>('never');
  let busy = $state(false);
  let said = $state('');
  let problem = $state('');

  const changed = $derived(text.trim() !== kept.text || emoji.trim() !== kept.emoji || intent !== kept.intent || clearAfter !== 'never');
  const hasSome = $derived(Boolean(kept.text || kept.emoji || kept.intent));
  const endsAt = $derived(kept.end
    ? new Intl.DateTimeFormat(localeTag(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(kept.end))
    : '');

  async function send(next: Kept): Promise<void> {
    if (busy) return;
    busy = true;
    said = '';
    problem = '';
    try {
      const user = getCurrentUser() as Record<string, unknown> | null;
      const status = typeof user?.presenceStatus === 'string' ? user.presenceStatus : 'online';
      const result = await sendStatusWords(BridgeRegistry.get('socket'), {
        status, statusText: next.text, statusEmoji: next.emoji, intent: next.intent, statusExpiresAt: next.end,
      });
      if (!result.ok) {
        problem = result.code === 'OFFLINE'
          ? t('stw_offline', 'Durum kaydedilemedi. Bağlantını kontrol edip yeniden dene.')
          : t('stw_failed', 'Durum kaydedilemedi. Yeniden dene.');
        return;
      }
      kept = next;
      text = next.text;
      emoji = next.emoji;
      intent = next.intent;
      clearAfter = 'never';
      if (user) {
        Object.assign(user, { statusText: next.text, statusEmoji: next.emoji, intent: next.intent, statusExpiresAt: next.end });
        updateUserPanel(user as Parameters<typeof updateUserPanel>[0]);
      }
      said = next.text || next.emoji || next.intent ? t('ui_saved') : t('stw_cleared', 'Durumun temizlendi.');
    } finally {
      busy = false;
    }
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    if (!changed) return;
    const words = { text: text.trim(), emoji: emoji.trim(), intent };
    const any = Boolean(words.text || words.emoji || words.intent);
    let end: number | null = null;
    if (any) end = clearAfter !== 'never' ? endOf(clearAfter, now()) : changedWords(words) ? null : kept.end;
    void send({ ...words, end });
  }

  /** New words start with no end unless one is chosen; the same words keep the end they had. */
  function changedWords(words: { text: string; emoji: string; intent: Intent | '' }): boolean {
    return words.text !== kept.text || words.emoji !== kept.emoji || words.intent !== kept.intent;
  }

  function clearAll(): void {
    void send({ text: '', emoji: '', intent: '', end: null });
  }

  onMount(() => {
    // Another device of this person changed it, or its time was up: shown here unless something is being typed.
    const catchUp = () => {
      const fresh = read();
      const typing = text.trim() !== kept.text || emoji.trim() !== kept.emoji || intent !== kept.intent;
      kept = fresh;
      if (!typing && !busy) { text = fresh.text; emoji = fresh.emoji; intent = fresh.intent; }
    };
    document.addEventListener('bridge:me-changed', catchUp);
    return () => document.removeEventListener('bridge:me-changed', catchUp);
  });
</script>

<form class="status-words" aria-labelledby="status-words-title" onsubmit={save}>
  <h3 id="status-words-title">{t('stw_title', 'Durum mesajı')}</h3>
  <p class="field-note">{t('stw_desc', 'Durumunu görebilen herkes bunu adının yanında görür. Görünmez olduğunda gizlenir.')}</p>
  <div class="row">
    <label class="emoji-field">
      <span>{t('stw_emoji', 'Emoji')}</span>
      <input type="text" bind:value={emoji} maxlength={STATUS_EMOJI_MAX} autocomplete="off" />
    </label>
    <label class="text-field">
      <span>{t('stw_text', 'Ne yapıyorsun?')}</span>
      <input type="text" bind:value={text} maxlength={STATUS_TEXT_MAX} autocomplete="off" />
    </label>
  </div>
  <div class="row">
    {#if labOnLive('status-intent')}
    <label>
      <span>{t('stw_intent', 'Şu an neye açıksın?')}</span>
      <select bind:value={intent}>
        <option value="">{t('stw_intent_none', 'Belirtme')}</option>
        {#each INTENTS as choice (choice)}<option value={choice}>{intentLabel(choice)}</option>{/each}
      </select>
    </label>
    {/if}
    <label>
      <span>{t('stw_clear_after', 'Temizle')}</span>
      <select bind:value={clearAfter}>
        {#each CLEAR_AFTER as choice (choice)}<option value={choice}>{clearAfterLabel(choice)}</option>{/each}
      </select>
    </label>
  </div>
  {#if endsAt}<p class="field-note">{t('stw_ends_at', 'Şu anki durumun {time} temizlenecek.', { time: endsAt })}</p>{/if}
  <div class="actions">
    <button type="submit" class="ui-btn ui-btn--primary" disabled={!changed || busy}>{t('stw_save', 'Durumu kaydet')}</button>
    {#if hasSome}<button type="button" class="ui-btn" disabled={busy} onclick={clearAll}>{t('stw_clear_now', 'Şimdi temizle')}</button>{/if}
  </div>
  {#if problem}<p class="ui-note ui-note--bad" role="alert">{problem}</p>{/if}
  <p class="said" role="status">{said}</p>
</form>

<style>
  .status-words { margin-top: 18px; padding-top: 18px; border-top: 1px solid var(--border-subtle); display: grid; gap: 10px; }
  .status-words h3 { margin: 0; font-size: var(--text-md); color: var(--text-primary); }
  .field-note { font-size: var(--text-sm); line-height: 1.45; color: var(--text-muted); margin: 0; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; }
  .row label { display: grid; gap: 4px; flex: 1 1 180px; min-width: 0; font-size: var(--text-sm); color: var(--text-secondary); }
  .row .emoji-field { flex: 0 0 90px; }
  .row input, .row select {
    min-height: 36px; padding: 6px 10px; border: 1px solid var(--border-strong); border-radius: var(--radius-control);
    background: var(--bg-input); color: var(--text-primary); font: inherit;
  }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .said { min-height: 1.2em; margin: 0; font-size: var(--text-sm); color: var(--text-muted); }
</style>
