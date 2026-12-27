// client/tests/composer-states.test.ts — the composer's focus and states (directive 11).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../css/modules/messages.css'), 'utf8');

describe('composer states', () => {
  it('focus is one calm ring in the accent colour, stronger for keyboard focus, never a glow inside a glow', () => {
    expect(css).toMatch(/\.msg-input-box:focus-within \{ border-color: color-mix\(in srgb, var\(--brand\) 75%/);
    expect(css).toMatch(/\.msg-input-box:has\(\.msg-input:focus-visible\) \{ box-shadow: 0 0 0 2px color-mix\(in srgb, var\(--brand\)/);
    expect(css).toContain('.msg-input-box .msg-input:focus { box-shadow: none; }');
  });

  it('disabled and error look different from each other and from focus', () => {
    expect(css).toMatch(/\.msg-input-box:has\(\.msg-input:disabled\) \{ border-style: dashed;/);
    expect(css).toMatch(/\.msg-input-box\[data-state="error"\] \{ border-color: var\(--danger\);/);
  });
});
