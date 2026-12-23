// server/lib/shortIcon.ts
//
// The little sign of a server or a group. `slice` counts code units: it cut a family emoji
// (eight of them) into half a character, which every client then drew as a broken box.

/** The longest one a single sign may be; joined emoji with skin tones are the long ones. */
const ONE_SIGN = 32;
const signs = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** As many whole signs as fit into `max` code units, but at least the first one. */
export function shortIcon(text: string, max: number): string {
  let kept = '';
  for (const { segment } of signs.segment(text.trim())) {
    const fits = kept.length + segment.length <= max;
    if (!fits && (kept || segment.length > ONE_SIGN)) break;
    kept += segment;
  }
  return kept;
}
