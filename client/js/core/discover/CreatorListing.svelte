<!-- client/js/core/discover/CreatorListing.svelte — be found as a creator in Discover, or not (D10-14-03).
     Off until the person turns it on. Only the creator profile is shown there, and only while everyone may see it;
     when the listing is on but not shown, the reason says what the person can change. -->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { readCreatorListing, setCreatorListing, type ApiFetch, type Listing, type ListingReason } from './discover-more.ts';

  /** Changes when the facets were saved, so that whether the person may be listed is read again. */
  let { revision = 0 }: { revision?: number } = $props();

  let listing = $state<Listing | null>(null);
  let busy = $state(false);
  let problem = $state('');
  let urgent = $state(false);

  const api = (): ApiFetch | null => BridgeRegistry.get<ApiFetch>('apiFetch') ?? null;

  function reasonText(reason: ListingReason): string {
    switch (reason) {
      case 'NO_CREATOR_FACET': return t('dscr_reason_no_facet');
      case 'CREATOR_FACET_NOT_PUBLIC': return t('dscr_reason_not_public');
      case 'TEEN': return t('dscr_reason_teen');
      case 'HELD': return t('dscr_reason_held');
    }
  }

  $effect(() => {
    void revision;
    const call = api();
    if (!call) return;
    void readCreatorListing(call, '').then((l) => { listing = l; problem = ''; })
      .catch(() => { problem = t('dscr_listing_failed'); urgent = false; });
  });

  async function toggle(): Promise<void> {
    const call = api();
    if (!call || busy || !listing) return;
    busy = true;
    problem = '';
    try {
      const result = await setCreatorListing(call, '', !listing.listed);
      if ('refused' in result) { problem = reasonText(result.refused); urgent = true; }
      else listing = result;
    } catch {
      problem = t('dscr_listing_failed');
      urgent = true;
    } finally {
      busy = false;
    }
  }
</script>

<div class="cl" data-testid="creator-listing">
  <div class="cl-row">
    <div class="cl-info">
      <span id="cl-title" class="cl-title">{t('dscr_listing_title')}</span>
      <span class="cl-desc">{t('dscr_listing_desc')}</span>
    </div>
    <button class="cl-toggle" class:on={listing?.listed} type="button" role="switch" aria-checked={listing?.listed ?? false}
      aria-labelledby="cl-title" disabled={busy || !listing} data-testid="creator-listing-toggle"
      onclick={() => void toggle()}><span class="cl-knob"></span></button>
  </div>
  {#if listing?.listed && listing.reason}
    <p class="cl-note warning" data-testid="creator-listing-hidden">{t('dscr_listed_not_shown')} {reasonText(listing.reason)}</p>
  {:else if listing?.listed}
    <p class="cl-note" data-testid="creator-listing-shown">{t('dscr_listed_shown')}</p>
  {/if}
  {#if problem}<p class="cl-note warning" role={urgent ? 'alert' : undefined} data-testid="creator-listing-problem">{problem}</p>{/if}
</div>

<style>
  .cl { padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-control); }
  .cl-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .cl-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .cl-title { font-weight: 700; color: var(--text-primary); }
  .cl-desc { font-size: var(--text-sm, 12px); line-height: 1.45; color: var(--text-muted); }
  .cl-toggle { position: relative; width: 44px; height: 24px; min-height: 0; padding: 0; border: 0; border-radius: 999px; background: var(--bg-input); cursor: pointer; flex: 0 0 auto; transition: background 0.18s ease; }
  .cl-toggle.on { background: var(--brand, #2d9cdb); }
  .cl-toggle:disabled { opacity: 0.5; cursor: not-allowed; }
  .cl-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: var(--text-on-solid, white); transition: transform 0.18s ease; }
  .cl-toggle.on .cl-knob { transform: translateX(20px); }
  .cl-note { margin: 8px 0 0; font-size: var(--text-sm, 12px); line-height: 1.45; color: var(--text-secondary); }
  .warning { color: var(--warning, #f0b232); }
  @media (prefers-reduced-motion: reduce) { .cl-toggle, .cl-knob { transition: none; } }
</style>
