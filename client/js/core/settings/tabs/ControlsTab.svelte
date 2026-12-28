<!-- client/js/core/settings/tabs/ControlsTab.svelte -->
<!--
  D29-09-03 and D10-34-16: how Bridge is worked with on this device. Keyboard shortcuts a person can change, and
  one-handed use of a phone. Both are kept on this device only and change nothing anyone else sees.
-->
<script lang="ts">
  import { onDestroy } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import type { SettingsStore } from '../stores/settingsStore';
  import {
    DEFAULT_SHORTCUTS,
    SHORTCUT_ACTIONS,
    SHORTCUT_LABEL_KEYS,
    comboFromEvent,
    currentShortcuts,
    formatCombo,
    onShortcutsChanged,
    resetShortcuts,
    setShortcut,
    type ShortcutAction,
    type ShortcutTable,
  } from '../../shortcuts/keymap.ts';
  import { getOneHanded, setOneHanded, type OneHandedMode } from '../../product-preferences.ts';

  let { store: _store }: { store: SettingsStore } = $props();

  let table = $state<ShortcutTable>({ ...currentShortcuts() });
  let capturing = $state<ShortcutAction | null>(null);
  let note = $state('');
  let noteIsError = $state(false);
  let hand = $state<OneHandedMode>(getOneHanded());

  const stop = onShortcutsChanged((next) => { table = { ...next }; });
  onDestroy(stop);

  const label = (action: ShortcutAction) => t(SHORTCUT_LABEL_KEYS[action]);

  function say(text: string, error = false): void { note = text; noteIsError = error; }

  function startCapture(action: ShortcutAction): void {
    capturing = action;
    say(t('kb_press', undefined, { action: label(action) }));
  }

  function cancelCapture(): void {
    if (!capturing) return;
    capturing = null;
    say(t('kb_unchanged'));
  }

  function onCaptureKey(event: KeyboardEvent, action: ShortcutAction): void {
    if (capturing !== action) return;
    // Tab leaves the button as it always does: a keyboard user is never held in place.
    if (event.key === 'Tab') { capturing = null; note = ''; return; }
    // The keys pressed here are the new shortcut, not a command: nothing else on the page sees them.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) { cancelCapture(); return; }
    const combo = comboFromEvent(event);
    if (!combo) return; // A modifier alone: wait for the key that goes with it.
    const result = setShortcut(action, combo);
    if (result.ok) {
      capturing = null;
      say(t('kb_saved', undefined, { action: label(action), combo: formatCombo(combo) }));
      return;
    }
    if (result.reason === 'taken' && result.by) say(t('kb_err_taken', undefined, { combo: formatCombo(combo), action: label(result.by) }), true);
    else if (result.reason === 'reserved') say(t('kb_err_reserved', undefined, { combo: formatCombo(combo) }), true);
    else if (result.reason === 'typing') say(t('kb_err_typing', undefined, { combo: formatCombo(combo) }), true);
    else say(t('kb_err_invalid'), true);
  }

  function turnOff(action: ShortcutAction): void {
    capturing = null;
    setShortcut(action, null);
    say(t('kb_off_done', undefined, { action: label(action) }));
  }

  function resetOne(action: ShortcutAction): void {
    capturing = null;
    const next = resetShortcuts(action);
    say(next[action]
      ? t('kb_saved', undefined, { action: label(action), combo: formatCombo(next[action]) })
      : t('kb_reset_taken', undefined, { action: label(action), combo: formatCombo(DEFAULT_SHORTCUTS[action]) }), !next[action]);
  }

  function resetAll(): void {
    capturing = null;
    resetShortcuts();
    say(t('kb_reset_all_done'));
  }

  const HANDS: { id: OneHandedMode; label: string; desc: string }[] = $derived.by(() => [
    { id: 'off', label: t('oh_off'), desc: t('oh_off_desc') },
    { id: 'left', label: t('oh_left'), desc: t('oh_left_desc') },
    { id: 'right', label: t('oh_right'), desc: t('oh_right_desc') },
  ]);

  function applyHand(id: OneHandedMode): void { hand = setOneHanded(id); }

  const changed = $derived(SHORTCUT_ACTIONS.some((a) => table[a] !== DEFAULT_SHORTCUTS[a]));
</script>

