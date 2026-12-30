// What a whiteboard keeps of a drawing, and what it refuses (D10-11-07, lib/whiteboards.ts).
import { POINTS_MAX, POINTS_PER_STROKE_MAX, STROKES_MAX, TITLE_MAX, strokeOf, strokesOf, svgOf, titleOf } from '../lib/whiteboards';

const pen = (n = 2, extra: Record<string, unknown> = {}) => ({
  tool: 'pen', color: '#ff0000', size: 3, opacity: 0.5, points: Array.from({ length: n }, (_, i) => ({ x: i, y: i * 2 })), ...extra,
});

describe('titleOf', () => {
  it('takes a title of 1 to 80 characters on one line, trimmed', () => {
    expect(titleOf('  Sprint plan  ')).toBe('Sprint plan');
    expect(titleOf('x'.repeat(TITLE_MAX))).toBe('x'.repeat(TITLE_MAX));
  });
  it.each([undefined, 3, '', '   ', 'x'.repeat(TITLE_MAX + 1), 'two\nlines', 'bell\u0007'])('refuses %p', (raw) => {
    expect(titleOf(raw)).toBeNull();
  });
});

describe('strokeOf', () => {
  it('keeps what a stroke looks like and drops who drew it', () => {
    const kept = strokeOf({ ...pen(), id: 's1', userId: 'anna', displayName: 'Anna', ts: 5, complete: true, extra: 'x' });
    expect(kept).toEqual({ tool: 'pen', color: '#ff0000', size: 3, opacity: 0.5, points: [{ x: 0, y: 0 }, { x: 1, y: 2 }] });
  });
  it('keeps text, and only coordinates of a point', () => {
    expect(strokeOf({ tool: 'text', color: '#000', size: 2, points: [{ x: 1, y: 1, p: 9 }], text: 'Hi' }))
      .toEqual({ tool: 'text', color: '#000', size: 2, opacity: 1, points: [{ x: 1, y: 1 }], text: 'Hi' });
  });
  it.each([
    ['an unknown tool', { tool: 'laser' }],
    ['a colour that is not hex', { color: 'red' }],
    ['a colour with markup', { color: '#fff" onload="x' }],
    ['a size of 0', { size: 0 }],
    ['a size over 100', { size: 101 }],
    ['an opacity over 1', { opacity: 2 }],
    ['no points', { points: [] }],
    ['too many points', { points: Array.from({ length: POINTS_PER_STROKE_MAX + 1 }, () => ({ x: 0, y: 0 })) }],
    ['a point out of range', { points: [{ x: 2_000_000, y: 0 }] }],
    ['a point that is not a number', { points: [{ x: '1', y: 0 }] }],
    ['an endless point', { points: [{ x: Infinity, y: 0 }] }],
    ['text that is too long', { text: 'x'.repeat(201) }],
  ])('refuses %s', (_why, change) => {
    expect(strokeOf({ ...pen(), ...change })).toBeNull();
  });
});

describe('strokesOf', () => {
  it('takes every stroke of a session', () => {
    expect(strokesOf([pen(), pen(3)])).toHaveLength(2);
    expect(strokesOf([])).toEqual([]);
  });
  it('refuses all when one stroke cannot be kept', () => {
    expect(strokesOf([pen(), { ...pen(), tool: 'laser' }])).toBeNull();
  });
  it('holds the limits of a drawing session', () => {
    expect(strokesOf(Array.from({ length: STROKES_MAX + 1 }, () => pen(1)))).toBeNull();
    const many = Array.from({ length: Math.ceil(POINTS_MAX / POINTS_PER_STROKE_MAX) + 1 }, () => pen(POINTS_PER_STROKE_MAX));
    expect(many.length).toBeLessThanOrEqual(STROKES_MAX);
    expect(strokesOf(many)).toBeNull();
    expect(strokesOf('nope')).toBeNull();
  });
});

describe('svgOf', () => {
  it('draws each tool as the drawing page does, inside the drawing', () => {
    const svg = svgOf([
      strokeOf(pen())!,
      strokeOf({ tool: 'line', color: '#00f', size: 2, points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] })!,
      strokeOf({ tool: 'rect', color: '#00f', size: 2, points: [{ x: 10, y: 10 }, { x: 0, y: 0 }] })!,
      strokeOf({ tool: 'circle', color: '#00f', size: 2, points: [{ x: 0, y: 0 }, { x: 10, y: 20 }] })!,
      strokeOf({ tool: 'eraser', color: '#00f', size: 4, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] })!,
    ], 'Plan');
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="-3 -3 15 25" width="15" height="25">/);
    expect(svg).toContain('<polyline points="0,0 1,2" fill="none" stroke="#ff0000" stroke-width="3" stroke-opacity="0.5"');
    expect(svg).toContain('<line x1="0" y1="0" x2="10" y2="10"');
    expect(svg).toContain('<rect x="0" y="0" width="10" height="10" fill="none"');
    expect(svg).toContain('<ellipse cx="5" cy="10" rx="5" ry="10" fill="none"');
    // The page erases to its white background.
    expect(svg).toContain('<polyline points="1,1 2,2" fill="none" stroke="#ffffff" stroke-width="4"');
    expect(svg).toContain('<title>Plan</title>');
  });
  it('escapes text and the title, so a picture carries no markup', () => {
    const svg = svgOf([strokeOf({ tool: 'text', color: '#000', size: 2, points: [{ x: 1, y: 1 }], text: '<script>alert(1)</script>' })!], '"><img>');
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('<img>');
    expect(svg).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
  });
  it('draws an empty board as a small white picture', () => {
    expect(svgOf([], 'Empty')).toContain('viewBox="0 0 1 1"');
  });
});
