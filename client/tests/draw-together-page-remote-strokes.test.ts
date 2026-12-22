// Draw Together page: a peer's strokes as the activity bridge delivers them.
//
// The bridge forwards each server draw event as `{ ...payload, type: 'draw-together:X' }`
// (js/core/activity-bridge.ts). For `draw:stroke` the server payload IS the stroke, so the
// page receives the stroke fields at top level. The page read `d.stroke` and dropped every
// live stroke; the stroke-end then found nothing to complete. Peers never saw drawing live
// (real two-Chromium journey, 1 December 2026: 3 of 3 runs). Point updates also replaced the
// stroke's points with the sender's last five instead of appending them.
//
// The real page script runs here against a canvas context that records the path it draws.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

type Point = { x: number; y: number };
const drawn: Point[][] = [];          // one entry per stroke() call on the main canvas
let current: Point[] = [];

function recordingContext(isMain: boolean) {
  const noop = () => {};
  return new Proxy({}, {
    get(_t, prop) {
      if (!isMain) return noop;
      if (prop === 'beginPath') return () => { current = []; };
      if (prop === 'moveTo' || prop === 'lineTo') return (x: number, y: number) => { current.push({ x, y }); };
      if (prop === 'stroke') return () => { drawn.push(current); };
      return noop;
    },
    set() { return true; },
  });
}

const html = fs.readFileSync(path.join(__dirname, '../activities/draw-together/index.html'), 'utf8');
const body = /<body[^>]*>([\s\S]*?)<script>/i.exec(html)![1]!;
const script = /<script>([\s\S]*?)<\/script>/i.exec(html.slice(html.indexOf(body)))![1]!;

function deliver(message: Record<string, unknown>): void {
  window.dispatchEvent(new MessageEvent('message', { data: message, source: window, origin: window.location.origin }));
}
/** The most recent full redraw: the strokes drawn since the last background fill. */
const lastFrame = () => drawn.slice(-1)[0] ?? [];

// The page limits how often it sends. Every look at the clock moves it past that limit, so
// each pointer move below is sent on its own.
let clock = 0;
beforeAll(() => {
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100));
  document.body.innerHTML = body;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
    return recordingContext(this.id === 'canvas-main') as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext;
  window.alert = () => {};
  // Indirect eval: the page's top-level declarations live in the global scope, as in the browser.
  (0, eval)(script);
  deliver({ type: 'draw-together:init', channelId: 'c1', sessionId: 's1', userId: 'me', displayName: 'Me', avatarColor: '#123456', isHost: false });
});

