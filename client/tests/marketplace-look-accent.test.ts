// The accent of a package's look (marketplace/look.ts): a grey has no hue, and green and blue land where they should.
import { describe, expect, it } from 'vitest';

describe('the look of a package', () => {
  it('reads a grey accent, and the hue of a green and a blue one', async () => {
    const { readLook } = await import('../js/core/marketplace/look.ts');
    expect(readLook({ accent: '#808080' }).vars).toEqual({ '--brand-h': '0', '--brand-s': '0%' });
    expect(readLook({ accent: '#00ff00' }).vars['--brand-h']).toBe('120');
    expect(readLook({ accent: '#0000ff' }).vars['--brand-h']).toBe('240');
    expect(readLook({ accent: 7 }).vars).toEqual({});
    expect(readLook(null).theme).toBe('dark');
  });
});
