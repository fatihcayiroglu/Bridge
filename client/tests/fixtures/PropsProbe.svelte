<script lang="ts">
  // A stand-in for a component in tests: tells `globalThis.__propsProbe` the props it is given, each time they change.
  const props: Record<string, unknown> = $props();
  $effect(() => {
    const seen = Object.fromEntries(Object.keys(props).map((k) => [k, props[k]]));
    (globalThis as { __propsProbe?: (p: Record<string, unknown>) => void }).__propsProbe?.(seen);
  });
</script>

<div data-testid="props-probe"></div>