describe('Draw Together page, strokes from another participant', () => {
  const pt = (x: number) => ({ x, y: 30 });

  it('draws a live stroke delivered in the bridge shape, and grows it as points arrive', () => {
    // First frame: complete stroke fields, flattened by the bridge.
    deliver({ type: 'draw-together:stroke', id: 'k1', tool: 'pen', color: '#ff0000', size: 4, opacity: 1,
      points: [pt(10)], userId: 'peer', complete: false });
    expect(lastFrame()).toEqual([pt(10)]);
    // Point updates carry the sender's last five points: they overlap and must be appended.
    deliver({ type: 'draw-together:stroke', id: 'k1', tool: 'pen', color: '#ff0000', size: 4, opacity: 1,
      points: [pt(10), pt(11), pt(12)], userId: 'peer', complete: false });
    deliver({ type: 'draw-together:stroke', id: 'k1', tool: 'pen', color: '#ff0000', size: 4, opacity: 1,
      points: [pt(10), pt(11), pt(12), pt(13), pt(14)], userId: 'peer', complete: false });
    deliver({ type: 'draw-together:stroke', id: 'k1', tool: 'pen', color: '#ff0000', size: 4, opacity: 1,
      points: [pt(11), pt(12), pt(13), pt(14), pt(15)], userId: 'peer', complete: false });
    expect(lastFrame()).toEqual([pt(10), pt(11), pt(12), pt(13), pt(14), pt(15)]);
  });

  it('the stroke end replaces the points with the complete line', () => {
    const full = [pt(10), pt(20), pt(30), pt(40)];
    deliver({ type: 'draw-together:stroke-end', strokeId: 'k1', points: full });
    expect(lastFrame()).toEqual(full);
  });

  it('still accepts a stroke wrapped as { stroke }, and ignores its own echo', () => {
    deliver({ type: 'draw-together:stroke', stroke: { id: 'k2', tool: 'pen', color: '#00ff00', size: 2, opacity: 1, points: [pt(50)], userId: 'peer' } });
    expect(drawn.some(path => path.length === 1 && path[0]!.x === 50)).toBe(true);
    const before = drawn.length;
    deliver({ type: 'draw-together:stroke', id: 'mine', tool: 'pen', color: '#000', size: 2, opacity: 1, points: [pt(70)], userId: 'me' });
    expect(drawn.slice(before).some(path => path.some(p => p.x === 70))).toBe(false);
  });

  it('draws the full mid-stroke snapshot and extends it through repeated coordinates', () => {
    const points = [pt(10), pt(11), pt(12), pt(13), pt(14), pt(15)];
    const stroke = { id: 'late-join', tool: 'pen', color: '#00ff00', size: 2, opacity: 1, userId: 'peer', complete: false };
    deliver({ type: 'draw-together:state', strokes: [{ ...stroke, points }] });
    expect(lastFrame()).toEqual(points);

    const nextWindow = { type: 'draw-together:stroke', ...stroke, pointOffset: 2, points: [...points.slice(2), pt(15)] };
    deliver(nextWindow);
    expect(lastFrame()).toEqual([...points, pt(15)]);
    deliver(nextWindow);
    deliver({ type: 'draw-together:stroke', ...stroke, pointOffset: 0, points: [pt(10)] });
    expect(lastFrame()).toEqual([...points, pt(15)]);
  });

  it('sends indexed windows and can finish a stroke at the point limit', () => {
    const wrap = document.getElementById('canvas-wrap')!;
    wrap.setPointerCapture = () => {};
    const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const pointer = (event: string, x: number) => wrap.dispatchEvent(new MouseEvent(event, { clientX: x }));
    try {
      pointer('pointerdown', 0);
      for (let x = 1; x <= 502; x++) pointer('pointermove', x);
      pointer('pointerup', 502);

      const frames = postMessage.mock.calls.map(([message]) => message);
      const windows = frames.filter(frame => frame.event === 'draw:stroke');
      const completed = frames.find(frame => frame.event === 'draw:stroke-end');
      expect(windows).toHaveLength(500);
      expect(windows[499]?.payload).toMatchObject({
        pointOffset: 495,
        points: Array.from({ length: 5 }, (_, i) => ({ x: 495 + i, y: 0 })),
      });
      expect(completed?.payload.points).toHaveLength(500);
    } finally {
      postMessage.mockRestore();
    }
  });

  it('fast moves are batched to ten updates per second without losing a point', () => {
    const wrap = document.getElementById('canvas-wrap')!;
    wrap.setPointerCapture = () => {};
    const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const pointer = (event: string, x: number) => wrap.dispatchEvent(new MouseEvent(event, { clientX: x }));
    let now = (clock += 1_000);
    const time = vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      pointer('pointerdown', 0);
      for (let x = 1; x <= 100; x++) { // one second of movement, a move every 10 ms
        pointer('pointermove', x);
        now += 10;
        vi.advanceTimersByTime(10);
      }
      const frames = postMessage.mock.calls.map(([message]) => message);
      const strokes = frames.filter(frame => frame.event === 'draw:stroke').map(frame => frame.payload).slice(1);
      expect(strokes.length).toBeLessThanOrEqual(11);
      expect(frames.filter(frame => frame.event === 'draw:cursor').length).toBeLessThanOrEqual(11);
      let held = 1;
      for (const { pointOffset, points } of strokes) {
        expect(pointOffset).toBeLessThanOrEqual(held);
        held = pointOffset + points.length;
      }
      expect(held).toBeGreaterThan(90);
      pointer('pointerup', 100);
    } finally {
      vi.useRealTimers();
      clock = now + 1_000;
      time.mockImplementation(() => (clock += 100));
      postMessage.mockRestore();
    }
  });

  it('a clear received in the middle of a local stroke re-announces that stroke', () => {
    const wrap = document.getElementById('canvas-wrap')!;
    wrap.setPointerCapture = () => {};
    const pointer = (event: string, x: number) => wrap.dispatchEvent(new MouseEvent(event, { clientX: x }));
    const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    try {
      pointer('pointerdown', 1);
      pointer('pointermove', 2);
      const strokeId = postMessage.mock.calls.map(([m]) => m).find(m => m.event === 'draw:stroke')!.payload.strokeId;
      postMessage.mockClear();
      // The server dropped its copy; point updates alone would be rejected from here on.
      deliver({ type: 'draw-together:clear', byUserId: 'peer' });
      const restarted = postMessage.mock.calls.map(([m]) => m).filter(m => m.event === 'draw:stroke');
      expect(restarted).toHaveLength(1);
      expect(restarted[0]!.payload).toMatchObject({
        strokeId, tool: 'pen', size: 4, opacity: 1, points: [{ x: 1, y: 0 }, { x: 2, y: 0 }],
      });
      pointer('pointerup', 2);
      postMessage.mockClear();
      deliver({ type: 'draw-together:clear', byUserId: 'peer' });
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      postMessage.mockRestore();
    }
  });

  it('keeps a participant who left one socket but is still present on another', () => {
    const names = () => document.getElementById('participants')!.textContent;
    deliver({ type: 'draw-together:participant-joined', userId: 'peer', displayName: 'Peer', color: '#111111' });
    deliver({ type: 'draw-together:participant-left', userId: 'peer', stillPresent: true });
    expect(names()).toContain('Peer');
    deliver({ type: 'draw-together:participant-left', userId: 'peer', stillPresent: false });
    expect(names()).not.toContain('Peer');
  });
});
