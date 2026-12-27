<!-- client/js/core/voice/ReceiveQualityControl.svelte -->
<!--
  P8-03 / X-P8-C — per-receiver camera quality.

  A camera feed arrives as up to three simulcast layers. Which one this device downloads is a RECEIVER
  decision (bandwidth, CPU, screen size), so this control is the user-facing owner of that choice and hands
  it to the canonical RTC instance (`setReceiveQuality`). It never touches audio or screen shares, and it
  works before a call: the saved value is applied as soon as the RTC owner exists and to every camera
  consumer created later.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import {
    loadReceiveQuality, saveReceiveQuality, type ReceiveQuality,
  } from './receive-quality.ts';

  type RtcQuality = { setReceiveQuality?: (quality: unknown) => boolean };

  let quality = $state<ReceiveQuality>(loadReceiveQuality());

  function rtc(): RtcQuality | null {
    return BridgeRegistry.get<RtcQuality>('rtc') ?? null;
  }

  /** Push the current value at whoever owns media right now (there may be no call yet). */
  function apply(): void {
    rtc()?.setReceiveQuality?.(quality);
  }

  function onChange(event: Event): void {
    const next = (event.currentTarget as HTMLSelectElement).value as ReceiveQuality;
    if (next !== 'low' && next !== 'medium' && next !== 'high') return;
    quality = next;
    saveReceiveQuality(next);
    apply();
  }

  onMount(apply);
</script>

<div class="field-group" data-testid="receive-quality">
  <label class="field-label" for="receive-quality-select">{t('receive_quality_title')}</label>
  <p class="field-note">{t('receive_quality_help')}</p>
  <select id="receive-quality-select" class="ui-input" value={quality} onchange={onChange}
          data-testid="receive-quality-select">
    <option value="low">{t('receive_quality_low')}</option>
    <option value="medium">{t('receive_quality_medium')}</option>
    <option value="high">{t('receive_quality_high')}</option>
  </select>
</div>

<style>
  .field-note { margin: 2px 0 8px; font-size: calc(13px * var(--font-scale, 1)); opacity: .78; }
</style>
