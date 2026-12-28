<!-- client/js/core/profile/VerifiedLinks.svelte — pages the person showed to be theirs, as shown on a profile. -->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';
  import { shownHosts } from './verified-links.ts';
  interface Props { urls: unknown }
  let { urls }: Props = $props();
  const links = $derived(shownHosts(urls));
</script>

{#if links.length}
  <ul class="vl" aria-label={t('vl_shown_label', 'Doğrulanmış bağlantılar')}>
    {#each links as l (l.url)}
      <li><span aria-hidden="true">✓</span><a href={l.url} target="_blank" rel="me noopener noreferrer nofollow">{l.host}</a><span class="vl-sr">{t('vl_shown_verified', 'doğrulandı')}</span></li>
    {/each}
  </ul>
{/if}

<style>
  .vl { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; font-size: var(--text-sm); }
  .vl li { display: flex; gap: 6px; align-items: center; color: var(--success-text, var(--text-secondary)); }
  .vl a { color: var(--text-link, var(--text-primary)); overflow-wrap: anywhere; }
  .vl-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
