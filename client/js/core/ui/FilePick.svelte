<!-- Choosing a file with words of Bridge: the button of the browser speaks the language of the browser and does not fit into narrow places. -->
<script lang="ts">
  let { id, label, accept = undefined, disabled = false, testid = undefined, describedby = undefined, picked = '', onpick }: {
    id: string; label: string; accept?: string; disabled?: boolean; testid?: string; describedby?: string;
    /** Name of the chosen file, shown beside the button. */
    picked?: string;
    onpick: (event: Event) => void;
  } = $props();
</script>

<span class="file-pick">
  <input {id} class="sr-only" type="file" {accept} {disabled} data-testid={testid} aria-describedby={describedby} onchange={onpick} />
  <label class="ui-btn" class:off={disabled} for={id}>{label}</label>
  {#if picked}<span class="picked">{picked}</span>{/if}
</span>

<style>
  .file-pick { position: relative; display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; max-width: 100%; }
  input:focus-visible + label { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .off { opacity: .55; cursor: not-allowed; }
  .picked { min-width: 0; color: var(--text-2); font-size: calc(13px * var(--font-scale, 1)); overflow-wrap: anywhere; }
</style>
