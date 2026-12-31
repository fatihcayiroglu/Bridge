<!-- client/js/core/workspace/LinkGraph.svelte — which pages or notes link to which (D10-12-08). Laid out on a circle,
     the most linked in the middle ring; every node is a button, and the same links are written out below for those who do
     not use the picture. -->
<script lang="ts">
  import { t } from '../i18n/reactive.svelte.ts';

  interface Node { id: string; title: string; tags: string[] }
  interface Props {
    nodes: Node[];
    edges: Array<{ from: string; to: string }>;
    missing?: Array<{ from: string; title: string }>;
    onOpen: (id: string) => void;
  }
  let { nodes, edges, missing = [], onOpen }: Props = $props();

  const SIZE = 420;
  const degree = $derived.by(() => {
    const d = new Map<string, number>();
    for (const e of edges) { d.set(e.from, (d.get(e.from) ?? 0) + 1); d.set(e.to, (d.get(e.to) ?? 0) + 1); }
    return d;
  });
  /** Linked nodes on an inner circle, the rest on an outer one, each in the order of its title. */
  const placed = $derived.by(() => {
    const linked = nodes.filter((n) => degree.get(n.id)).sort((a, b) => (degree.get(b.id)! - degree.get(a.id)!) || a.title.localeCompare(b.title));
    const alone = nodes.filter((n) => !degree.get(n.id));
    const at = new Map<string, { x: number; y: number }>();
    const ring = (list: Node[], r: number) => list.forEach((n, i) => {
      const a = (2 * Math.PI * i) / Math.max(list.length, 1) - Math.PI / 2;
      at.set(n.id, { x: SIZE / 2 + r * Math.cos(a), y: SIZE / 2 + r * Math.sin(a) });
    });
    ring(linked, SIZE * 0.28);
    ring(alone, SIZE * 0.44);
    return at;
  });
  const titles = $derived(new Map(nodes.map((n) => [n.id, n.title])));
  const titleOf = (id: string): string | undefined => titles.get(id);
  const short = (s: string): string => (s.length > 18 ? `${s.slice(0, 17)}…` : s);
</script>

<div class="lg">
  {#if !nodes.length}
    <p class="lg-muted">{t('ws_graph_empty', 'Henüz bağlantı yok. Bir sayfadan ötekine [[başlık]] yazarak bağla.')}</p>
  {:else}
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="group" aria-label={t('ws_graph', 'Bağlantı haritası')}>
      <!-- Every edge is between two of the nodes (server/lib/pageLinks.ts graphOf), and every node is placed. -->
      {#each edges as e, i (i)}
        {@const a = placed.get(e.from)!}{@const b = placed.get(e.to)!}
        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} class="lg-edge" />
      {/each}
      {#each nodes as n (n.id)}
        {@const p = placed.get(n.id)!}
          <g class="lg-node" role="button" tabindex="0" aria-label={n.title} transform={`translate(${p.x} ${p.y})`}
            onclick={() => onOpen(n.id)} onkeydown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onOpen(n.id); } }}>
            <circle r={6 + Math.min(8, degree.get(n.id) ?? 0)} />
            <text y="-12" text-anchor="middle">{short(n.title)}</text>
          </g>
      {/each}
    </svg>
    <ul class="lg-list">
      {#each edges as e, i (i)}<li>{titleOf(e.from)} → {titleOf(e.to)}</li>{/each}
      {#each missing as m, i (`m${i}`)}<li class="lg-missing">{titleOf(m.from)} → {m.title} ({t('ws_not_written', 'henüz yazılmadı')})</li>{/each}
    </ul>
  {/if}
</div>

<style>
  .lg { display: grid; gap: 10px; }
  svg { width: 100%; max-width: 520px; justify-self: center; }
  .lg-edge { stroke: var(--border-strong); stroke-width: 1.5; }
  .lg-node circle { fill: var(--brand-bg); stroke: var(--brand-ink); stroke-width: 1.5; }
  .lg-node text { fill: var(--text-secondary); font-size: var(--text-xs); }
  .lg-node { cursor: pointer; outline: none; }
  .lg-node:focus-visible circle, .lg-node:hover circle { stroke-width: 3; }
  .lg-list { margin: 0; padding-inline-start: 18px; color: var(--text-secondary); font-size: var(--text-sm); display: grid; gap: 2px; }
  .lg-missing, .lg-muted { color: var(--text-muted); }
  .lg-muted { margin: 0; font-size: var(--text-sm); }
</style>
