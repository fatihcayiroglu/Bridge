<!-- client/js/core/settings/tabs/SecretField.svelte — a password being typed: it can be looked at, and Caps Lock is told. -->
<script lang="ts">
  import { t } from '../../i18n/reactive.svelte.ts';

  interface Props {
    id: string; label: string; testid: string; value: string;
    autocomplete?: 'current-password' | 'new-password'; describedby?: string; invalid?: boolean; onenter?: () => void;
  }
  let { id, label, testid, value = $bindable(), autocomplete = 'current-password', describedby = '', invalid = false, onenter }: Props = $props();

  let shown = $state(false);
  let caps  = $state(false);
  // What was sent or put away is not left readable for the next one.
  $effect(() => { if (!value) shown = false; });
  const look = (event: KeyboardEvent | MouseEvent) => { caps = event.getModifierState?.('CapsLock') ?? false; };
</script>

<div class="ui-field">
  <label class="ui-label" for={id}>{label}</label>
  <span class="secret">
    <input {id} class="ui-input" data-testid={testid} type={shown ? 'text' : 'password'} {autocomplete} maxlength="128"
      autocapitalize="off" autocorrect="off" spellcheck="false" bind:value
      aria-invalid={invalid ? 'true' : undefined} aria-describedby={`${describedby} ${id}-caps`.trim()}
      onkeyup={look} onmousedown={look} onblur={() => { caps = false; }}
      onkeydown={(event) => { look(event); if (event.key === 'Enter' && onenter) { event.preventDefault(); onenter(); } }} />
    <button type="button" class="ui-icon-btn" aria-pressed={shown} aria-controls={id}
      aria-label={shown ? t('auth_hide_password') : t('auth_show_password')} onclick={() => { shown = !shown; }}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.500 12 5.500 21.500 12 21.500 12 18 18.500 12 18.500 2.500 12 2.500 12z"/><circle cx="12" cy="12" r="3"/>{#if !shown}<path d="M4 4l16 16"/>{/if}</svg>
    </button>
  </span>
  <span id={`${id}-caps`} class="caps" role="status">{caps ? t('auth_caps_lock') : ''}</span>
</div>

<style>
  .secret { position: relative; display: block; }
  .secret input { padding-right: 48px; }
  .secret input::-ms-reveal { display: none; }
  .secret button { position: absolute; top: 1px; right: 2px; }
  .caps { color: var(--text-primary); font-size: calc(12px * var(--font-scale, 1)); font-weight: 600; }
  .caps:empty { display: none; }
</style>
