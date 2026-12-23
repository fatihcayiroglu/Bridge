// server/tests/short-icon.test.ts
import { shortIcon } from '../lib/shortIcon';

describe('shortIcon', () => {
  it('never keeps half a sign', () => {
    const family = '👨‍👩‍👧';
    expect(shortIcon(` ${family} `, 4)).toBe(family);
    expect(shortIcon(`${family}🎲`, 10)).toBe(family + '🎲');
    expect(shortIcon(`${family}🎲🎲`, 10)).toBe(family + '🎲');
    expect(shortIcon('🇹🇷🎲', 4)).toBe('🇹🇷');
  });

  it('bounds plain letters and one endless sign', () => {
    expect(shortIcon('abcdefgh', 4)).toBe('abcd');
    expect(shortIcon('  ', 4)).toBe('');
    expect(shortIcon('a' + '\u0301'.repeat(500), 4)).toBe('');
  });
});
