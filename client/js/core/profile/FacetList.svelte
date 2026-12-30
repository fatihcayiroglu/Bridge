<!-- client/js/core/profile/FacetList.svelte — the faces of a profile as someone sees them (D10-22-05…08). Links open
     outside, and only http(s) links reach here (the server keeps no other kind). -->
<script lang="ts">
  import { kindName, type ShownFacet } from './facets.ts';
  interface Props { facets: ShownFacet[] }
  let { facets }: Props = $props();
</script>

{#each facets as f (f.kind)}
  <section class="fl" data-kind={f.kind} aria-label={kindName(f.kind)}>
    <p class="fl-kind">{kindName(f.kind)}</p>
    {#if f.name}<p class="fl-name">{f.name}</p>{/if}
    {#if f.headline}<p class="fl-line">{f.headline}</p>{/if}
    {#if f.bio}<p class="fl-bio">{f.bio}</p>{/if}
    {#if f.fields.length}<dl>{#each f.fields as x, i (i)}<div><dt>{x.label}</dt><dd>{x.value}</dd></div>{/each}</dl>{/if}
    {#if f.links.length}<p class="fl-links">{#each f.links as l, i (i)}<a href={l.url} target="_blank" rel="noopener noreferrer nofollow">{l.label || new URL(l.url).host}</a>{/each}</p>{/if}
  </section>
{/each}

<style>
  .fl { margin: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-control); display: grid; gap: 3px; }
  .fl p, dl { margin: 0; }
  .fl-kind { font-size: var(--text-xs, 11px); color: var(--text-muted); text-transform: uppercase; letter-spacing: .04em; }
  .fl-name { font-weight: 700; }
  .fl-line, .fl-bio, dd { color: var(--text-secondary); font-size: var(--text-sm); overflow-wrap: anywhere; }
  .fl-bio { white-space: pre-wrap; }
  dl { display: grid; gap: 2px; }
  dl div { display: flex; gap: 6px; font-size: var(--text-sm); }
  dt { color: var(--text-muted); }
  dd { margin: 0; }
  .fl-links { display: flex; flex-wrap: wrap; gap: 10px; font-size: var(--text-sm); }
  .fl-links a { color: var(--brand-ink); overflow-wrap: anywhere; }
</style>