<section class="controls" aria-labelledby="controls-heading">
  <h2 id="controls-heading" class="section-title">{t('ctl_title')}</h2>

  <fieldset class="group">
    <legend class="field-label">{t('kb_title')}</legend>
    <p class="field-hint">{t('kb_desc')}</p>
    <ul class="shortcut-list" data-testid="shortcut-list">
      {#each SHORTCUT_ACTIONS as action (action)}
        <li class="shortcut-row" data-action={action}>
          <span class="shortcut-name" id="kb-name-{action}">{label(action)}</span>
          <span class="shortcut-keys" aria-describedby="kb-name-{action}">
            {#if table[action]}<kbd>{formatCombo(table[action])}</kbd>{:else}<span class="shortcut-none">{t('kb_none')}</span>{/if}
          </span>
          <span class="shortcut-actions">
            <button
              type="button"
              class="btn btn-sm"
              class:capturing={capturing === action}
              aria-pressed={capturing === action}
              aria-label={capturing === action ? t('kb_press', undefined, { action: label(action) }) : t('kb_change_aria', undefined, { action: label(action) })}
              data-testid="kb-change-{action}"
              onclick={() => (capturing === action ? cancelCapture() : startCapture(action))}
              onkeydown={(event) => onCaptureKey(event, action)}
              onblur={() => { if (capturing === action) capturing = null; }}
            >{capturing === action ? t('kb_waiting') : t('kb_change')}</button>
            {#if table[action]}
              <button type="button" class="btn btn-sm btn-quiet" aria-label={t('kb_off_aria', undefined, { action: label(action) })}
                      data-testid="kb-off-{action}" onclick={() => turnOff(action)}>{t('kb_off')}</button>
            {/if}
            {#if table[action] !== DEFAULT_SHORTCUTS[action]}
              <button type="button" class="btn btn-sm btn-quiet" aria-label={t('kb_reset_aria', undefined, { action: label(action), combo: formatCombo(DEFAULT_SHORTCUTS[action]) })}
                      data-testid="kb-reset-{action}" onclick={() => resetOne(action)}>{t('kb_reset')}</button>
            {/if}
          </span>
        </li>
      {/each}
    </ul>
    <p class="note" class:error={noteIsError} role="status" aria-live="polite" data-testid="kb-note">{note}</p>
    {#if changed}
      <button type="button" class="btn btn-sm" data-testid="kb-reset-all" onclick={resetAll}>{t('kb_reset_all')}</button>
    {/if}
  </fieldset>

  <fieldset class="group">
    <legend class="field-label">{t('oh_title')}</legend>
    <p class="field-hint">{t('oh_hint')}</p>
    <div class="hand-options">
      {#each HANDS as option (option.id)}
        <button type="button" class="hand-btn" class:selected={hand === option.id} aria-pressed={hand === option.id}
                data-testid="one-handed-{option.id}" onclick={() => applyHand(option.id)}>
          <span class="hand-label">{option.label}</span>
          <span class="hand-desc">{option.desc}</span>
        </button>
      {/each}
    </div>
  </fieldset>
</section>

<style>
  .controls { max-width: 860px; }
  .section-title { margin: 0 0 24px; color: var(--text-primary); font: 750 var(--text-xl)/1.2 var(--font-display); }
  .field-label { display: block; margin-bottom: 12px; color: var(--text-muted); font: 700 var(--text-xs)/1.3 var(--font-sans); letter-spacing: .06em; text-transform: uppercase; }
  .field-hint { margin: -6px 0 14px; color: var(--text-muted); font-size: var(--text-sm); line-height: 1.45; }
  .group { min-width: 0; border: none; padding: 0; margin: 0 0 28px; }
  .shortcut-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .shortcut-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 12px; min-height: 44px; padding: 6px 10px; border-radius: var(--radius-md, 8px); background: var(--bg-2); }
  .shortcut-name { color: var(--text-primary); font-size: var(--text-sm); }
  .shortcut-keys kbd { display: inline-block; min-width: 2.5em; padding: 2px 8px; border: 1px solid var(--border-strong, var(--border)); border-bottom-width: 2px; border-radius: 6px; background: var(--bg-1); color: var(--text-primary); font: 600 var(--text-sm)/1.4 var(--font-mono, monospace); text-align: center; }
  .shortcut-none { color: var(--text-muted); font-size: var(--text-sm); }
  .shortcut-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
  .shortcut-actions .btn { min-height: 36px; }
  .capturing { outline: 2px solid var(--brand-ink); outline-offset: 2px; }
  .note { min-height: 1.4em; margin: 10px 0; color: var(--text-muted); font-size: var(--text-sm); }
  .note.error { color: var(--danger, #c0392b); }
  .hand-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .hand-btn { display: grid; gap: 4px; min-height: 64px; padding: 12px; text-align: start; border: 2px solid var(--border); border-radius: var(--radius-md, 8px); background: var(--bg-2); color: var(--text-primary); cursor: pointer; }
  .hand-btn.selected { border-color: var(--brand-ink); }
  .hand-btn:focus-visible { outline: 3px solid var(--text-primary); outline-offset: 2px; }
  .hand-label { font-weight: 700; }
  .hand-desc { color: var(--text-muted); font-size: var(--text-sm); line-height: 1.4; }
  @media (max-width: 600px) {
    .shortcut-row { grid-template-columns: minmax(0, 1fr) auto; }
    .shortcut-actions { grid-column: 1 / -1; justify-content: flex-start; }
    .hand-options { grid-template-columns: 1fr; }
  }
  @media (forced-colors: active) { .hand-btn.selected, .capturing { outline: 2px solid Highlight; } }
</style>
