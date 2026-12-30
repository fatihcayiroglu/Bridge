'use strict';
// Component CSS is written once per esbuild output (app-<hash>.css, chunk-<hash>.css), and a Svelte
// component reached from the app entry AND from a lazily loaded chunk has its scoped rules written into
// both files, byte for byte. Every page links every one of these files (scripts/build.js, patchHTML), so
// the second copy is never needed: measured on 2026-12-28, 130 KB of the 456 KB of component CSS were copies.
//
// dedupe() removes a top-level item (a rule, or a whole @media/@supports/@keyframes block) that appears
// again, byte for byte, later in the link order, and keeps that LAST copy. Keeping the last copy keeps the
// cascade as it was: for any declaration, the winner among rules of equal specificity is the last one, and the
// last copy of a repeated item is still where it was. @charset, @import and @layer statements are never
// touched, because their place in a file matters.

function topLevelItems(css) {
  const items = [];
  let depth = 0;
  let start = 0;
  let quote = '';
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 1;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth < 0) throw new Error('css-dedupe: unbalanced "}"');
      if (depth === 0) { items.push(css.slice(start, i + 1)); start = i + 1; }
    } else if (c === ';' && depth === 0) {
      items.push(css.slice(start, i + 1)); start = i + 1;
    }
  }
  if (depth !== 0 || quote) throw new Error('css-dedupe: unbalanced block or string');
  const rest = css.slice(start);
  if (rest.trim()) items.push(rest);
  return items;
}

const KEEP_IN_PLACE = /^\s*@(charset|import|layer\s+[^{]*;|namespace)/i;

/**
 * @param {string[]} sheets CSS texts in the order the page links them
 * @returns {{ sheets: string[], removedBytes: number }}
 */
function dedupe(sheets) {
  const split = sheets.map(topLevelItems);
  const last = new Map();
  split.forEach((items, f) => items.forEach((item, i) => {
    const key = item.trim();
    if (key && !KEEP_IN_PLACE.test(key)) last.set(key, `${f}:${i}`);
  }));
  let removedBytes = 0;
  const out = split.map((items, f) => items.filter((item, i) => {
    const key = item.trim();
    if (!key || KEEP_IN_PLACE.test(key) || last.get(key) === `${f}:${i}`) return true;
    removedBytes += Buffer.byteLength(item);
    return false;
  }).join(''));
  return { sheets: out, removedBytes };
}

module.exports = { topLevelItems, dedupe };
